/**
 * Project a farm's brand into its public profile, or withdraw it (P6.1, #1810).
 *
 * The second half of P6.1. The tables shipped in v12.26.0, a release ahead of
 * this file, as the phase requires.
 *
 * ## One transaction, and no RLS bypass
 *
 * `FarmBrand` is tenant-scoped and read here under the tenant's own RLS
 * session. `PublicFarmProfile` is global by design and carries no policies, so
 * writing it needs no bypass — which means the projection write and the
 * `projectedHandle` bookkeeping commit TOGETHER.
 *
 * That atomicity is the point rather than a convenience. P6.10 requires
 * "unpublish → 404 within 60s", and the failure mode it guards against is a
 * projection row outliving the decision to withdraw it. If the two writes
 * could commit separately, a crash between them leaves either a public page
 * nobody can find to remove (row written, bookkeeping lost) or a page that
 * silently stops being refreshed (bookkeeping written, row stale).
 *
 * `runWithoutRls({ reason: 'public-projection-read' })` is for the PUBLIC READ
 * path (P6.5), where there is no principal at all. It is deliberately not used
 * here: this runs for an authenticated owner, who has a tenant context, and
 * borrowing a read reason for a write would make an audit of that reason's
 * call sites misleading.
 *
 * ## Publishing is fail-closed on three preconditions
 *
 * A handle, a display name, and a recorded consent. The first two are
 * structural — `/f/[handle]` has no other key, and the projection's
 * `displayName` is NOT NULL, so a farm without one cannot be represented. The
 * third is a choice: P6.6 ships the consent sheet, and refusing to publish
 * without `consentedAt` now means P6.6 cannot forget to wire it. The
 * alternative — publish now, enforce consent later — would put identifiable
 * information about real farms online with no record that anyone agreed.
 *
 * ## `indexable` is always false, for now
 *
 * The projection carries it because P6.5 ships robots and a sitemap over
 * indexable profiles only. There is no source for it on `FarmBrand` — PR 1
 * missed that — and the fix belongs to P6.6 (#1815) with the rest of the
 * editor's per-field controls, because "publish my page" and "let search
 * engines index it" are different decisions and indexing is the one that is
 * hard to take back.
 *
 * Until then every projected row is `indexable: false`, so P6.5's sitemap is
 * correctly empty rather than opting farms in by default.
 */
import type { RequestContext } from '@/app-layer/types';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { Prisma, type FarmBrand } from '@prisma/client';

import { runWithoutRls } from '@/lib/db/rls-middleware';
import { canonicaliseRegionName } from '@/lib/geo/bulgaria-regions';
import { assertCanAdmin } from '../policies/common';
import { logEvent } from '../events/audit';
import { appendAuditEntry } from '@/lib/audit/audit-writer';
import { codedBadRequest, codedConflict, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText, stripInvisibleControls } from '@/lib/security/sanitize';
import { projectionPayload, HIDEABLE_FIELDS } from '../projections/public-farm-profile.allowlist';
import {
    assertPublishableMediaHashes,
    FARM_BRAND_MAX_PHOTOS,
    thumbnailsForOriginals,
} from './farm-brand-media';
import { publicMediaUrl } from './public-farm-media';
import type {
    RecordFarmBrandConsentInput,
    UpdateFarmBrandInput,
} from '../schemas/farm-brand.schemas';
import {
    MAX_HANDLE_SUGGESTIONS,
    checkHandleShape,
    suggestHandles,
} from '@/lib/public-profile/handle';
import { publicProfileUrl } from '@/lib/public-profile/share-links';
import { consentCoversLogo, consentVersionIsFromTheFuture, photosAvailable } from '@/lib/public-profile/consent';
import { getAppBaseUrl } from '@/lib/auth/app-base-url';

/**
 * An owner who can still answer for the farm's page. A suspended or leaving
 * owner cannot, and nor can an ERASED one: erasure keeps the User row
 * (Art 17(3)(b)) and may leave its membership, so without `pseudonymisedAt` a
 * farm whose other owner was erased last year would count as covered. Shared
 * by the withdrawal and by the publish switch, so they cannot disagree.
 */
const ACCOUNTABLE_OWNER = {
    role: 'OWNER',
    status: 'ACTIVE',
    user: { suspendedAt: null, deletionRequestedAt: null, pseudonymisedAt: null },
} as const;

export interface ProjectionResult {
    /** What the farm is published as, or null when it is not published. */
    readonly handle: string | null;
    /** True when this call withdrew a previously public profile. */
    readonly withdrawn: boolean;
    /** The handle whose row was removed, when a rename or withdrawal removed one. */
    readonly removedHandle: string | null;
}

/**
 * Set whether this farm is public, and bring the projection into agreement.
 *
 * The one operation a client needs, and the reason it takes the desired state
 * rather than reading a flag somebody else set: an endpoint whose effect
 * depends on a field the same request cannot change is one a caller has to
 * make two calls to use, with no way to know what happened in between.
 *
 * Delegates to {@link projectFarmBrand} for the projection itself, so the
 * publish and withdraw paths cannot drift apart.
 */
export async function setFarmBrandPublication(
    ctx: RequestContext,
    published: boolean,
): Promise<ProjectionResult> {
    assertCanAdmin(ctx);

    await runInTenantContext(ctx, async (db) => {
        // The row lock `withdrawFarmPublicationOnTx` takes, BEFORE the owner
        // read below: an owner being suspended at this moment either finishes
        // first and is seen, or finishes second and withdraws the page.
        await db.$queryRaw`SELECT 1 FROM "FarmBrand" WHERE "tenantId" = ${ctx.tenantId} FOR UPDATE`;
        const brand = await db.farmBrand.findFirst({
            where: { tenantId: ctx.tenantId },
            select: { id: true, removedByModerationAt: true },
        });
        if (!brand) {
            throw codedNotFound('FARM_BRAND_NOT_FOUND', 'This farm has no public profile yet.');
        }
        // A moderator took this page down (owner ruling 2026-12-21). Refused
        // BEFORE the flag is written, so the owner's switch is not left saying
        // "published" for a page that cannot be. Withdrawing stays allowed: an
        // owner may always take their own page down further.
        if (published && brand.removedByModerationAt) {
            throw codedConflict(
                'FARM_BRAND_REMOVED_BY_MODERATION',
                'This farm page was taken down by a moderator and cannot be published again until that decision is reversed.',
            );
        }
        // Owner ruling 2026-12-24 (#3807): a page taken down because nobody was
        // left to answer for it must not come back while that is still so, and
        // an ADMIN could bring it back. Withdrawing is never refused.
        if (published) {
            const owner = await db.tenantMembership.findFirst({
                where: { tenantId: ctx.tenantId, ...ACCOUNTABLE_OWNER },
                select: { id: true },
            });
            if (!owner) {
                throw codedConflict(
                    'FARM_BRAND_NO_ACTIVE_OWNER',
                    'The farm needs an active owner before its page can be published.',
                );
            }
        }
        await db.farmBrand.update({ where: { id: brand.id }, data: { published } });
    });

    // A SECOND transaction, deliberately. The flag and the projection are not
    // atomic together, and making them so would mean holding a transaction
    // across the projection write for no benefit: `projectFarmBrand` is
    // idempotent and derives everything from the flag, so a crash between the
    // two leaves the flag set and the projection stale — which the next call,
    // or any later refresh, corrects. The reverse order would be worse: a
    // published row whose brand says it is private.
    return projectFarmBrand(ctx);
}

/**
 * Bring `PublicFarmProfile` into agreement with this farm's `FarmBrand`.
 *
 * Idempotent: calling it twice with no edit in between leaves the same row and
 * the same `projectedHandle`.
 */
export async function projectFarmBrand(ctx: RequestContext): Promise<ProjectionResult> {
    // Publishing a farm is an owner act, not an everyday write — `FarmBrand`
    // is described as "owner edits" and this is the operation that makes it
    // visible to strangers.
    assertCanAdmin(ctx);

    return runInTenantContext(ctx, async (db) => {
        // LOCK THE ROW before reading it. A moderator's takedown writes
        // `removedByModerationAt` on this row and withdraws the projection in
        // its own transaction; without the lock an owner's save that read the
        // row a moment earlier would go on to RE-CREATE the public page after
        // the takedown committed, leaving a page live while it is marked held.
        // With it the two serialise: whichever runs second sees the other's
        // result. The takedown's UPDATE takes the same row lock.
        await db.$queryRaw`SELECT 1 FROM "FarmBrand" WHERE "tenantId" = ${ctx.tenantId} FOR UPDATE`;
        const brand = await db.farmBrand.findFirst({
            where: { tenantId: ctx.tenantId },
        });
        if (!brand) {
            throw codedNotFound('FARM_BRAND_NOT_FOUND', 'This farm has no public profile yet.');
        }

        // ── withdrawal ──
        //
        // A moderation takedown withdraws too, whatever the owner's switch
        // says. This is the path a CONTENT EDIT of a published-but-removed
        // farm reaches (`updateFarmBrand` reprojects), and it must not bring
        // the page back — so it withdraws rather than throwing, and the edit
        // itself still saves.
        if (!brand.published || brand.removedByModerationAt) {
            const removed = brand.projectedHandle;
            if (removed) {
                await db.publicFarmProfile.deleteMany({ where: { handle: removed } });
                await db.farmBrand.update({
                    where: { id: brand.id },
                    data: { projectedHandle: null },
                });
                await logEvent(db, ctx, {
                    action: 'FARM_BRAND_UNPUBLISHED',
                    entityType: 'FarmBrand',
                    entityId: brand.id,
                    details: 'Farm profile withdrawn from public view',
                    detailsJson: {
                        category: 'status_change',
                        entityName: 'FarmBrand',
                        fromStatus: 'PUBLISHED',
                        toStatus: 'UNPUBLISHED',
                        removedHandle: removed,
                    },
                });
            }
            return { handle: null, withdrawn: removed !== null, removedHandle: removed };
        }

        // ── publication preconditions, all fail-closed ──
        if (!brand.handle) {
            throw codedBadRequest(
                'FARM_BRAND_HANDLE_REQUIRED',
                'Choose a public address for the farm before publishing.',
            );
        }
        if (!brand.displayName) {
            throw codedBadRequest(
                'FARM_BRAND_DISPLAY_NAME_REQUIRED',
                'A public name is required before publishing.',
            );
        }
        if (!brand.consentedAt) {
            throw codedBadRequest(
                'FARM_BRAND_CONSENT_REQUIRED',
                'Publishing needs your consent first.',
            );
        }

        const { handle: projected, stale } = await writeProjectionOnTx(db, brand);
        const payload = { handle: projected };

        await logEvent(db, ctx, {
            action: 'FARM_BRAND_PUBLISHED',
            entityType: 'FarmBrand',
            entityId: brand.id,
            details: `Farm profile published at /f/${payload.handle}`,
            detailsJson: {
                category: 'status_change',
                entityName: 'FarmBrand',
                fromStatus: stale ? 'PUBLISHED' : 'UNPUBLISHED',
                toStatus: 'PUBLISHED',
                handle: payload.handle,
                ...(stale ? { replacedHandle: stale } : {}),
            },
        });

        return { handle: payload.handle, withdrawn: false, removedHandle: stale };
    });
}

/**
 * Write the projection for a brand already known to be publishable, on the
 * caller's transaction. Shared by the owner's {@link projectFarmBrand} and the
 * moderation restore ({@link reprojectFarmBrandOnTx}), so a restored page is
 * the SAME projection the owner's own publish would produce — one writer, not
 * two that could drift on which fields cross.
 */
async function writeProjectionOnTx(
    db: PrismaTx,
    brand: FarmBrand,
): Promise<{ handle: string; stale: string | null }> {
    // ── a rename leaves a stale row behind unless it is removed here ──
    const stale =
        brand.projectedHandle && brand.projectedHandle !== brand.handle
            ? brand.projectedHandle
            : null;
    if (stale) {
        await db.publicFarmProfile.deleteMany({ where: { handle: stale } });
    }

    // The thumbnail map — #2062. Scoped to THIS farm twice over: RLS on the
    // owner's path, and the explicit `tenantId` on the moderation path, which
    // runs privileged. A hash is not unique across tenants, so an unscoped
    // lookup could pair one farm's projection with another farm's thumbnail,
    // and that thumbnail would then be publicly servable under this handle.
    // The LOGO is looked up as well (#3802): an upload is fitted inside
    // 1600 px, and the page shows the logo in a 96 px box.
    const thumbFor = await thumbnailsForOriginals(
        db,
        [...(brand.logoMediaHash ? [brand.logoMediaHash] : []), ...brand.photoMediaHashes],
        brand.tenantId,
    );
    const payload = projectionPayload(brand, { thumbFor });
    await db.publicFarmProfile.upsert({
        where: { handle: payload.handle },
        // `indexable` crosses in `payload`, on both branches: the brand is the
        // source of truth (#1850), so a refresh REPRODUCES the owner's choice
        // rather than preserving whatever the projection happened to hold.
        create: { ...payload, projectedAt: new Date() },
        update: { ...payload, projectedAt: new Date() },
    });

    await db.farmBrand.update({
        where: { id: brand.id },
        data: {
            projectedHandle: payload.handle,
            publishedAt: brand.publishedAt ?? new Date(),
        },
    });
    return { handle: payload.handle, stale };
}

/**
 * The farm a PROFILE notice names — owner ruling 2026-12-21.
 *
 * A PROFILE subject's id is the HANDLE a notifier saw in `/f/{handle}`: that
 * is the only identifier the public page carries, and the projection holds no
 * tenant id by design. Resolved against BOTH `handle` and `projectedHandle`,
 * because the two differ between an owner renaming the draft and the rename
 * being projected — the notice names what was LIVE.
 *
 * Called ONCE per notice, at capture, and its answer is pinned as
 * `ReportSnapshot.resolvedSubjectId`. Nothing later resolves a handle again:
 * removal, restore and the statement recipients all act on that FarmBrand id,
 * so a rename after the notice, or another farm claiming the freed address,
 * cannot redirect a decision.
 */
export async function findFarmBrandByPublicHandle(
    db: PrismaTx,
    rawHandle: string,
): Promise<{ id: string; tenantId: string; removedByModerationAt: Date | null } | null> {
    const handle = rawHandle.trim().toLowerCase();
    if (!handle) return null;
    const select = { id: true, tenantId: true, removedByModerationAt: true } as const;
    // The PROJECTED handle first: it is what was public, and it can briefly
    // equal another farm's freshly claimed draft handle mid-rename.
    return (
        (await db.farmBrand.findFirst({ where: { projectedHandle: handle }, select }))
        ?? (await db.farmBrand.findUnique({ where: { handle }, select }))
    );
}

/**
 * A farm page with nobody left to answer for it stops being public — owner
 * rulings 2026-12-21 (suspension) and 2026-12-22 (a deletion request).
 *
 * Every farm where this person is an ACTIVE OWNER and NO OTHER active owner
 * remains who is neither suspended nor leaving (`deletionRequestedAt`). That
 * second clause is the decision: a page is the FARM's, so a co-owner in good
 * standing keeps it up — one person's suspension or departure must not take
 * down the public face of a business somebody else still answers for.
 *
 * Called by `suspendAccountOnTx` (which `ACCOUNT_TERMINATED` reaches) and by
 * `requestAccountDeletionOnTx`. The page's logo and photos go with it: the
 * public media route serves a hash only while a published projection
 * references it, so withdrawing the projection is what stops them answering.
 *
 * `unpublish: true`: lifting a suspension or cancelling a deletion does NOT
 * bring the page back. An owner who returns publishes again deliberately.
 */
export async function withdrawPagesWithoutAccountableOwnerOnTx(
    tx: PrismaTx,
    userId: string,
    reason: PageWithdrawalReason,
): Promise<void> {
    const owned = await tx.tenantMembership.findMany({
        where: { userId, role: 'OWNER', status: 'ACTIVE' },
        select: { tenantId: true },
        // A person owns a handful of farms; bounded like any other read.
        take: 100,
    });
    const orphaned = await farmsLeftWithoutAccountableOwnerOnTx(
        tx,
        userId,
        owned.map((m) => m.tenantId),
    );
    for (const tenantId of orphaned) {
        // guardrail-allow: n+1 — bounded by the farms ONE person owns, and
        // each is a write that must land in this transaction.
        const { changed } = await withdrawFarmPublicationOnTx(tx, tenantId, { unpublish: true });
        if (changed) await auditPageWithdrawnOnTx(tx, tenantId, reason);
    }
}

/** Why a farm's page went down with nobody left to answer for it. */
export type PageWithdrawalReason = 'owner_suspended' | 'owner_deletion_requested';

/**
 * One audit row in the FARM's trail when its page goes down because its last
 * accountable owner was suspended or asked to be deleted. Without it the page
 * simply vanished from the farm's record, and the erasure row 30 days later
 * says `publicPageUnpublished: false` — true of that run, and the only trace.
 *
 * No personal detail: the row says what happened to the farm's page and why,
 * not who. The person is named in their own account's records; a co-owner
 * reading this farm's trail is not told that a colleague was suspended.
 *
 * On the caller's transaction (no second connection, #1191), inside a
 * SAVEPOINT (`isolateFailure`): an audit failure must not undo a suspension
 * or a deletion request, and the takedown itself still commits.
 */
async function auditPageWithdrawnOnTx(
    tx: PrismaTx,
    tenantId: string,
    reason: PageWithdrawalReason,
): Promise<void> {
    const brand = await tx.farmBrand.findUnique({ where: { tenantId }, select: { id: true } });
    await appendAuditEntry(
        {
            tenantId,
            userId: null,
            actorType: 'SYSTEM',
            entity: 'FarmBrand',
            entityId: brand?.id ?? tenantId,
            action: 'FARM_PUBLIC_PAGE_WITHDRAWN',
            details: 'The farm\'s public page was withdrawn: no owner is left to answer for it.',
            detailsJson: {
                category: 'custom',
                summary: 'Public page withdrawn',
                reason,
                unpublished: true,
            },
        },
        tx as unknown as Parameters<typeof appendAuditEntry>[1],
        { onCallerTransaction: true, isolateFailure: true },
    );
}

/**
 * Of the farms `userId` owns (`ownedTenantIds`), the ones with NO OTHER
 * ACTIVE owner who can still answer for the page — THE rule for "nobody is
 * accountable for this farm's page", in one place for every caller: a
 * suspension, a deletion request and the erasure itself. A second spelling is
 * how one of them comes to keep a page up that another takes down.
 *
 * The owned list is passed in rather than read here because the erasure ends
 * the person's memberships before it asks, so only its own snapshot still
 * says which farms they owned.
 */
export async function farmsLeftWithoutAccountableOwnerOnTx(
    tx: PrismaTx,
    userId: string,
    ownedTenantIds: readonly string[],
): Promise<string[]> {
    if (ownedTenantIds.length === 0) return [];
    // ONE read for the co-owners of every farm, not one per farm (D1).
    const others = await tx.tenantMembership.findMany({
        where: {
            tenantId: { in: [...ownedTenantIds] },
            userId: { not: userId },
            ...ACCOUNTABLE_OWNER,
        },
        select: { tenantId: true },
        take: 1000,
    });
    const covered = new Set(others.map((o) => o.tenantId));
    return ownedTenantIds.filter((t) => !covered.has(t));
}

/**
 * Take a farm's page out of public view, on a PRIVILEGED transaction —
 * owner ruling 2026-12-21.
 *
 * The platform's own withdrawal, for the three cases where no owner is acting:
 * a moderator's takedown, a farm soft-deleted, and a sole owner suspended or
 * terminated. The caller holds the transaction, so the withdrawal commits or
 * rolls back with the decision that caused it — a suspension that rolled back
 * must not leave a page withdrawn, and one that committed must not leave it up.
 *
 * `unpublish` decides whether the OWNER's switch moves too:
 *
 *   takedown         false — the override is `removedByModerationAt`, and the
 *                    switch is kept so a restore knows the owner still wanted
 *                    the page up.
 *   suspension,      true — nothing is being held down that a later decision
 *   soft-delete      lifts, so the page simply stops being published, and an
 *                    owner who comes back publishes again deliberately.
 *
 * Idempotent: a farm with no brand, or one already out of view, changes
 * nothing. Returns whether a public row was removed.
 */
export async function withdrawFarmPublicationOnTx(
    tx: PrismaTx,
    tenantId: string,
    opts: { unpublish: boolean },
): Promise<{ withdrawnHandle: string | null; changed: boolean }> {
    // LOCK THE ROW before reading it — the lock `projectFarmBrand` takes.
    // Without it an owner's publish or rename committing at the same moment
    // writes a `projectedHandle` this read never saw, and the page it projects
    // survives the withdrawal with nothing pointing at it for the next one to
    // find. With it the two serialise, and whichever runs second sees the
    // other's result.
    await tx.$queryRaw`SELECT 1 FROM "FarmBrand" WHERE "tenantId" = ${tenantId} FOR UPDATE`;
    const brand = await tx.farmBrand.findUnique({
        where: { tenantId },
        select: { id: true, published: true, projectedHandle: true },
    });
    if (!brand) return { withdrawnHandle: null, changed: false };

    const removed = brand.projectedHandle;
    if (removed) {
        await tx.publicFarmProfile.deleteMany({ where: { handle: removed } });
    }
    const changed = Boolean(removed) || (opts.unpublish && brand.published);
    if (changed) {
        await tx.farmBrand.update({
            where: { id: brand.id },
            data: {
                projectedHandle: null,
                ...(opts.unpublish ? { published: false } : {}),
            },
        });
    }
    return { withdrawnHandle: removed, changed };
}

/**
 * Bring a farm's projection back after a moderation restore, on a PRIVILEGED
 * transaction — owner ruling 2026-12-21.
 *
 * Projects only when the OWNER's switch still says published and every
 * publication precondition still holds; otherwise it leaves the page out of
 * view, which is the owner's own state rather than the moderator's. A restore
 * lifts the moderator's hold and nothing more: it never publishes a page the
 * owner had withdrawn in the meantime.
 */
export async function reprojectFarmBrandOnTx(
    tx: PrismaTx,
    tenantId: string,
): Promise<{ handle: string | null }> {
    const brand = await tx.farmBrand.findUnique({ where: { tenantId } });
    if (
        !brand
        || !brand.published
        || brand.removedByModerationAt
        || !brand.handle
        || !brand.displayName
        || !brand.consentedAt
    ) {
        return { handle: null };
    }
    const { handle } = await writeProjectionOnTx(tx, brand);
    return { handle };
}

/**
 * What a public page may show. Exactly the projection's columns, because the
 * projection is already the allowlisted shape — nothing is filtered again
 * here, and there is nothing left to filter.
 */
export interface PublicFarmProfileView {
    readonly handle: string;
    readonly displayName: string;
    readonly tagline: string | null;
    readonly about: string | null;
    readonly oblast: string | null;
    readonly crops: readonly string[];
    readonly indexable: boolean;
    readonly projectedAt: Date;
    /**
     * Root-relative URL of the logo, or null — P6.3 (#1812).
     *
     * A URL and not the hash it contains. Decided with agrent-ios
     * (2026-10-20): the server owns the path shape, so correcting it never
     * needs a client release, and the phone already follows a server-given
     * root-relative path for `/me`'s `avatarUrl`.
     */
    readonly logoUrl: string | null;
    /** Root-relative gallery URLs, in display order. */
    readonly photoUrls: readonly string[];
}

/**
 * Read one public profile by its handle, for an anonymous visitor (P6.5).
 *
 * ## There is no principal, which is why the bypass is load-bearing
 *
 * An anonymous visitor has no session, no tenant and no membership, so
 * `runInTenantContext` has nothing to enter with — the alternative to the
 * bypass is not a narrower context, it is no query. That is the argument
 * recorded on `'public-projection-read'` itself, and this is its only caller.
 *
 * ## Private and missing return the same thing, structurally
 *
 * The phase requires that a private profile and a missing one be
 * indistinguishable, so a stranger cannot enumerate which farms exist by
 * probing handles.
 *
 * This gets that for free rather than by matching two error paths: a
 * `PublicFarmProfile` row EXISTS only while the farm is published — the writer
 * deletes it on withdrawal rather than flagging it — so "not published" and
 * "never existed" are the same absence, and there is no second branch that
 * could drift. A `published` column on the projection would have required the
 * two paths to be kept in step by hand for ever.
 *
 * It returns `null` rather than throwing, so the caller decides the status. A
 * coded 404 here would put a machine-readable reason on the one response that
 * must carry none.
 *
 * ## It never reads a tenant table
 *
 * The phase's rule, and the projection makes it checkable: the row holds no
 * `tenantId`, so there is nothing to join through even by accident.
 */
export async function readPublicFarmProfile(
    handle: string,
): Promise<PublicFarmProfileView | null> {
    // Trimmed and lower-cased before the lookup, because a handle arrives from
    // a URL that a person may have typed, pasted with a trailing space, or
    // read off printed A6 paper (P6.7). An empty result for `'pobeda '` would
    // be indistinguishable from a farm that does not exist.
    const normalised = handle.trim().toLowerCase();
    if (!normalised) return null;

    const row = await runWithoutRls({ reason: 'public-projection-read' }, (db) =>
        db.publicFarmProfile.findUnique({ where: { handle: normalised } }),
    );
    if (!row) return null;

    return {
        handle: row.handle,
        displayName: row.displayName,
        tagline: row.tagline,
        about: row.about,
        oblast: row.oblast,
        crops: row.crops,
        indexable: row.indexable,
        projectedAt: row.projectedAt,
        // P6.3 (#1812) — media as root-relative URLs rather than bare hashes.
        //
        // Decided with agrent-ios (2026-10-20), and the deciding argument was
        // theirs: the phone already follows a server-given root-relative path
        // for `/me`'s `avatarUrl` and refuses anything else, so one rule for
        // images costs it no new code — where a bare hash would put
        // `/api/public/media/{hash}` in the build, and correcting that
        // template would mean shipping a release.
        //
        // The hash is NOT also returned. It is recoverable from the URL, and
        // two spellings of one fact is the shape this codebase keeps refusing
        // elsewhere (`crops` has no null form; the eye toggles are a partition
        // rather than a list).
        logoUrl: row.logoMediaHash ? publicMediaUrl(row.logoMediaHash) : null,
        photoUrls: row.photoMediaHashes.map(publicMediaUrl),
    };
}

/**
 * Every handle a search engine may index, for the sitemap (P6.5).
 *
 * ## Why this lives beside the single read rather than in the sitemap
 *
 * Both are public projection reads, and keeping them in one module keeps the
 * `'public-projection-read'` bypass to ONE file. `no-untyped-rls-bypass`
 * ratchets the number of files that call `runWithoutRls`, so a sitemap reading
 * the database directly would have raised that count for a read the existing
 * reason already covers — spending a ratchet on duplication.
 *
 * ## `indexable`, not `published`
 *
 * A row exists only while the farm is published, so every row here is public.
 * The filter is the narrower question: has this farm agreed to be FOUND? A
 * sitemap is an invitation to crawl, and publishing a page is not the same
 * decision as asking for it to be indexed — indexing is the one that outlives
 * a withdrawal, because a cached snapshot is not ours to recall.
 *
 * Nothing is indexable today (P6.6 ships the control), so this returns an
 * empty list and the sitemap is correctly empty rather than opting farms in.
 *
 * ## Bounded, because a sitemap is not a list endpoint
 *
 * 50,000 is the per-file limit in the sitemap protocol. Returning more would
 * produce a document crawlers reject wholesale rather than truncate, so the
 * cap is the protocol's and not a guess. Ordered by handle for a stable
 * document: a sitemap whose order changes every request looks like churn to a
 * crawler.
 */
export const SITEMAP_MAX_ENTRIES = 50_000;

export async function listIndexableFarmHandles(): Promise<
    Array<{ handle: string; projectedAt: Date }>
> {
    return runWithoutRls({ reason: 'public-projection-read' }, (db) =>
        db.publicFarmProfile.findMany({
            where: { indexable: true },
            select: { handle: true, projectedAt: true },
            orderBy: { handle: 'asc' },
            take: SITEMAP_MAX_ENTRIES,
        }),
    );
}

/** One directory hit. Projection fields only, plus the match score. */
export interface FarmSearchHit {
    readonly handle: string;
    readonly displayName: string;
    readonly tagline: string | null;
    readonly oblast: string | null;
    readonly crops: readonly string[];
    /** 0..1, how well the best-matching words fit. 0 when browsing with no query. */
    readonly score: number;
}

/** Bounded, because a public endpoint is not a data export. */
export const FARM_SEARCH_MAX_LIMIT = 50;
export const FARM_SEARCH_DEFAULT_LIMIT = 20;

/**
 * Search the public directory (P6.8, #1817).
 *
 * ## Why raw SQL
 *
 * `similarity()`, `word_similarity()` and their operators `%` and `<%` are
 * pg_trgm's and Prisma's query builder cannot express them. The operators (not
 * the functions) are what the GIN trigram indexes serve; the same
 * `gin_trgm_ops` indexes serve `ILIKE '%…%'` for three letters or more. The
 * `WHERE` names each column bare — a `COALESCE` around it would hide it from
 * its index — and a NULL `displayNameLatin` simply does not match.
 *
 * ## Three ways to match, because names are long (#3861)
 *
 * `similarity` compares the query with the WHOLE name, so «Победа» against
 * «Земеделска кооперация Победа» scored 0.24, under the 0.3 threshold, and a
 * farm that published its registered name could not be found by the name
 * everybody uses. `<%` compares it with the best-matching words instead, and
 * the substring finds part of a word. `%` stays for a short name spelled
 * differently. Ordered by the word score, then by the whole-name one, so
 * «Победа» itself comes before the cooperative that contains it.
 *
 * Every value is parameterised through `Prisma.sql`. The filters are plain
 * equality and array containment, so there is no dynamic SQL and no place for
 * a caller-supplied fragment to land.
 *
 * ## Both columns, and never a reversed query
 *
 * `displayName` is Cyrillic as the owner typed it; `displayNameLatin` is its
 * transliteration. A Cyrillic query matches the first, a Latin query the
 * second, and nothing is ever transliterated backwards — the mapping is not
 * injective (`a` ← а and ъ), so reversing would have more than one answer and
 * would miss farms silently.
 *
 * `GREATEST` of the scores, so a hit is ranked by its best match rather
 * than by whichever column is checked first.
 *
 * ## An empty query is BROWSE, not "match everything badly"
 *
 * With no `q` the trigram predicate is skipped entirely rather than compared
 * against `''` — `similarity(x, '')` is 0 for every row, so a threshold filter
 * would return nothing and an unfiltered one would rank randomly. Browsing is
 * ordered by handle, which is stable; searching is ordered by score.
 *
 * ## It reads only the projection
 *
 * Same bypass and the same bound as the single read: no PII columns exist on
 * this table and there is no `tenantId` to join through.
 */
export async function searchPublicFarms(opts: {
    readonly q?: string;
    readonly oblast?: string;
    readonly crop?: string;
    readonly limit?: number;
}): Promise<FarmSearchHit[]> {
    const q = (opts.q ?? '').trim();
    const oblast = (opts.oblast ?? '').trim() || null;
    const crop = (opts.crop ?? '').trim() || null;
    // `%`, `_` and a backslash in what somebody typed are characters, not wildcards.
    const containing = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const limit = Math.min(
        Math.max(1, opts.limit ?? FARM_SEARCH_DEFAULT_LIMIT),
        FARM_SEARCH_MAX_LIMIT,
    );

    return runWithoutRls({ reason: 'public-projection-read' }, async (db) => {
        const rows = await db.$queryRaw<
            Array<{
                handle: string;
                displayName: string;
                tagline: string | null;
                oblast: string | null;
                crops: string[];
                score: number;
            }>
        >(
            Prisma.sql`
                SELECT
                    "handle",
                    "displayName",
                    "tagline",
                    "oblast",
                    "crops",
                    CASE WHEN ${q} = '' THEN 0::real ELSE GREATEST(
                        similarity("displayName", ${q}),
                        similarity("displayNameLatin", ${q}),
                        word_similarity(${q}, "displayName"),
                        word_similarity(${q}, "displayNameLatin")
                    ) END AS "score"
                FROM "PublicFarmProfile"
                WHERE
                    (
                        ${q} = ''
                        OR "displayName" % ${q}
                        OR "displayNameLatin" % ${q}
                        OR ${q} <% "displayName"
                        OR ${q} <% "displayNameLatin"
                        OR "displayName" ILIKE ${containing}
                        OR "displayNameLatin" ILIKE ${containing}
                    )
                    -- CASE-INSENSITIVE, both of them -- #1909.
                    --
                    -- crops and oblast on FarmBrand are free text, trimmed and
                    -- stored exactly as the farmer typed them. So an exact
                    -- comparison meant a visitor picking «пшеница» did not see
                    -- the farm that typed «Пшеница» -- half the wheat farms
                    -- missing from a filter that looked like it worked.
                    --
                    -- lower() follows the database's ctype, measured as
                    -- en_US.utf8 in #1817, under which Cyrillic lower-casing is
                    -- correct. That was the one thing worth checking before
                    -- reaching for it.
                    --
                    -- NO BACKTICKS ANYWHERE IN THIS BLOCK, and that is not a
                    -- style choice: this is a Prisma.sql template literal, so a
                    -- backtick in a SQL comment ends the literal. The first
                    -- draft of this comment quoted identifiers the way the rest
                    -- of the file's prose does and produced six TS1005s in a
                    -- query that had been valid.
                    --
                    -- The index on oblast is not usable through lower(); a
                    -- functional index would be needed to use one again.
                    -- Deliberately not added -- PublicFarmProfile holds zero
                    -- rows in production today and is bounded by how many farms
                    -- publish a page, so a sequential scan is cheaper than a
                    -- migration nobody needs yet. Watch the row count, not the
                    -- query plan.
                    AND (${oblast}::text IS NULL OR lower("oblast") = lower(${oblast}))
                    AND (
                        ${crop}::text IS NULL
                        OR EXISTS (
                            SELECT 1 FROM unnest("crops") AS c
                             WHERE lower(c) = lower(${crop})
                        )
                    )
                ORDER BY
                    "score" DESC,
                    CASE WHEN ${q} = '' THEN 0::real ELSE GREATEST(
                        similarity("displayName", ${q}),
                        similarity("displayNameLatin", ${q})
                    ) END DESC,
                    "handle" ASC
                LIMIT ${limit}
            `,
        );

        return rows.map((r) => ({
            handle: r.handle,
            displayName: r.displayName,
            tagline: r.tagline,
            oblast: r.oblast,
            crops: r.crops,
            score: Number(r.score),
        }));
    });
}

/** The index whose violation means the name is taken. */
const HANDLE_INDEX = 'FarmBrand_handle_key';

/**
 * Was this error the global handle index refusing a duplicate?
 *
 * Specifically THAT index, not any unique violation. `FarmBrand` has two
 * unique constraints — `tenantId` and `handle` — and a test of mine once
 * asserted `/Unique constraint|23505/`, which a `tenantId` collision in a
 * shared fixture satisfied equally well, so it passed while proving nothing.
 * A `tenantId` violation here would mean two brand rows for one farm: a bug
 * to surface, not a name to offer alternatives for.
 *
 * ## `meta.target` is EMPTY under the driver adapter
 *
 * The obvious check is `err.meta.target`, and it silently never matches.
 * Measured against the real database on this stack (`PrismaPg`), a P2002
 * carries no `target` at all — the constraint name is nested:
 *
 *     meta.driverAdapterError.cause.constraint.index === 'FarmBrand_handle_key'
 *
 * My first version read `meta.target`, got `undefined`, and let the raw
 * P2002 escape as a 500 instead of the refusal with suggestions this whole
 * function exists to produce. The test caught it because it asserted on the
 * CODE rather than merely that a rejection happened.
 *
 * Both shapes are read, because `target` is what Prisma documents and is
 * populated without an adapter — a future driver change should not silently
 * turn the refusal back into a 500. The message is the last resort and is
 * matched on the index NAME, which is the one part of it that is not prose.
 */
function isHandleTaken(err: unknown): boolean {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
    if (err.code !== 'P2002') return false;

    const meta = (err.meta ?? {}) as {
        target?: unknown;
        driverAdapterError?: {
            cause?: { constraint?: { index?: string }; originalMessage?: string };
        };
    };

    const target = Array.isArray(meta.target) ? meta.target.join(',') : String(meta.target ?? '');
    const cause = meta.driverAdapterError?.cause;
    const named = [target, cause?.constraint?.index ?? '', cause?.originalMessage ?? ''].join(' ');

    // `target` is a COLUMN list when present (`['handle']`), the others name
    // the index, so both spellings are accepted — and `tenantId` matches
    // neither.
    return named.includes(HANDLE_INDEX) || target.split(',').includes('handle');
}

/** Human-readable fallbacks for the shape refusals — see `checkHandleShape`. */
const HANDLE_REFUSAL_MESSAGES: Record<string, string> = {
    FARM_HANDLE_UNUSABLE: 'That address contains no letters or digits we can use.',
    FARM_HANDLE_TOO_SHORT: 'That address is too short — use at least three characters.',
    FARM_HANDLE_TOO_LONG: 'That address is too long — use at most forty characters.',
    FARM_HANDLE_RESERVED: 'That address is reserved and cannot be used by a farm.',
};

/**
 * Candidate addresses that are probably free, derived from this farm.
 *
 * ADVISORY, and the word is load-bearing: two owners can ask in the same
 * second and both be told the same name is free. The unique index is what
 * actually prevents the collision, so this exists to make a refusal useful
 * rather than to prevent one.
 */
async function suggestFreeHandles(ctx: RequestContext, raw: string): Promise<string[]> {
    const brand = await runInTenantContext(ctx, (db) =>
        db.farmBrand.findFirst({
            where: { tenantId: ctx.tenantId },
            select: { oblast: true, displayName: true },
        }),
    );

    const candidates = suggestHandles(raw, {
        oblast: brand?.oblast ?? null,
        displayName: brand?.displayName ?? null,
    });
    if (candidates.length === 0) return [];

    // The only cross-tenant read on this path, and it answers "is each of
    // THESE free" rather than "what exists" — see the reason's docblock.
    const taken = await runWithoutRls({ reason: 'farm-handle-availability' }, (db) =>
        db.farmBrand.findMany({
            where: { handle: { in: candidates } },
            select: { handle: true },
        }),
    );
    const takenSet = new Set(taken.map((row) => row.handle).filter((h): h is string => h !== null));

    return candidates.filter((c) => !takenSet.has(c)).slice(0, MAX_HANDLE_SUGGESTIONS);
}

/**
 * Claim the public address for this farm — P6.6 (#1815).
 *
 * The owner ruling: a second farm wanting a taken name is REFUSED with
 * suggestions, not silently given `pobeda-2`. Three consequences shape this
 * function.
 *
 * ## Suggest-then-attempt, because a pre-check cannot be authoritative
 *
 * There is no availability check before the write. Two owners can submit the
 * same name in the same second, so any pre-check is stale the moment it
 * returns and a check-then-write would report success to both. The unique
 * index is the only thing that actually prevents the collision, so a `P2002`
 * on insert is a NORMAL outcome handled here rather than an error to log.
 *
 * ## The catch is OUTSIDE the transaction, deliberately
 *
 * `runInTenantContext` opens an interactive `$transaction` (it needs one for
 * `SET LOCAL ROLE`), and a thrown `P2002` poisons the whole PostgreSQL
 * transaction — a caught JS error does not un-poison an aborted PG
 * transaction, as `task-due.ts` records. So the attempt is awaited, the
 * transaction is allowed to die, and the suggestions come from a FRESH query
 * afterwards. Catching inside and continuing would look like it worked and
 * fail on the next statement.
 *
 * ## A rename re-projects, because the old address must stop answering
 *
 * If the farm is published, the projection is brought back into agreement
 * through `projectFarmBrand`, which already removes the stale row via
 * `projectedHandle`. Without it `/f/old-name` would keep serving after a
 * rename — a page the owner believes they have moved. The re-projection is a
 * SEPARATE transaction for the reason `setFarmBrandPublication` gives: the
 * two are not atomic together, and this ordering leaves a stale projection
 * that the next refresh corrects rather than a live row for a handle nobody
 * holds.
 */
export async function claimFarmBrandHandle(
    ctx: RequestContext,
    rawHandle: string,
): Promise<{ handle: string; normalised: boolean; reprojected: boolean }> {
    assertCanAdmin(ctx);

    const verdict = checkHandleShape(rawHandle);
    if (!verdict.ok) {
        throw codedBadRequest(
            verdict.code,
            HANDLE_REFUSAL_MESSAGES[verdict.code] ?? 'That address cannot be used.',
        );
    }
    const handle = verdict.handle;

    let published: boolean;
    let changed: boolean;
    try {
        const outcome = await runInTenantContext(ctx, async (db) => {
            const brand = await db.farmBrand.findFirst({
                where: { tenantId: ctx.tenantId },
                select: {
                    id: true,
                    handle: true,
                    published: true,
                    removedByModerationAt: true,
                },
            });
            if (!brand) {
                throw codedNotFound(
                    'FARM_BRAND_NOT_FOUND',
                    'This farm has no brand record yet.',
                );
            }
            // A page under a moderator's hold keeps its address. A rename
            // would free the handle the takedown was decided against, and
            // another farm could claim it while this one waits on an appeal.
            // Decisions act on the FarmBrand id, so a rename could not
            // redirect one anyway; this refusal stops the address changing
            // hands during the hold. Re-submitting the held address is still
            // an idempotent success below.
            if (brand.removedByModerationAt && brand.handle !== handle) {
                throw codedConflict(
                    'FARM_BRAND_REMOVED_BY_MODERATION',
                    'This page was taken down by a moderator, so its address cannot change until the decision is reversed.',
                );
            }
            if (brand.handle === handle) {
                // Idempotent: re-submitting the address you already hold is a
                // success, not a collision with yourself.
                return { published: brand.published, changed: false };
            }
            await db.farmBrand.update({
                where: { tenantId: ctx.tenantId },
                data: { handle },
            });
            // On the caller's transaction, so the audit row is atomic with the
            // write it describes (#1223) — and so a rolled-back claim leaves
            // no record of an address the farm does not hold.
            await logEvent(db, ctx, {
                action: 'FARM_BRAND_HANDLE_CLAIMED',
                entityType: 'FarmBrand',
                entityId: brand.id,
                details: 'Public address claimed',
                detailsJson: {
                    // `entity_lifecycle`, not `status_change` (#2109): a
                    // handle claim changes a VALUE, and nothing here is a
                    // status. `changedFields` + `before`/`after` is the
                    // declared way to say exactly what this said.
                    //
                    // The handle is public by definition — it is the URL — so
                    // recording it is not a disclosure. The PREVIOUS one is
                    // recorded too, because a rename is the thing somebody
                    // auditing a broken link needs to see.
                    category: 'entity_lifecycle',
                    entityName: 'FarmBrand',
                    operation: 'updated',
                    changedFields: ['handle'],
                    before: { handle: brand.handle },
                    after: { handle },
                },
            });
            return { published: brand.published, changed: true };
        });
        published = outcome.published;
        changed = outcome.changed;
    } catch (err) {
        if (isHandleTaken(err)) {
            const suggestions = await suggestFreeHandles(ctx, rawHandle);
            // `details`, not `params`. `ErrorParams` values are
            // `string | number` for message interpolation; a list of
            // alternatives is structured data a client renders as buttons.
            throw codedBadRequest(
                'FARM_HANDLE_TAKEN',
                'That address is already taken by another farm.',
                undefined,
                { suggestions },
            );
        }
        throw err;
    }

    if (!changed) return { handle, normalised: verdict.normalised, reprojected: false };

    if (published) {
        await projectFarmBrand(ctx);
        return { handle, normalised: verdict.normalised, reprojected: true };
    }
    return { handle, normalised: verdict.normalised, reprojected: false };
}

/**
 * Save the farm's public content — P6.6 (#1815).
 *
 * ## This is an UPSERT, and that is the point of it
 *
 * Nothing in the product could create a `FarmBrand` before this. Measured on
 * main before this change: `farmBrand.create`, `farmBrand.upsert` and
 * `farmBrand.createMany` appeared NOWHERE in `src/`, `scripts/` or
 * `prisma/`, and `prisma/seed.ts` never mentioned the model — every row in
 * existence had been written by a test fixture.
 *
 * So `/f/{handle}` could not serve any real farm, the sitemap was correctly
 * empty, and both brand routes refused `FARM_BRAND_NOT_FOUND` every time
 * they were called. Five phases shipped behind a precondition nothing
 * satisfied (#1867). The upsert is what makes all of it reachable.
 *
 * ## `undefined` leaves a field alone; `null` clears it
 *
 * An owner fills this in over several sittings, and an editor autosaves. If
 * absent and explicitly-cleared were the same, saving a tagline would wipe
 * the `about` the owner wrote yesterday and never opened today. So the write
 * is assembled from the keys actually present.
 *
 * ## Publication preconditions are NOT enforced here
 *
 * A draft may be incomplete. `displayName` is nullable in the schema even
 * though the projection's column is NOT NULL, because refusing a nameless
 * draft would stop an owner saving a tagline before they have decided what
 * to call the farm. `setFarmBrandPublication` is where the three
 * preconditions bite, which is the right place: they are conditions for
 * being PUBLIC, not for having a draft.
 */
export async function updateFarmBrand(
    ctx: RequestContext,
    input: UpdateFarmBrandInput,
): Promise<{ created: boolean; reprojected: boolean }> {
    assertCanAdmin(ctx);

    // Only the keys the caller sent. `crops` is absent-or-replaced rather
    // than nullable: an empty array IS the cleared state for a list, so a
    // separate null would be a second spelling of the same thing.
    //
    // Sanitised HERE (Epic C.5, P11.9), not at render: every field below is
    // projected onto `/f/{handle}`, the A6 card and share messages, and those
    // read the stored value. zod only trims and caps length.
    const data: Record<string, unknown> = {};
    if (input.displayName !== undefined) {
        // The name is shown to other farms, so invisible / bidi controls go
        // too (`stripInvisibleControls`). Blank once sanitised is refused —
        // `null` is how a draft clears its name, and the schema already
        // refuses an empty string.
        const displayName =
            input.displayName === null
                ? null
                : stripInvisibleControls(sanitizePlainText(input.displayName)).trim();
        if (displayName === '') {
            throw codedBadRequest('FARM_BRAND_DISPLAY_NAME_REQUIRED', 'A public name cannot be blank.');
        }
        data.displayName = displayName;
    }
    // Optional prose: what sanitises to nothing is stored as cleared.
    if (input.tagline !== undefined) {
        const tagline = input.tagline === null ? '' : sanitizePlainText(input.tagline);
        data.tagline = tagline || null;
    }
    if (input.about !== undefined) {
        const about = input.about === null ? '' : sanitizePlainText(input.about);
        data.about = about || null;
    }
    // Canonicalised, never rejected (#2068). The web editor picks from the 28
    // names and the iOS client sends one, but nothing structurally stops a
    // spelling drifting by case — which is precisely what forced #1909 to make
    // the browse filter case-insensitive. Repairing it HERE means the stored
    // value is the one the filter offers, instead of two readers agreeing to
    // be tolerant of each other.
    if (input.oblast !== undefined) {
        const oblast = input.oblast === null ? null : sanitizePlainText(input.oblast) || null;
        data.oblast = canonicaliseRegionName(oblast);
    }
    if (input.crops !== undefined) {
        data.crops = input.crops.map((crop) => sanitizePlainText(crop)).filter((crop) => crop !== '');
    }
    if (input.indexable !== undefined) data.indexable = input.indexable;
    // The eye toggles (P6.6, #1815). Same `!== undefined` treatment as every
    // field above: an omitted flag is untouched, so saving a tagline cannot
    // un-hide the «За стопанството» paragraph.
    for (const column of Object.values(HIDEABLE_FIELDS)) {
        const value = (input as Record<string, unknown>)[column];
        if (value !== undefined) data[column] = value;
    }

    // Media hashes — P6.3 (#1812). Not a `!== undefined` passthrough like the
    // fields above, because which hashes a tenant may publish is a database
    // question: see `assertPublishableMediaHashes`, and the cap below.
    // Photographs are not offered while no consent text names them (owner
    // ruling 2026-12-22, see `FIRST_CONSENT_VERSION_NAMING_PHOTOS`). REFUSED
    // rather than stored and withheld: a client that saved a gallery and got
    // a 200 would believe it was on the page. An empty list is accepted —
    // it clears photographs stored before the ruling, which is a removal.
    if (input.photoMediaHashes !== undefined
        && input.photoMediaHashes.length > 0
        && !photosAvailable()) {
        throw codedBadRequest(
            'FARM_BRAND_PHOTOS_UNAVAILABLE',
            'A public profile cannot show photographs yet.',
        );
    }
    if (input.photoMediaHashes !== undefined
        && input.photoMediaHashes.length > FARM_BRAND_MAX_PHOTOS) {
        throw codedBadRequest(
            'FARM_MEDIA_TOO_MANY',
            `A profile may show up to ${FARM_BRAND_MAX_PHOTOS} photographs.`,
            { maxPhotos: String(FARM_BRAND_MAX_PHOTOS) },
        );
    }

    const outcome = await runInTenantContext(ctx, async (db) => {
        // INSIDE the transaction, so the check and the write that depends on
        // it cannot be separated by another request deleting the file.
        //
        // The logo and the gallery are checked together: one query, and a
        // request that sets both is refused whole rather than half-applied.
        const claimedHashes = [
            ...(input.logoMediaHash ? [input.logoMediaHash] : []),
            ...(input.photoMediaHashes ?? []),
        ];
        await assertPublishableMediaHashes(db, ctx.tenantId, claimedHashes);

        if (input.logoMediaHash !== undefined) data.logoMediaHash = input.logoMediaHash;
        if (input.photoMediaHashes !== undefined) {
            data.photoMediaHashes = input.photoMediaHashes;
        }

        const before = await db.farmBrand.findFirst({
            where: { tenantId: ctx.tenantId },
            select: { id: true, published: true },
        });

        if (!before) {
            const row = await db.farmBrand.create({
                data: { tenantId: ctx.tenantId, ...data },
                select: { id: true },
            });
            await logEvent(db, ctx, {
                action: 'FARM_BRAND_CREATED',
                entityType: 'FarmBrand',
                entityId: row.id,
                details: 'Public profile draft created',
                // A creation, which `status_change` cannot describe — it has
                // no status and no destination (#2109).
                detailsJson: {
                    category: 'entity_lifecycle',
                    entityName: 'FarmBrand',
                    operation: 'created',
                },
            });
            // A new draft cannot be published, so there is nothing to
            // reproject — `published` defaults to false.
            return { created: true, published: false };
        }

        await db.farmBrand.update({ where: { id: before.id }, data });
        await logEvent(db, ctx, {
            action: 'FARM_BRAND_UPDATED',
            entityType: 'FarmBrand',
            entityId: before.id,
            details: 'Public profile content edited',
            detailsJson: {
                // `entity_lifecycle` with `changedFields`, which is precisely
                // what `fields` meant — the concept was already declared under
                // another name (#2109).
                //
                // WHICH fields changed, not their values. The content is
                // destined to be public, but an audit row naming every edit
                // of an unpublished draft would be a record of what the owner
                // tried and withdrew.
                category: 'entity_lifecycle',
                entityName: 'FarmBrand',
                operation: 'updated',
                changedFields: Object.keys(data).sort(),
            },
        });
        return { created: false, published: before.published };
    });

    // A published farm's page must agree with its brand, or an edit silently
    // changes nothing a visitor can see. Separate transaction, for the reason
    // `setFarmBrandPublication` gives.
    if (outcome.published) {
        await projectFarmBrand(ctx);
        return { created: outcome.created, reprojected: true };
    }
    return { created: outcome.created, reprojected: false };
}

/**
 * Record consent to publish identifiable information about this farm — P6.6.
 *
 * Its own operation rather than a field on the content save. Consent is a
 * legal artefact: it records that a person was shown a specific text and
 * agreed to it. A content `PUT` is autosaved, and an autosave that recorded
 * consent would be claiming somebody read something they never saw — the one
 * thing a consent record must not be able to say.
 *
 * `textVersion` is what makes it checkable. "They consented" is unfalsifiable
 * once the wording changes; "they consented to v2" can be held against the v2
 * text.
 *
 * Requires the draft to exist, because consent to publish a farm that has no
 * brand record is consent to nothing.
 */
export async function recordFarmBrandConsent(
    ctx: RequestContext,
    input: RecordFarmBrandConsentInput,
): Promise<{ consentedAt: Date; textVersion: string }> {
    assertCanAdmin(ctx);
    if (consentVersionIsFromTheFuture(input.textVersion)) {
        throw codedBadRequest(
            'FARM_BRAND_CONSENT_VERSION_UNKNOWN',
            'That consent text version does not exist yet.',
        );
    }

    const recorded = await runInTenantContext(ctx, async (db) => {
        const brand = await db.farmBrand.findFirst({
            where: { tenantId: ctx.tenantId },
            select: { id: true, published: true },
        });
        if (!brand) {
            throw codedNotFound(
                'FARM_BRAND_NOT_FOUND',
                'This farm has no public profile draft to consent to.',
            );
        }

        // Re-consenting MOVES the timestamp rather than being refused. The
        // text changes, and the record that matters is the most recent
        // agreement to the current wording — a first-consent-wins rule would
        // leave a farm published against a text nobody alive agreed to.
        const row = await db.farmBrand.update({
            where: { id: brand.id },
            data: { consentedAt: new Date(), consentTextVersion: input.textVersion },
            select: { consentedAt: true, consentTextVersion: true },
        });

        await logEvent(db, ctx, {
            action: 'FARM_BRAND_CONSENT_RECORDED',
            entityType: 'FarmBrand',
            entityId: brand.id,
            details: `Consent recorded for text ${input.textVersion}`,
            detailsJson: {
                // `custom` (#2109): recording a consent is neither a lifecycle
                // operation nor a transition between states, and `custom` is
                // `.passthrough()` so the version rides along unchanged. The
                // event name keeps the semantic that `category` used to carry
                // badly.
                category: 'custom',
                event: 'farm_brand_consent_recorded',
                entityName: 'FarmBrand',
                consentTextVersion: input.textVersion,
            },
        });

        return {
            published: brand.published,
            consentedAt: row.consentedAt as Date,
            textVersion: row.consentTextVersion as string,
        };
    });

    // The consent text decides WHAT crosses — since v3 it is what lets the
    // logo onto the page (OD53, and the logo-only ruling of 2026-12-22) — so a
    // published farm's page must follow a new agreement at once rather than
    // on its next edit. Separate transaction, for the reason
    // `setFarmBrandPublication` gives; `projectFarmBrand` itself withdraws
    // rather than projects under a moderator's hold.
    if (recorded.published) await projectFarmBrand(ctx);
    return { consentedAt: recorded.consentedAt, textVersion: recorded.textVersion };
}

/**
 * The farm's own public-profile draft, for the editor — #1884.
 *
 * The four write endpoints shipped without a read, so nothing could show an
 * owner what they already had: the editor would open blank over existing
 * content, and a farmer would have no way to see the handle they chose or
 * whether consent was on record. Measured before this change — all four
 * `farm-brand` routes exported `PUT` and nothing else.
 *
 * Returns the EDITOR's view, which is deliberately wider than the public
 * projection: it includes the fields a reader never sees — `published`,
 * `consentedAt`, `consentTextVersion`, `indexable` — because those are the
 * state the form has to render. The public read path is
 * `readPublicFarmProfile` and it stays narrow.
 *
 * `null` when there is no draft, not a 404: a farm that has never opened the
 * editor is in a normal state and the form should show itself empty rather
 * than an error. Only operations that need an existing draft refuse.
 */
export async function readFarmBrandDraft(ctx: RequestContext): Promise<{
    handle: string | null;
    displayName: string | null;
    tagline: string | null;
    about: string | null;
    oblast: string | null;
    crops: string[];
    published: boolean;
    publishedAt: Date | null;
    consentedAt: Date | null;
    consentTextVersion: string | null;
    indexable: boolean;
    hideTagline: boolean;
    hideAbout: boolean;
    hideOblast: boolean;
    hideCrops: boolean;
    /**
     * The same media URLs the PUBLIC page will show — P6.3 (#1812).
     *
     * URLs and not hashes, even though the editor holds the hashes to send
     * back on save, because the live preview renders the SHARED
     * `PublicFarmBody` and that component takes what the page takes. Handing
     * the preview hashes and letting it build URLs itself would put a second
     * copy of the template in the client — the thing `publicMediaUrl` exists
     * to prevent.
     *
     * So the editor sends hashes UP (`PATCH /farm-brand`) and receives URLs
     * DOWN. That asymmetry is deliberate: a hash is an identity to assign, a
     * URL is an address to fetch, and the two directions genuinely want
     * different things.
     */
    logoUrl: string | null;
    photoUrls: string[];
    /**
     * The media HASHES the draft holds, in order — what the editor sends back
     * on save to replace or remove the logo (2026-12-22). Photographs are not
     * offered yet; stored ones are reported so a client can clear them. A hash is an identity to assign, not a credential: the
     * public URL above already carries it, and the owner's preview route
     * serves only this farm's own uploads.
     */
    logoMediaHash: string | null;
    photoMediaHashes: string[];
    /**
     * The page is live and holds a logo that is NOT on it, because the
     * recorded consent predates the text that names the logo (v3). The editor
     * asks the owner to accept the current text; nothing else is withheld.
     */
    logoWithheld: boolean;
    /**
     * A moderator has taken the page down (owner ruling 2026-12-21). A
     * boolean, not the timestamp: the editor needs to say why «Публикувай»
     * is refused, and the Art 17 statement already told the owner when.
     */
    removedByModeration: boolean;
} | null> {
    // Same gate as every write on this model: the public face of a farm is an
    // owner concern, and a read that was looser than the write would let a
    // member see a draft they cannot edit.
    assertCanAdmin(ctx);

    const found = await runInTenantContext(ctx, async (db) => {
        const brand = await db.farmBrand.findFirst({
            where: { tenantId: ctx.tenantId },
            select: {
                handle: true,
                displayName: true,
                tagline: true,
                about: true,
                oblast: true,
                crops: true,
                published: true,
                publishedAt: true,
                consentedAt: true,
                consentTextVersion: true,
                indexable: true,
                // The media HASHES, mapped to URLs below — P6.3 (#1812). The
                // editor needs the addresses to preview and the hashes only to
                // echo back on save, which it already holds from the upload.
                logoMediaHash: true,
                photoMediaHashes: true,
                // The eye toggles, so the editor renders them in the state
                // they were left in. Private on the PUBLIC page (they reveal
                // that something is withheld) and necessarily visible to the
                // owner, who is the one who set them.
                hideTagline: true,
                hideAbout: true,
                hideOblast: true,
                hideCrops: true,
                removedByModerationAt: true,
                // `projectedHandle` and `tenantId` are deliberately NOT
                // selected. The first is this writer's bookkeeping and means
                // nothing to an editor; the second is the coupling the
                // handle ruling exists to avoid putting in front of anyone.
            },
        });
        // `logoUrl` names the hash the PUBLIC page serves, and the projection
        // publishes the logo's THUMBNAIL (falling back to the original for an
        // upload that has none). The original's URL would 404 on a live page,
        // because the public route answers only for a projected hash.
        const thumbFor = brand?.logoMediaHash
            ? await thumbnailsForOriginals(db, [brand.logoMediaHash], ctx.tenantId)
            : new Map<string, string>();
        return brand ? { brand, thumbFor } : null;
    });
    if (!found) return null;
    const { brand: row, thumbFor } = found;

    // The URLs are mapped for the preview, which renders the SHARED
    // `PublicFarmBody` and so receives what the page receives. The hashes
    // cross as well since the editor gained its logo field (2026-12-22): a
    // save sends the logo hash back, and the editor has to know the hash of a
    // logo uploaded in an earlier session to replace or remove it.
    //
    // Stored photograph hashes are reported (they are the owner's data, and
    // `photoMediaHashes: []` is how a client clears them) but get no URL while
    // photographs are unavailable: the public route would not serve them, so
    // a URL there would be a broken image in the preview.
    const { logoMediaHash, photoMediaHashes, removedByModerationAt, ...rest } = row;
    return {
        ...rest,
        logoMediaHash,
        photoMediaHashes,
        logoWithheld:
            row.published
            && removedByModerationAt === null
            && logoMediaHash !== null
            && !consentCoversLogo(row.consentTextVersion),
        removedByModeration: removedByModerationAt !== null,
        logoUrl: logoMediaHash ? publicMediaUrl(thumbFor.get(logoMediaHash) ?? logoMediaHash) : null,
        photoUrls: photosAvailable() ? photoMediaHashes.map(publicMediaUrl) : [],
    };
}

/**
 * Everything the A6 share card needs, with the preconditions that make it
 * safe to PRINT — P6.7 (#1816).
 *
 * ## Why this refuses where the editor merely warns
 *
 * The card carries `https://app.agrent.bg/f/{handle}` onto paper, and paper
 * outlives state. #1816 raises the hazard in its own text for handle reuse;
 * the same reasoning applies one step earlier. A card printed from an
 * unpublished draft points at a 404 for as long as the sheet exists, and
 * there is no equivalent of withdrawing it.
 *
 * So all three preconditions are fail-closed, matching
 * {@link projectFarmBrand}'s publication gate rather than the editor's
 * save-anything-anytime contract. Two of the codes are deliberately the SAME
 * ones publishing raises — a client that already translates
 * `FARM_BRAND_HANDLE_REQUIRED` needs no new string for the same cause.
 *
 * `FARM_BRAND_NOT_PUBLISHED` is the one new code, because this is the first
 * operation in the product that requires an ALREADY-published farm; every
 * other write is what gets it there.
 */
export async function buildFarmShareCard(ctx: RequestContext): Promise<{
    handle: string;
    displayName: string;
    tagline: string | null;
    url: string;
    generatedAt: string;
}> {
    // Same gate as every other read and write on this model: a farm's public
    // face is an owner concern.
    assertCanAdmin(ctx);

    const brand = await runInTenantContext(ctx, (db) =>
        db.farmBrand.findFirst({
            where: { tenantId: ctx.tenantId },
            select: {
                handle: true,
                displayName: true,
                tagline: true,
                published: true,
                removedByModerationAt: true,
            },
        }),
    );

    if (!brand) {
        throw codedNotFound('FARM_BRAND_NOT_FOUND', 'This farm has no public profile yet.');
    }
    if (!brand.handle) {
        throw codedBadRequest(
            'FARM_BRAND_HANDLE_REQUIRED',
            'Choose a public address for the farm before printing a card.',
        );
    }
    if (!brand.displayName) {
        throw codedBadRequest(
            'FARM_BRAND_DISPLAY_NAME_REQUIRED',
            'A public name is required before printing a card.',
        );
    }
    // A taken-down page is not live, whatever the owner's switch says — and a
    // printed QR to it would outlive any restore decision.
    if (!brand.published || brand.removedByModerationAt) {
        throw codedBadRequest(
            'FARM_BRAND_NOT_PUBLISHED',
            'Publish the farm profile first — a printed address that is not published leads nowhere.',
        );
    }

    return {
        handle: brand.handle,
        displayName: brand.displayName,
        tagline: brand.tagline,
        // `publicProfileUrl`, never a local template. It is described as "the
        // ONE definition every share surface uses" for exactly this case: the
        // printed card and the Viber forward must resolve to the same place,
        // and the printed one is the copy nobody can correct.
        //
        // `baseUrl` is passed in rather than read inside that module, which is
        // what makes it importable from a `'use client'` component: reading it
        // there reached `getAppBaseUrl` -> `logger` -> `node:async_hooks` and
        // failed the BUILD. Here we are server-side, so resolving it is free.
        url: publicProfileUrl(brand.handle, getAppBaseUrl()),
        generatedAt: new Date().toISOString(),
    };
}
