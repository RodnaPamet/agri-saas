/**
 * Tenant Invite Usecases — Token-Redemption Path to Membership
 *
 * Epic 1, PR 3. Every new TenantMembership row now comes through
 * redeemInvite — email-bound, time-limited, atomically consumed, and
 * audit-chained. The old "existing user → direct ACTIVE membership"
 * shortcut in tenant-admin.ts is gone.
 *
 * Canonical invite lifecycle:
 *   1. ADMIN calls createInviteToken → TenantInvite row + url.
 *   2. System emails the url to the invitee.
 *   3. Invitee loads /invite/[token] → previewInviteByToken (no side effect).
 *   4. Invitee signs in → redeemInvite is called → membership created.
 *   5. Admin may call revokeInvite at any time before step 4.
 *
 * @module usecases/tenant-invites
 */
import { randomBytes } from 'crypto';
import type { Role, TenantInvite } from '@prisma/client';
import { RequestContext } from '../types';
import {
    assertCanManageMembers,
    assertCanViewAdminSettings,
} from '../policies/admin.policies';
import { logEvent } from '../events/audit';
import { logger } from '@/lib/observability';
import { appendAuditEntry } from '@/lib/audit';
import { runInTenantContext } from '@/lib/db-context';
import { assertWithinLimit } from '@/lib/billing/entitlements';
import { badRequest, codedForbidden, codedGone, codedNotFound, forbidden, gone, internal, notFound } from '@/lib/errors/types';
import { prisma } from '@/lib/prisma';
import { hashForLookup, hashForLookupCandidates } from '@/lib/security/encryption';

// ─── Constants ──────────────────────────────────────────────────────

/**
 * Invite token time-to-live.
 *
 * TODO(future): make configurable via TenantSecuritySettings.inviteMaxAgeDays
 * once that column lands — the current schema has no such column.
 * For now 7 days is a safe default: short enough to limit exposure
 * from a leaked link, long enough for a recipient who checks email weekly.
 */
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ─── createInviteToken ───────────────────────────────────────────────

export interface CreateInviteResult {
    invite: TenantInvite;
    url: string;
}

/**
 * Mint a new TenantInvite row and return the invite + a relative URL.
 *
 * Security invariants:
 *   - Requires admin.members permission (assertCanManageMembers).
 *   - OWNER invites additionally require ctx.appPermissions.admin.owner_management.
 *   - Rejects if the email already has an ACTIVE membership.
 *   - Upserts on (tenantId, email) unique key, refreshing token + expiry.
 *
 * @returns invite row + relative URL (caller prepends origin for email).
 */
export async function createInviteToken(
    ctx: RequestContext,
    input: { email: string; role: Role },
): Promise<CreateInviteResult> {
    assertCanManageMembers(ctx);

    if (input.role === 'OWNER') {
        if (!ctx.appPermissions.admin.owner_management) {
            throw forbidden('Only OWNERs can invite other OWNERs');
        }
    }

    // Plan gate: cap active team members (seats) on the startup-farmer
    // (FREE) tier; ENTERPRISE is unlimited.
    await assertWithinLimit(ctx, 'user');

    const normalizedEmail = input.email.toLowerCase().trim();
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);

    const invite = await runInTenantContext(ctx, async (db) => {
        // Guard: reject if there's already an ACTIVE membership for this email.
        const existingUser = await db.user.findFirst({
            where: { emailHash: { in: hashForLookupCandidates(normalizedEmail) } },
            select: { id: true },
        });
        if (existingUser) {
            const existing = await db.tenantMembership.findUnique({
                where: {
                    tenantId_userId: {
                        tenantId: ctx.tenantId,
                        userId: existingUser.id,
                    },
                },
                select: { status: true },
            });
            if (existing?.status === 'ACTIVE') {
                throw badRequest('User is already a member of this tenant');
            }
        }

        // Upsert — the @@unique([tenantId, email]) index handles dedup.
        const inv = await db.tenantInvite.upsert({
            where: {
                tenantId_email: {
                    tenantId: ctx.tenantId,
                    email: normalizedEmail,
                },
            },
            create: {
                tenantId: ctx.tenantId,
                email: normalizedEmail,
                role: input.role,
                token,
                invitedById: ctx.userId,
                expiresAt,
            },
            update: {
                role: input.role,
                token,
                invitedById: ctx.userId,
                expiresAt,
                revokedAt: null,
                acceptedAt: null,
            },
        });

        await logEvent(db, ctx, {
            action: 'MEMBER_INVITED',
            entityType: 'TenantInvite',
            entityId: inv.id,
            details: `Invited ${normalizedEmail} as ${input.role}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'TenantInvite',
                operation: 'created',
                after: {
                    email: normalizedEmail,
                    role: input.role,
                    expiresAt: expiresAt.toISOString(),
                },
                summary: `Invited ${normalizedEmail} as ${input.role}`,
            },
        });

        return inv;
    });

    return { invite, url: `/invite/${invite.token}` };
}

// ─── revokeInvite ────────────────────────────────────────────────────

/**
 * Revoke a pending invite by setting revokedAt.
 *
 * 404 if the invite does not exist, belongs to another tenant, or is
 * already accepted/revoked.
 */
export async function revokeInvite(
    ctx: RequestContext,
    input: { inviteId: string },
): Promise<void> {
    assertCanManageMembers(ctx);

    await runInTenantContext(ctx, async (db) => {
        const invite = await db.tenantInvite.findFirst({
            where: {
                id: input.inviteId,
                tenantId: ctx.tenantId,
                acceptedAt: null,
                revokedAt: null,
            },
        });

        // The CODED twin — see the org sibling. Same meaning, same code.
        if (!invite) {
            throw codedNotFound(
                'INVITE_NOT_FOUND', 'Invite not found or already accepted/revoked.');
        }

        const revoked = await db.tenantInvite.update({
            where: { id: input.inviteId },
            data: { revokedAt: new Date() },
        });

        await logEvent(db, ctx, {
            action: 'MEMBER_INVITE_REVOKED',
            entityType: 'TenantInvite',
            entityId: revoked.id,
            details: `Revoked invite for ${invite.email}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'TenantInvite',
                operation: 'deleted',
                summary: `Revoked invite for ${invite.email}`,
            },
        });
    });
}

/**
 * Bulk-revoke pending invites — the table action-row's "Revoke selected"
 * affordance. Mirrors {@link revokeInvite} but over a set of ids in a single
 * tenant-scoped `updateMany`; the `acceptedAt: null, revokedAt: null`
 * predicate makes it idempotent (already-accepted/revoked ids are skipped,
 * never error). One audit row per actually-revoked invite. Returns the count
 * actually revoked.
 */
export async function bulkRevokeInvite(
    ctx: RequestContext,
    input: { inviteIds: string[] },
): Promise<{ revoked: number }> {
    assertCanManageMembers(ctx);

    return runInTenantContext(ctx, async (db) => {
        const invites = await db.tenantInvite.findMany({
            where: {
                id: { in: input.inviteIds },
                tenantId: ctx.tenantId,
                acceptedAt: null,
                revokedAt: null,
            },
            select: { id: true, email: true },
        });
        if (invites.length === 0) return { revoked: 0 };

        await db.tenantInvite.updateMany({
            where: {
                id: { in: invites.map((i) => i.id) },
                tenantId: ctx.tenantId,
                acceptedAt: null,
                revokedAt: null,
            },
            data: { revokedAt: new Date() },
        });

        for (const invite of invites) {
            await logEvent(db, ctx, {
                action: 'MEMBER_INVITE_REVOKED',
                entityType: 'TenantInvite',
                entityId: invite.id,
                details: `Revoked invite for ${invite.email}`,
                detailsJson: {
                    category: 'entity_lifecycle',
                    entityName: 'TenantInvite',
                    operation: 'deleted',
                    summary: `Revoked invite for ${invite.email}`,
                },
            });
        }

        return { revoked: invites.length };
    });
}

// ─── listPendingInvites ──────────────────────────────────────────────

/**
 * Invites the admin screen must show: the PENDING ones, plus the ones a
 * mismatched redemption BURNT (#3464).
 *
 * The name is now half right, and kept: it is the only consumer-visible name
 * for this list and renaming it would churn the route, the spec and the iOS
 * client for a word. What changed is the second clause of the `where`.
 *
 * A refused invite is `acceptedAt != null`, so the old filter dropped it —
 * and that was the defect: the row left the screen, the inviter saw no
 * pending invite and no new member, and nothing said why. It is NOT pending
 * (nobody can redeem it; the token is burnt), so it comes back with
 * `status: 'REFUSED'` rather than being silently mixed in, and the client
 * renders it as a terminal state with «Изпрати отново» rather than as
 * something still in flight.
 *
 * Expiry is deliberately NOT widened the same way. An expired invite is a
 * thing that merely ran out of time, it is still `acceptedAt: null`, and
 * nothing was taken away from anybody — whereas a refusal means a real person
 * followed a real link and was turned away. If the screen should also show
 * expired invites that is a separate product question, not a side effect of
 * this one.
 */
export async function listPendingInvites(ctx: RequestContext) {
    assertCanViewAdminSettings(ctx);

    const rows = await runInTenantContext(ctx, (db) =>
        db.tenantInvite.findMany({
            where: {
                tenantId: ctx.tenantId,
                revokedAt: null,
                OR: [
                    // Pending: nobody has used it and it has not run out.
                    { acceptedAt: null, expiresAt: { gt: new Date() } },
                    // Refused: burnt by a mismatched redemption. No expiry
                    // clause — the invite is dead either way, and hiding the
                    // refusal after seven days would take the explanation
                    // away exactly when somebody comes back to ask why their
                    // colleague never got in.
                    { refusedAt: { not: null } },
                ],
            },
            // An explicit SELECT, not an `include`. A bare `findMany` returns
            // every scalar, and one of this model's scalars is `token` — the
            // bearer credential `/invite/[token]` accepts, live until
            // `expiresAt`. So the list shipped every pending invite's
            // acceptance credential to any caller who could read it (#1450).
            //
            // Not an escalation: `admin.members` is OWNER/ADMIN only, and such
            // a caller can already mint an invite at any role and read its
            // `url`. The cost was blast radius — an XSS on the admin page, a
            // HAR on a support ticket or a screenshot of a network tab carried
            // N live credentials for seven days instead of zero.
            //
            // Nothing read it: the web admin page never touched the field and
            // agrent-ios confirmed the app neither reads it nor requests this
            // list. The token is still returned exactly once, in the `url` of
            // the create response, which is the only place it is needed.
            select: {
                id: true,
                tenantId: true,
                email: true,
                role: true,
                expiresAt: true,
                createdAt: true,
                updatedAt: true,
                invitedBy: { select: { id: true, name: true } },
                deliveryFailureKind: true,
                deliveryFailedAt: true,
                refusedAt: true,
                refusedReason: true,
            },
            orderBy: { createdAt: 'desc' },
        })
    );

    // Mapped, not passed through (#1769).
    //
    // The column holds the PROVIDER's event type ('email.bounced'), and
    // Resend's vocabulary is not this API's. `inviteDelivery` is the token a
    // client switches on; the raw kind stays server-side so a provider change
    // is not a client change.
    //
    // An ENUM-SHAPED STRING, not a boolean, at agrent-ios's request: a
    // complaint is not a bounce, and a client that needs to tell them apart
    // should not need a second field added to do it.
    //
    // An UNRECOGNISED kind still maps to a token rather than to null, because
    // null means "nothing has come back" — a materially different thing from
    // "something came back that we cannot name". Collapsing the two would make
    // an unknown provider event render as "still pending", which is the exact
    // bug this field exists to fix.
    // `status` is DERIVED and explicit rather than left to the client to infer
    // from `refusedAt != null`. Two clients read this list (#1769 added
    // `inviteDelivery` at agrent-ios's request), and an inference duplicated
    // in two places is how they come to disagree about what a row means.
    //
    // `refusedReason` is passed through as well as the status: the status says
    // the invite is dead, the reason says what to tell the admin, and the
    // copy for it lives in the catalogues rather than here — the
    // `no-server-authored-user-copy` rule.
    return rows.map(({ deliveryFailureKind, deliveryFailedAt, refusedAt, refusedReason, ...rest }) => ({
        ...rest,
        status: refusedAt ? ('REFUSED' as const) : ('PENDING' as const),
        refusedAt,
        refusedReason,
        inviteDelivery: inviteDeliveryToken(deliveryFailureKind),
        inviteDeliveryAt: deliveryFailedAt,
    }));
}

/**
 * 'email.bounced' -> 'BOUNCED'. Null stays null, and only null.
 *
 * The suffix after the last dot, upper-cased, with anything outside
 * `[A-Z0-9_]` folded to `_` — so an event type nobody has seen yet still
 * produces a stable token a client can display as "undeliverable" rather than
 * crashing or reading as delivered.
 */
function inviteDeliveryToken(kind: string | null): string | null {
    if (!kind) return null;
    const suffix = kind.includes('.') ? kind.slice(kind.lastIndexOf('.') + 1) : kind;
    const token = suffix.toUpperCase();
    // VALIDATED, not stripped, and the guard that caught the first version was
    // right to.
    //
    // This began as `replace(/[^A-Z0-9_]/g, '_')`, which
    // `slug-derivation-is-converged` fails: that expression DELETES a
    // Bulgarian name rather than sanitising it — measured at seven sites,
    // «ЗК Победа» becoming `-m2x3k9`. A provider event type is never a name,
    // so it could not have mangled anything here, but the guard cannot know
    // that and this would have been the eighth site growing the expression.
    //
    // Testing is also the better logic. A mangled `SOME__FAILURE` was never a
    // useful token, so an event type that is not already a clean one is simply
    // unknown — including the empty string a punctuation-only kind produces,
    // which would otherwise read as "no failure" at every truthiness check.
    return /^[A-Z0-9_]+$/.test(token) ? token : 'UNKNOWN';
}

// ─── previewInviteByToken ────────────────────────────────────────────

export interface InvitePreview {
    tenantName: string;
    tenantSlug: string;
    role: Role;
    expiresAt: Date;
    /** True iff the signed-in user's email matches the invite email. */
    matchesSession: boolean;
    /**
     * The DOMAIN of the invited address — `'icloud.com'` — and never the
     * address itself (owner ruling 2026-12-11, #3464).
     *
     * This page is PUBLIC: anyone holding the token sees it, and a token gets
     * forwarded. The full address would tell a stranger who was invited; the
     * domain is enough for the reader to recognise which of their mailboxes
     * was meant, and a leak discloses a provider rather than a person. It is
     * the same line the refusal's audit row draws.
     *
     * Null when the address has no `@` — not expected, and a preview must not
     * throw on a malformed stored value.
     */
    invitedDomain: string | null;
}

/**
 * Public preview of an invite by raw token.
 *
 * Returns null for expired / revoked / accepted / not-found invites
 * so the caller can surface a 410 / 404 without exposing internals.
 * No audit entry — preview is idempotent + side-effect-free.
 *
 * @param token       The raw base64url invite token from the URL.
 * @param sessionEmail Email of the currently signed-in user, or null.
 */
export async function previewInviteByToken(
    token: string,
    sessionEmail: string | null,
): Promise<InvitePreview | null> {
    const invite = await prisma.tenantInvite.findUnique({
        where: { token },
        include: {
            tenant: { select: { name: true, slug: true } },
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
        tenantName: invite.tenant.name,
        tenantSlug: invite.tenant.slug,
        role: invite.role,
        expiresAt: invite.expiresAt,
        matchesSession,
        invitedDomain: invite.email.includes('@')
            ? invite.email.slice(invite.email.lastIndexOf('@') + 1).toLowerCase()
            : null,
    };
}

// ─── redeemInvite ────────────────────────────────────────────────────

export interface RedeemResult {
    tenantId: string;
    slug: string;
    role: Role;
}

/**
 * Atomically consume an invite and create (or reactivate) the membership.
 *
 * Security contract:
 *   - Uses `$transaction` with an `updateMany` predicate that acts as a
 *     SELECT-FOR-UPDATE-style atomic claim. Exactly one concurrent caller
 *     wins; the rest get a 410 Gone.
 *   - Email binding is strict (case-insensitive): if the redeemer's
 *     email does not match the invite, the invite is burnt (prevents
 *     token forwarding) and a 403 is thrown. The inviter must re-invite.
 *   - Runs outside any tenant RLS context (the caller is not yet a
 *     tenant member). Uses the default Prisma client with superuser
 *     credentials so RLS is bypassed for this write.
 *   - The audit entry is emitted AFTER the outer $transaction commits,
 *     because appendAuditEntry opens its own advisory-locked $transaction
 *     and must not be called from inside another $transaction.
 *
 * @param input.token      Raw token from the URL.
 * @param input.userId     The signed-in user's ID.
 * @param input.userEmail  The signed-in user's email (for binding check).
 */
export async function redeemInvite(input: {
    token: string;
    userId: string;
    userEmail: string;
}): Promise<RedeemResult> {
    // Step 1 runs standalone so that email-mismatch (step 3) BURNS the
    // invite — the throw in step 3 must NOT roll back the claim. If we
    // put everything in a single $transaction, Prisma would undo the
    // acceptedAt write on throw, and a token leak could be recycled.

    // ── Step 1: atomic claim (standalone commit) ─────────────────────
    // updateMany with the liveness predicates is the "test-and-set":
    // the first caller whose WHERE matches wins count=1; subsequent
    // callers (same token, concurrent) see acceptedAt already set
    // and get count=0.
    const claim = await prisma.tenantInvite.updateMany({
        where: {
            token: input.token,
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
        // The status is UNIFORM at 410 and the message is not. An unknown
        // token used to answer 404 while the three terminal states answered
        // 410, so the STATUS ALONE told a caller whether a token had ever
        // existed. #2016 found that in the org twin of this function, whose
        // comment additionally claimed callers "don't get to distinguish" —
        // this one never claimed it, but had the same leak.
        //
        // The message distinction is kept deliberately: the token is
        // high-entropy, so guessing one is the hard part, and telling someone
        // their invite expired is worth more than closing a channel that
        // requires already holding a valid token to use.
        const inv = await prisma.tenantInvite.findUnique({
            where: { token: input.token },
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

    // ── Step 2: re-fetch to get all needed fields ─────────────────
    const invite = await prisma.tenantInvite.findUnique({
        where: { token: input.token },
        select: {
            id: true,
            tenantId: true,
            email: true,
            role: true,
            invitedById: true,
        },
    });
    if (!invite) throw internal('Invariant: invite disappeared mid-redemption');

    // ── Step 3: email binding ─────────────────────────────────────
    // If the redeemer's email doesn't match the invite email, the
    // invite IS NOW BURNT (acceptedAt committed in Step 1). Leave it
    // so a leaked token cannot be recycled by the real invitee or
    // anyone else. The inviter must issue a fresh invite.
    if (
        invite.email.toLowerCase().trim() !==
        input.userEmail.toLowerCase().trim()
    ) {
        // ── Record the refusal BEFORE throwing (#3464) ────────────────
        //
        // The invite is burnt by now and `listPendingInvites` filters
        // `acceptedAt: null`, so without these two columns the row simply
        // LEFT the admin screen: the inviter saw no pending invite and no new
        // member, and nothing anywhere said why. Writing the state is what
        // makes the «Отказана» row and the «Изпрати отново» button possible.
        //
        // Best-effort, and deliberately so. The refusal is the security
        // outcome and must not become conditional on a bookkeeping write — if
        // this update fails, the caller still gets the 403 and the invite is
        // still burnt, which is the safe direction. The same reasoning
        // `logEvent` applies to an audit row, one layer down.
        try {
            await prisma.tenantInvite.update({
                where: { id: invite.id },
                data: { refusedAt: new Date(), refusedReason: 'EMAIL_MISMATCH' },
            });
        } catch (err) {
            logger.warn('invite.refusal_not_recorded', {
                inviteId: invite.id,
                tenantId: invite.tenantId,
                reason: 'EMAIL_MISMATCH',
                error: err instanceof Error ? err.message : String(err),
            });
        }

        // And an AUDIT row, which the farm's chain had nothing of. A burnt
        // invite is a membership-adjacent refusal: somebody holding a valid
        // link for this farm tried to use it and was turned away. That is
        // exactly what an `access` row is for, and the absence meant the one
        // durable record of the event was a 403 in a response nobody keeps.
        //
        // NO EMAIL ADDRESSES in `detailsJson`. The audit stream drops the
        // free-text `details` field and ships the structured payload (C.4),
        // and `actorUserId` is already an opaque id — putting either address
        // here would put two people's emails into a SIEM for a refusal.
        // `expectedDomain` carries the part an admin needs to diagnose the
        // common case (an invite to @icloud.com opened with a Hide My Email
        // or Google address) without naming either mailbox.
        try {
            await appendAuditEntry({
                tenantId: invite.tenantId,
                userId: input.userId,
                actorType: 'USER',
                entity: 'TenantInvite',
                entityId: invite.id,
                action: 'MEMBER_INVITE_REFUSED',
                detailsJson: {
                    category: 'access',
                    operation: 'permission_changed',
                    entityName: 'TenantInvite',
                    summary: 'Invite refused: signed in with a different email',
                    detail: `expected domain ${invite.email.split('@')[1] ?? '—'}`,
                },
            });
        } catch (err) {
            logger.warn('invite.refusal_not_audited', {
                inviteId: invite.id,
                tenantId: invite.tenantId,
                error: err instanceof Error ? err.message : String(err),
            });
        }

        // Coded for the reason the 410s above are (#3348), and it matters
        // more here: the comment above records that the invite IS NOW BURNT,
        // so this refusal is terminal and the page has to be able to say so
        // in the reader's own language.
        throw codedForbidden(
            'INVITE_EMAIL_MISMATCH',
            'Invite email does not match signed-in user. '
                + 'Ask your admin to send a new invite to your email address.',
        );
    }

    // ── Step 4 onwards: materialise the grant. Shared with the
    //   verified-email entry point below. If it fails, acceptedAt from
    //   Step 1 is STILL committed (invite burnt) — the safe failure mode.
    return finalizeInviteRedemption(invite, input.userId);
}

/**
 * Sign-in-time membership provisioning by VERIFIED-EMAIL match.
 *
 * The emailed link is only ONE way to consume an invite. Email delivery
 * is unreliable (SMTP drop, spam quarantine, a user who just clicks
 * "Sign in with Microsoft" instead of hunting for the mail), so an admin
 * who adds a member and an invitee who simply signs in with that same
 * address should Just Work. The pending TenantInvite is the standing
 * authorisation; a verified-email login proves possession of the address
 * exactly as the token URL proves possession of the link.
 *
 * ## Security contract — this is NOT auto-join (GAP-01)
 *
 *   - Redeems ONLY invites an admin EXPLICITLY created for this exact
 *     email + role via {@link createInviteToken}. **No invite ⇒ no
 *     membership.** Sign-in still grants authentication and nothing else.
 *   - The CALLER must guarantee the email is IdP-verified. `src/auth.ts`
 *     does: its `signIn` callback rejects `email_verified === false`, and
 *     the jwt-callback call site passes `emailVerifiedByIdp` only for
 *     non-credentials providers. **Never call this for the credentials
 *     provider** — self-registration lets anyone claim any address, so
 *     honouring an invite there would hand a tenant to whoever guessed
 *     an invited email.
 *   - Each invite is claimed atomically with the same liveness
 *     predicates as {@link redeemInvite}, so a concurrent link-click and
 *     login cannot double-redeem; the loser skips.
 *   - Idempotent: an already-ACTIVE member re-runs the upsert harmlessly,
 *     and only when a fresh pending invite exists for them.
 *
 * Redeems ALL pending invites for the address, so a user invited to
 * several tenants gets every membership on first login.
 *
 * @returns memberships created or reactivated — may be empty (the
 *          overwhelmingly common case: no pending invite).
 */
export async function redeemPendingInvitesByEmail(input: {
    userId: string;
    userEmail: string;
}): Promise<RedeemResult[]> {
    const normalizedEmail = input.userEmail.toLowerCase().trim();
    if (!normalizedEmail) return [];

    const pending = await prisma.tenantInvite.findMany({
        where: {
            email: normalizedEmail,
            acceptedAt: null,
            revokedAt: null,
            expiresAt: { gt: new Date() },
        },
        select: {
            id: true,
            tenantId: true,
            role: true,
            invitedById: true,
        },
        // Bounded: an address realistically has a handful of pending
        // invites. The cap stops a pathological fan-out turning one
        // sign-in into an unbounded write loop.
        take: 50,
    });

    const redeemed: RedeemResult[] = [];
    for (const invite of pending) {
        // Atomic claim by id. A racing token-URL redemption of the same
        // invite makes this count=0, and we skip rather than double-write.
        const claim = await prisma.tenantInvite.updateMany({
            where: {
                id: invite.id,
                acceptedAt: null,
                revokedAt: null,
                expiresAt: { gt: new Date() },
            },
            data: { acceptedAt: new Date() },
        });
        if (claim.count !== 1) continue;

        redeemed.push(await finalizeInviteRedemption(invite, input.userId));
    }

    return redeemed;
}

/**
 * Materialise an AUTHORISED invite grant: upsert the membership, read
 * the slug for the redirect, and append the audit entry.
 *
 * Shared by both redemption entry points:
 *   - {@link redeemInvite} — token-bound, from the /invite/:token flow;
 *   - {@link redeemPendingInvitesByEmail} — verified-email-bound, at sign-in.
 *
 * The CALLER owns the atomic claim and any binding check. By the time
 * we are here the grant is authorised; this only writes it down.
 *
 * The membership upsert + slug lookup share one `$transaction`; the
 * audit call runs AFTER it commits, because appendAuditEntry opens its
 * own advisory-locked transaction and must not nest.
 */
async function finalizeInviteRedemption(
    invite: {
        tenantId: string;
        role: Role;
        invitedById: string | null;
    },
    userId: string,
): Promise<RedeemResult> {
    const txResult = await prisma.$transaction(async (tx) => {
        // The seat limit, AT REDEMPTION (#3183). It was checked only when an
        // invite was created, against ACTIVE memberships, so a 3-seat farm
        // could issue thirty invites while it still had one member and then
        // redeem all thirty. Re-checked here, inside the transaction that
        // writes the membership, unless this person is already an ACTIVE
        // member (a re-redemption adds no seat).
        const existing = await tx.tenantMembership.findUnique({
            where: { tenantId_userId: { tenantId: invite.tenantId, userId } },
            select: { status: true },
        });
        if (existing?.status !== 'ACTIVE') {
            await assertWithinLimit({ tenantId: invite.tenantId }, 'user', tx);
        }
        const membership = await tx.tenantMembership.upsert({
            where: {
                tenantId_userId: {
                    tenantId: invite.tenantId,
                    userId,
                },
            },
            create: {
                tenantId: invite.tenantId,
                userId,
                role: invite.role,
                status: 'ACTIVE',
                invitedByUserId: invite.invitedById,
                invitedAt: new Date(),
            },
            update: {
                role: invite.role,
                status: 'ACTIVE',
                deactivatedAt: null,
                invitedByUserId: invite.invitedById,
                invitedAt: new Date(),
            },
        });

        const tenant = await tx.tenant.findUnique({
            where: { id: invite.tenantId },
            select: { slug: true },
        });
        if (!tenant) throw internal('Invariant: tenant disappeared mid-redemption');

        // A MECHANISATOR invitation lets a new account in, as a key does
        // (#3463, owner 2026-12-08: only that role is let in without a key;
        // anyone invited as anything else brings a key of their own). Stamped
        // so a later promotion does not lock them out. In the membership's
        // transaction so the two cannot part; conditional so an earlier grant
        // keeps its date.
        if (invite.role === 'MECHANISATOR') {
            await tx.user.updateMany({
                where: { id: userId, accessGrantedAt: null },
                data: { accessGrantedAt: new Date() },
            });
        }

        return {
            membershipId: membership.id,
            tenantId: invite.tenantId,
            userId,
            role: invite.role as Role,
            slug: tenant.slug,
        };
    });

    // ── Post-commit audit ─────────────────────────────────────────────
    // appendAuditEntry opens its own advisory-locked $transaction, so
    // it MUST be called outside the parent $transaction.
    await appendAuditEntry({
        tenantId: txResult.tenantId,
        userId: txResult.userId,
        actorType: 'USER',
        entity: 'TenantMembership',
        entityId: txResult.membershipId,
        action: 'MEMBER_INVITE_ACCEPTED',
        detailsJson: {
            category: 'entity_lifecycle',
            entityName: 'TenantMembership',
            operation: 'created',
            after: { status: 'ACTIVE', role: txResult.role },
            summary: `Accepted invite as ${txResult.role}`,
        },
    });

    return {
        tenantId: txResult.tenantId,
        slug: txResult.slug,
        role: txResult.role,
    };
}
