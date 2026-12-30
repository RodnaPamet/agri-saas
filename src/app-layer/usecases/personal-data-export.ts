/**
 * Export everything we hold about one person (P5.6, #1597).
 *
 * ## Why this runs PRIVILEGED, and what that puts on the WHERE clause
 *
 * There is no session context that could read this set. `StatementOfReasons`
 * denies `app_user` for every command; `ContentReport` admits only a reporter
 * reading their own row, through `app.user_id`, which `runInUserContext` sets
 * and `runInTenantContext` does not; and the exchange models are tenant-scoped,
 * so reading a person's messages across every farm they deal with needs no
 * tenant at all. One query shape cannot satisfy three policies.
 *
 * So the export uses the privileged client, and **the `where` clause is the
 * only thing scoping it to this person.** That is the opposite of the usual
 * arrangement, where RLS is the backstop and the filter is defence in depth —
 * here the filter IS the control. `tests/integration/p5-6a-export.test.ts`
 * therefore asserts a second person's rows are ABSENT from the first person's
 * export, which is the assertion that would catch a dropped clause; a test that
 * only checked "my rows are present" would pass while exporting the database.
 *
 * ## Which models, and why that list is not written here
 *
 * `EXPORTED_MODELS` comes from `@/lib/privacy/personal-data-registry`, the same
 * registry the erasure reads. One list, because a column exported but not
 * erased is a promise broken one way and a column erased but not exported is
 * data destroyed without ever being shown. `personal-data-registry-complete`
 * derives the population from the DMMF, so a new tenantless model carrying a
 * person id cannot slip past unclassified. The tenant-scoped half
 * (`TENANT_SCOPED_PERSONAL_DATA`, 2026-12-22) is classified the same way, and
 * its `exported` entries are read here: the assistant conversations, with
 * their turns decrypted per farm, the keywords followed and the notification
 * settings.
 *
 * ## What is deliberately NOT here
 *
 *   - **Farm records.** Most tenant-scoped person columns are authorship — a
 *     journal entry, a task someone closed. The person's name there is
 *     authorship; the record belongs to a farm with its own retention duty
 *     (БАБХ ДНЕВНИК), and a farmer's own compliance diary is not theirs to take
 *     away from the farm. The privacy notice states this boundary rather than
 *     leaving it implicit.
 *   - **Credentials.** `Account`, `AuthSession` and `PasswordResetToken` are
 *     `ERASE_ONLY`: a live refresh token in a file someone may email to
 *     themselves is a credential leak, and it answers nothing they asked.
 *   - **Blocks AGAINST them.** `listOwnBlocks`' rule applies — the SELECT
 *     policy admits both sides of a `UserBlock` row because enforcement runs in
 *     the blocked party's context, so the API is what withholds it. Exporting
 *     "who has blocked you" would defeat the silence P5.2b exists to provide.
 */
import { readContentPerTenant, readableOrNull } from '@/lib/db/per-tenant-content';
import prisma from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { RAW_POSITION_RETENTION_DAYS } from '@/lib/machines/fleet-view';
import { USAGE_EVENT_RETENTION_DAYS } from '@/app-layer/telemetry/usage-events';
import { FARM_DIARY_RETENTION_YEARS } from '@/lib/privacy/farm-retention';
import { EXPORTED_MODELS } from '@/lib/privacy/personal-data-registry';

/** How many rows per collection. Bounded — see `takeNote` below. */
const PER_COLLECTION_LIMIT = 1000;

/**
 * Assistant turns per farm, newest kept. Higher than the row limit because one
 * conversation is many turns and the text is what the person is asking for.
 */
const ASSISTANT_TURN_LIMIT_PER_FARM = 5000;

/**
 * Every collection is bounded at 1000 rows.
 *
 * An unbounded `findMany` here would be a person-triggered full-table read on
 * a route they can call themselves, which is the shape the query-shape
 * guardrail exists to stop. 1000 is far above any real figure — this
 * deployment's busiest person-scoped table holds single digits — and the
 * response says when it truncated rather than silently returning a prefix,
 * because an export that quietly omits rows is worse than one that admits it.
 */
export interface ExportCollection<T> {
    readonly rows: readonly T[];
    /** True when the limit was reached and rows may be missing. */
    readonly truncated: boolean;
}

function collection<T>(rows: T[]): ExportCollection<T> {
    return { rows, truncated: rows.length >= PER_COLLECTION_LIMIT };
}

export interface PersonalDataExport {
    /** ISO timestamp the export was produced. */
    readonly exportedAt: string;
    /**
     * What this export does NOT contain, in the response itself.
     *
     * Art 15 is a right to know what is held, so an export that silently
     * omitted categories would be a worse answer than one that names them.
     *
     * The MODELS are resolved from the registry (`EXPORTED_MODELS`), so which
     * collections appear cannot drift from what the erasure touches. These
     * STRINGS are not — they are hand-written prose, and this docblock claimed
     * otherwise until #2840. What holds them is
     * `privacy-notice-matches-erasure` on one axis and the integration test's
     * substring assertions on the other; neither derives the sentences, so a
     * category that stops being omitted leaves its line behind.
     */
    readonly notIncluded: readonly string[];
    readonly account: Record<string, unknown>;
    /**
     * P6.1 — the person's own public profile, if they have one. Their own
     * words about themselves, so Art 15 covers it plainly; and the registry
     * classifies it `ERASE_AND_EXPORT`, which this half honours.
     */
    readonly personProfile: ExportCollection<Record<string, unknown>>;
    readonly contentReports: ExportCollection<Record<string, unknown>>;
    readonly statementsOfReasons: ExportCollection<Record<string, unknown>>;
    /** Each time they turned one of the two AI switches on or off (#3794). */
    readonly aiConsentHistory: ExportCollection<Record<string, unknown>>;
    readonly blocksIMade: ExportCollection<Record<string, unknown>>;
    readonly exchangeBlocksAgainstMe: ExportCollection<Record<string, unknown>>;
    readonly exchangeListings: ExportCollection<Record<string, unknown>>;
    readonly exchangeThreads: ExportCollection<Record<string, unknown>>;
    readonly exchangeInquiries: ExportCollection<Record<string, unknown>>;
    readonly exchangeMessages: ExportCollection<Record<string, unknown>>;
    readonly insuranceLeads: ExportCollection<Record<string, unknown>>;
    readonly promotionLeads: ExportCollection<Record<string, unknown>>;
    /**
     * What the assistant remembers about this person (#2671).
     *
     * The clearest Art 15 case in the envelope: "what does it know about me"
     * is literally the question the right exists to answer, and it is what the
     * in-product «Какво помни асистентът» screen shows — the two must not
     * disagree.
     *
     * TOMBSTONED points are INCLUDED, deliberately. A forgotten point is still
     * data held about the person until the account goes — the registry
     * classifies the MODEL, not the row — and omitting them would make the
     * export quietly narrower than the database.
     */
    readonly assistantMemory: ExportCollection<Record<string, unknown>>;
    /**
     * Their conversations with the assistant, each with its turns, across every
     * farm. The turns come from each farm's own context because the text is
     * encrypted under that farm's key.
     *
     * A conversation they deleted is listed with `deletedAt` and no text, the
     * way a forgotten memory point is.
     */
    readonly assistantConversations: ExportCollection<Record<string, unknown>>;
    /** Keywords they follow, and how they asked to be notified, per farm. */
    readonly followedKeywords: ExportCollection<Record<string, unknown>>;
    readonly notificationPreferences: ExportCollection<Record<string, unknown>>;
    readonly organisationMemberships: ExportCollection<Record<string, unknown>>;
    /**
     * The farms they are or were a member of: the farm's name, their role and
     * status, when they joined and left, and the certificate numbers and
     * agronomist they recorded there. Erasure clears those three fields and
     * ends the membership, so this is the only copy they can take with them.
     */
    readonly farmMemberships: ExportCollection<Record<string, unknown>>;
    readonly featureCohorts: ExportCollection<Record<string, unknown>>;
    /**
     * Direct messages — P8.1 (#2795). Four collections, one per registry
     * entry, EMPTY until P8.2 ships a writer.
     */
    readonly conversationsIOpened: ExportCollection<Record<string, unknown>>;
    readonly conversationMemberships: ExportCollection<Record<string, unknown>>;
    readonly directMessages: ExportCollection<Record<string, unknown>>;
    readonly messageReactions: ExportCollection<Record<string, unknown>>;

    /**
     * Channels — P9.1 (#2935). Four collections, one per registry entry, EMPTY
     * until P9.3 ships a writer.
     *
     * They are here in the SCHEMA PR rather than later because the registry
     * drives two consumers and only one of them is automatic: `eraseAccount`
     * iterates the registry and resolves a delegate by camelCasing the model
     * name, so classification wires erasure for free — while this file reads
     * every model with an EXPLICIT `select`, which is a list that goes stale.
     * `export-select-covers-every-column` (#2840) is what refuses the gap, and
     * #2840 is the instance where it was real: P8.6 added eight columns to
     * `DirectMessage` and this select omitted all eight.
     */
    readonly channelMemberships: ExportCollection<Record<string, unknown>>;
    readonly channelPosts: ExportCollection<Record<string, unknown>>;
    readonly channelPostReactions: ExportCollection<Record<string, unknown>>;
    readonly channelPostMentions: ExportCollection<Record<string, unknown>>;
    /**
     * P10.5 (#1201) — their own referral code and its two counts (at most one
     * row), and the date they registered through somebody else's link (at
     * most one row). The second carries NO code and NO inviter: the invitee
     * was never shown who invited them, and an export does not start.
     */
    readonly referralCode: ExportCollection<Record<string, unknown>>;
    readonly referredRegistration: ExportCollection<Record<string, unknown>>;
}

const NOT_INCLUDED: readonly string[] = [
    'Farm records you authored (journal entries, tasks, parcels). These belong to '
    + 'the farm, which has its own retention duties, and are available from the farm '
    + 'rather than from your own account.',
    'Credentials (sign-in links, password reset tokens, OAuth tokens, two-factor '
    + 'secrets). These are deleted when you delete your account and are never '
    + 'exported, because a copy of a credential in a file is a risk to you. '
    + 'Sessions are a separate line below.',
    'Blocks that other people have made against you. Social blocks are silent by '
    + 'design, in both directions.',
    'Platform and organisation audit trails. These record actions by and about '
    + 'several people, so a copy would disclose other people\'s activity.',
    `The spray diary kept from a deleted farm. It is one encrypted document, kept `
    + `${FARM_DIARY_RETENTION_YEARS} years after that farm was deleted. It can carry the producer's name, address and `
    + `registration numbers, the certificate number of whoever did a treatment, and the `
    + `agronomist's name and certificate number. We cannot search it by person, so write `
    + `to us if you owned or worked in a farm that was deleted.`,
    // 2026-12-22 — tenant-scoped rows that exist because of the person and are
    // deleted with the account, but are not copied here.
    'Your sessions and devices: sign-in sessions (IP address, browser, last '
    + 'activity) and the push tokens of your devices. You can see and end them '
    + 'under «Моите устройства». When you delete your account the push tokens are '
    + 'deleted, and each session is ended and its IP address and browser removed; '
    + 'the ended session row itself is kept.',
    'The notifications in your bell, your read markers and the tasks you follow, '
    + 'inside each farm. They repeat events recorded elsewhere, are shown in the '
    + 'app, and are deleted when you delete your account.',
    `Product usage events: which screens and actions were used. They are `
    + `deleted ${USAGE_EVENT_RETENTION_DAYS} days after they were recorded, `
    + `whether or not you delete your account.`,
    'AI usage accounting: which AI feature was used and how many tokens it '
    + 'cost, kept for the farm\'s AI budget. Your name is removed from these '
    + 'records when you delete your account; the totals stay.',
    // #2840, owner ruling 2026-11-08: metadata plus this line, rather than the
    // bytes or a signed URL per attachment. The response is ONE JSON document
    // and `PER_COLLECTION_LIMIT` bounds rows rather than megabytes, so bytes
    // would make the export a different artefact. Naming the omission is what
    // Art 15 requires; a silent one would be the worse answer.
    'The image files and voice notes attached to your messages and channel posts. '
    + 'Each one below lists its type, size and digest (and a voice note its length), '
    + 'and the files themselves stay in the conversation or channel they were sent '
    + 'to rather than being copied into this file. They are removed when your '
    + 'account is erased, so open the conversation or channel to save any you want '
    + 'to keep before then.',
    /*
     * #2969, owner ruling 2026-11-13 — "positions: rely on the 30-day sweep;
     * WorkedParcel: retain". The issue offered three options and this is
     * option 2: DECLARE the omission rather than widening the registry to a
     * tenant-scoped SURVEILLANCE class, and rather than exporting the trace
     * outside the registry — which was rejected on sight, because one
     * registry with two consumers is the whole design and the first thing to
     * drift would be a column exported but never erased.
     *
     * Without this line the export would hold position data about a person and
     * neither return it nor declare it, which is the silent absence this list
     * exists to prevent. None of the five entries above reaches it: a trace is
     * not something the person AUTHORED, so the farm-records entry does not
     * cover it, and that was a property of the code rather than an opinion.
     *
     * THE RETENTION IS INTERPOLATED, never written out. `{graceDays}` in the
     * deletion paragraph and `USAGE_EVENT_RETENTION_DAYS` in the telemetry
     * disclosure are the same rule, and the drift direction is always the bad
     * one — a disclosure promising a shorter life than the data actually gets.
     * `machine-position-sweep` (#3012) is what makes this promise true, and it
     * derives its cutoff from the same constant.
     */
    'Positions recorded by a tracker fitted to a farm vehicle. A raw trace is '
    + `deleted ${RAW_POSITION_RETENTION_DAYS} days after it is recorded; what `
    + 'survives is the derived record of which parcels were worked on which '
    + 'day, which is the farm\'s own operational record and is available from '
    + 'the farm rather than from your own account. The farm is also required to '
    + 'tell you which of its machines are tracked.',
];

export async function exportPersonalData(userId: string): Promise<PersonalDataExport> {
    const take = PER_COLLECTION_LIMIT;

    // `email` and `name` decrypt through the extended client's middleware.
    // `emailHash` is deliberately NOT selected: it is a lookup derivation, not
    // information about the person, and publishing it would hand out the input
    // to a correlation attack across any other system using the same HMAC.
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            id: true,
            email: true,
            name: true,
            uiLanguage: true,
            emailVerified: true,
            acceptedTermsAt: true,
            // #3463 — when this person was let in (key, invitation, or the
            // account predating keys). Their own fact, so it is theirs to see.
            accessGrantedAt: true,
            // OD33 — when they declared they are 18 or older. Their own
            // statement, so it is theirs to see.
            ageConfirmedAt: true,
            // App Store 5.1.2(i) — whether and when they agreed to AI
            // processing, and to which wording. Their own decision.
            aiConsentAt: true,
            aiConsentVersion: true,
            aiExtraDataConsentAt: true,
            aiExtraDataConsentVersion: true,
            // The same for their voice (#3902).
            voiceConsentAt: true,
            voiceConsentVersion: true,
            suspendedAt: true,
            createdAt: true,
            updatedAt: true,
            // #2863, owner ruling 2026-11-08: the person's OWN data, not ids.
            //
            // `image` is their avatar. `acceptedTermsVersion`, `bottomTabOrder`
            // and `newsTagPreferences` are preferences they set. The three
            // erasure stamps are the state of their own request — and
            // `/api/auth/me` already hands `deletion` to the native recovery
            // screen, so withholding them from the export while the API
            // surfaces them would be the inconsistent half.
            //
            // `deletionRequestedBy` is an actor CLASS (`SELF` / `MODERATION`),
            // never a person, and whether they or a moderator started the
            // erasure is exactly what the Art 17 statement tells them for a
            // termination. `isPrivateRelay` is a fact about their own sign-in.
            image: true,
            acceptedTermsVersion: true,
            bottomTabOrder: true,
            newsTagPreferences: true,
            // #2941 — the channel-digest opt-in and the day it last went out.
            // EXPORTED rather than omitted: both are facts about this person
            // and nobody else. The opt-in is a preference they set, like
            // `bottomTabOrder` and `newsTagPreferences` directly above, and
            // the send date is OUR record of what we sent THEM — which is
            // squarely what Art 15 is a right to know. There is no second
            // owner to withhold it for, which is the test every
            // `OMITTED_BY_DECISION` entry in the export guard turns on.
            channelDigestOptIn: true,
            epordReminderEnabled: true,
            readReceiptsEnabled: true,
            channelDigestSentOn: true,
            // ADR 0003 — the bottom-bar layout this person chose to trial.
            // A preference they set, about nobody else, beside
            // `bottomTabOrder` for the same reason.
            navTrialLayout: true,
            isPrivateRelay: true,
            deletionRequestedAt: true,
            deletionRequestedBy: true,
            terminatedAt: true,
            pseudonymisedAt: true,
            // #2574 — whether OUR erasure sweep tried and was refused. A fact
            // about this person's own request and nobody else's.
            erasureAttempts: true,
            erasureLastAttemptAt: true,
        },
    });

    const [
        personProfile,
        contentReports,
        statements,
        aiConsentHistory,
        blocksIMade,
        exchangeBlocks,
        listings,
        threads,
        inquiries,
        messages,
        insuranceLeads,
        promotionLeads,
        assistantMemory,
        orgMemberships,
        farmMemberships,
        cohorts,
        conversationsIOpened,
        conversationMemberships,
        directMessages,
        messageReactions,
        channelMemberships,
        channelPosts,
        channelPostReactions,
        channelPostMentions,
        referralCodes,
        referralAttributions,
        assistantConversations,
        followedKeywords,
        notificationPreferences,
    ] = await Promise.all([
        // At most one row — `userId` is `@unique` — but returned as a
        // collection so the envelope has one shape for every model and a
        // caller never special-cases this one.
        prisma.personProfile.findMany({
            where: { userId },
            select: { displayName: true, about: true, published: true, createdAt: true, updatedAt: true },
        }),
        prisma.contentReport.findMany({
            where: { reporterUserId: userId },
            // `detail` is their own words, decrypted by the extension. The
            // RETAIN disposition is why this is here at all: the notice
            // survives erasure, so they are entitled to see that we keep it.
            select: {
                id: true, subjectKind: true, subjectId: true, reasonCode: true,
                status: true, detail: true, createdAt: true,
                // #2863. Reporter-visible through RLS already — the arm is
                // ROW-level, so every column of their own row is theirs to
                // read — so withholding it from the export while the policy
                // admits it was the inconsistent half. It says a human was
                // told, which Art 16 entitles a notifier to know, and it is
                // explicitly NOT the triage clock (P5.8).
                alertedAt: true,
                // Whether, and when, we told them the decision (#3848).
                outcomeNotifiedAt: true, outcomeAttempts: true,
                outcomeLastAttemptAt: true, outcomeFailedAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.statementOfReasons.findMany({
            where: { recipientUserId: userId },
            // `bodyRendered` IS included — the letter we sent them. P5.1 gave
            // the recipient no READ POLICY because a row-level arm would expose
            // the moderation rationale through `actionId`; an export is not a
            // policy arm, and withholding a copy of a letter we wrote to them
            // would be indefensible under Art 15. `actionId` is omitted, so
            // nothing here reaches another party's decision record.
            // #2574's delivery record is included too: whether we tried to send
            // them this letter and FAILED is our record about them, and the
            // reason is a code, never a provider message.
            select: {
                id: true,
                locale: true,
                bodyRendered: true,
                deliveredAt: true,
                createdAt: true,
                deliveryAttempts: true,
                lastAttemptAt: true,
                deliveryFailedAt: true,
                lastFailureReason: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.aiConsentEvent.findMany({
            where: { userId },
            select: { id: true, switch: true, on: true, version: true, client: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.userBlock.findMany({
            // Blocks they MADE only. Exporting blocks against them would
            // defeat the silence P5.2b exists to provide, and that silence is
            // the whole difference between a social and an exchange block.
            where: { blockerUserId: userId },
            select: { id: true, blockedUserId: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.exchangeBlock.findMany({
            // The exchange block is the OPPOSITE case and is included: it is
            // already disclosed to them live, with a sentence explaining it.
            where: { blockedUserId: userId },
            select: { id: true, sellerTenantId: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.exchangeListing.findMany({
            where: { sellerUserId: userId },
            select: {
                id: true, sellerTenantId: true, commodity: true, side: true,
                kind: true, description: true, status: true,
                // #2863. A seller's own listing exported with its commodity
                // and description and NO price, quantity or region is not the
                // listing — it was the starkest gap the derived guard found.
                // `sellerContact` and `sellerDisplayName` are what they chose
                // to publish about themselves; `publishAsFarm` is that choice.
                // `suppressedForDeletionAt` and `expiresAt` are why a listing
                // of theirs is not visible.
                quantityTonnes: true, pricePerTonne: true, priceCurrency: true,
                regionCode: true, regionName: true, lat: true, lon: true,
                sellerDisplayName: true, publishAsFarm: true, sellerContact: true,
                suppressedForDeletionAt: true, expiresAt: true,
                // #2865 — we removed this on a notice. Art 15 is a right to
                // know what is held, and the Art 17 statement of reasons
                // already told them; withholding it from the export would
                // be quieter about our own action than about theirs.
                removedByModerationAt: true, hiddenForSuspensionAt: true, createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.exchangeThread.findMany({
            where: { inquirerUserId: userId },
            select: {
                id: true, listingId: true, closedAt: true, createdAt: true,
                // #2863. `inquirerLastReadAt` is THEIRS — these rows are
                // `where: { inquirerUserId: userId }`. `sellerLastReadAt` is
                // the COUNTERPARTY's and stays out: P8.5 draws that line for
                // the same column family ("the CALLER's own read cursor, never
                // the counterparty's").
                lastMessageAt: true, inquirerLastReadAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.exchangeInquiry.findMany({
            where: { inquirerUserId: userId },
            // `message` is their own enquiry text, encrypted at rest.
            select: {
                id: true, listingId: true, message: true, quantityTonnes: true,
                status: true, createdAt: true,
                // #2863 — the contact details they chose to share, and when.
                inquirerContact: true, contactSharedAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.exchangeMessage.findMany({
            where: { senderUserId: userId },
            // The body is theirs — they wrote it. The counterparty's replies
            // are NOT here: `senderUserId` scopes this to what they sent, and
            // the other side of a conversation is somebody else's words.
            select: {
                id: true, threadId: true, body: true, createdAt: true,
                // #2865, for the listing's reason one query up: we removed it,
                // and Art 15 is a right to know what is held.
                removedByModerationAt: true,
                // #2863 — whether they withdrew it themselves, which is a
                // different fact from our having removed it.
                deletedAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.insuranceLead.findMany({
            where: { inquirerUserId: userId },
            // `message` and `riskJson` are figures THEY supplied, which is
            // exactly what Art 20 portability is about. `quoteJson` is the
            // server-computed premium, included because it is the answer they
            // were given.
            select: {
                id: true, message: true, riskJson: true, quoteJson: true,
                status: true, createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        /*
         * `requestMessage` is deliberately ABSENT here and fetched below.
         *
         * It is encrypted under the INQUIRING FARM's DEK — `promotions.prisma`
         * says so on the column itself: "A reader outside that tenant (the
         * future digest job) must therefore resolve each lead's tenant context
         * to decrypt." This export IS that reader, and it runs privileged and
         * tenantless by design, so `resolveTenantDekPair` found no farm and
         * handed back the `v2:` envelope (#2724).
         *
         * Art 15 then delivered bytes the person cannot read, with no sign
         * anything was wrong — worse than a named omission, because it looks
         * like data.
         */
        prisma.promotionLead.findMany({
            where: { inquirerUserId: userId },
            select: {
                id: true, promotionId: true, inquirerTenantId: true,
                consentedAt: true, status: true, createdAt: true,
                // #2863 — whether their own lead was withdrawn.
                deletedAt: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        // `sourceQuote` IS exported, unlike most evidence columns: it is the
        // person's OWN sentence, and withholding what they said while showing
        // what we concluded from it would be the wrong half to keep.
        // `deletedAt` rides along so a reader can tell a live point from one
        // they already forgot.
        prisma.assistantMemoryFact.findMany({
            where: { userId },
            select: {
                id: true, text: true, sourceQuote: true, sourceAt: true,
                editedByPerson: true, deletedAt: true, createdAt: true,
                // #2863 — a point superseded by a later one is still a point
                // we held about them, and when it stopped applying is part of
                // the answer.
                supersededAt: true,
            },
            orderBy: { sourceAt: 'desc' },
            take,
        }),
        prisma.orgMembership.findMany({
            where: { userId },
            select: { id: true, organizationId: true, role: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.tenantMembership.findMany({
            where: { userId },
            select: {
                id: true, tenantId: true, role: true, status: true,
                createdAt: true, invitedAt: true, deactivatedAt: true,
                applicatorCertNo: true, applicatorCertUntil: true, agronomistCertNo: true, agronomistName: true,
                entraGateDeniedAt: true,
                tenant: { select: { name: true } },
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.featureFlagCohortMember.findMany({
            where: { userId },
            select: { id: true, cohortKey: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        // ── P8.1 (#2795) — direct messages ──
        //
        // Four collections because the registry classifies four models
        // `ERASE_AND_EXPORT`, and the export must cover whatever the registry
        // says it erases: a column erased but not exported is data destroyed
        // without ever being shown. They are EMPTY until P8.2 ships a writer,
        // which is the honest state and not a reason to leave them out — the
        // alternative is relying on somebody remembering to add them in the PR
        // that first writes a row.
        prisma.conversation.findMany({
            // Conversations they OPENED. Not every conversation they are in:
            // `initiatedByUserId` is the column the registry classifies, and
            // the membership read below is what covers the rest.
            where: { initiatedByUserId: userId },
            select: {
                id: true, state: true, createdAt: true, lastMessageAt: true,
                openedDirectly: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.conversationParticipant.findMany({
            where: { userId },
            // Their own side of each conversation, read cursor included. The
            // counterparty's participant row is NOT here — it is somebody
            // else's membership, and the RLS policy would not admit it either.
            // `farmTenantId` (2026-12-22) is the farm they spoke AS there,
            // which the counterparty is shown by name — so it is part of
            // what is held about them in that conversation.
            select: {
                id: true, conversationId: true, joinedAt: true,
                lastReadAt: true, leftAt: true, farmTenantId: true,
                // When they were recorded as having seen the other person's
                // messages (#3859), which that person may have been shown.
                receiptThroughAt: true, receiptAt: true,
            },
            orderBy: { joinedAt: 'desc' },
            take,
        }),
        prisma.directMessage.findMany({
            where: { senderUserId: userId },
            // The body is theirs — they wrote it. The counterparty's replies
            // are NOT here, the `ExchangeMessage` rule above verbatim: the
            // other side of a conversation is somebody else's words.
            //
            // THE ATTACHMENT AND LINK COLUMNS ARE HERE BECAUSE AN EXPLICIT
            // `select` IS A LIST THAT GOES STALE (#2840). P8.6 added eight
            // columns and this list omitted all of them, so a photo-only
            // message exported as a row with a null body and nothing else —
            // which reads as an empty message rather than as a photograph.
            // `export-select-covers-every-column` is what now fails when a
            // ninth arrives.
            //
            // The METADATA, not the bytes (owner ruling 2026-11-08). The
            // response is one JSON document and `PER_COLLECTION_LIMIT` bounds
            // ROWS rather than megabytes, so the bytes are named in
            // `notIncluded` instead of silently absent — Art 15 is a right to
            // know what is held.
            //
            // `attachmentKey` is deliberately NOT exported. It is honest and
            // useless: the egress route authorises by participation, so a bare
            // key in a downloadable file resolves to nothing for the person
            // holding it, and exporting a locator that grants no access only
            // widens where it travels.
            select: {
                id: true, conversationId: true, body: true,
                createdAt: true, editedAt: true, deletedAt: true,
                attachmentMime: true, attachmentBytes: true, attachmentSha256: true,
                linkUrl: true, linkTitle: true, linkDescription: true,
                linkFetchedAt: true,
                // #2829. An ID, but not the kind #2863's ruling excludes: that
                // line is about an identifier for an entity OTHER PEOPLE
                // belong to (a farm) or for a farm record. This names another
                // message in the SAME conversation — one a trigger guarantees
                // is in it, and one they could already read — and `id` plus
                // `conversationId` are exported for these rows anyway. Without
                // it an exported reply is a bare sentence with nothing to
                // answer.
                replyToMessageId: true,
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.messageReaction.findMany({
            where: { userId },
            // Which messages they reacted to is information about them. The
            // message itself is not included — it may be somebody else's.
            select: { id: true, messageId: true, emoji: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.channelMembership.findMany({
            where: { userId },
            // Which channels they joined, with their read cursor and mute. Both
            // are their own settings on their own row.
            //
            // `bannedAt` IS exported, deliberately: a ban is a decision taken
            // ABOUT this person and Art 15 is a right to know what is held, so
            // withholding it would be the one field they would most want. It is
            // not a moderation RATIONALE — that lives on `ModerationAction`,
            // which denies `app_user` outright and is not in this export.
            select: {
                id: true, channelId: true, joinedAt: true,
                lastReadAt: true, mutedAt: true, bannedAt: true,
            },
            orderBy: { joinedAt: 'desc' },
            take,
        }),
        prisma.channelPost.findMany({
            where: { authorUserId: userId },
            // Their own posts. `body` is PLAINTEXT here, unlike every other
            // message model in this export — P9.7 needs channel posts
            // searchable — so no decryption is involved and the words come back
            // as written.
            //
            // The three removal columns all come too. Each is a different fact
            // about the same row: a moderator removed it, a report threshold
            // hid it, or they retracted it themselves. Exporting one and not
            // the others would let a reader infer the wrong cause.
            select: {
                id: true, channelId: true, body: true, kind: true,
                resolvedAt: true, parentPostId: true,
                removedByModerationAt: true, autoHiddenAt: true,
                deletedAt: true, createdAt: true,
                /*
                 * P9.6's attachment METADATA, on the DM precedent exactly
                 * (owner ruling 2026-11-08): the mime, the size and the digest,
                 * not the bytes. The response is one JSON document and
                 * `PER_COLLECTION_LIMIT` bounds ROWS rather than megabytes, so
                 * the bytes are named in `notIncluded` instead of being
                 * silently absent.
                 *
                 * The DURATION comes too, and is the one column with no DM
                 * counterpart: it is what the person declared about their own
                 * recording, which is information about them in a way a byte
                 * count is not.
                 *
                 * `attachmentKey` is deliberately NOT exported — honest and
                 * useless, in the DM entry's words. The egress route authorises
                 * by MEMBERSHIP, so a bare key in a downloadable file resolves
                 * to nothing for the person holding it, and exporting a locator
                 * that grants no access only widens where it travels.
                 */
                attachmentMime: true,
                attachmentBytes: true,
                attachmentSha256: true,
                attachmentDurationMs: true,
                // The farm they posted AS (#2989). Their own affiliation at
                // the time of writing, on their own row, so it is their
                // information — and it is the one fact here that a reader
                // could not otherwise reconstruct, because the channel feed
                // shows the farm NAME and a farm can be renamed. An opaque id
                // is of limited use to a person, which is an argument for
                // resolving it to a name later, not for withholding a column
                // of their own row.
                authorTenantId: true,
                // `updatedAt` deliberately omitted — `EXEMPT_BY_RULE` in
                // `export-select-covers-every-column` states the principle:
                // when something happened is the person's information, when a
                // row was last touched by the system is not. The guard would
                // accept it either way; the principle is why it is absent.
            },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.channelPostReaction.findMany({
            where: { userId },
            // Which posts they reacted to. The post is not included — it may be
            // somebody else's, exactly as for `messageReaction` above.
            select: { id: true, postId: true, emoji: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.channelPostMention.findMany({
            where: { userId },
            // Where they were mentioned. This column names the MENTIONED
            // person, so unlike every other collection here these rows were
            // created by somebody else about them — which is precisely why Art
            // 15 covers them. The post body that named them is NOT included: it
            // belongs to its author.
            select: { id: true, postId: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.referralCode.findMany({
            where: { userId },
            select: { id: true, code: true, openCount: true, createdAt: true },
            take,
        }),
        prisma.referralAttribution.findMany({
            where: { inviteeUserId: userId },
            // `referralCodeId` withheld: it joins onto the inviter.
            select: { id: true, createdAt: true },
            take,
        }),
        // Metadata only; the turns are encrypted under each farm's key and are
        // read below.
        prisma.assistantConversation.findMany({
            where: { userId },
            select: {
                id: true, tenantId: true, startedAt: true, lastTurnAt: true,
                deletedAt: true,
                // Whether and when we drew memory points from it.
                extractedAt: true,
                // Whether they had it as a machine operator (agrent-ios#915).
                operatorScope: true,
            },
            orderBy: { lastTurnAt: 'desc' },
            take,
        }),
        prisma.userInterest.findMany({
            where: { userId },
            select: { id: true, tenantId: true, keyword: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
        prisma.userNotificationPreference.findMany({
            where: { userId },
            select: { id: true, tenantId: true, delivery: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take,
        }),
    ]);

    logger.info('personal-data-export.produced', {
        component: 'personal-data-export',
        // The subject's own id, which is the only person in scope.
        userId,
        // Counts, never content.
        counts: {
            contentReports: contentReports.length,
            statements: statements.length,
            blocksIMade: blocksIMade.length,
            exchangeMessages: messages.length,
        },
        exportedModels: EXPORTED_MODELS.length,
    });

    /*
     * The lead messages, one read per INQUIRING FARM, because the key is per
     * farm. The grouping key is `inquirerTenantId` — a plain FK rather than an
     * RLS `tenantId` column, which is why this read cannot inherit a context
     * from the caller and why the export's own tenantless design was not the
     * mistake.
     *
     * `null` for a message whose key could not be resolved: `readableOrNull`
     * refuses to hand an envelope to a reader, and a person is better told a
     * field is unavailable than handed bytes they cannot read.
     */
    const leadMessages = new Map<string, string | null>();
    if (promotionLeads.length > 0) {
        for (const row of await readContentPerTenant(
            promotionLeads.map((l) => ({ id: l.id, tenantId: l.inquirerTenantId })),
            (db, ids) =>
                db.promotionLead.findMany({
                    where: { id: { in: ids } },
                    select: { id: true, requestMessage: true },
                }),
        )) {
            leadMessages.set(
                row.id,
                readableOrNull(row.requestMessage, 'personalDataExport.promotionLeads', row.id),
            );
        }
    }
    const promotionLeadsWithMessage = promotionLeads.map((lead) => ({
        ...lead,
        requestMessage: leadMessages.get(lead.id) ?? null,
    }));

    // The turns, oldest first, per farm for the key's sake — the lead messages'
    // reason. Bounded per farm, and `truncated` below says when the bound was hit.
    const turnsByConversation = new Map<string, Record<string, unknown>[]>();
    let turnsTruncated = false;
    const live = assistantConversations.filter((c) => c.deletedAt === null);
    if (live.length > 0) {
        for (const turn of await readContentPerTenant(live, async (db, ids) => {
            const turns = await db.assistantTurn.findMany({
                where: { conversationId: { in: ids } },
                select: {
                    id: true, conversationId: true, role: true, content: true, createdAt: true,
                },
                orderBy: { createdAt: 'desc' },
                take: ASSISTANT_TURN_LIMIT_PER_FARM,
            });
            if (turns.length >= ASSISTANT_TURN_LIMIT_PER_FARM) turnsTruncated = true;
            return turns;
        })) {
            const list = turnsByConversation.get(turn.conversationId) ?? [];
            list.unshift({
                role: turn.role,
                text: readableOrNull(
                    turn.content, 'personalDataExport.assistantConversations', turn.id,
                ),
                createdAt: turn.createdAt,
            });
            turnsByConversation.set(turn.conversationId, list);
        }
    }
    const conversationsWithTurns = assistantConversations.map((c) => ({
        ...c,
        turns: turnsByConversation.get(c.id) ?? [],
    }));

    return {
        exportedAt: new Date().toISOString(),
        notIncluded: NOT_INCLUDED,
        account: (user ?? {}) as Record<string, unknown>,
        personProfile: collection(personProfile as Record<string, unknown>[]),
        contentReports: collection(contentReports as Record<string, unknown>[]),
        statementsOfReasons: collection(statements as Record<string, unknown>[]),
        aiConsentHistory: collection(aiConsentHistory as Record<string, unknown>[]),
        blocksIMade: collection(blocksIMade as Record<string, unknown>[]),
        exchangeBlocksAgainstMe: collection(exchangeBlocks as Record<string, unknown>[]),
        exchangeListings: collection(listings as Record<string, unknown>[]),
        exchangeThreads: collection(threads as Record<string, unknown>[]),
        exchangeInquiries: collection(inquiries as Record<string, unknown>[]),
        exchangeMessages: collection(messages as Record<string, unknown>[]),
        conversationsIOpened: collection(conversationsIOpened as Record<string, unknown>[]),
        conversationMemberships: collection(
            conversationMemberships as Record<string, unknown>[],
        ),
        directMessages: collection(directMessages as Record<string, unknown>[]),
        messageReactions: collection(messageReactions as Record<string, unknown>[]),
        channelMemberships: collection(channelMemberships as Record<string, unknown>[]),
        channelPosts: collection(channelPosts as Record<string, unknown>[]),
        channelPostReactions: collection(
            channelPostReactions as Record<string, unknown>[],
        ),
        channelPostMentions: collection(
            channelPostMentions as Record<string, unknown>[],
        ),
        insuranceLeads: collection(insuranceLeads as Record<string, unknown>[]),
        promotionLeads: collection(promotionLeadsWithMessage as Record<string, unknown>[]),
        assistantMemory: collection(assistantMemory as Record<string, unknown>[]),
        assistantConversations: {
            rows: conversationsWithTurns as Record<string, unknown>[],
            truncated: assistantConversations.length >= take || turnsTruncated,
        },
        followedKeywords: collection(followedKeywords as Record<string, unknown>[]),
        notificationPreferences: collection(
            notificationPreferences as Record<string, unknown>[],
        ),
        organisationMemberships: collection(orgMemberships as Record<string, unknown>[]),
        farmMemberships: collection(
            farmMemberships.map(({ tenant, ...m }) => ({ ...m, farmName: tenant.name })) as Record<string, unknown>[],
        ),
        featureCohorts: collection(cohorts as Record<string, unknown>[]),
        referralCode: collection(referralCodes as Record<string, unknown>[]),
        referredRegistration: collection(referralAttributions as Record<string, unknown>[]),
    };
}
