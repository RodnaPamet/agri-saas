/**
 * Staff review of farm identity claims (P3.9).
 *
 * A claim is about an ЕИК or, since OD76 (#3862), about a УРН. What follows is
 * written for the ЕИК and holds for both, with one difference: there is no
 * public register of УРН numbers, so the reviewer reads the number and the name
 * off a document the farmer shows, with the ЕГН covered. `documentSeen` records
 * which kind of document that was, and nothing else about it is kept.
 *
 * ── the reviewer SUPPLIES the number; it is never disclosed to them ──
 *
 * This is the design decision the whole file turns on, and it follows from
 * P3.4 rather than fighting it. `FarmIdentityClaim` stores only a blind index,
 * deliberately: it is "the one place in the product that necessarily holds a
 * row per farm identity somebody typed, including identities that were typed
 * wrongly, speculatively, or by someone with no connection to the farm", so
 * holding the plaintext would make it the best enumeration target in the
 * database (that model's own schema header).
 *
 * So `verifyFarmClaim` takes the ЕИК as INPUT. The reviewer reads the farm's
 * name off the claim list, looks that name up in the Търговски регистър
 * themselves, and types the number they find. The console hashes it and
 * confirms it matches what the farm claimed.
 *
 * Since OD21 was built (#3862) the list shows what the register calls the
 * company, when our copy has it, so the reviewer can compare names before
 * looking further. It is a hint: the number is still not shown, still has to be
 * typed, and `verifyFarmClaim` does not read the name. That name comes from the
 * claimed number, so searching the register by IT always leads back to the same
 * number and proves nothing. The search is by the farm's own name.
 *
 * That is stronger than showing them the number, not a workaround for being
 * unable to. A console that displayed the claimed ЕИК would let a reviewer
 * approve it without ever opening the register — the approval would mean
 * "somebody typed something" rather than "this farm is that company". Making
 * the reviewer produce the number independently is what the signature is for.
 *
 * It also means the plaintext arrives exactly once, at promotion, which is
 * precisely when `FarmProfile.eik` can be written under the tenant DEK. The
 * number never sits in the claim table in any recoverable form.
 *
 * ── privileged access, and why that is not an oversight ──
 *
 * `FarmIdentityClaim` is `FORCE ROW LEVEL SECURITY` with a `superuser_bypass`
 * policy — `USING (current_setting('role') != 'app_user')`. Review is
 * inherently cross-tenant (the collision cases are two different farms), so
 * these functions use the privileged `prisma` singleton, the same pattern
 * `tenant-lifecycle.ts` uses for platform-admin work. An `app_user` read here
 * would return the silent zero that P3.4's integration test pins.
 */
import { Prisma, type FarmIdentityDocumentKind, type FarmIdentityNumberKind } from '@prisma/client';

import prisma from '@/lib/prisma';
import { lockFarmUrn } from '@/app-layer/usecases/farm-identity-claim';
import { registeredCompaniesOfClaims, type RegisteredCompanyView } from '@/app-layer/usecases/company-register';
import { tellOwnersClaimDecided } from '@/app-layer/usecases/farm-claim-notices';
import { carriesEgn, isUrnShaped, normaliseUrn } from '@/lib/farm-identity/urn-input';
import { hashForLookup, hashForLookupCandidates } from '@/lib/security/encryption';
import { isValidEik } from '@/lib/bg-identifiers';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { logger } from '@/lib/observability/logger';
import { appendAuditEntry } from '@/lib/audit/audit-writer';

/** Claims listed per page. Bounded — the console is a queue, not an export. */
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

/**
 * The REACHABLE claim statuses — three of the enum's four.
 *
 * `FarmIdentityClaimStatus` also has `REJECTED`, which nothing in this product
 * writes or reads (#2974). This type narrows to what can actually arrive, and
 * the narrowing is deliberate rather than an oversight: offering a fourth
 * filter value nothing can produce would be a promise to a client, and the
 * admin API returns `ClaimForReview.status`.
 *
 * The premise — that `REJECTED` is unreachable — is CHECKED rather than
 * assumed, by `tests/unit/farm-identity-rejected-is-unreachable.test.ts`. That
 * matters because the read below casts to this type: if rejection is ever
 * implemented, a `REJECTED` row would arrive typed as one of three, every
 * consumer's `switch` would have no arm for it, and the cast is exactly what
 * removes the target such a mistake would otherwise fail against. The test
 * fails first and points here.
 */
export type ClaimStatus = 'PENDING' | 'VERIFIED' | 'DISPUTED';

/**
 * What a reviewer sees. Note the absence of any ЕИК field, including the hash:
 * the hash is not plaintext but it IS a stable per-identity token, so handing
 * it to a console would let anyone who can read a screenshot correlate two
 * farms' claims. The reviewer does not need it — they type the number instead.
 */
export interface ClaimForReview {
    id: string;
    tenantId: string;
    /** Null when the tenant row is gone; the client renders that case. */
    tenantName: string | null;
    tenantSlug: string | null;
    status: ClaimStatus;
    /** Which number the reviewer has to supply. */
    kind: FarmIdentityNumberKind;
    /** What was shown for a VERIFIED УРН; null for every other claim. */
    documentSeen: FarmIdentityDocumentKind | null;
    /**
     * What our copy of the Търговски регистър calls the company whose ЕИК was
     * claimed. Null when it has none to show, which says nothing about the
     * number: it may be a sole trader's, or only missing from the copy.
     */
    registeredCompany: RegisteredCompanyView | null;
    claimedByUserId: string;
    /** Who submitted it, to write to about it. Null once that account is erased. */
    claimant: ClaimContact | null;
    /** The farm's ACTIVE OWNERs, who may be somebody else. */
    owners: ClaimContact[];
    createdAt: Date;
    verifiedAt: Date | null;
    disputedAt: Date | null;
}

export interface ClaimContact {
    name: string | null;
    email: string;
}

export interface ListClaimsOptions {
    status?: ClaimStatus;
    limit?: number;
    /** `createdAt` cursor; returns claims strictly older than this. */
    before?: Date;
}

/** The review queue, oldest first so a backlog drains instead of starving. */
export async function listFarmClaims(
    options: ListClaimsOptions = {},
): Promise<ClaimForReview[]> {
    const take = Math.min(Math.max(options.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);

    const rows = await prisma.farmIdentityClaim.findMany({
        where: {
            ...(options.status ? { status: options.status } : {}),
            ...(options.before ? { createdAt: { lt: options.before } } : {}),
        },
        // `select`, never the bare row: an `include`-shaped read here would
        // carry `eikHash` into the response the first time somebody widened it.
        select: {
            id: true,
            tenantId: true,
            status: true,
            kind: true,
            documentSeen: true,
            claimedByUserId: true,
            createdAt: true,
            verifiedAt: true,
            disputedAt: true,
        },
        orderBy: { createdAt: 'asc' },
        take,
    });

    // The farm's NAME comes from a SECOND query, not a join. There is no
    // `tenant` relation to traverse: P3.4 made `tenantId` a plain column
    // "matching every other tenant-scoped model here", so the Prisma client
    // exposes no relation field at all. Two queries rather than one is the
    // cost of that choice, and it is bounded — one `IN` over at most `take`
    // ids.
    const tenantIds = [...new Set(rows.map((r) => r.tenantId))];
    const tenants = tenantIds.length
        ? await prisma.tenant.findMany({
              where: { id: { in: tenantIds } },
              select: { id: true, name: true, slug: true },
          })
        : [];
    const byId = new Map(tenants.map((t) => [t.id, t]));

    const registered = await registeredCompaniesOfClaims(rows.filter((r) => r.kind === 'EIK').map((r) => r.id));

    // How to reach the farm, the same way: one `IN` each. An erased account
    // keeps its row with an unroutable address, so it is left out.
    const [claimants, owners] = rows.length
        ? await Promise.all([
              prisma.user.findMany({
                  where: { id: { in: [...new Set(rows.map((r) => r.claimedByUserId))] }, pseudonymisedAt: null },
                  select: { id: true, name: true, email: true },
              }),
              prisma.tenantMembership.findMany({
                  where: {
                      tenantId: { in: tenantIds },
                      role: 'OWNER',
                      status: 'ACTIVE',
                      user: { pseudonymisedAt: null },
                  },
                  select: { tenantId: true, user: { select: { name: true, email: true } } },
                  orderBy: { createdAt: 'asc' },
              }),
          ])
        : [[], []];
    const claimantById = new Map(claimants.map(({ id, name, email }) => [id, { name, email }]));
    const ownersOf = (tenantId: string) => owners.filter((o) => o.tenantId === tenantId).map((o) => o.user);

    return rows.map((r) => {
        const t = byId.get(r.tenantId);
        return {
            id: r.id,
            tenantId: r.tenantId,
            // A claim whose tenant has been deleted still appears, with its
            // name NULL rather than a placeholder sentence. Dropping the row
            // would hide one a reviewer may need to dispose of, and throwing
            // would let one dead tenant break the queue — but a hard-coded
            // "(deleted tenant)" would be server-authored English reaching a
            // client, which `no-new-hardcoded-ui-string` holds on a ratchet
            // and which the client should render in Bulgarian anyway.
            tenantName: t?.name ?? null,
            tenantSlug: t?.slug ?? null,
            status: r.status as ClaimStatus,
            kind: r.kind,
            documentSeen: r.documentSeen,
            registeredCompany: registered.get(r.id) ?? null,
            claimedByUserId: r.claimedByUserId,
            claimant: claimantById.get(r.claimedByUserId) ?? null,
            owners: ownersOf(r.tenantId),
            createdAt: r.createdAt,
            verifiedAt: r.verifiedAt,
            disputedAt: r.disputedAt,
        };
    });
}

export type VerifyOutcome =
    /** Promoted. The farm profile now holds the number the reviewer supplied. */
    | { result: 'VERIFIED' }
    /** Already VERIFIED — a double submit. Idempotent, nothing changed. */
    | { result: 'ALREADY_VERIFIED' }
    /** The number the reviewer typed does not match what this farm claimed. */
    | { result: 'EIK_MISMATCH' | 'URN_MISMATCH' }
    /** Not a number of that kind — rejected before any lookup. */
    | { result: 'EIK_INVALID' | 'URN_INVALID' }
    /** An ЕГН was typed for a УРН — rejected before it is hashed. */
    | { result: 'URN_LOOKS_LIKE_EGN' }
    /** An ЕИК was supplied for a УРН claim, or the other way round. */
    | { result: 'WRONG_NUMBER_KIND' }
    /** No claim with that id. */
    | { result: 'NOT_FOUND' }
    /** Another farm already holds a VERIFIED claim on this number. Now DISPUTED. */
    | { result: 'DISPUTED_COLLISION' }
    /** The claim is DISPUTED; promoting it needs that resolved first. */
    | { result: 'ALREADY_DISPUTED' };

export type VerifyFarmClaimInput = {
    claimId: string;
    /** Platform operator identifier, for the audit trail. */
    reviewedBy: string;
} & SuppliedNumber;

/** What the reviewer found. Never read from the row. */
export type SuppliedNumber =
    /** The ЕИК, from the register. */
    | { eik: string }
    /** The УРН, from a document, and what kind of document it was. */
    | { urn: string; documentSeen: FarmIdentityDocumentKind };

/**
 * Promote a claim to VERIFIED, if the supplied number matches it.
 *
 * The matching read uses the FULL candidate set (`hashForLookupCandidates`),
 * so a row hashed under the previous `LOOKUP_HMAC_KEY` still matches during a
 * rotation window — and the promotion REHASHES it under the current key.
 * Without the rehash the partial unique index would be split across two key
 * generations and would stop enforcing "one VERIFIED claim per number", which
 * is the gap P3.4's implementation note explicitly left to this path.
 */
export async function verifyFarmClaim(input: VerifyFarmClaimInput): Promise<VerifyOutcome> {
    const supplied = readSupplied(input);
    if ('result' in supplied) return supplied;
    const { kind, value, documentSeen } = supplied;

    const claim = await prisma.farmIdentityClaim.findUnique({
        where: { id: input.claimId },
        select: { id: true, tenantId: true, status: true, kind: true, eikHash: true },
    });
    if (!claim) return { result: 'NOT_FOUND' };
    if (claim.status !== 'PENDING') return alreadyDecided(claim.status);
    if (claim.kind !== kind) return { result: 'WRONG_NUMBER_KIND' };

    const lookupKind = kind === 'URN' ? 'urn' : 'eik';
    const mismatch = { result: `${kind}_MISMATCH` } as const;

    // The prove-you-know-it check. The reviewer's number is hashed and
    // compared; a mismatch means they are looking at a different farm than
    // the one claimed, which is exactly the case review exists to catch.
    if (!hashForLookupCandidates(value, lookupKind).includes(claim.eikHash)) {
        logger.info(`farm-identity-review.${lookupKind}_mismatch`, {
            component: 'farm-identity-review',
            event: `claim_verify_${lookupKind}_mismatch`,
            claimId: claim.id,
            // The number is NOT logged. A mismatch log carrying what the
            // reviewer typed would reintroduce the plaintext the claim table
            // deliberately avoids, in a place that is kept for longer.
        });
        return mismatch;
    }

    const at = new Date();
    const currentHash = hashForLookup(value, lookupKind);
    // What this review read, so two reviewers at once, or a farm correcting its
    // УРН meanwhile, cannot both have their way: the second one changes nothing.
    const asRead = { id: claim.id, tenantId: claim.tenantId, status: 'PENDING', eikHash: claim.eikHash } as const;

    let promoted = false;
    try {
        // One transaction: promote the claim and write the profile together.
        // A VERIFIED claim whose profile never got the number would leave the
        // ДНЕВНИК export blank for a farm the register says is verified.
        await prisma.$transaction(async (tx) => {
            if (kind === 'URN') await lockFarmUrn(tx, claim.tenantId);
            const { count } = await tx.farmIdentityClaim.updateMany({
                where: asRead,
                data: { status: 'VERIFIED', verifiedAt: at, eikHash: currentHash, documentSeen },
            });
            if (count === 0) return;
            promoted = true;
            // The registered name is tied to the claim's hash, and during a key
            // change the line above has just moved it.
            if (currentHash !== claim.eikHash) {
                await tx.farmClaimRegisterEntry.updateMany({
                    where: { claimId: claim.id, tenantId: claim.tenantId, eikHash: claim.eikHash },
                    data: { eikHash: currentHash },
                });
            }

            // The ONLY write path to `eik` — see #1352 and the removal of
            // `eik` from the free-edit profile list — and, from here on, to
            // `urn` too: `upsertFarmProfile` refuses to change a verified one.
            // `sanitizePlainText` on a validated digit string is a no-op, and
            // it is here anyway for the reason `sanitize-rich-text-coverage`
            // gives: encryption protects the value at rest and does nothing
            // for the ДНЕВНИК PDF, the audit-pack share link or the SDK
            // consumer that decrypts and RENDERS it. The sanitiser belongs at
            // the usecase, before the repository write, regardless of how
            // narrow the input already is.
            const safeNumber = sanitizePlainText(value);
            await tx.farmProfile.upsert({
                where: { tenantId: claim.tenantId },
                // The УРН was a field the farm could edit until now, so an
                // editor still open must learn that the row has moved on.
                update: kind === 'URN'
                    ? { urn: safeNumber, version: { increment: 1 } }
                    : { eik: safeNumber },
                create: { tenantId: claim.tenantId, ...(kind === 'URN' ? { urn: safeNumber } : { eik: safeNumber }) },
            });
        });
    } catch (err) {
        // P2002 on the partial unique index: another farm already holds a
        // VERIFIED claim on this number. Per #1194, collisions go to DISPUTED.
        // `promoted` is false exactly when it was that index: a P2002 from the
        // profile write after it is not a collision and must not become one.
        //
        // In a SEPARATE transaction, necessarily — a constraint violation
        // aborts the one it occurred in, so the DISPUTED write cannot be a
        // catch inside the same block. Getting that wrong would leave the
        // claim PENDING while the response said DISPUTED.
        if (!promoted && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            const { count } = await prisma.farmIdentityClaim.updateMany({
                where: asRead,
                data: { status: 'DISPUTED', disputedAt: at },
            });
            if (count === 0) return decidedMeanwhile(claim.id, mismatch);
            logger.warn('farm-identity-review.collision', {
                component: 'farm-identity-review',
                event: 'claim_verify_collision',
                claimId: claim.id,
                tenantId: claim.tenantId,
            });
            await auditClaimReview(claim, input.reviewedBy, 'DISPUTED_COLLISION');
            await tellOwnersClaimDecided({ tenantId: claim.tenantId, claimId: claim.id, kind, outcome: 'DISPUTED', at });
            return { result: 'DISPUTED_COLLISION' };
        }
        throw err;
    }
    if (!promoted) return decidedMeanwhile(claim.id, mismatch);

    await auditClaimReview(claim, input.reviewedBy, 'VERIFIED', documentSeen ? { documentSeen } : {});
    logger.info('farm-identity-review.verified', {
        component: 'farm-identity-review',
        event: 'claim_verified',
        claimId: claim.id,
        tenantId: claim.tenantId,
    });
    await tellOwnersClaimDecided({ tenantId: claim.tenantId, claimId: claim.id, kind, outcome: 'VERIFIED', at });
    return { result: 'VERIFIED' };
}

/**
 * The supplied number, ready to compare, or why it cannot be one.
 *
 * Before any query. A number that cannot exist cannot match a claim, so
 * refusing here keeps malformed input, and an ЕГН, away from the hash and the
 * lookup entirely — the same ordering `/api/public/eik-check` uses.
 */
function readSupplied(input: SuppliedNumber):
    | { kind: FarmIdentityNumberKind; value: string; documentSeen: FarmIdentityDocumentKind | null }
    | { result: 'EIK_INVALID' | 'URN_INVALID' | 'URN_LOOKS_LIKE_EGN' } {
    if ('eik' in input) {
        const eik = input.eik.trim();
        return isValidEik(eik) ? { kind: 'EIK', value: eik, documentSeen: null } : { result: 'EIK_INVALID' };
    }
    if (carriesEgn(input.urn)) return { result: 'URN_LOOKS_LIKE_EGN' };
    const urn = normaliseUrn(input.urn);
    return isUrnShaped(urn)
        ? { kind: 'URN', value: urn, documentSeen: input.documentSeen }
        : { result: 'URN_INVALID' };
}

function alreadyDecided(status: string): VerifyOutcome {
    return { result: status === 'VERIFIED' ? 'ALREADY_VERIFIED' : 'ALREADY_DISPUTED' };
}

/** The claim changed after it was read: answer for what it is now. */
async function decidedMeanwhile(claimId: string, stillPending: VerifyOutcome): Promise<VerifyOutcome> {
    const now = await prisma.farmIdentityClaim.findUnique({ where: { id: claimId }, select: { status: true } });
    if (!now) return { result: 'NOT_FOUND' };
    // Still waiting means the farm corrected its number a moment ago, so the
    // one this reviewer has in hand is no longer the one claimed.
    return now.status === 'PENDING' ? stillPending : alreadyDecided(now.status);
}

export interface DisputeFarmClaimInput {
    claimId: string;
    /**
     * Why, for the audit trail. Not shown to the claiming farm. Refused when it
     * holds an ЕГН: the reviewer has the document open, and an audit entry can
     * be neither corrected nor removed.
     */
    reason: string;
    reviewedBy: string;
}

/**
 * Mark a claim DISPUTED without promoting it — the reviewer's "this is not
 * your farm" verdict, as distinct from the automatic collision case.
 *
 * Deliberately does NOT require the number. A reviewer who has established that
 * the claim is wrong may not have a correct number to supply, and demanding
 * one would make the refusal path harder than the approval path.
 *
 * The farm's owners are told that the number could not be confirmed, and what
 * to do next. They are not told the reason, which is a note between reviewers.
 */
export async function disputeFarmClaim(
    input: DisputeFarmClaimInput,
): Promise<{ result: 'DISPUTED' | 'NOT_FOUND' | 'ALREADY_VERIFIED' | 'REASON_LOOKS_LIKE_EGN' }> {
    if (carriesEgn(input.reason)) return { result: 'REASON_LOOKS_LIKE_EGN' };
    const at = new Date();
    const moved = await moveClaim(input.claimId, 'PENDING', { status: 'DISPUTED', disputedAt: at });
    if (!moved.claim) return { result: 'NOT_FOUND' };
    // A VERIFIED claim is not disputable here: unwinding one has to also
    // unwind the number on `FarmProfile` and whatever has been filed from it,
    // which must not happen because the list on the screen was out of date. A
    // УРН is withdrawn with `reopenFarmClaim`.
    if (!moved.done && moved.claim.status === 'VERIFIED') return { result: 'ALREADY_VERIFIED' };

    await auditClaimReview(moved.claim, input.reviewedBy, 'DISPUTED', { reason: input.reason });
    // Disputed already: a second reason for the trail, and no second email.
    if (moved.done) {
        const { id: claimId, tenantId, kind } = moved.claim;
        await tellOwnersClaimDecided({ tenantId, claimId, kind, outcome: 'DISPUTED', at });
    }
    return { result: 'DISPUTED' };
}

/**
 * Take a DISPUTED claim, or a VERIFIED one about a УРН, back to PENDING (OD76),
 * so that a mistake, by the farm or by a reviewer, is not the end of it. The
 * farm can then correct the number, which only a waiting claim allows.
 *
 * It promotes nothing: the claim goes back in the queue and is verified, or
 * disputed again, like any other.
 *
 * The VERIFIED case is for a УРН alone. It rests on a document sent by email,
 * with no register behind it, so a forged one can pass and would then keep out
 * the farmer whose number it is.
 */
export async function reopenFarmClaim(
    input: DisputeFarmClaimInput,
): Promise<{ result: 'REOPENED' | 'WITHDRAWN' | 'NOT_FOUND' | 'NOT_DISPUTED' | 'REASON_LOOKS_LIKE_EGN' }> {
    if (carriesEgn(input.reason)) return { result: 'REASON_LOOKS_LIKE_EGN' };
    const moved = await moveClaim(input.claimId, 'DISPUTED', { status: 'PENDING', disputedAt: null });
    if (!moved.claim) return { result: 'NOT_FOUND' };
    if (moved.done) {
        await auditClaimReview(moved.claim, input.reviewedBy, 'REOPENED', { reason: input.reason });
        return { result: 'REOPENED' };
    }
    if (!(await withdrawVerifiedUrn(moved.claim))) return { result: 'NOT_DISPUTED' };
    await auditClaimReview(moved.claim, input.reviewedBy, 'WITHDRAWN', { reason: input.reason });
    // Unlike a reopen, this takes away something the owners were told they have.
    const { id: claimId, tenantId, kind } = moved.claim;
    await tellOwnersClaimDecided({ tenantId, claimId, kind, outcome: 'WITHDRAWN', at: new Date() });
    return { result: 'WITHDRAWN' };
}

/** The claim and the number that verification wrote go together, as they came. */
async function withdrawVerifiedUrn({ id, tenantId, kind, status }: ReviewedClaim): Promise<boolean> {
    if (kind !== 'URN' || status !== 'VERIFIED') return false;
    return prisma.$transaction(async (tx) => {
        await lockFarmUrn(tx, tenantId);
        const { count } = await tx.farmIdentityClaim.updateMany({
            where: { id, tenantId, status: 'VERIFIED' },
            data: { status: 'PENDING', verifiedAt: null, documentSeen: null },
        });
        if (count === 0) return false;
        await tx.farmProfile.updateMany({ where: { tenantId }, data: { urn: null, version: { increment: 1 } } });
        return true;
    });
}

type ReviewedClaim = { id: string; tenantId: string; kind: FarmIdentityNumberKind; status: string };

/** Moves a claim only if it is still in `from`, so of two reviewers one does it. */
async function moveClaim(
    claimId: string,
    from: ClaimStatus,
    data: Prisma.FarmIdentityClaimUpdateManyMutationInput,
): Promise<{ claim: ReviewedClaim | null; done: boolean }> {
    const { count } = await prisma.farmIdentityClaim.updateMany({ where: { id: claimId, status: from }, data });
    const claim = await prisma.farmIdentityClaim.findUnique({
        where: { id: claimId },
        select: { id: true, tenantId: true, kind: true, status: true },
    });
    return { claim, done: count > 0 };
}

/**
 * Audit AFTER the commit, and never fatal.
 *
 * Same reasoning the register route records: the transition is durable before
 * the hash chain extends, and failing the response over a lost audit write
 * would leave an operator unable to tell whether the promotion happened. It is
 * logged loudly instead of swallowed, because a missing review entry breaks
 * the provenance story for a farm's verified identity.
 */
async function auditClaimReview(
    claim: Pick<ReviewedClaim, 'id' | 'tenantId' | 'kind'>,
    reviewedBy: string,
    outcome: string,
    extra: { reason?: string; documentSeen?: FarmIdentityDocumentKind } = {},
): Promise<void> {
    try {
        await appendAuditEntry({
            tenantId: claim.tenantId,
            userId: null,
            // PLATFORM_ADMIN, not USER: conflating a staff verification with a
            // farmer's own action would corrupt the provenance story for every
            // verified identity, which is the one thing this entry is for.
            actorType: 'PLATFORM_ADMIN',
            action: 'UPDATE',
            entity: 'FarmIdentityClaim',
            entityId: claim.id,
            detailsJson: { outcome, kind: claim.kind, reviewedBy, ...extra },
        });
    } catch (err) {
        logger.error('farm-identity-review.audit_failed', {
            component: 'farm-identity-review',
            event: 'claim_review_audit_failed',
            claimId: claim.id,
            outcome,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
