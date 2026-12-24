/**
 * Epic D — Org invitation lifecycle.
 *
 * Mirrors `tenant-invites.ts` at the org layer. Every new
 * OrgMembership row that comes from invitation flow is:
 *   - email-bound (the redeemer's session email must match)
 *   - time-limited (7-day TTL by default)
 *   - atomically consumed (one redemption per token)
 *   - audit-chained (OrgAuditLog rows for create / redeem / revoke)
 *
 * Canonical lifecycle:
 *   1. ORG_ADMIN calls `createOrgInviteToken` → OrgInvite row + url.
 *   2. The url (/invite/org/<token>) is shared out-of-band with the invitee.
 *   3. Invitee loads the page → `previewOrgInviteByToken` (no side effects).
 *   4. Invitee signs in → `redeemOrgInvite` is called from the auth
 *      callback → OrgMembership created. If role=ORG_ADMIN, the
 *      provisioning fan-out fires.
 *   5. Admin may call `revokeOrgInvite` at any time before step 4.
 *
 * Org-layer note: this module operates on `OrgContext` (not
 * `RequestContext`) and against the global `prisma` client because
 * org-scoped tables (Organization, OrgMembership, OrgInvite) live
 * OUTSIDE the per-tenant RLS perimeter (org_isolation policy is
 * keyed on app.user_id, not app.tenant_id).
 *
 * @module usecases/org-invites
 */
import type { OrgInvite, OrgRole } from '@prisma/client';
import { OrgAuditAction } from '@prisma/client';
import type { OrgContext } from '@/app-layer/types';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { invitedDomainOf } from '@/lib/invites/invited-domain';
import { inviteDeliveryToken } from '@/lib/invites/delivery-token';
import { inviteTokenKeys, mintInviteToken } from '@/lib/invites/invite-token';
import { hashForLookup, hashForLookupCandidates } from '@/lib/security/encryption';
import { lockUserRowForWrite, refuseErasedAccount } from '@/lib/db/user-row-lock';
import { appendOrgAuditEntry } from '@/lib/audit/org-audit-writer';
import { emitOrgMembershipAudit } from './org-members';
import { provisionOrgAdminToTenants, type ProvisionResult } from './org-provisioning';
import { badRequest, codedForbidden, codedGone, codedNotFound, forbidden, gone, internal, notFound } from '@/lib/errors/types';

// ─── Constants ──────────────────────────────────────────────────────

/**
 * Invite token time-to-live. 7 days — short enough to limit exposure
 * from a leaked link, long enough for a recipient who checks email
 * weekly. Mirrors TenantInvite TTL.
 */
const ORG_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ─── Types ──────────────────────────────────────────────────────────

export interface CreateOrgInviteResult {
    invite: Omit<OrgInvite, 'token'>;
    url: string;
}

export interface OrgInvitePreview {
    organizationName: string;
    organizationSlug: string;
    role: OrgRole;
    expiresAt: Date;
    /** True iff the signed-in user's email matches the invite email. */
    matchesSession: boolean;
    /**
     * The DOMAIN of the invited address — `'icloud.com'` — and never the
     * address itself (owner ruling 2026-12-11, #3490). The reasoning, and why
     * it is one shared derivation rather than one per invite kind, is in
     * `invitedDomainOf`.
     */
    invitedDomain: string | null;
}

export interface RedeemOrgInviteResult {
    organizationId: string;
    organizationSlug: string;
    role: OrgRole;
    /** Provisioning fan-out result, populated only when role === ORG_ADMIN. */
    provision?: ProvisionResult;
}

// ─── createOrgInviteToken ───────────────────────────────────────────

/**
 * Mint a new OrgInvite row and return the invite + a relative URL.
 *
 * Security invariants:
 *   - Caller must hold canManageMembers (gated at the route layer).
 *   - Rejects if email already has an org membership.
 *   - Upserts on (organizationId, email) refreshing token + expiry +
 *     clearing acceptedAt/revokedAt — so re-inviting after expiry or
 *     revocation works without manual cleanup.
 *
 * @returns invite row + relative URL (caller prepends origin for email).
 */
export async function createOrgInviteToken(
    ctx: OrgContext,
    input: { email: string; role: OrgRole },
): Promise<CreateOrgInviteResult> {
    const normalizedEmail = input.email.toLowerCase().trim();
    if (!normalizedEmail) throw badRequest('email is required');
    if (input.role !== 'ORG_ADMIN' && input.role !== 'ORG_READER') {
        throw badRequest(
            `Invalid role '${String(input.role)}' — must be ORG_ADMIN or ORG_READER`,
        );
    }

    // Only the digest is stored; the token itself exists in the returned `url`.
    const { token, stored } = mintInviteToken();
    const expiresAt = new Date(Date.now() + ORG_INVITE_TTL_MS);

    // Guard: reject if the user already has an OrgMembership.
    const existingUser = await prisma.user.findFirst({
        where: { emailHash: { in: hashForLookupCandidates(normalizedEmail) } },
        select: { id: true },
    });
    if (existingUser) {
        const existing = await prisma.orgMembership.findUnique({
            where: {
                organizationId_userId: {
                    organizationId: ctx.organizationId,
                    userId: existingUser.id,
                },
            },
            select: { role: true },
        });
        if (existing) {
            throw badRequest(
                `User is already a member of this organization (role=${existing.role})`,
            );
        }
    }

    const invite = await prisma.orgInvite.upsert({
        where: {
            organizationId_email: {
                organizationId: ctx.organizationId,
                email: normalizedEmail,
            },
        },
        create: {
            organizationId: ctx.organizationId,
            email: normalizedEmail,
            role: input.role,
            token: stored,
            invitedById: ctx.userId,
            expiresAt,
        },
        update: {
            role: input.role,
            token: stored,
            invitedById: ctx.userId,
            expiresAt,
            acceptedAt: null,
            revokedAt: null,
            // A refusal belongs to the token it burnt. Left behind, a fresh
            // invite to the same address would be listed as already refused.
            refusedAt: null,
            refusedReason: null,
        },
    });

    // Best-effort audit. Mirrors emitOrgAudit in org-members.ts —
    // privilege change is durable in the DB, audit failure shouldn't
    // fail the user-facing operation.
    try {
        await appendOrgAuditEntry({
            organizationId: ctx.organizationId,
            actorUserId: ctx.userId,
            actorType: 'USER',
            action: OrgAuditAction.ORG_INVITE_CREATED,
            // NULL even when the address belongs to an account: the ledger is
            // read by the organization, which must not learn from an invite
            // whether an address is registered here. The redemption row names
            // the person, once they have chosen to join.
            targetUserId: null,
            detailsJson: {
                inviteId: invite.id,
                invitedDomain: invitedDomainOf(normalizedEmail),
                role: input.role,
                expiresAt: expiresAt.toISOString(),
            },
            requestId: ctx.requestId,
        });
    } catch (err) {
        logger.warn('org-invites.audit_emit_failed', {
            component: 'org-invites',
            organizationId: ctx.organizationId,
            inviteId: invite.id,
            action: 'ORG_INVITE_CREATED',
            error: err instanceof Error ? err.message : String(err),
        });
    }

    // Without the stored digest: a caller has no use for it, and beside a `url`
    // it would read as the token.
    const { token: _stored, ...rest } = invite;
    return { invite: rest, url: `/invite/org/${token}` };
}

// ─── revokeOrgInvite ────────────────────────────────────────────────

/**
 * Revoke a pending invite by setting `revokedAt`. The row stays in
 * the DB so admins (and the audit ledger) can see the revocation
 * history. 404 if already accepted/revoked.
 */
export async function revokeOrgInvite(
    ctx: OrgContext,
    input: { inviteId: string },
): Promise<void> {
    const invite = await prisma.orgInvite.findFirst({
        where: {
            id: input.inviteId,
            organizationId: ctx.organizationId,
            acceptedAt: null,
            revokedAt: null,
        },
    });
    if (!invite) {
        // The CODED twin, now that #3348 minted one —
        // `a-bare-notfound-has-no-coded-twin` requires it, and rightly:
        // minting a code creates the obligation to use it wherever the same
        // meaning was thrown bare, or the code means less than it says.
        //
        // This is the ADMIN revoke path rather than the redeem path, and the
        // code fits both: the invite was not found. The admin surface answers
        // JSON, so the server-translated `message` reaches a reader directly
        // here, which is what the entry in both catalogues is for.
        throw codedNotFound('INVITE_NOT_FOUND', 'Invite not found or already accepted/revoked.');
    }

    await prisma.orgInvite.update({
        where: { id: input.inviteId },
        data: { revokedAt: new Date() },
    });

    try {
        await appendOrgAuditEntry({
            organizationId: ctx.organizationId,
            actorUserId: ctx.userId,
            actorType: 'USER',
            action: OrgAuditAction.ORG_INVITE_REVOKED,
            targetUserId: null,
            detailsJson: {
                inviteId: invite.id,
                invitedDomain: invitedDomainOf(invite.email),
                role: invite.role,
            },
            requestId: ctx.requestId,
        });
    } catch (err) {
        logger.warn('org-invites.audit_emit_failed', {
            component: 'org-invites',
            organizationId: ctx.organizationId,
            inviteId: invite.id,
            action: 'ORG_INVITE_REVOKED',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

// ─── listPendingOrgInvites ──────────────────────────────────────────

/**
 * Invites the org members page must show: the PENDING ones, plus the ones a
 * mismatched redemption BURNT (#3490).
 *
 * ## An explicit SELECT, not an `include` — and this one shipped a credential
 *
 * This is #1450's finding in the org twin, which that PR fixed for
 * `TenantInvite` and did not reach here. A bare `include` returns every
 * scalar, and one of this model's scalars is `token` — the bearer credential
 * `/invite/org/[token]` accepts, live until `expiresAt`.
 *
 * It was WORSE than the tenant case in the way that matters. There are two
 * consumers: `/api/org/[orgSlug]/invites` maps rows into a six-field DTO, so
 * the token never left there — but `members/page.tsx` does
 * `JSON.parse(JSON.stringify(invites))` and hands the whole row to
 * `<MembersTable>`, a client component. So every pending invite's live token
 * was serialised into the RSC payload of a page: in the browser's memory, in
 * any HAR, in any screenshot of the page source.
 *
 * And `PendingInviteRow` in that client component declares six fields and no
 * `token`, which is what made it invisible — the type looks like it prevents
 * this. It does not: the `JSON.parse` boundary is `any`, so the declaration
 * describes what the component READS and says nothing about what crosses the
 * wire.
 *
 * Not an escalation — `canManageMembers` is ORG_ADMIN, and such a caller can
 * mint an invite at any role and read its `url`. The cost is blast radius: N
 * live credentials instead of zero.
 *
 * ## Why a refused invite is in this list
 *
 * `redeemOrgInvite` claims `acceptedAt` before it checks the signed-in
 * address, so a mismatch leaves the invite BURNT and reading as accepted —
 * and the old `acceptedAt: null` filter then dropped the row, so the inviter
 * saw no pending invite and no new member and nothing said why. Expiry is
 * deliberately NOT widened the same way: an expired invite merely ran out of
 * time, while a refusal means a real person followed a real link and was
 * turned away. The tenant twin carries the same reasoning.
 */
export async function listPendingOrgInvites(ctx: OrgContext) {
    const rows = await prisma.orgInvite.findMany({
        where: {
            organizationId: ctx.organizationId,
            revokedAt: null,
            OR: [
                { acceptedAt: null, expiresAt: { gt: new Date() } },
                { refusedAt: { not: null } },
            ],
        },
        select: {
            id: true,
            organizationId: true,
            email: true,
            role: true,
            expiresAt: true,
            createdAt: true,
            updatedAt: true,
            refusedAt: true,
            refusedReason: true,
            deliveryFailureKind: true,
            deliveryFailedAt: true,
            invitedBy: { select: { id: true, name: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
    });

    // `status` is DERIVED server-side, like the tenant twin's: two consumers
    // read this list and an inference duplicated in both is how they come to
    // disagree about what a row means.
    //
    // `deliveryFailureKind` is MAPPED rather than passed through, through the
    // same `inviteDeliveryToken` the farm list uses (#1769, shared by #3490).
    // The column holds the PROVIDER's event type, and the raw kind staying
    // server-side is what keeps a provider change from being a client change —
    // the org members table used to derive the token itself, in the browser,
    // which was a second answer to "what does an unrecognised event mean".
    return rows.map(({ refusedAt, deliveryFailureKind, deliveryFailedAt, ...rest }) => ({
        ...rest,
        status: refusedAt ? ('REFUSED' as const) : ('PENDING' as const),
        refusedAt,
        inviteDelivery: inviteDeliveryToken(deliveryFailureKind),
        inviteDeliveryAt: deliveryFailedAt,
    }));
}

// ─── previewOrgInviteByToken ────────────────────────────────────────

/**
 * Side-effect-free preview of an invite by raw token. Returns null
 * for any non-redeemable state (expired / revoked / accepted /
 * not-found) so the caller surfaces a single 410 Gone shape and
 * never leaks which specific failure mode occurred.
 *
 * @param token         The raw base64url invite token from the URL.
 * @param sessionEmail  Email of the currently signed-in user, or null.
 */
export async function previewOrgInviteByToken(
    token: string,
    sessionEmail: string | null,
): Promise<OrgInvitePreview | null> {
    const invite = await prisma.orgInvite.findFirst({
        where: { token: { in: inviteTokenKeys(token) } },
        include: {
            organization: { select: { name: true, slug: true } },
        },
    });

    if (!invite) return null;
    if (invite.revokedAt) return null;
    if (invite.acceptedAt) return null;
    if (invite.expiresAt < new Date()) return null;

    const matchesSession =
        sessionEmail !== null &&
        invite.email.toLowerCase().trim() === sessionEmail.toLowerCase().trim();

    return {
        organizationName: invite.organization.name,
        organizationSlug: invite.organization.slug,
        role: invite.role,
        expiresAt: invite.expiresAt,
        matchesSession,
        invitedDomain: invitedDomainOf(invite.email),
    };
}

// ─── redeemOrgInvite ────────────────────────────────────────────────

/**
 * Atomically consume an invite and create (or upgrade) the org
 * membership. Mirrors `redeemInvite` in tenant-invites.ts:
 *
 *   - Step 1 commits a standalone `updateMany` test-and-set so the
 *     burn (acceptedAt = now) is durable EVEN IF Step 3 throws
 *     (email-mismatch). A leaked token cannot be recycled.
 *   - Step 3 enforces email-binding (case-insensitive). Mismatch →
 *     403 + token already burnt.
 *   - Step 4 upserts the OrgMembership inside a `$transaction` so
 *     that the membership creation + slug fetch are consistent. It
 *     holds the person's `User` row and refuses an erased account.
 *   - Step 5 (post-commit) fires the provisioning fan-out for
 *     ORG_ADMIN in a second `$transaction` with the same lock and
 *     check. The membership is durable; provisioning is a downstream
 *     effect.
 *   - Step 6 (post-commit) emits the ORG_INVITE_REDEEMED + ORG_MEMBER_ADDED
 *     + (if ORG_ADMIN) ORG_ADMIN_PROVISIONED_TO_TENANTS audit rows.
 *     `appendOrgAuditEntry` opens its own advisory-locked transaction
 *     and MUST run outside the parent.
 *
 * @param input.token      Raw token from the URL.
 * @param input.userId     The signed-in user's ID.
 * @param input.userEmail  The signed-in user's email.
 * @param input.requestId  Request correlation id (for audit rows).
 */
export async function redeemOrgInvite(input: {
    token: string;
    userId: string;
    userEmail: string;
    requestId?: string;
}): Promise<RedeemOrgInviteResult> {
    // Step 1 — atomic claim, standalone commit.
    const claim = await prisma.orgInvite.updateMany({
        where: {
            token: { in: inviteTokenKeys(input.token) },
            acceptedAt: null,
            revokedAt: null,
            expiresAt: { gt: new Date() },
        },
        data: { acceptedAt: new Date() },
    });

    if (claim.count !== 1) {
        // Look up why, for a message the holder of a legitimate-but-dead link
        // can act on.
        //
        // THE STATUS IS UNIFORM AND THE MESSAGE IS NOT — stated precisely,
        // because the comment this replaces claimed more than the code did
        // (#2016). It said "callers don't get to distinguish" while an unknown
        // token answered 404 and the three terminal states answered 410, so a
        // caller learned from the STATUS ALONE whether a token had ever
        // existed. That is a safety argument that was never true, which is
        // worse than none: the next reader trusts it instead of re-deriving it.
        //
        // What is fixed: an unknown token now answers 410 like the rest, so
        // the status carries no existence signal.
        //
        // What is NOT fixed, deliberately: the three messages still differ,
        // and so does the generic one below, so a caller who reads the body
        // can still tell "never existed" from "revoked". That is accepted —
        // the token is high-entropy, so guessing one is the hard part, and
        // telling someone their invite expired rather than "this link does not
        // work" is worth more than closing a channel that requires already
        // holding a valid token to use.
        const inv = await prisma.orgInvite.findFirst({
            where: { token: { in: inviteTokenKeys(input.token) } },
            select: { acceptedAt: true, revokedAt: true, expiresAt: true },
        });
        /*
         * CODED, since #3348. The accept-redirect route puts the refusal into
         * a query parameter the invite page displays, and it put `err.message`
         * there — English developer prose, rendered to a farmer whose profile
         * says Bulgarian in four cases out of five. A closed code set lets the
         * page hold the copy in both catalogues, and bounds by construction
         * what can reach a URL, browser history and an access log.
         *
         * These do NOT widen disclosure. The block above already explains why
         * the redeem path distinguishes these states where `preview` collapses
         * them into one 410: reaching here needs a valid session AND the
         * token, so telling that caller their invite expired rather than "this
         * link does not work" discloses nothing they could not already infer.
         */
        if (!inv) throw codedGone('INVITE_NOT_FOUND', 'This invite link is no longer valid.');
        if (inv.revokedAt) throw codedGone('INVITE_REVOKED', 'Invite has been revoked');
        if (inv.expiresAt < new Date()) throw codedGone('INVITE_EXPIRED', 'Invite has expired');
        if (inv.acceptedAt) throw codedGone('INVITE_ALREADY_ACCEPTED', 'Invite has already been redeemed');
        throw internal('Invite redemption race condition');
    }

    // Step 2 — re-fetch for the fields we need downstream.
    const invite = await prisma.orgInvite.findFirst({
        where: { token: { in: inviteTokenKeys(input.token) } },
        select: {
            id: true,
            organizationId: true,
            email: true,
            role: true,
            invitedById: true,
        },
    });
    if (!invite) throw internal('Invariant: invite disappeared mid-redemption');

    // Step 3 — email binding. Token already burnt; mismatch ⇒ 403.
    if (
        invite.email.toLowerCase().trim() !==
        input.userEmail.toLowerCase().trim()
    ) {
        // ── Record the refusal BEFORE throwing (#3490) ────────────────
        //
        // The twin of #3464, and the same two writes. Without them the burnt
        // invite simply LEFT the members page — `listPendingOrgInvites`
        // filtered `acceptedAt: null` — so the inviter saw no pending invite
        // and no new member.
        //
        // Best-effort, deliberately: the refusal is the security outcome and
        // must not become conditional on a bookkeeping write. A failed update
        // logs and the 403 still happens, which is the safe direction.
        try {
            await prisma.orgInvite.update({
                where: { id: invite.id },
                data: { refusedAt: new Date(), refusedReason: 'EMAIL_MISMATCH' },
            });
        } catch (err) {
            logger.warn('org-invites.refusal_not_recorded', {
                component: 'org-invites',
                inviteId: invite.id,
                organizationId: invite.organizationId,
                reason: 'EMAIL_MISMATCH',
                error: err instanceof Error ? err.message : String(err),
            });
        }

        // And the ORG ledger, which had nothing of it. `safeOrgAudit` is this
        // file's own best-effort wrapper, so the same argument covers it.
        //
        // NO EMAIL ADDRESSES in `detailsJson`: `expectedDomain` carries the
        // part an admin needs to diagnose the common case — an invite to one
        // provider opened with an account at another, or with Apple's «Hide
        // My Email» — without naming either mailbox. The tenant twin draws
        // the same line.
        await safeOrgAudit({
            organizationId: invite.organizationId,
            actorUserId: input.userId,
            action: 'ORG_INVITE_REFUSED',
            targetUserId: input.userId,
            detailsJson: {
                reason: 'EMAIL_MISMATCH',
                expectedDomain: invitedDomainOf(invite.email),
            },
        });

        // Coded for the same reason as the 410s above (#3348). The token is
        // already burnt at this point, which the comment above records — so
        // this refusal is terminal and the page must be able to say so in the
        // reader's own language.
        throw codedForbidden(
            'INVITE_EMAIL_MISMATCH',
            'Invite email does not match signed-in user. '
                + 'Ask your admin to send a new invite to your email address.',
        );
    }

    // Step 4 — membership upsert + slug fetch in one transaction.
    const txResult = await prisma.$transaction(async (tx) => {
        // `User` before memberships, the erasure's order, and refused if an
        // erasure is what we waited for (#3839) — the same two lines as the
        // farm twin, `finalizeInviteRedemption`.
        refuseErasedAccount(await lockUserRowForWrite(tx, input.userId), input.userId);
        const membership = await tx.orgMembership.upsert({
            where: {
                organizationId_userId: {
                    organizationId: invite.organizationId,
                    userId: input.userId,
                },
            },
            create: {
                organizationId: invite.organizationId,
                userId: input.userId,
                role: invite.role,
            },
            update: {
                // Re-redemption (e.g. re-invite after manual removal)
                // upgrades the role to whatever the invite specifies.
                role: invite.role,
            },
        });

        const org = await tx.organization.findUnique({
            where: { id: invite.organizationId },
            select: { slug: true },
        });
        if (!org) throw internal('Invariant: organization disappeared mid-redemption');

        return {
            membershipId: membership.id,
            organizationId: invite.organizationId,
            userId: input.userId,
            role: invite.role,
            slug: org.slug,
            inviteId: invite.id,
        };
    });

    // Step 5 — provisioning fan-out for ORG_ADMIN. AFTER the commit above:
    // `createTenantUnderOrg` commits its farm and then looks for admins, so
    // reading the farms before this membership is visible could miss a farm
    // that missed this admin. An erasure can come in between, so the person is
    // locked and checked again.
    let provision: ProvisionResult | undefined;
    if (txResult.role === 'ORG_ADMIN') {
        provision = await prisma.$transaction(async (tx) => {
            refuseErasedAccount(await lockUserRowForWrite(tx, input.userId), input.userId);
            return provisionOrgAdminToTenants(txResult.organizationId, input.userId, tx);
        });
        // Each farm's own trail records who gained access to it — the
        // organization's ledger below is not visible from inside a farm.
        await emitOrgMembershipAudit(
            {
                organizationId: txResult.organizationId,
                orgSlug: txResult.slug,
                userId: input.userId,
                requestId: input.requestId,
            },
            {
                action: 'ORG_AUDITOR_PROVISIONED',
                sourceAction: 'org_invite_redeemed',
                targetUserId: input.userId,
                tenantIds: provision.tenantIds,
                newOrgRole: 'ORG_ADMIN',
            },
        );
    }

    // Step 6 — audit. Three rows:
    //   1. ORG_INVITE_REDEEMED (the invite consumption itself)
    //   2. ORG_MEMBER_ADDED    (the new membership)
    //   3. ORG_ADMIN_PROVISIONED_TO_TENANTS (if fan-out fired)
    // Each is best-effort; a failure is logged but doesn't undo the
    // membership.
    await safeOrgAudit({
        organizationId: txResult.organizationId,
        actorUserId: input.userId,
        action: OrgAuditAction.ORG_INVITE_REDEEMED,
        targetUserId: input.userId,
        detailsJson: {
            inviteId: txResult.inviteId,
            role: txResult.role,
            membershipId: txResult.membershipId,
        },
        requestId: input.requestId,
    });
    await safeOrgAudit({
        organizationId: txResult.organizationId,
        actorUserId: input.userId,
        action: OrgAuditAction.ORG_MEMBER_ADDED,
        targetUserId: input.userId,
        detailsJson: {
            role: txResult.role,
            via: 'invite_redemption',
            inviteId: txResult.inviteId,
            provisionedTenantCount: provision?.created ?? 0,
        },
        requestId: input.requestId,
    });
    if (provision && provision.created > 0) {
        await safeOrgAudit({
            organizationId: txResult.organizationId,
            actorUserId: input.userId,
            action: OrgAuditAction.ORG_ADMIN_PROVISIONED_TO_TENANTS,
            targetUserId: input.userId,
            detailsJson: {
                trigger: 'invite_redemption',
                tenantCount: provision.created,
                tenantIds: provision.tenantIds,
                role: 'AUDITOR',
            },
            requestId: input.requestId,
        });
    }

    return {
        organizationId: txResult.organizationId,
        organizationSlug: txResult.slug,
        role: txResult.role,
        provision,
    };
}

// ─── safeOrgAudit (internal) ────────────────────────────────────────

async function safeOrgAudit(args: {
    organizationId: string;
    actorUserId: string | null;
    action: OrgAuditAction;
    targetUserId: string | null;
    detailsJson: Record<string, unknown>;
    requestId?: string;
}): Promise<void> {
    try {
        await appendOrgAuditEntry({
            organizationId: args.organizationId,
            actorUserId: args.actorUserId,
            actorType: 'USER',
            action: args.action,
            targetUserId: args.targetUserId,
            detailsJson: args.detailsJson,
            requestId: args.requestId ?? null,
        });
    } catch (err) {
        logger.warn('org-invites.audit_emit_failed', {
            component: 'org-invites',
            organizationId: args.organizationId,
            action: args.action,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
