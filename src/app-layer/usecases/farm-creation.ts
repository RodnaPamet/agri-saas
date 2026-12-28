/**
 * P3.6 — a signed-in person creates a farm.
 *
 * ## What this is, and what it deliberately is not
 *
 * The brief reads "`POST /api/me/farms` and join requests", but the owner ruled
 * on 2026-10-06 that there are NO join requests: memberships are invite-only,
 * owners and admins are the farm's paying proprietors, and they sign up freely.
 * So this file creates a farm. There is no request model, no approval flow, and
 * no path by which asking becomes membership.
 *
 * The distinction that keeps that honest: the **creator's** own OWNER
 * membership is not a "join". Invite-only governs joining an EXISTING farm.
 * Creation delegates to `createTenantWithOwner` in `tenant-lifecycle.ts`, which
 * is already on `ALLOWLISTED_MEMBERSHIP_SITES`, so this file never touches
 * `tenantMembership` and P3.6 adds no ninth membership-creation site. That is
 * the property `tests/guardrails/no-auto-join.test.ts` enforces, and it holds
 * here by construction rather than by review.
 *
 * A person may hold SEVERAL farms (owner ruling, same day), so there is no
 * one-farm-per-account guard and a second call is not a conflict. There IS a
 * ceiling on farms owned at once, `FARM_LIMIT_REACHED` — see `farm-limit.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';

import { ownedFarmBySlugEnding } from '@/app-layer/usecases/my-farms';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';
import { toSlug } from '@/lib/bg-transliterate';
import { afterCommit } from '@/lib/db/after-commit';
import { noteRegisteredCompanyOnClaim } from '@/app-layer/usecases/company-register';
import { fileUrnClaim } from '@/app-layer/usecases/farm-identity-claim';
import { assertUsableEik } from '@/lib/farm-identity/eik-input';
import { usableUrn } from '@/lib/farm-identity/urn-input';
import { hashForLookup } from '@/lib/security/encryption';
import { runInTenantContext } from '@/lib/db-context';
import { codedBadRequest } from '@/lib/errors/types';
import { getPermissionsForRole } from '@/lib/permissions';
import { FARM_NAME_MAX } from '@/lib/schemas/farm-limits';
import { logger } from '@/lib/observability/logger';
import type { RequestContext } from '@/app-layer/types';

/**
 * Re-exported from `lib/schemas/farm-limits` since #1555 batch 3, so the schema
 * barrel can use the bound without importing this module — which pulls in the
 * db context, the encryption stack and `node:crypto`, and would reach a client
 * bundle through `NewTaskFields.tsx`. One definition, in the leaf.
 *
 * `export { X }` and not `export { X } from '…'`: the second re-exports WITHOUT
 * binding the name locally, so line 134's own `name.length > FARM_NAME_MAX`
 * became an undefined identifier and every refusal in this module came back
 * `INTERNAL` instead of its code. `tests/unit/farm-creation-error-codes.test.ts`
 * caught it — 5 failures, all reporting `INTERNAL`.
 */
export { FARM_NAME_MAX };

/**
 * The caller, who has NO tenant.
 *
 * Deliberately not a `RequestContext`: that type requires a `tenantId`, and the
 * whole premise of this route is a person who either has no farm yet or is
 * adding another. Passing one would mean inventing a tenant id before the
 * tenant exists, and whatever was invented would flow into
 * `runWithAuditContext` and be written to the audit trail as fact.
 */
export interface FarmCreator {
    requestId: string;
    userId: string;
    /** Used to find-or-reuse the User row that becomes OWNER. */
    userEmail: string;
}

/**
 * How the caller's ЕИК and УРН were handled, one answer for whatever was given.
 * Three states, and each is load-bearing.
 *
 * `pending_review` covers a claim that landed PENDING **and** one that landed
 * DISPUTED, deliberately. P3.4 requires byte-identical responses for a free, a
 * pending, and a verified-elsewhere ЕИК — so this value must not distinguish
 * them, or the creation endpoint becomes the enumeration oracle the claim
 * endpoint was designed to avoid. Both states mean the same thing to the
 * caller anyway: a human has to look at it.
 *
 * `deferred` is the honest answer when the claim row could not be written at
 * all. The farm is created and committed by then, so reporting
 * `pending_review` would be a lie and failing the request would strand a farm
 * the caller cannot see. They add the ЕИК from farm settings instead.
 */
export type IdentityVerificationState = 'not_requested' | 'pending_review' | 'deferred';

export interface CreateFarmInput {
    name: string;
    /** Optional: «Земеделски стопанин — физическо лице» supplies none. */
    eik?: string | null;
    /** Optional, beside the ЕИК or instead of it (OD76). */
    urn?: string | null;
    /** The caller's own name for this creation; every retry of it sends the same. */
    idempotencyKey?: string | null;
}

export interface CreateFarmResult {
    farm: { id: string; slug: string; name: string };
    identityVerification: IdentityVerificationState;
}

/** Attempts at a unique slug before giving up. */
const SLUG_ATTEMPTS = 4;

/**
 * A slug for `name`, with a short random suffix.
 *
 * The suffix is random rather than `Date.now()` (which the self-service
 * register route uses): two farms created in the same millisecond would collide
 * on a timestamp, and the retry below cannot distinguish that from any other
 * unique violation. Random keeps the retries independent.
 */
function candidateSlug(base: string): string {
    return `${base}-${randomBytes(4).toString('hex')}`;
}

/**
 * The slug suffix a creation with this key always gets.
 *
 * It is what makes a retry recognisable without a table of keys: `Tenant.slug`
 * is unique, so two attempts of one creation cannot both be stored, and the farm
 * the first one made can be found by its ending. Per person, so nobody can name
 * another person's creation.
 */
function suffixForKey(userId: string, key: string): string {
    return createHash('sha256').update(`farm-create:${userId}:${key}`).digest('hex').slice(0, 8);
}

export async function createFarmForUser(
    creator: FarmCreator,
    input: CreateFarmInput,
): Promise<CreateFarmResult> {
    const name = input.name?.trim() ?? '';
    // `codedBadRequest`, NOT `badRequest`, and the difference is the whole
    // point of these codes.
    //
    // The plain `badRequest` helper takes (message, details) and passes NO
    // code to `ValidationError`, whose third parameter defaults to
    // 'BAD_REQUEST'. So throwing it with a code as the MESSAGE shipped
    // `{ error: { code: 'BAD_REQUEST', message: '<the code>' } }` — every one
    // of these refusals indistinguishable to a client switching on `code`,
    // which is what the spec's own ErrorResponse tells clients to do. Found on
    // the wire by the native client, which could not tell them apart.
    //
    // This paragraph deliberately names that helper without writing a call to
    // it. The copy ratchet in `no-server-authored-user-copy.test.ts` scans
    // source text for one of five helper names followed by an opening paren and
    // a quote character, and cannot tell code from a comment quoting code — so
    // the first draft of this very explanation raised the count by one, and the
    // second draft did it again by quoting the pattern. Three such comment
    // matches exist repo-wide; raised separately.
    //
    // That was me satisfying `no-server-authored-user-copy` rather than solving
    // the problem: it exempts a throw that CARRIES a code, and I wrote a throw
    // whose MESSAGE was a code. Both pass the guard; only one produces a usable
    // response. `codedBadRequest(code, message)` puts the code in `code` and
    // leaves English in `message` as the fallback for a client that does not
    // recognise it — and the guard does not scan this helper, so the prose is
    // deliberate rather than smuggled.
    if (!name) throw codedBadRequest('FARM_NAME_REQUIRED', 'A farm name is required.');
    if (name.length > FARM_NAME_MAX) {
        // The bound travels in `params`, not interpolated into `message`.
        // That is what `params` is for — a client interpolates it into its own
        // translated sentence — and it keeps `message` a static English
        // fallback rather than a half-localised one.
        //
        // It also avoids a false positive worth knowing about:
        // `tests/guards/error-params-carry-no-pii.test.ts` finds the first
        // `{…}` among a call's arguments and reads its keys, and a template
        // literal's `${FARM_NAME_MAX}` looks exactly like that — so the guard
        // reported `FARM_NAME_MAX` as a "personal-looking param key" because
        // it contains NAME. Raised separately; this call is simply the right
        // shape anyway.
        throw codedBadRequest('FARM_NAME_TOO_LONG', 'That farm name is too long.', {
            max: FARM_NAME_MAX,
        });
    }

    // Validated BEFORE it is hashed or stored; `assertUsableEik` says why.
    const eik = input.eik?.trim() || null;
    if (eik !== null) assertUsableEik(eik);
    const urn = input.urn?.trim() ? usableUrn(input.urn) : null;

    const base = toSlug(name);
    // `toSlug` returns null when nothing survives transliteration — a name of
    // only punctuation or emoji. A farm with no addressable slug cannot be
    // routed to, so this is a 400 rather than a fallback slug nobody can read.
    if (!base) {
        throw codedBadRequest(
            'FARM_NAME_NOT_SLUGGABLE',
            'That farm name cannot be turned into a web address.',
        );
    }

    // A retry of a creation whose answer was lost gets the farm it made, even
    // when the person has changed the name in between.
    const key = input.idempotencyKey?.trim() || null;
    const keySuffix = key ? suffixForKey(creator.userId, key) : null;

    let created: { tenant: { id: string; slug: string; name: string } } | null = null;
    const earlier = keySuffix ? await ownedFarmBySlugEnding(creator.userId, `-${keySuffix}`) : null;
    if (earlier) created = { tenant: earlier };
    let lastError: unknown = null;
    for (let attempt = 0; attempt < SLUG_ATTEMPTS && created === null; attempt += 1) {
        const slug = keySuffix && attempt === 0 ? `${base}-${keySuffix}` : candidateSlug(base);
        try {
            const result = await createTenantWithOwner({
                name,
                slug,
                ownerEmail: creator.userEmail,
                requestId: creator.requestId,
                enforceOwnerFarmLimit: true,
            });
            created = { tenant: result.tenant };
        } catch (err) {
            // Only a slug collision is retryable. Anything else — a plan gate,
            // a DB outage — must surface rather than be retried three more
            // times under a different slug.
            if (!isUniqueViolation(err)) throw err;
            lastError = err;
            // Two attempts of one creation at once: the other one made it.
            const other = keySuffix ? await ownedFarmBySlugEnding(creator.userId, `-${keySuffix}`) : null;
            if (other) {
                created = { tenant: other };
                break;
            }
            logger.warn('farm-creation.slug_collision_retry', {
                component: 'farm-creation',
                attempt: attempt + 1,
            });
        }
    }
    if (created === null) {
        logger.error('farm-creation.slug_exhausted', {
            component: 'farm-creation',
            attempts: SLUG_ATTEMPTS,
        });
        throw lastError ?? codedBadRequest(
            'FARM_SLUG_UNAVAILABLE',
            'Could not allocate a web address for that farm.',
        );
    }

    const farm = created.tenant;
    const identityVerification = eik === null && urn === null
        ? 'not_requested'
        : await fileIdentityClaims(creator, farm.id, { eik, urn });

    return { farm: { id: farm.id, slug: farm.slug, name: farm.name }, identityVerification };
}

/**
 * File the PENDING claims, in a SEPARATE transaction from the farm.
 *
 * ## Creation NEVER produces a DISPUTED row, and that is not an omission
 *
 * The first version of this function caught `P2002` here and inserted DISPUTED
 * instead. That branch could never fire. The partial unique index is
 * `(eikHash) WHERE status = 'VERIFIED'`, so a PENDING insert on an ЕИК another
 * farm already holds VERIFIED violates nothing — PENDING rows are free to pile
 * up, which is exactly what the partiality is for. An integration test caught
 * it; the code read as if it handled a collision it could not observe.
 *
 * So the collision is detected where it can be: at VERIFICATION (P3.9), when a
 * reviewer tries to promote a second claim to VERIFIED and the index refuses.
 * **A DISPUTED row is produced there, by that path, and nowhere else.** A
 * review console that expects creation to have marked disputes will never see
 * one.
 *
 * ## What that buys the enumeration property
 *
 * It makes it unconditional. There is no branch at creation time that could
 * differ by whether the ЕИК is taken — not merely a response shaped to look the
 * same, but one code path, one row shape, one value. Uniformity by
 * construction beats uniformity by care, because care is what rots.
 *
 * ## Why a separate transaction from the farm
 *
 * `FarmIdentityClaim` is fail-closed audited, so an audit-subsystem problem
 * aborts the claim write. On the farm's transaction that would roll the farm
 * back too, and the caller would lose the thing they came for because of a
 * problem with a secondary record. The farm is committed first, deliberately:
 * an unrecorded ЕИК is recoverable from settings, a farm that was never created
 * is not.
 */
async function fileIdentityClaims(
    creator: FarmCreator,
    tenantId: string,
    { eik, urn }: { eik: string | null; urn: string | null },
): Promise<IdentityVerificationState> {
    // OWNER, because the creator IS the owner of the farm just made. The role
    // and permissions are type-only here — `runInTenantContext` reads just
    // `tenantId`, `userId` and `requestId` — but filling them with anything
    // weaker would be a false statement that a later reader could rely on.
    const claimCtx: RequestContext = {
        requestId: creator.requestId,
        userId: creator.userId,
        tenantId,
        role: 'OWNER',
        permissions: {
            canRead: true,
            canWrite: true,
            canAdmin: true,
            canAudit: true,
            canExport: true,
        },
        appPermissions: getPermissionsForRole('OWNER'),
    };

    try {
        await runInTenantContext(claimCtx, async (db) => {
            if (urn !== null) await fileUrnClaim(db, { tenantId, userId: creator.userId }, urn);
            if (eik === null) return;
            // `submitFarmEik`'s lock and rule, one number per farm: a retried
            // creation may find the claim its first attempt filed.
            await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`farm-eik:${tenantId}`}))`;
            if ((await db.farmIdentityClaim.count({ where: { tenantId, kind: 'EIK' } })) > 0) return;
            await db.farmIdentityClaim.create({
                data: {
                    tenantId,
                    eikHash: hashForLookup(eik, 'eik'),
                    status: 'PENDING',
                    claimedByUserId: creator.userId,
                },
            });
            afterCommit('farm-eik.registered-name', () => noteRegisteredCompanyOnClaim({ tenantId, eik }));
        });
        return 'pending_review';
    } catch (err) {
        // The farm is already committed, so this cannot become a failed
        // request. Fail-closed auditing means an audit-subsystem problem lands
        // here rather than in a lost row — the trade the owner accepted, with
        // AUDIT_FAIL_CLOSED_ENABLED=0 as the operator escape hatch.
        logger.error('farm-creation.claim_deferred', {
            component: 'farm-creation',
            tenantId,
            reason: err instanceof Error ? err.message : 'unknown',
        });
        return 'deferred';
    }
}

/** Prisma's unique-violation code, without importing the error class. */
function isUniqueViolation(err: unknown): boolean {
    return (
        typeof err === 'object' &&
        err !== null &&
        (err as { code?: unknown }).code === 'P2002'
    );
}
