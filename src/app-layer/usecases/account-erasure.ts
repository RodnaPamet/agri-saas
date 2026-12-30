/**
 * Delete an account by pseudonymisation (P5.6b, #1597).
 *
 * ## The basis is Art 17(3)(b), and it decides what survives
 *
 * Owner ruling 2026-10-11: legal obligation. The DSA audit trail survives, so
 * `ContentReport.reporterUserId` keeps pointing at this `User` row and the row
 * itself is NOT deleted — only emptied of identifying content. A moderation
 * history stays answerable and repeat-abuse detection survives a
 * re-registration, and **erasure is therefore incomplete**, which the privacy
 * notice says in those words.
 *
 * ## Why the row survives rather than being deleted
 *
 * P5.1's four trust & safety tables carry no foreign key to `User`, precisely
 * so this stayed open: an FK would have forced an `onDelete`, and `Cascade`
 * would have destroyed the moderation record of a resolved case. So nothing
 * cascades, and the erasure is an UPDATE across enumerated columns — which is
 * why there is a registry and why a guard derives it from the DMMF.
 *
 * ## It works AROUND the hash chains, never through them
 *
 * `OrgAuditLog` and `PlatformAuditLog` are `RETAIN_ONLY`. Rewriting a row
 * inside a hash chain breaks verification for every entry after it, and
 * `platform_audit_log_immutable` would refuse the UPDATE anyway. #1597's real
 * exit criterion is that the chain still verifies AFTER an erasure, so the test
 * runs the verifier rather than checking the job returned.
 *
 * ## The pseudonym is per-user and random, and the mapping is kept nowhere
 *
 * Not a shared `deleted-user` sentinel, because `ExchangeThread` carries
 * `@@unique([listingId, inquirerUserId])` — two deleted people who both
 * enquired on one listing would collide. Random per erasure, stored nowhere, so
 * the overwritten rows are anonymised rather than merely pseudonymised; the
 * person stays identifiable only through the `RETAIN` columns, by design.
 *
 * ## Every erasable person column is REQUIRED, so NULL is not available
 *
 * Measured against the schema text: all thirteen are `String` with no `?`. A
 * DMMF probe reported them all nullable, which was wrong — Prisma 7 no longer
 * emits `isRequired`, so the property read as `undefined` for every field and
 * the probe returned the same answer whatever it was asked. Hence the two real
 * actions on the tenantless list, `DELETE_ROW` and `PSEUDONYMISE_COLUMN`, and
 * a registry that says which applies where.
 *
 * ## The tenant-scoped half (2026-12-22)
 *
 * `TENANT_SCOPED_PERSONAL_DATA` classifies every tenant-scoped person column:
 * `DELETE_ROW`, `NULL_COLUMN`, `KEEP` (a farm record), `REVOKE_SESSION` (a
 * session is revoked and stripped but kept — a missing row reads as not
 * revoked) and `END_MEMBERSHIP` (certificates copied into the ДНЕВНИК first,
 * then the membership cleared and ended, except a farm's only active owner).
 * Rows keyed by ADDRESS — outbox, invitations, verification tokens — go by
 * exact lower-cased equality. The exchange's contact text is cleared, and API
 * keys the person created are revoked, because a key acts in its creator's
 * name. `OTHER_PERSON_REFERENCES` records every other column that names or
 * reaches a person. The whole transaction has an explicit 60 s budget.
 */
import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import { keepAppleLinkOnTx } from '@/app-layer/usecases/apple-link';
import { PLATFORM_AUDIENCE_TYPES } from '@/app-layer/notifications/audience';
import { appendAuditEntry } from '@/lib/audit/audit-writer';
import { appendOrgAuditEntry } from '@/lib/audit/org-audit-writer';
import { withdrawFarmPublicationOnTx } from './public-farm-profile';
import { hashForLookupCandidates, isEncryptedValue } from '@/lib/security/encryption';
import { normaliseEmail } from '@/lib/auth/email-verification-code';
import { resolveOperationType } from '@/app-layer/usecases/field-operation';
import { lineCertificates } from '@/app-layer/reports/pdf/farm-record-diary';
import { isInBabhRegister } from '@/lib/operations/treatment-kind';
import { invalidateSuspensionCache } from '@/lib/auth/suspension';

import prisma from '@/lib/prisma';
import { lockUserRow } from '@/lib/db/user-row-lock';
import { invalidateDeletionPendingCache } from '@/lib/auth/deletion-pending';
import { logger } from '@/lib/observability/logger';
import { PERSONAL_DATA_REGISTRY, TENANT_SCOPED_PERSONAL_DATA } from '@/lib/privacy/personal-data-registry';
import type { DeletionInitiator, OrgRole } from '@prisma/client';
import { codedForbidden, internal } from '@/lib/errors/types';
import { getStorageProvider } from '@/lib/storage';
import { avatarStorageKey } from '@/lib/account/avatar';
import {
    farmsLeftWithoutAccountableOwnerOnTx,
    withdrawPagesWithoutAccountableOwnerOnTx,
} from './public-farm-profile';
import { DELETION_GRACE_DAYS } from '@/lib/privacy/deletion-grace';
import { GOOGLE_PROVIDER } from '@/app-layer/integrations/providers/google/token';
import { SHAREPOINT_PROVIDER } from '@/app-layer/integrations/providers/sharepoint/service';

/** How long a person has to change their mind. Owner ruling: 30 days. */
export { DELETION_GRACE_DAYS };

/** The columns that decide whether a pending erasure is the subject's to stop. */
export interface ErasureCancellability {
    readonly deletionRequestedAt: Date | null;
    readonly deletionRequestedBy: DeletionInitiator | null;
    readonly terminatedAt: Date | null;
    readonly pseudonymisedAt: Date | null;
}

/**
 * May THIS person stop the erasure pending on their own account?
 *
 * ## Why this is a function and not two spellings of a condition
 *
 * Two places need the answer and they must never disagree:
 *
 * - {@link cancelAccountDeletion}, which enforces it;
 * - `GET /api/auth/me`, which decides whether its 403 carries `erasesAt` —
 *   and `erasesAt` is what the phone turns into a «stop the deletion» button.
 *
 * When they disagree in the direction of the route being more generous, the
 * person is shown a date and a control, and the server then refuses: the
 * offer-then-refuse shape that #1671, #1667 and this predicate have each been
 * about in turn. It has now been reintroduced twice by adding a refusal signal
 * to the usecase and not to the route — first the initiator, then
 * `terminatedAt` — which is the argument for one callable rule rather than a
 * comment asking the next person to remember. Found by agrent-ios, on a PR
 * whose checks were green.
 *
 * ## The signals, and why each is separately necessary
 *
 * - `pseudonymisedAt` — past the point of no return; there is nothing left.
 * - `deletionRequestedAt` — nothing pending, so nothing to stop.
 * - `terminatedAt` — moderation finalised this account (#1654). Holds in the
 *   case the initiator misses: a person may ask to leave and be terminated
 *   afterwards, and `requestAccountDeletionOnTx` early-returns on an existing
 *   request without writing the initiator, so the row stays `SELF`.
 * - `deletionRequestedBy === 'MODERATION'` — whose erasure this is, which
 *   `liftSuspension` also reads to decide whether a reinstatement clears the
 *   erasure or leaves the person's own request standing.
 *
 * A NULL initiator reads as SELF: every row predating #1671 is a self-service
 * request, since termination→erasure only shipped in #1654.
 */
export function subjectMayCancelErasure(user: ErasureCancellability): boolean {
    if (user.pseudonymisedAt !== null) return false;
    if (user.deletionRequestedAt === null) return false;
    return user.terminatedAt === null && user.deletionRequestedBy !== 'MODERATION';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A transaction-capable client, so a caller already inside a transaction does
 * not make this reach for a second pool connection (#1191's P0.8 shape).
 */
type TxClient = Prisma.TransactionClient;

export interface ErasureOutcome {
    readonly userId: string;
    /** False when the row was already pseudonymised, or does not exist. */
    readonly applied: boolean;
    /** Rows deleted, per model. */
    readonly deleted: Readonly<Record<string, number>>;
    /** Rows whose person column was overwritten, per model. */
    readonly pseudonymised: Readonly<Record<string, number>>;
    /**
     * Models the erasure could NOT complete, with the reason.
     *
     * Not an error: the last-OWNER trigger legitimately refuses to leave an
     * organisation ownerless, and the right answer is to record that the
     * membership survived rather than to abandon the whole erasure. The `User`
     * row is emptied regardless, so a surviving membership names an anonymous
     * row.
     */
    readonly blocked: Readonly<Record<string, string>>;
    /** Certificates copied into the ДНЕВНИК before the membership was cleared. */
    readonly diary: DiaryCopyOutcome;
    /** The person's farm memberships: cleared, ended, and sole-owner rows kept. */
    readonly memberships: MembershipOutcome;
    /** API keys this person created, revoked because they act in their name. */
    readonly apiKeysRevoked: number;
    /** Farms that received an `AuditLog` row about this erasure. */
    readonly farmsAudited: number;
    /** Organisations this person was the only ORG_ADMIN of — left with none. */
    readonly orgsLeftWithoutAdmin: number;
    /** Organisations whose own log received an entry about this erasure. */
    readonly orgsAudited: number;
    /** Google / SharePoint connections this person authorised, switched off. */
    readonly connectionsDisabled: number;
    /** Access keys this person redeemed whose staff note was cleared. */
    readonly accessKeyNotesCleared: number;
}

/**
 * The Prisma delegate for a model name.
 *
 * A narrow cast at one place rather than thirteen typed branches. The registry
 * guard proves every name here resolves, because it derives them from the DMMF
 * — so a name that did not exist would fail that guard rather than throw here.
 */
type Delegate = {
    deleteMany: (args: unknown) => Promise<{ count: number }>;
    updateMany: (args: unknown) => Promise<{ count: number }>;
};

function delegateFor(tx: unknown, model: string): Delegate {
    const key = model.charAt(0).toLowerCase() + model.slice(1);
    return (tx as Record<string, Delegate>)[key];
}

/**
 * Erase one account.
 *
 * Idempotent: a row already carrying `pseudonymisedAt` is left alone, so a
 * second sweep cannot overwrite an anonymised row with a second pseudonym and
 * make the audit unreadable.
 */
export async function eraseAccount(userId: string): Promise<ErasureOutcome> {
    const deleted: Record<string, number> = {};
    const pseudonymised: Record<string, number> = {};
    const blocked: Record<string, string> = {};

    // Generated here and stored NOWHERE. This is the only place the mapping
    // from person to pseudonym exists, and it ceases to exist when this
    // function returns.
    const pseudonym = `erased-${randomUUID()}`;
    // The storage keys of this person's channel and DM attachments, collected
    // inside the transaction and deleted after COMMIT — see `clearAuthoredMedia`.
    let attachmentKeys: string[] = [];
    let diary: DiaryCopyOutcome = { entriesFilled: 0, linesFilled: 0 };
    let memberships: MembershipOutcome = { cleared: 0, ended: 0, soleOwnerKept: 0 };
    let apiKeysRevoked = 0;
    let farmsAudited = 0;
    let orgsLeftWithoutAdmin = 0;
    let orgsAudited = 0;
    let connectionsDisabled = 0;
    let accessKeyNotesCleared = 0;

    const applied = await prisma.$transaction(async (tx) => {
        // FIRST, and under a row lock: the sweep selected this account
        // earlier, outside any transaction, and a cancel (or a lifted
        // suspension) may have landed since. `cancelAccountDeletion` and
        // `liftSuspension` take the same lock first, so whichever commits
        // first wins and the other sees its result. Without it a cancel in
        // that window was silently overruled (screening, 2026-12-22).
        await lockUserRow(tx, userId);
        const existing = await tx.user.findUnique({
            where: { id: userId },
            // `email` is read BEFORE the tombstone below overwrites it: it is
            // the only key the e-mail outbox has for this person.
            select: { id: true, pseudonymisedAt: true, email: true, deletionRequestedAt: true },
        });
        if (!existing || existing.pseudonymisedAt) return false;
        // Still requested, and still past the grace period.
        const cutoff = new Date(Date.now() - DELETION_GRACE_DAYS * DAY_MS);
        if (!existing.deletionRequestedAt || existing.deletionRequestedAt >= cutoff) return false;
        // The address is the only key for the outbox, invitation and code rows
        // below. The PII middleware reads an address it cannot decrypt as NULL
        // (the column is required, so NULL means exactly that), and the field
        // extension would hand back the ciphertext; either matches none of
        // those rows, so the erasure would finish with them left behind.
        // Throwing rolls it back; the sweep records the attempt and retries.
        if (!existing.email || isEncryptedValue(existing.email)) {
            throw internal('account-erasure: the stored address could not be decrypted');
        }

        // BEFORE the registry loop, which overwrites the very authorship
        // columns these reads select by.
        attachmentKeys = await clearAuthoredMedia(tx, userId);
        // Same ordering reason: the exchange's free-text CONTACT and display
        // name are selected by the person columns the loop pseudonymises.
        await clearExchangeContactText(tx, userId);
        // An API key this person created authenticates AS them
        // (`ctx.userId = createdById`), so it stops working with them.
        const keys = await revokeCreatedApiKeys(tx, userId);
        apiKeysRevoked = keys.count;

        // The person's memberships as they are BEFORE anything below changes
        // them (screening, 2026-12-22). The per-farm audit row reports what
        // THIS run changed, so a farm the person left long ago, where nothing
        // moves, gets no row; and the farms they owned are read before their
        // own membership is ended.
        const before = await tx.tenantMembership.findMany({
            where: { userId },
            select: {
                id: true, tenantId: true, role: true, status: true,
                applicatorCertNo: true, applicatorCertUntil: true, agronomistName: true, agronomistCertNo: true,
            },
            // guardrail-allow: unbounded — one person's memberships, read once at erasure.
        });
        const perFarm = new Map<string, FarmChange>();
        const farm = (t: string) => {
            if (!perFarm.has(t)) {
                perFarm.set(t, {
                    membershipEnded: false, certificatesCleared: false, apiKeysRevoked: 0,
                    diaryEntriesFilled: 0, diaryLinesFilled: 0, connectionsDisabled: 0,
                });
            }
            return perFarm.get(t)!;
        };
        for (const [t, n] of keys.byTenant) farm(t).apiKeysRevoked = n;

        // BEFORE the membership is touched: the ДНЕВНИК reads this person's
        // certificates from the live membership for entries that carry no
        // copy of their own, so the copy is written first (owner ruling
        // 2026-12-22). Then the membership is cleared and ended.
        const copied = await copyCertificatesIntoDiary(tx, userId);
        diary = { entriesFilled: copied.entriesFilled, linesFilled: copied.linesFilled };
        for (const [t, n] of copied.filledByTenant) farm(t).diaryEntriesFilled = n;
        for (const [t, n] of copied.linesByTenant) farm(t).diaryLinesFilled = n;
        // The person's organisations, read before the loop below deletes the
        // memberships, each with whether it is left with no ORG_ADMIN. Nothing
        // refuses that (#3797): the same answer as for a farm's only owner,
        // whose erasure goes ahead too. The person was warned and offered the
        // handover; the count goes in the log so it is seen.
        const orgsLeft = await orgMembershipsToEnd(tx, userId);
        orgsLeftWithoutAdmin = orgsLeft.filter((o) => o.leftWithoutAdmin).length;
        memberships = await clearAndEndMemberships(tx, userId);

        // Which memberships THIS run ended: rows that were not REMOVED before
        // and are now. A farm left long ago is not reported as ended again.
        const endable = before.filter((m) => m.status !== 'REMOVED');
        const nowRemoved = new Set(
            endable.length === 0 ? [] : (await tx.tenantMembership.findMany({
                where: { id: { in: endable.map((m) => m.id) }, status: 'REMOVED' },
                select: { id: true },
                // guardrail-allow: unbounded — bounded by the person's memberships above.
            })).map((r) => r.id),
        );
        for (const m of before) {
            const f = farm(m.tenantId);
            f.membershipId = m.id;
            f.membershipEnded = nowRemoved.has(m.id);
            f.certificatesCleared = Boolean(m.applicatorCertNo || m.applicatorCertUntil || m.agronomistName || m.agronomistCertNo);
        }

        // A farm this person owned with NO other accountable owner — none
        // ACTIVE, or every other one suspended, leaving or erased — has nobody
        // left to answer for its public page: take it down now. ONE rule for
        // the suspension, the deletion request and the erasure
        // (`farmsLeftWithoutAccountableOwnerOnTx`), so the three cannot
        // disagree about which farm keeps its page.
        const owned = before.filter((m) => m.role === 'OWNER' && m.status === 'ACTIVE').map((m) => m.tenantId);
        const withoutOwner = await farmsLeftWithoutAccountableOwnerOnTx(tx, userId, owned);
        for (const t of await unpublishFarmPages(tx, withoutOwner)) farm(t).pageUnpublished = true;

        // Google / SharePoint connections this person authorised. The token
        // is THEIR account's (`completeGoogleConnect` stores the consenting
        // person's grant), so farm documents would go on being copied into
        // their private Drive after they are gone. Switched off and the
        // credential cleared; the row stays so the farm's admin sees it and
        // can reconnect with their own account.
        for (const [t, n] of await disableAuthorisedConnections(tx, userId)) {
            farm(t).connectionsDisabled = n;
            connectionsDisabled += n;
        }

        // An access key this person redeemed carries staff's note of who it
        // was for («Бележка (за кого е)») — usually their name — and is tied
        // one-to-one to their account through `usedById`. The row stays as
        // the platform's record of the grant; the note goes.
        accessKeyNotesCleared = (await tx.accessKey.updateMany({
            where: { usedById: userId, note: { not: null } },
            data: { note: null },
        })).count;
        pseudonymised.AccessKey = accessKeyNotesCleared;

        for (const entry of PERSONAL_DATA_REGISTRY) {
            if (!entry.action) continue;  // RETAIN — see the docblock.

            const delegate = delegateFor(tx, entry.model);

            // A model may name a person in more than one column —
            // `UserBlock` has blocker and blocked, `ExchangeBlock` has blocked
            // and creator. Each is handled, because classifying the model while
            // missing a column is the failure the registry guard catches one
            // level up.
            for (const column of entry.columns) {
                try {
                    if (entry.action === 'DELETE_ROW') {
                        const r = await delegate.deleteMany({ where: { [column]: userId } });
                        deleted[entry.model] = (deleted[entry.model] ?? 0) + r.count;
                    } else {
                        const r = await delegate.updateMany({
                            where: { [column]: userId },
                            data: { [column]: pseudonym },
                        });
                        pseudonymised[entry.model] =
                            (pseudonymised[entry.model] ?? 0) + r.count;
                    }
                } catch (err) {
                    // Recorded and rethrown. (This comment used to say the
                    // last-OWNER trigger guards organisations; it does not —
                    // `tenant_membership_last_owner_guard` is on
                    // TenantMembership only, which this loop never touches.
                    // An organisation's last ORG_ADMIN is deleted like any
                    // other member and counted in `orgsLeftWithoutAdmin`.)
                    //
                    // NOTE this is inside the transaction, so a Postgres error
                    // has already aborted it unless the statement was the only
                    // failure. Postgres has no savepoint here, which is why
                    // the sweep treats a blocked erasure as a retry rather
                    // than a partial success — see `runAccountErasureSweep`.
                    blocked[`${entry.model}.${column}`] =
                        err instanceof Error ? err.message : String(err);
                    throw err;
                }
            }
        }

        // The identifying content, emptied. The ROW stays.
        //
        // `email` takes a tombstone at an unroutable domain, and writing it is
        // ALSO what clears the lookup hash — `src/lib/security/pii-middleware.ts`
        // derives `data.emailHash = hashForLookup(data.email)` on every write
        // that sets `email`. So the stored hash becomes a hash of the
        // tombstone, the ORIGINAL address matches nothing, and the person can
        // register again.
        //
        // An explicit `emailHash: null` here would be dead code: the
        // middleware overrides it. I wrote one, and the test that caught it is
        // the one asserting the hash is gone — it received a hash of the
        // tombstone instead of null, which is the right OUTCOME by a mechanism
        // I had wrong.
        // The TENANT-SCOPED person data (2026-12-22): assistant conversations
        // (their turns go by the FK cascade), sessions, device tokens, native
        // credentials, settings, in-app notifications, and AiUsageEvent's
        // person column. Keyed on `userId`, which nothing above overwrites.
        // `KEEP` entries are farm records and are not touched.
        for (const entry of TENANT_SCOPED_PERSONAL_DATA) {
            // KEEP is a farm record; END_MEMBERSHIP is done above.
            if (entry.action === 'KEEP' || entry.action === 'END_MEMBERSHIP') continue;
            if (entry.action === 'REVOKE_SESSION') {
                // KEPT, revoked and stripped — see the registry entry. Two
                // writes: one strips every row, one stamps only the rows not
                // already revoked, so an earlier revocation keeps its reason.
                const stripped = await tx.userSession.updateMany({
                    where: { userId },
                    data: { ipAddress: null, userAgent: null },
                });
                await tx.userSession.updateMany({
                    where: { userId, revokedAt: null },
                    data: { revokedAt: new Date(), revokedReason: 'account:erased' },
                });
                pseudonymised[entry.model] = (pseudonymised[entry.model] ?? 0) + stripped.count;
                continue;
            }
            const delegate = delegateFor(tx, entry.model);
            for (const column of entry.columns) {
                if (entry.action === 'DELETE_ROW') {
                    const r = await delegate.deleteMany({ where: { [column]: userId } });
                    deleted[entry.model] = (deleted[entry.model] ?? 0) + r.count;
                } else {
                    const r = await delegate.updateMany({
                        where: { [column]: userId },
                        data: { [column]: null },
                    });
                    pseudonymised[entry.model] = (pseudonymised[entry.model] ?? 0) + r.count;
                }
            }
        }

        // The ADDRESS-keyed rows: the e-mail outbox (subject and body sent
        // there), pending invitations to it, and sign-in verification tokens.
        // None has a person column, so each is keyed on the address read
        // above, before the tombstone replaces it.
        //
        // EXACT equality on the lower-cased value, in SQL. Prisma's
        // `mode: 'insensitive'` compiles to ILIKE with the raw address, where
        // `_` and `%` are wildcards: `ivan_petrov@…` would also delete
        // `ivan.petrov@…`'s mail. `toEmail`, `TenantInvite.email`,
        // `OrgInvite.email` and `VerificationToken.identifier` are plaintext
        // columns, so the comparison reaches the stored value.
        //
        // Platform-audience mail (`PLATFORM_AUDIENCE_TYPES`, e.g. an insurance
        // lead) is ABOUT a farm and addressed to platform staff, so it is not
        // this person's even when their address is the staff one. Statements of
        // reasons never pass through the outbox (`statement-dispatch` sends
        // directly) and are retained under Art 17(3)(b).
        if (existing.email) {
            const address = existing.email;
            deleted.NotificationOutbox = await tx.$executeRaw`
                DELETE FROM "NotificationOutbox"
                WHERE lower("toEmail") = lower(${address})
                  AND NOT ("type"::text = ANY(${[...PLATFORM_AUDIENCE_TYPES]}::text[]))`;
            deleted.TenantInvite = await tx.$executeRaw`
                DELETE FROM "TenantInvite" WHERE lower("email") = lower(${address})`;
            deleted.OrgInvite = await tx.$executeRaw`
                DELETE FROM "OrgInvite" WHERE lower("email") = lower(${address})`;
            deleted.VerificationToken = await tx.$executeRaw`
                DELETE FROM "VerificationToken" WHERE lower("identifier") = lower(${address})`;
            // A pending sign-up code is keyed by an HMAC of the normalised
            // address; every candidate key (rotation) is tried.
            const codes = await tx.emailVerificationCode.deleteMany({
                where: { emailHash: { in: hashForLookupCandidates(normaliseEmail(address)) } },
            });
            deleted.EmailVerificationCode = codes.count;
            // A farm's compliance mailbox set to this person's own address.
            pseudonymised.TenantNotificationSettings = await tx.$executeRaw`
                UPDATE "TenantNotificationSettings" SET "complianceMailbox" = NULL
                WHERE lower("complianceMailbox") = lower(${address})`;
        }

        // One audit row per farm where this run changed something, LAST and
        // in farm-id order: each takes that farm's chain lock until COMMIT,
        // so the locks are held as briefly as possible and always taken in
        // the same order.
        farmsAudited = await auditErasurePerFarm(tx, userId, perFarm);
        orgsAudited = await auditErasurePerOrg(tx, userId, orgsLeft);

        // The two JSON preferences. Raw because a JSON NULL needs
        // `Prisma.DbNull`, a value import this module avoids.
        await tx.$executeRaw`
            UPDATE "User" SET "bottomTabOrder" = NULL, "newsTagPreferences" = NULL
            WHERE "id" = ${userId}`;
        await tx.user.update({
            where: { id: userId },
            data: {
                email: `${pseudonym}@erased.invalid`,
                name: null,
                // The profile picture's URL and the credential, which survived
                // until #3211: the row is kept on purpose (Art 17(3)(b)), the
                // person's identifying content and ability to sign in are not.
                image: null,
                passwordHash: null,
                // A consent is the person's own act; with the person gone it
                // records nothing about anyone (screening, 2026-12-22). The
                // HISTORY of it stays (`AiConsentEvent`, #3794), and this
                // clear adds no row to it: nobody turned a switch off.
                aiConsentAt: null,
                aiConsentVersion: null,
                // The person's preferences, back to their schema defaults: the
                // privacy notice says preferences are deleted. Nothing after
                // this point composes text in `uiLanguage`, and an erased
                // account is sent nothing.
                uiLanguage: 'bg',
                channelDigestOptIn: false,
                channelDigestSentOn: null,
                epordReminderEnabled: true,
                readReceiptsEnabled: true,
                navTrialLayout: null,
                // A fact about the address the tombstone replaces.
                isPrivateRelay: null,
                aiExtraDataConsentAt: null,
                aiExtraDataConsentVersion: null,
                voiceConsentAt: null,
                voiceConsentVersion: null,
                deletionRequestedAt: null,
                pseudonymisedAt: new Date(),
                // Any live credential is already gone with `Account` and
                // `AuthSession` above; the bump ends anything mid-flight.
                sessionVersion: { increment: 1 },
            },
        });

        return true;
    }, {
        // One person's rows across every farm, plus the diary copy: bounded,
        // but more than the 5 s interactive default was sized for. A timeout
        // rolls the whole erasure back and the sweep retries it.
        timeout: ERASURE_TX_TIMEOUT_MS,
        maxWait: ERASURE_TX_MAX_WAIT_MS,
    });

    // The avatar BYTES, after the commit (#3211) — a storage delete cannot be
    // rolled back. `GET /api/account/avatar/{userId}` served the picture to any
    // signed-in user after the account was reported erased. Best effort: a
    // failure here leaves an object nothing links to any more (`image` is
    // NULL), and is logged rather than failing a completed erasure.
    if (applied) {
        // The session gate refuses an erased account (`isAccountSuspended`
        // reads `pseudonymisedAt`); drop any cached "not suspended" verdict so
        // the refusal is immediate rather than after the cache TTL.
        await invalidateSuspensionCache(userId).catch(() => undefined);
        try {
            await getStorageProvider().delete(avatarStorageKey(userId));
        } catch (err) {
            logger.warn('account-erasure.avatar_delete_failed', {
                component: 'account-erasure', userId, error: err instanceof Error ? err.message : String(err),
            });
        }
        // The attachment BYTES, on the same terms as the avatar: after the
        // commit, best effort, and with nothing left pointing at them — the
        // columns were cleared inside the transaction.
        // A failed delete leaves bytes nothing points at, and nothing would
        // find them again: the keys are logged so an operator can remove
        // them by hand. A key is a storage locator, not content.
        const failedKeys: string[] = [];
        for (const key of attachmentKeys) {
            try {
                await getStorageProvider().delete(key);
            } catch {
                failedKeys.push(key);
            }
        }
        if (failedKeys.length > 0) {
            logger.warn('account-erasure.attachment_delete_failed', {
                component: 'account-erasure', userId,
                failed: failedKeys.length, total: attachmentKeys.length,
                storageKeys: failedKeys,
            });
        }
    }

    logger.info('account-erasure.completed', {
        component: 'account-erasure',
        userId,
        applied,
        // Counts only, never content.
        deleted,
        pseudonymised,
        blockedCount: Object.keys(blocked).length,
        diary,
        memberships,
        apiKeysRevoked,
        farmsAudited,
        orgsLeftWithoutAdmin,
        orgsAudited,
        connectionsDisabled,
        accessKeyNotesCleared,
    });

    return {
        userId, applied, deleted, pseudonymised, blocked, diary, memberships, apiKeysRevoked,
        farmsAudited, orgsLeftWithoutAdmin, orgsAudited, connectionsDisabled, accessKeyNotesCleared,
    };
}

/**
 * The exchange's free text that names or reaches this person, cleared before
 * the registry pseudonymises the columns these writes select by.
 *
 * `sellerDisplayName` is the public name on their listings, `sellerContact`
 * and `inquirerContact` the phone or address they chose to reveal to the other
 * farm on acceptance. The listings and inquiries themselves stay — they are
 * the counterparty's record too — but none of these three outlives the
 * person. All are nullable, and every reader already treats NULL as "not
 * given".
 */
async function clearExchangeContactText(tx: TxClient, userId: string): Promise<void> {
    await tx.exchangeListing.updateMany({
        where: { sellerUserId: userId },
        data: { sellerDisplayName: null, sellerContact: null },
    });
    await tx.exchangeInquiry.updateMany({
        where: { inquirerUserId: userId },
        data: { inquirerContact: null },
    });
}

/**
 * Revoke every API key this person created, and drop the last caller IP.
 *
 * `authenticateApiKey` builds its context with `userId: apiKey.createdById`,
 * so a key outliving its creator would go on acting in the name of an erased
 * account. Revoked rather than deleted: the row is the farm's record that a
 * key existed and when it stopped.
 */
async function revokeCreatedApiKeys(
    tx: TxClient, userId: string,
): Promise<{ count: number; byTenant: Map<string, number> }> {
    await tx.tenantApiKey.updateMany({ where: { createdById: userId }, data: { lastUsedIp: null } });
    const live = await tx.tenantApiKey.findMany({
        where: { createdById: userId, revokedAt: null },
        select: { id: true, tenantId: true },
        // guardrail-allow: unbounded — one person's own API keys, read once at erasure.
    });
    const byTenant = new Map<string, number>();
    if (live.length === 0) return { count: 0, byTenant };
    const r = await tx.tenantApiKey.updateMany({
        where: { id: { in: live.map((k) => k.id) }, revokedAt: null },
        data: { revokedAt: new Date() },
    });
    for (const k of live) byTenant.set(k.tenantId, (byTenant.get(k.tenantId) ?? 0) + 1);
    return { count: r.count, byTenant };
}

/** One organisation this person is about to leave. */
interface OrgLeft {
    readonly organizationId: string;
    readonly role: OrgRole;
    /** They were its ONLY ORG_ADMIN. */
    readonly leftWithoutAdmin: boolean;
}

/** This person's organisations, in id order — the order their logs are written in. */
async function orgMembershipsToEnd(tx: TxClient, userId: string): Promise<OrgLeft[]> {
    return tx.$queryRaw<OrgLeft[]>`
        SELECT m."organizationId", m."role"::text AS "role",
               (m."role" = 'ORG_ADMIN' AND NOT EXISTS (
                   SELECT 1 FROM "OrgMembership" o
                   WHERE o."organizationId" = m."organizationId" AND o."role" = 'ORG_ADMIN' AND o."userId" <> ${userId}
               )) AS "leftWithoutAdmin"
        FROM "OrgMembership" m WHERE m."userId" = ${userId} ORDER BY m."organizationId"`;
}

/**
 * One entry per organisation in its OWN log (#3924), on the erasure's
 * transaction like the farms' above, so a membership never ends without it.
 * Role, reason and id only: the chain is never rewritten, so a name or an
 * address put here would outlive the person for good.
 */
async function auditErasurePerOrg(tx: TxClient, userId: string, orgs: readonly OrgLeft[]): Promise<number> {
    for (const org of orgs) { // guardrail-allow: n+1 — one chained write per organisation, on the caller's transaction.
        await appendOrgAuditEntry(
            {
                organizationId: org.organizationId,
                actorUserId: null,
                actorType: 'SYSTEM',
                action: 'ORG_MEMBER_REMOVED',
                targetUserId: userId,
                detailsJson: {
                    previousRole: org.role,
                    reason: 'account_erased',
                    leftWithoutAdmin: org.leftWithoutAdmin,
                },
            },
            tx,
            { onCallerTransaction: true },
        );
    }
    return orgs.length;
}

/**
 * Withdraw the public page of each farm in `tenantIds` (the farms whose only
 * ACTIVE OWNER is being erased): `FarmBrand.published` off, the projected
 * `PublicFarmProfile` row deleted, `projectedHandle` cleared — the same three
 * writes a suspension makes, through the same helper
 * (`withdrawFarmPublicationOnTx`, #3759), on the erasure's transaction, so
 * there is one spelling of "take a farm page down". The handle stays reserved
 * on `FarmBrand`. Returns the farms that had a page.
 */
async function unpublishFarmPages(tx: TxClient, tenantIds: string[]): Promise<string[]> {
    if (tenantIds.length === 0) return [];
    // Which of these farms have a page that is public or switched on. Read
    // first so the per-farm audit row says truthfully whether anything moved.
    // Not a disclosure gate (nothing is shown from it), so a page a moderator
    // already took down is included: its owner's switch goes off too.
    const all = await tx.farmBrand.findMany({
        where: { tenantId: { in: tenantIds } },
        select: { tenantId: true, published: true, projectedHandle: true },
        // guardrail-allow: unbounded — at most one brand per farm the person solely owns.
    });
    const brands = all.filter((b) => b.published || b.projectedHandle !== null);
    // #3759's helper, with `unpublish: true`: the owner's switch goes off and
    // `removedByModerationAt` is NOT written — an erasure is not a moderation
    // decision, and nothing is being held down that a restore would lift.
    for (const b of brands) {
        // guardrail-allow: n+1 — one write per farm the erased person solely owned.
        await withdrawFarmPublicationOnTx(tx, b.tenantId, { unpublish: true });
    }
    return brands.map((b) => b.tenantId);
}

/** What the erasure changed in one farm, for its audit row. */
interface FarmChange {
    membershipId?: string;
    membershipEnded: boolean;
    certificatesCleared: boolean;
    apiKeysRevoked: number;
    diaryEntriesFilled: number;
    diaryLinesFilled: number;
    connectionsDisabled: number;
    pageUnpublished?: boolean;
}

function farmChanged(f: FarmChange): boolean {
    return f.membershipEnded || f.certificatesCleared || f.apiKeysRevoked > 0
        || f.diaryEntriesFilled > 0 || f.diaryLinesFilled > 0 || f.connectionsDisabled > 0
        || f.pageUnpublished === true;
}

/**
 * One `AuditLog` row per farm where the erasure CHANGED something
 * (screening, 2026-12-22), on the erasure's own transaction, in farm-id
 * order: the farm's members and admins can see that a member's access ended,
 * how many of their API keys stopped working, how many diary entries received
 * their certificates, and which connections they had authorised were switched
 * off. A farm where nothing moved — left long ago, nothing held — gets none.
 * Ids and counts only — never a name or an address, because the row outlives
 * the person.
 */
async function auditErasurePerFarm(
    tx: TxClient,
    userId: string,
    perFarm: Map<string, FarmChange>,
): Promise<number> {
    let written = 0;
    const farms = [...perFarm.entries()].filter(([, f]) => farmChanged(f)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [tenantId, f] of farms) { // guardrail-allow: n+1 — one chained write per farm, on the caller's transaction.
        await appendAuditEntry(
            {
                tenantId,
                userId: null,
                actorType: 'SYSTEM',
                entity: 'TenantMembership',
                entityId: f.membershipId ?? userId,
                action: 'MEMBER_ACCOUNT_ERASED',
                details: 'A member\'s account was erased at their request.',
                detailsJson: {
                    category: 'access',
                    summary: 'Member account erased',
                    targetUserId: userId,
                    after: {
                        membershipEnded: f.membershipEnded,
                        certificatesCleared: f.certificatesCleared,
                        apiKeysRevoked: f.apiKeysRevoked,
                        diaryEntriesFilled: f.diaryEntriesFilled,
                        diaryLinesFilled: f.diaryLinesFilled,
                        connectionsDisabled: f.connectionsDisabled,
                        publicPageUnpublished: f.pageUnpublished === true,
                    },
                },
            },
            tx as unknown as Parameters<typeof appendAuditEntry>[1],
            { onCallerTransaction: true },
        );
        written += 1;
    }
    return written;
}

/** Providers whose stored credential is a PERSON's delegated grant. */
const PERSON_AUTHORISED_PROVIDERS = [GOOGLE_PROVIDER, SHAREPOINT_PROVIDER];

/**
 * Switch off the Google and SharePoint connections this person authorised,
 * and clear their stored credential. Returns the count per farm.
 *
 * The link is the connection's creation audit row: `completeGoogleConnect`
 * and `completeSharePointConnect` create the row with the consenting person's
 * token and log `INTEGRATION_CONNECTION_CREATED` with their user id, in the
 * same transaction. Neither flow re-authorises an existing row in place (a
 * new consent is a new row), so the creator is the person whose grant the
 * row holds. The audit row is read, never written.
 */
async function disableAuthorisedConnections(tx: TxClient, userId: string): Promise<Map<string, number>> {
    const created = await tx.auditLog.findMany({
        where: { userId, entity: 'IntegrationConnection', action: 'INTEGRATION_CONNECTION_CREATED' },
        select: { entityId: true },
        // guardrail-allow: unbounded — the connections one person created, read once at erasure.
    });
    const byTenant = new Map<string, number>();
    if (created.length === 0) return byTenant;
    const live = await tx.integrationConnection.findMany({
        where: {
            id: { in: [...new Set(created.map((c) => c.entityId))] },
            provider: { in: PERSON_AUTHORISED_PROVIDERS },
            OR: [{ isEnabled: true }, { secretEncrypted: { not: null } }],
        },
        select: { id: true, tenantId: true },
        // guardrail-allow: unbounded — bounded by the rows above.
    });
    if (live.length === 0) return byTenant;
    await tx.integrationConnection.updateMany({
        where: { id: { in: live.map((c) => c.id) } },
        data: { isEnabled: false, secretEncrypted: null },
    });
    for (const c of live) byTenant.set(c.tenantId, (byTenant.get(c.tenantId) ?? 0) + 1);
    return byTenant;
}

/** The erasure transaction's budget: interactive default is 5 s. */
export const ERASURE_TX_TIMEOUT_MS = 60_000;
/** How long the erasure waits for a pool connection before giving up. */
export const ERASURE_TX_MAX_WAIT_MS = 10_000;

interface DiaryCopyResult extends DiaryCopyOutcome {
    /** Entries filled, per farm — for the per-farm audit row. */
    readonly filledByTenant: Map<string, number>;
    /** Per farm, the lines that received the certificates on the line. */
    readonly linesByTenant: Map<string, number>;
}

interface DiaryCopyOutcome {
    /** Diary entries that received this person's certificates. */
    readonly entriesFilled: number;
    /**
     * This person's register lines with NO journal entry, in any status, which received
     * the certificates on the line itself (`OperationParcel.certificatesJson`).
     * Creating an entry to hold them was measured and has visible effects
     * elsewhere (a recap, a briefing count), so the line carries them instead.
     */
    readonly linesFilled: number;
}

/**
 * Freeze into the diary what it prints from this person's membership, before
 * the membership is cleared (owner rulings 2026-12-22: "copy to the diary,
 * then remove"; #3801 / #3803 for the print rule).
 *
 * The ДНЕВНИК prints a spray line's certificates with `lineCertificates`
 * (`farm-record-diary.ts`): what was saved with the treatment never changes,
 * and anything not saved — an absent key, an explicit `null`, an empty
 * string — is filled from the CURRENT membership of the line's applicator
 * (the task assignee, else whoever completed the line last), the agronomist's name
 * and number as one pair. Erasure clears that membership, so each entry the
 * diary could read is rewritten to hold what `lineCertificates` gives for it
 * now. The same function decides both, so there is no second copy of the
 * rule, and what prints the moment before erasure prints after it. A saved
 * value is never changed, because `lineCertificates` returns it unchanged.
 *
 *   - Lines: register lines of ANY status, task not deleted, in farms where
 *     this person's membership holds anything, whose applicator is this
 *     person. A reopened line does not print today, but completing it again
 *     after the erasure keeps what its entry holds (`markOperationParcel`),
 *     so its entry is copied too.
 *   - Entries: the line's `INPUT_APPLICATION` entries holding a snapshot
 *     object, each against its own snapshot; when the line has none, every
 *     entry (the diary then prints the membership alone).
 *   - A line with NO entry, in any status, holds the copy on the line
 *     itself (`OperationParcel.certificatesJson`), which the diary reads
 *     after an entry's snapshot and before the membership. Completing the
 *     line later with another applicator removes it (`markOperationParcel`).
 *
 * The copy is frozen: re-completing or correcting the line later keeps it
 * (`markOperationParcel` keeps an erased applicator's prior snapshot).
 *
 * Neither `conditionsJson` nor the three membership columns are in
 * `ENCRYPTED_FIELDS`, so this transaction needs no farm key.
 */
async function copyCertificatesIntoDiary(tx: TxClient, userId: string): Promise<DiaryCopyResult> {
    const filledByTenant = new Map<string, number>();
    const linesByTenant = new Map<string, number>();
    const members = await tx.tenantMembership.findMany({
        where: { userId },
        select: { tenantId: true, applicatorCertNo: true, agronomistName: true, agronomistCertNo: true },
        // guardrail-allow: unbounded — one person's memberships, read once at erasure.
    });
    const memberByTenant = new Map(
        members
            .filter((m) => m.applicatorCertNo || m.agronomistName || m.agronomistCertNo)
            .map((m) => [m.tenantId, m] as const),
    );
    if (memberByTenant.size === 0) {
        return { entriesFilled: 0, linesFilled: 0, filledByTenant, linesByTenant };
    }
    const tenantIds = [...memberByTenant.keys()];

    // The applicator is the assignee, else whoever completed the line LAST
    // (`completedByUserId`) — the rule the diary prints by (#3809). So: lines
    // assigned to this person, plus unassigned lines this person completed.
    // The author of the journal entry is NOT the applicator: completing a
    // reopened line keeps the entry, so its author can be somebody else.
    // Assigned lines in ANY status: a reopened line keeps its entry, and
    // completing it again after the erasure keeps what that entry holds. An
    // unassigned line reopened before the erasure has no completer, and the
    // next person to complete it snapshots their own certificates.
    const lineWhere = { tenantId: { in: tenantIds } };
    const lineSelect = {
        id: true, tenantId: true, status: true, certificatesJson: true,
        task: { select: { operationType: true, title: true } },
    } as const;
    const assigned = await tx.operationParcel.findMany({
        where: { ...lineWhere, task: { assigneeUserId: userId, deletedAt: null } },
        select: lineSelect,
        // guardrail-allow: unbounded — one person's assigned lines, read once at erasure.
    });
    const completed = await tx.operationParcel.findMany({
        where: { ...lineWhere, completedByUserId: userId, task: { assigneeUserId: null, deletedAt: null } },
        select: lineSelect,
        // guardrail-allow: unbounded — the unassigned lines this person completed, read once at erasure.
    });
    const byId = new Map<string, (typeof assigned)[number]>();
    for (const l of [...assigned, ...completed]) byId.set(l.id, l);
    const lines = [...byId.values()].filter((l) => isInBabhRegister(resolveOperationType(l.task)));
    if (lines.length === 0) {
        return { entriesFilled: 0, linesFilled: 0, filledByTenant, linesByTenant };
    }
    const tenantByLine = new Map(lines.map((l) => [l.id, l.tenantId]));

    const entries = await tx.logEntry.findMany({
        where: { type: 'INPUT_APPLICATION', operationParcelId: { in: lines.map((l) => l.id) } },
        select: { id: true, tenantId: true, operationParcelId: true, conditionsJson: true },
        // guardrail-allow: unbounded — bounded by the lines above.
    });
    const isSnapshot = (v: unknown): v is Record<string, unknown> =>
        v != null && typeof v === 'object' && !Array.isArray(v);
    const withEntry = new Set(entries.map((e) => e.operationParcelId));
    // Any status: a line still pending or reopened at the erasure, completed
    // later with this person still its applicator, prints what is saved here.
    const withoutEntry = lines.filter((l) => !withEntry.has(l.id));
    // The diary reads a snapshot object when the line has one; an entry
    // without one is then never read, so it is left alone.
    const snapshotted = new Set(
        entries.filter((e) => isSnapshot(e.conditionsJson)).map((e) => e.operationParcelId),
    );

    let entriesFilled = 0;
    for (const e of entries) {
        if (!e.operationParcelId) continue;
        // Same farm as its line: the diary reads both under one tenant.
        if (tenantByLine.get(e.operationParcelId) !== e.tenantId) continue;
        const member = memberByTenant.get(e.tenantId);
        if (!member) continue;
        const own = isSnapshot(e.conditionsJson) ? e.conditionsJson : null;
        if (!own && snapshotted.has(e.operationParcelId)) continue;
        const printed = lineCertificates(own ?? undefined, member);
        if (
            own
            && own.operatorCertNo === printed.operatorCertNo
            && own.agronomistName === printed.agronomistName
            && own.agronomistCertNo === printed.agronomistCertNo
        ) continue;  // Already holds what prints.
        // A JSON write per row cannot be one updateMany; the rows are already
        // bounded by the person's own lines.
        await tx.logEntry.update({
            where: { id: e.id },
            data: { conditionsJson: { ...(own ?? {}), ...printed } as Prisma.InputJsonObject },
            select: { id: true },
        });
        entriesFilled += 1;
        filledByTenant.set(e.tenantId, (filledByTenant.get(e.tenantId) ?? 0) + 1);
    }

    // A line with no entry: the ДНЕВНИК prints it (or will, once it is done)
    // from the membership, which is about to be cleared. Save what it printed on the line itself,
    // read by the diary after an entry's snapshot and before the membership.
    let linesFilled = 0;
    for (const l of withoutEntry) {
        const member = memberByTenant.get(l.tenantId);
        if (!member) continue;
        const saved = isSnapshot(l.certificatesJson) ? l.certificatesJson : null;
        const printed = lineCertificates(saved ?? undefined, member);
        if (
            saved
            && saved.operatorCertNo === printed.operatorCertNo
            && saved.agronomistName === printed.agronomistName
            && saved.agronomistCertNo === printed.agronomistCertNo
        ) continue;
        await tx.operationParcel.update({
            where: { id: l.id },
            data: { certificatesJson: printed as Prisma.InputJsonObject },
            select: { id: true },
        });
        linesFilled += 1;
        linesByTenant.set(l.tenantId, (linesByTenant.get(l.tenantId) ?? 0) + 1);
    }

    return { entriesFilled, linesFilled, filledByTenant, linesByTenant };
}

interface MembershipOutcome {
    readonly cleared: number;
    readonly ended: number;
    /** Memberships kept because this person is the farm's only ACTIVE OWNER. */
    readonly soleOwnerKept: number;
}

/**
 * Clear the person's certificate fields on every farm membership, and end
 * every membership except one that is a farm's only ACTIVE OWNER (owner
 * ruling 2026-12-22).
 *
 * The exception is the last-OWNER trigger: ending that membership would raise
 * P0001, abort the transaction and make the erasure a retry for ever. The row
 * stays ACTIVE with its certificate fields and Entra-gate stamp cleared, and names an emptied User row.
 * (A sole owner of a farm with other members is warned and offered a handover
 * before asking to delete; erasure never waits for it.)
 */
async function clearAndEndMemberships(tx: TxClient, userId: string): Promise<MembershipOutcome> {
    const cleared = await tx.tenantMembership.updateMany({
        where: { userId },
        // `entraGateDeniedAt` too: a fact about this person's access, and
        // the only row that keeps it is a sole owner's emptied one.
        data: { applicatorCertNo: null, applicatorCertUntil: null, agronomistName: null, agronomistCertNo: null, entraGateDeniedAt: null },
    });
    const ended = await tx.$executeRaw`
        UPDATE "TenantMembership" tm
        SET "status" = 'REMOVED', "deactivatedAt" = COALESCE(tm."deactivatedAt", NOW()), "updatedAt" = NOW()
        WHERE tm."userId" = ${userId}
          AND tm."status" <> 'REMOVED'
          AND NOT (
              tm."role" = 'OWNER' AND tm."status" = 'ACTIVE'
              AND (SELECT count(*) FROM "TenantMembership" o
                   WHERE o."tenantId" = tm."tenantId" AND o."role" = 'OWNER' AND o."status" = 'ACTIVE') = 1
          )`;
    const soleOwnerKept = await tx.tenantMembership.count({
        where: { userId, role: 'OWNER', status: 'ACTIVE' },
    });
    return { cleared: cleared.count, ended, soleOwnerKept };
}

/**
 * What the registry's column actions cannot express on the person's channel
 * posts and direct messages (P11.9, owner ruling 2026-12-21).
 *
 * The registry pseudonymises `ChannelPost.authorUserId` and
 * `DirectMessage.senderUserId`, which leaves two things that still identify
 * the person:
 *
 *   - `ChannelPost.authorTenantId` renders the author's FARM name under every
 *     post, and a farm's registered name can be a sole trader's own name
 *     (OD2) — so "attributed to nobody" was not true while it stayed. It is
 *     NULLed; the post then renders with no author line at all.
 *   - Photos and voice notes. The words are kept (a channel post is a
 *     statement made to a group; a DM body is the counterparty's record too),
 *     but a photograph or a voice is a different class of personal data — a
 *     voice in particular identifies its speaker without any name attached.
 *     The four attachment columns are cleared (`*_attachment_complete` is
 *     all-or-nothing) and the keys returned so the bytes can be deleted after
 *     COMMIT.
 *
 * A post or message that was ONLY an attachment would then say nothing,
 * which `channel_post_says_something` / `direct_message_says_something`
 * refuse — so such a row is marked `deletedAt` first, which every reader
 * already renders as a removed item. Raw SQL is not needed: the encrypted
 * DM `body` is not touched, so the extension has nothing to do.
 */
async function clearAuthoredMedia(tx: TxClient, userId: string): Promise<string[]> {
    const now = new Date();
    const posts = await tx.channelPost.findMany({
        where: { authorUserId: userId, attachmentKey: { not: null } },
        select: { attachmentKey: true },
        // guardrail-allow: unbounded — one person's own posts, read once at erasure.
    });
    const messages = await tx.directMessage.findMany({
        where: { senderUserId: userId, attachmentKey: { not: null } },
        select: { attachmentKey: true },
        // guardrail-allow: unbounded — one person's own messages, read once at erasure.
    });

    await tx.channelPost.updateMany({
        where: {
            authorUserId: userId, attachmentKey: { not: null }, body: null,
            deletedAt: null, removedByModerationAt: null, autoHiddenAt: null,
        },
        data: { deletedAt: now },
    });
    await tx.channelPost.updateMany({
        where: { authorUserId: userId, attachmentKey: { not: null } },
        data: {
            attachmentKey: null, attachmentMime: null, attachmentBytes: null,
            attachmentSha256: null, attachmentDurationMs: null,
        },
    });
    await tx.channelPost.updateMany({
        where: { authorUserId: userId, authorTenantId: { not: null } },
        data: { authorTenantId: null },
    });
    // The DM half of the same reasoning (owner ruling 2026-12-22): the farm
    // this person spoke AS in each conversation renders beside their messages
    // for the counterparty, so it goes with the name. Before the registry
    // overwrites `userId`, which is the column this selects by.
    await tx.conversationParticipant.updateMany({
        where: { userId, farmTenantId: { not: null } },
        data: { farmTenantId: null },
    });

    await tx.directMessage.updateMany({
        where: {
            senderUserId: userId, attachmentKey: { not: null },
            body: null, linkUrl: null, deletedAt: null,
        },
        data: { deletedAt: now },
    });
    await tx.directMessage.updateMany({
        where: { senderUserId: userId, attachmentKey: { not: null } },
        data: {
            attachmentKey: null, attachmentMime: null, attachmentBytes: null,
            attachmentSha256: null,
        },
    });

    return [...posts, ...messages]
        .map((r) => r.attachmentKey)
        .filter((k): k is string => k != null);
}

/**
 * Accounts whose grace period has run out.
 *
 * `pseudonymisedAt IS NULL` is half the predicate, so a completed erasure is
 * simply not selected again — the same "the queue IS the absence of a marker"
 * shape as `statement-dispatch` and `notice-score`.
 */
export async function findAccountsDueForErasure(limit: number): Promise<string[]> {
    const cutoff = new Date(Date.now() - DELETION_GRACE_DAYS * DAY_MS);
    const rows = await prisma.user.findMany({
        where: {
            deletionRequestedAt: { lt: cutoff, not: null },
            pseudonymisedAt: null,
        },
        // FEWEST failed attempts first (#2574's shape), then oldest request
        // first: somebody who asked a month ago has waited longest for an
        // answer. Without the first key, an erasure the last-OWNER trigger
        // refuses every day kept its slot at the front of every batch, and
        // once a batch's worth of them existed nobody newer was ever erased.
        orderBy: [{ erasureAttempts: 'asc' }, { deletionRequestedAt: 'asc' }],
        take: limit,
        select: { id: true },
    });
    return rows.map((r) => r.id);
}

/**
 * Record that the sweep tried this account and was refused (#2574's shape).
 *
 * Written OUTSIDE the erasure's transaction, which has already rolled back —
 * otherwise the record would roll back with it. Never throws: failing to note
 * a failure must not stop the rest of the batch, and the account is then
 * simply tried again in its old place.
 *
 * There is no terminal state, deliberately. A blocked erasure is waiting on a
 * human (a database trigger or constraint refused the erasure), and once that is resolved
 * the next run must still pick it up; it just no longer goes first.
 */
export async function recordErasureBlocked(userId: string, now: Date = new Date()): Promise<void> {
    try {
        await prisma.user.updateMany({
            where: { id: userId, pseudonymisedAt: null },
            data: { erasureAttempts: { increment: 1 }, erasureLastAttemptAt: now },
        });
    } catch (err) {
        logger.warn('account-erasure.record_blocked_failed', {
            component: 'account-erasure',
            userId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

export interface DeletionRequestResult {
    readonly applied: boolean;
    readonly alreadyRequested: boolean;
    /** When the erasure will run, so the UI can say it. */
    readonly erasesAt: string | null;
    readonly sessionsRevoked: number;
    /**
     * How many ACTIVE listings were withheld from other farms (#1655).
     *
     * Reported rather than inferred: the privacy notice promises the account
     * stops being visible, and a request that suppressed zero listings when
     * the person had some is the failure worth seeing in a log. Zero is also
     * the correct answer for somebody who sells nothing.
     */
    readonly listingsSuppressed: number;
}

/**
 * Ask for deletion: the FREEZE.
 *
 * Owner ruling — frozen but recoverable, over a visible grace period. A person
 * who asked to be deleted stops appearing to other farms immediately rather
 * than keeping on showing up in live negotiations for a month; the 30 days
 * protects them from an impulse or a compromised account, not the other way
 * round.
 *
 * Sessions are revoked here, which is also what makes recovery coherent: the
 * person has to sign in again, and signing in is where they are offered the
 * cancellation. `sessionVersion` is bumped and the live `UserSession` rows are
 * stamped, exactly as P5.9's suspension does — the two share the mechanism
 * while deliberately not sharing the column.
 */
/**
 * The freeze, on a caller-supplied transaction.
 *
 * Exists for `actOnNotice`, which is deliberately ONE transaction: calling the
 * wrapper below from inside it would reach for a second pool connection, which
 * is the #1191 P0.8 deadlock shape. Same split as `suspendAccountOnTx`.
 */
/**
 * Withhold the person's listings from other farms, restorably (#1655).
 *
 * ## This is what makes the privacy notice true
 *
 * `privacy.deleteRequest` tells people, in both locales, that their account
 * "stops being visible to other farms straight away". Until this landed that
 * sentence was false: the request wrote `deletionRequestedAt`, bumped
 * `sessionVersion` and revoked sessions, and nothing read the column outside
 * the erasure path — so ACTIVE listings stayed in the marketplace and inbound
 * inquiries kept arriving for the full 30 days.
 *
 * ## `status: 'ACTIVE'` in the WHERE is the whole correctness argument
 *
 * The restore clears every row this column marks, so the suppression must mark
 * ONLY rows it is responsible for hiding. A listing the seller had already
 * WITHDRAWN themselves, or one FULFILLED or EXPIRED, is left alone — otherwise
 * cancelling would resurrect listings the person had deliberately taken down,
 * which is a worse outcome than the bug this fixes. That asymmetry is where I
 * expect a future refactor to break, so it is asserted directly.
 *
 * Idempotent via `suppressedForDeletionAt: null`: asking twice does not restamp,
 * matching `deletionRequestedAt`'s own rule that a second request must not
 * restart the clock.
 */
async function suppressListingsForDeletion(
    tx: TxClient,
    userId: string,
    now: Date,
): Promise<number> {
    const r = await tx.exchangeListing.updateMany({
        where: { sellerUserId: userId, status: 'ACTIVE', suppressedForDeletionAt: null },
        data: { suppressedForDeletionAt: now },
    });
    return r.count;
}

/**
 * Put them back, exactly (#1655).
 *
 * Keyed on the column rather than on `status`, so it restores precisely the set
 * `suppressListingsForDeletion` hid and nothing else. Setting every one of the
 * person's listings ACTIVE would be the obvious-looking implementation and is
 * the bug described above.
 *
 * The rows come back with their original `status` because suppression never
 * touched it — which is the reason the hiding is a separate column and not a
 * fifth `ExchangeListingStatus` value.
 *
 * Exported for `liftSuspension`: reversing a closure stops the erasure, so it
 * owes the same restore this cancel does (#3863).
 */
export async function restoreListingsAfterCancel(tx: TxClient, userId: string): Promise<number> {
    const r = await tx.exchangeListing.updateMany({
        where: { sellerUserId: userId, suppressedForDeletionAt: { not: null } },
        data: { suppressedForDeletionAt: null },
    });
    return r.count;
}

export async function requestAccountDeletionOnTx(
    tx: TxClient,
    userId: string,
    /**
     * WHO asked. REQUIRED — no default, deliberately (#1671).
     *
     * A default would make the distinction optional at the very call site that
     * has to get it right, and the failure is silent: a termination recorded
     * as `SELF` becomes cancellable by its subject, which is the defect this
     * column exists to close. TypeScript refusing the call is the cheapest
     * possible reminder.
     */
    initiator: DeletionInitiator,
    /** When it was asked. Another time only for a request re-applied after a restore (#3762). */
    now: Date = new Date(),
): Promise<DeletionRequestResult> {
    const existing = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, deletionRequestedAt: true, pseudonymisedAt: true },
    });
    if (!existing || existing.pseudonymisedAt) {
        return {
            applied: false, alreadyRequested: false, erasesAt: null,
            sessionsRevoked: 0, listingsSuppressed: 0,
        };
    }
    if (existing.deletionRequestedAt) {
        return {
            applied: true,
            alreadyRequested: true,
            erasesAt: new Date(
                existing.deletionRequestedAt.getTime() + DELETION_GRACE_DAYS * DAY_MS,
            ).toISOString(),
            sessionsRevoked: 0,
            listingsSuppressed: 0,
        };
    }

    await tx.user.update({
        where: { id: userId },
        data: {
            deletionRequestedAt: now,
            deletionRequestedBy: initiator,
            sessionVersion: { increment: 1 },
        },
    });
    const revoked = await tx.userSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now },
    });
    // In the SAME transaction as the request, so a rolled-back request cannot
    // leave listings hidden with nothing recording why.
    const listingsSuppressed = await suppressListingsForDeletion(tx, userId, now);
    // The other half of "stops being visible to other farms straight away"
    // (2026-12-22): a farm page this person alone answers for — its text, its
    // logo and its photos — leaves public view in the same transaction.
    await withdrawPagesWithoutAccountableOwnerOnTx(tx, userId, 'owner_deletion_requested');

    return {
        applied: true,
        alreadyRequested: false,
        erasesAt: new Date(now.getTime() + DELETION_GRACE_DAYS * DAY_MS).toISOString(),
        sessionsRevoked: revoked.count,
        listingsSuppressed,
    };
}

/**
 * Whether the person has a deletion pending, when it runs, and whether they may
 * cancel it — for the web deletion screen and `/suspended`. The date is the
 * same arithmetic `/api/auth/me` returns as `deletion`, from the same
 * constant, so the two cannot name different dates; `cancellable` is
 * {@link subjectMayCancelErasure}, the rule `cancelAccountDeletion` enforces,
 * so a screen never offers a cancel the server refuses (a moderation closure).
 */
export async function getAccountDeletionState(
    userId: string,
): Promise<{ requestedAt: string; erasesAt: string; cancellable: boolean } | null> {
    const row = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            deletionRequestedAt: true,
            pseudonymisedAt: true,
            terminatedAt: true,
            deletionRequestedBy: true,
        },
    });
    if (!row?.deletionRequestedAt) return null;
    return {
        requestedAt: row.deletionRequestedAt.toISOString(),
        erasesAt: new Date(row.deletionRequestedAt.getTime() + DELETION_GRACE_DAYS * DAY_MS).toISOString(),
        cancellable: subjectMayCancelErasure(row),
    };
}

export async function requestAccountDeletion(userId: string): Promise<DeletionRequestResult> {
    // DELEGATES rather than repeating the body, and that is a fix as much as a
    // tidy-up. This function was a near-verbatim copy of
    // `requestAccountDeletionOnTx` differing only in opening the transaction,
    // so #1655's listing suppression would have landed in one path and not the
    // other — a moderator-driven termination freezing listings while a
    // self-service request did not, or the reverse. "Two spellings of one
    // policy" is how this repo has repeatedly ended up with a control enforced
    // on one path only.
    // SELF: this is the self-service route. The moderator path is
    // `actOnNotice`, which passes MODERATION (#1671).
    const result = await prisma.$transaction((tx) =>
        requestAccountDeletionOnTx(tx, userId, 'SELF'),
    );

    // AFTER the commit and DIRECTLY awaited, not through `afterCommit`.
    // `afterCommit` only defers when a scope is open, and a scope is opened by
    // the `db-context.ts` helpers rather than by a bare `prisma.$transaction` —
    // which is what this uses. #1619 shipped that mistake and the effect fired
    // un-awaited; the measured symptom there was zero rows written.
    if (result.applied && !result.alreadyRequested) {
        await invalidateDeletionPendingCache(userId);
    }
    return result;
}

/**
 * Change your mind.
 *
 * Clears the freeze. Does NOT restore the revoked sessions — reinstatement
 * returns the ability to sign in, not credentials that may since have been
 * shared, which is the same one-way rule `liftSuspension` follows.
 *
 * ## A MODERATION-initiated erasure is refused here, not at the route
 *
 * Termination finalises (owner ruling on #1654), so its subject may not undo
 * it. That is a property of the erasure rather than of one HTTP surface, so
 * the rule lives in the usecase and any future caller inherits it — a second
 * cancel path deciding this for itself is how a control ends up enforced on
 * one route only, which this repo has paid for repeatedly.
 *
 * It refuses on the INITIATOR, not on `suspendedAt`. Until #1671 the only
 * thing stopping a self-undo was the cancel route refusing a suspended
 * account, which is a side effect of a different control rather than a
 * property of this one — and #1667 removed that control with every required
 * check green, because nothing asserted the protection directly.
 *
 * A distinct code, not `ACCOUNT_SUSPENDED`: that one invites an appeal, and an
 * appeal would not restore anything here.
 */
export async function cancelAccountDeletion(
    userId: string,
): Promise<{ applied: boolean; wasRequested: boolean; listingsRestored?: number }> {
    const result = await prisma.$transaction(async (tx) => {
        // The erasure's lock, taken first: a cancel racing the sweep either
        // commits before it (and the sweep sees no request) or waits for it
        // (and sees `pseudonymisedAt`). See `eraseAccount`.
        await lockUserRow(tx, userId);
        const existing = await tx.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                deletionRequestedAt: true,
                deletionRequestedBy: true,
                terminatedAt: true,
                pseudonymisedAt: true,
            },
        });
        // Past the point of no return: there is nothing left to cancel, and
        // saying so is better than pretending it worked.
        if (!existing || existing.pseudonymisedAt) {
            return { applied: false, wasRequested: false };
        }
        if (!existing.deletionRequestedAt) return { applied: true, wasRequested: false };

        // TWO signals, and neither is alone load-bearing.
        //
        // `terminatedAt` is the one that holds in the case the other misses: a
        // person may ask to leave and be terminated afterwards, and
        // `requestAccountDeletionOnTx` early-returns on an existing request
        // without writing the initiator — so the row stays `SELF` and this
        // cancel would have been allowed, leaving the account terminated,
        // suspended and with no erasure at all. Found by agrent-ios.
        //
        // The initiator check stays because it answers a different question —
        // whose erasure this is — and `liftSuspension` reads it to decide
        // whether a reinstatement clears the erasure or leaves the person's own
        // request standing.
        //
        // A NULL initiator reads as SELF: every row predating #1671 is a
        // self-service request.
        //
        // Routed through the shared predicate rather than spelled again here.
        // The two early returns above have already excluded its other two
        // signals, so at this point `!subjectMayCancelErasure` is exactly the
        // condition this used to test inline — and `/api/auth/me` now reads the
        // same function, so a third signal cannot reach one and miss the other.
        if (!subjectMayCancelErasure(existing)) {
            // #1677 — the fallback was the code itself.
            throw codedForbidden('ACCOUNT_TERMINATED', 'Your account has been closed.');
        }

        await tx.user.update({ where: { id: userId }, data: { deletionRequestedAt: null } });
        // They may be signing in with Apple again: no later try may end that.
        await keepAppleLinkOnTx(tx, userId);
        const listingsRestored = await restoreListingsAfterCancel(tx, userId);
        return { applied: true, wasRequested: true, listingsRestored };
    });

    // AFTER the commit, directly awaited — see `requestAccountDeletion` for why
    // this is not `afterCommit`. This is the edge where a lost invalidation is
    // least forgivable: the person has just recovered their account and would
    // otherwise stay frozen for the remainder of the TTL while watching.
    if (result.wasRequested) {
        await invalidateDeletionPendingCache(userId);
    }
    return result;
}
