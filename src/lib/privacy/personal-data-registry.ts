/**
 * Every column that names a PERSON, and what happens to it (P5.6, #1597).
 *
 * ## One registry, two consumers, and that is the point
 *
 * The export and the erasure must agree. A column exported but not erased is a
 * promise broken in one direction; a column erased but not exported is a
 * person's data destroyed without ever being shown to them. Two lists would
 * drift, so there is one, and each entry carries the disposition both consumers
 * read.
 *
 * ## It is DERIVED-complete, not enumerated
 *
 * `tests/guards/personal-data-registry-complete.test.ts` walks
 * `Prisma.dmmf.datamodel.models` and fails when a model gains a
 * person-naming column that is not classified here. That is what #1597 asks
 * for, and the reason it matters is in that issue: pseudonymisation is an
 * UPDATE across enumerated columns rather than a cascade, so "a new table
 * holding a person id is a new place to forget". A guard that reads the schema
 * cannot forget.
 *
 * P5.1's four trust & safety tables carry no foreign key to `User` precisely so
 * this decision stayed open — an FK would have forced an `onDelete`, and
 * `Cascade` would have destroyed the moderation record of a resolved case.
 *
 * ## Two lists: tenantless, and tenant-scoped
 *
 * `PERSONAL_DATA_REGISTRY` below covers the TENANTLESS models, where the row
 * exists BECAUSE of the person rather than because of a farm.
 *
 * Most person columns on TENANT-SCOPED models are farm records — a journal
 * entry recording a spray, a task someone closed — and the person's id on them
 * is authorship, not subject matter. The record belongs to the farm, which has
 * its own retention duties (БАБХ ДНЕВНИК), and erasing a farmer's id from the
 * farm's own compliance diary would damage a record the farm is required to
 * keep. After erasure that id points at an emptied `User` row, so it names
 * nobody.
 *
 * "Most" is the trap, and it went unchecked until the coordinator's audit of
 * 2026-12-22: this file said the tenant-scoped ones were ALL farm records, the
 * guard believed it, and a person's assistant conversations, sessions (IP,
 * user agent) and device tokens survived erasure. So
 * `TENANT_SCOPED_PERSONAL_DATA` classifies every tenant-scoped person column
 * too, and the same guard derives that population from the DMMF.
 *
 * ## The basis is Art 17(3)(b), owner ruling 2026-10-11
 *
 * Legal obligation. The DSA audit trail survives erasure, so a `ContentReport`
 * stays linkable to the person who filed it and **erasure is incomplete** —
 * which the privacy notice says plainly. The alternative bases were weighed and
 * declined on #1597; `RETAIN` entries below are that ruling expressed per
 * column.
 */

/** What erasure does to a column, and whether an export includes it. */
export type Disposition =
    /**
     * Erased, and included in an export. The ordinary case for data that exists
     * because of this person. HOW it is erased — the row deleted, or the column
     * overwritten with a pseudonym — is the entry's `action`.
     */
    | 'ERASE_AND_EXPORT'
    /**
     * Erased, NOT exported. Credentials and session rows:
     * handing someone a copy of their own password-reset token or OAuth refresh
     * token in a file they may email to themselves is a hazard, and it answers
     * no question they asked.
     */
    | 'ERASE_ONLY'
    /**
     * Survives erasure under Art 17(3)(b), and is exported — because if we are
     * keeping it, the person is entitled to see that we are.
     */
    | 'RETAIN_AND_EXPORT'
    /**
     * Survives erasure and is NOT exported. Platform-internal audit whose
     * disclosure would reveal another party's moderation activity.
     */
    | 'RETAIN_ONLY';

/**
 * HOW a column is erased.
 *
 * Needed because every erasable person column in this schema is **REQUIRED**
 * (`String`, no `?`) — measured against the schema text, after a DMMF probe
 * reported them all nullable and turned out to be reading an `isRequired`
 * property Prisma 7 no longer emits. So NULLing is not available, and each
 * entry has to say which of the two real options applies.
 */
export type ErasureAction =
    /**
     * The row goes. Right where the row has no meaning without the person: a
     * credential, a cohort membership, a block they made.
     */
    | 'DELETE_ROW'
    /**
     * The person column is overwritten with a per-erasure random pseudonym,
     * and the row survives. Right where the row is also somebody ELSE's record
     * — a listing the farm still sells, a conversation the counterparty is
     * still in.
     *
     * The pseudonym is per-USER and random, not a shared `deleted-user`
     * sentinel, and the reason is a constraint rather than taste:
     * `ExchangeThread` carries `@@unique([listingId, inquirerUserId])`, so two
     * deleted people who both enquired on one listing would collide on a
     * shared value. A per-user pseudonym also keeps a conversation coherent
     * for the counterparty, who can still see that one (unknown) person sent
     * these messages.
     *
     * The mapping is generated at erasure time and stored NOWHERE, so these
     * rows are anonymised rather than merely pseudonymised. The person stays
     * identifiable only through the `RETAIN` columns, which is the Art 17(3)(b)
     * ruling and the reason the privacy notice says erasure is incomplete.
     */
    | 'PSEUDONYMISE_COLUMN';

export interface PersonalDataEntry {
    /** Prisma model name. */
    readonly model: string;
    /** The scalar column(s) on it that name a person. */
    readonly columns: readonly string[];
    readonly disposition: Disposition;
    /**
     * Present exactly when the disposition erases. The guard enforces that
     * pairing, so a `RETAIN` entry cannot carry an action nobody runs and an
     * `ERASE` entry cannot be missing one.
     */
    readonly action?: ErasureAction;
    /** Why. Required — the guard rejects a short or placeholder reason. */
    readonly reason: string;
}

/**
 * Every person-naming column in the schema that is not a farm record.
 *
 * Grouped by DOMAIN — auth, exchange, direct messages, channels, the
 * person-scoped remainder, then the person's own rows inside a farm — so related models read together.
 *
 * This said "alphabetical by model" until #3020 and was not: `Conversation`
 * follows `ExchangeThread`, `ChannelMembership` follows `MessageReaction`. The
 * claim is worth correcting rather than deleting because it actively
 * misdirects — adding `PersonPushDeferral` by alphabetical comparison put it
 * between `PersonProfile` and `PlatformAuditLog`, splitting the two `Person*`
 * models for no reason. The guard reports failures by its own sort, not this
 * file's, so nothing depends on the order here except a reader.
 */
export const PERSONAL_DATA_REGISTRY: readonly PersonalDataEntry[] = [
    {
        model: 'Account',
        columns: ['userId'],
        disposition: 'ERASE_ONLY',
        action: 'DELETE_ROW',
        reason:
            'OAuth provider linkage holding access and refresh tokens. Deleted at '
            + 'erasure because a dangling provider link would let the same IdP identity '
            + 'resolve to a pseudonymised row and sign in. Never exported: a live '
            + 'refresh token in a downloadable file is a credential leak, and it '
            + 'answers nothing the person asked.',
    },
    {
        model: 'AssistantMemoryFact',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'The assistant\'s per-person memory profile (#2671) — what it remembers '
            + 'about someone across all their farms. EXPORTED because "what does it know '
            + 'about me" is the clearest possible Art 15 case: a person is entitled to '
            + 'read back the points themselves, which is also what the in-product '
            + '«Какво помни асистентът» screen shows — and the two must not disagree. '
            + 'DELETED rather than '
            + 'pseudonymised because the row has no meaning without the person — it '
            + 'is a statement ABOUT them, not somebody else\'s record that merely '
            + 'names them, so there is no second party whose history would lose its '
            + 'subject. That is the same test ExchangeBlock fails and Account passes.'
            + ' Note the row also carries the person\'s verbatim sentence as evidence, '
            + 'which makes retaining it indefensible once they are gone.',
    },
    {
        model: 'AuthSession',
        columns: ['userId'],
        disposition: 'ERASE_ONLY',
        action: 'DELETE_ROW',
        reason:
            'NextAuth session rows. Deleted so no credential outlives the erasure. '
            + 'Not exported for the same reason as Account.',
    },
    {
        model: 'AiConsentEvent',
        columns: ['userId'],
        disposition: 'RETAIN_AND_EXPORT',
        reason:
            'When this person turned each AI switch on or off, and under which text '
            + '(#3794). Append-only, and kept through erasure because GDPR Art 7(1) '
            + 'asks the controller to be able to show that a person agreed, and the '
            + 'question can come after the account is gone. It holds an id, a switch, '
            + 'a version, a client and a time; the id names an emptied User row. How '
            + 'long to keep it is the lawyer\'s decision, not yet made. Exported '
            + 'because it is the record of their own decisions.',
    },
    {
        model: 'ContentReport',
        columns: ['reporterUserId'],
        disposition: 'RETAIN_AND_EXPORT',
        reason:
            'The DSA Art 16 notice trail, retained under Art 17(3)(b) — the owner '
            + 'ruling of 2026-10-11. This is the column that makes erasure INCOMPLETE: '
            + 'a notice stays linkable to the person who filed it, so a moderation '
            + 'history remains answerable and repeat-abuse detection survives a '
            + 're-registration. Exported because a person is entitled to see what we '
            + 'keep about them, and the privacy notice states this specific survival.',
    },
    {
        model: 'ExchangeBlock',
        columns: ['blockedUserId', 'createdByUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'A commercial block between a farm and a person. Overwritten at erasure '
            + 'because the row names a person rather than recording a legal duty — and '
            + 'exported so a person can see who has refused to deal with them, which '
            + 'is information the exchange already discloses to them live.',
    },
    {
        model: 'ExchangeInquiry',
        columns: ['inquirerUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'An enquiry this person made about a listing. Their own act, so theirs to '
            + 'receive and to have overwritten.',
    },
    {
        model: 'ExchangeListing',
        columns: ['sellerUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'Authorship of a listing. The LISTING belongs to the selling farm and is '
            + 'untouched; only the column naming which member created it is '
            + 'overwritten, so the farm keeps its commercial record and the person '
            + 'stops being named on it.',
    },
    {
        model: 'ExchangeMessage',
        columns: ['senderUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'Messages this person sent. The message BODY is encrypted and belongs to a '
            + 'conversation with a counterparty who also has rights over it, so the '
            + 'body is retained while the authorship column is overwritten — the same '
            + 'shape as ExchangeListing. Exported because the words are theirs.',
    },
    {
        model: 'ExchangeThread',
        columns: ['inquirerUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'The conversation this person opened. Overwritten rather than deleted, '
            + 'because the counterparty farm retains its side of a negotiation.',
    },
    // ── P8.1 (#2795) — direct messages ──
    //
    // The `ExchangeThread`/`ExchangeMessage` pair above, one axis over: the
    // second owner of a direct conversation is another PERSON rather than a
    // farm. That difference is why `every PSEUDONYMISE target is a row with a
    // SECOND owner` had to widen — it proved "somebody else owns this too" by
    // looking for a `*TenantId` column, which was sufficient while every
    // conversation in this product was commercial.
    {
        model: 'Conversation',
        columns: ['initiatedByUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'The conversation this person opened. Overwritten rather than deleted, '
            + 'because the counterparty is a person who retains their side of it — '
            + 'the ExchangeThread reasoning with a person in place of the farm. '
            + 'Exported because which conversations they started is information '
            + 'about them. The whole conversation is deleted 24 months after its last '
            + 'message by personal-data-retention (OD65; '
            + 'privacy.retention-direct-messages, on since 2026-12-29).',
    },
    {
        model: 'ConversationParticipant',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'This person\'s side of a shared conversation, including their read '
            + 'cursor. Deleting the row would orphan the thread for the '
            + 'counterparty — a conversation with one participant is not a '
            + 'conversation — so the membership survives with its person column '
            + 'overwritten. The pseudonym must be per-user and random: '
            + '@@unique([conversationId, userId]) means two erased people in one '
            + 'conversation would collide on a shared sentinel, which is the '
            + 'ExchangeThread collision exactly.',
    },
    {
        model: 'DirectMessage',
        columns: ['senderUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'Messages this person sent. The body is encrypted and belongs to a '
            + 'conversation whose counterparty also has rights over it, so the body '
            + 'is retained while the authorship column is overwritten — the '
            + 'ExchangeMessage shape verbatim. Exported because the words are theirs. '
            + 'A PHOTO this person sent is not kept: `eraseAccount` clears the '
            + 'attachment columns and deletes the bytes (P11.9). The body itself '
            + 'lasts until its conversation is deleted, 24 months after the last '
            + 'message (OD65).',
    },
    {
        model: 'MessageReaction',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'A reaction is a statement BY this person on somebody else\'s message, '
            + 'and it is the whole row — so deleting it destroys no second owner\'s '
            + 'record, exactly as AssistantMemoryFact does not. Pseudonymising would '
            + 'be worse than useless: @@unique([messageId, userId, emoji]) would '
            + 'force a per-user random id, leaving an anonymous reaction nobody can '
            + 'remove and the counterparty cannot interpret. Exported because which '
            + 'messages they reacted to is information about them.',
    },
    // ── P9.1 (#2935) — channels ──
    //
    // Tenantless and person-naming, so `personal-data-registry-complete`
    // requires all four classified in the same diff as the migration. `Channel`
    // itself is absent from this list and from that guard's population: it
    // carries no person column at all, because a channel is seeded reference
    // data with no creator.
    {
        model: 'ChannelMembership',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'Which channels this person joined. PSEUDONYMISED rather than deleted '
            + 'for a reason specific to this table: `Channel.memberCount` is '
            + 'DENORMALISED (the membership policy admits only the caller\'s own '
            + 'row, so a member cannot count the others), and a deleted row would '
            + 'drift that counter with nothing detecting it. An anonymous '
            + 'membership keeps the count honest and discloses nothing. The '
            + 'pseudonym must be per-user and random: @@unique([channelId, userId]) '
            + 'means two erased people in one channel would collide on a shared '
            + 'sentinel — the ExchangeThread collision exactly. Exported because '
            + 'which channels they joined is information about them.',
    },
    {
        model: 'ChannelPost',
        columns: ['authorUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'Posts this person wrote. The post belongs to a channel whose other '
            + 'members read and replied to it, so the row survives with its '
            + 'authorship column overwritten — the DirectMessage shape. ONE '
            + 'DIFFERENCE WORTH STATING: `ChannelPost.body` is PLAINTEXT by design '
            + '(P9.7 needs it searchable), so unlike a direct message the words '
            + 'remain plainly readable after erasure, attributed to nobody. That is '
            + 'accepted because a channel post is a statement made deliberately to '
            + 'a group, which is the same basis on which an ExchangeListing\'s text '
            + 'survives. Exported because the words are theirs. Two things the '
            + 'column action cannot express are done beside it in `eraseAccount` '
            + '(P11.9): `authorTenantId` is NULLed, because the farm name it '
            + 'renders can be a sole trader\'s own name, and photo / voice '
            + 'attachments are cleared and their bytes deleted.',
    },
    {
        model: 'ChannelPostReaction',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'A reaction is a statement BY this person on somebody else\'s post and '
            + 'it is the whole row, so deleting it destroys no second owner\'s '
            + 'record — MessageReaction verbatim. Pseudonymising would be worse '
            + 'than useless: @@unique([postId, userId, emoji]) would force a '
            + 'per-user random id, leaving an anonymous reaction nobody can remove '
            + 'and no reader can interpret. Exported because which posts they '
            + 'reacted to is information about them.',
    },
    {
        model: 'ChannelPostMention',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'Where this person was mentioned. The column names the MENTIONED '
            + 'person rather than an author, so the row is an index somebody else '
            + 'created about them — and it exists only to address a push, which '
            + 'will never be sent again. Deleting it destroys no second owner\'s '
            + 'record: the post body that named them is untouched and belongs to '
            + 'its author. Exported because being mentioned is information about '
            + 'them.',
    },
    {
        model: 'FeatureFlag',
        columns: ['updatedByUserId'],
        disposition: 'RETAIN_ONLY',
        reason:
            'Platform operator attribution, and deliberately left NULL by the console '
            + 'today (the credential is an API key, so there is no user in scope). '
            + 'Retained because a non-null value would be a platform change record; '
            + 'not exported because it concerns platform operation rather than the '
            + 'person, and in practice there is nothing there to export.',
    },
    {
        model: 'FeatureFlagCohortMember',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'Membership of a dark-launch cohort. Deleted at erasure — a pseudonymised '
            + 'row has no reason to stay in a rollout cohort — and exported because '
            + '"which experiments was I in" is a fair question.',
    },
    {
        model: 'InsuranceLead',
        columns: ['inquirerUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'An insurance quote this person requested, carrying figures they supplied. '
            + 'Theirs on both counts. Deleted outright 24 months after the request '
            + '(`insurance-lead-retention`), as the privacy notice states.',
    },
    {
        model: 'OrgAuditLog',
        columns: ['actorUserId', 'targetUserId'],
        disposition: 'RETAIN_ONLY',
        reason:
            'A hash-chained organisation audit trail with an immutability trigger. '
            + 'Rewriting a row inside the chain breaks verification for every entry '
            + 'after it, so erasure must work AROUND the chain rather than through it '
            + '(#1597). Not exported: the chain records actions BY and ON many people, '
            + 'and disclosing a row naming someone else is a disclosure about them. '
            + 'Org invitation rows carry the invited DOMAIN; those written before '
            + '2026-12-23 carry the address in detailsJson and stay after an erasure.',
    },
    {
        model: 'OrgMembership',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'This person\'s membership of an organisation. Deleted at erasure, and '
            + 'exported because "which organisations was I in" is their own '
            + 'relationship. No trigger protects an organisation\'s last ORG_ADMIN (the '
            + 'last-OWNER trigger is on TenantMembership only), so an erasure can leave '
            + 'an organisation without one; the erasure counts that in its log line.',
    },
    {
        model: 'PasswordResetToken',
        columns: ['userId'],
        disposition: 'ERASE_ONLY',
        action: 'DELETE_ROW',
        reason:
            'A single-use reset token, SHA-256 hashed at rest. Deleted so no reset '
            + 'path survives the erasure. Never exported, even hashed: it is a '
            + 'credential artefact.',
    },
    {
        model: 'PasskeyCredential',
        columns: ['userId'],
        disposition: 'ERASE_ONLY',
        action: 'DELETE_ROW',
        reason:
            'A passkey this person signs in with (#3478). Deleted at erasure so no '
            + 'sign-in survives it. Not exported: a credential artefact, and the '
            + 'person sees their passkeys on their own security page.',
    },
    {
        model: 'PasskeyChallenge',
        columns: ['userId'],
        disposition: 'ERASE_ONLY',
        action: 'DELETE_ROW',
        reason:
            'A five-minute challenge for adding a passkey (#3478). Deleted with '
            + 'the account; never exported — it is a transient credential artefact.',
    },
    {
        model: 'AppleLinkRevocation',
        columns: ['userId'],
        disposition: 'ERASE_ONLY',
        action: 'DELETE_ROW',
        reason:
            'Apple\u2019s encrypted refresh token of a person who asked to be deleted, kept '
            + 'only while Apple has not confirmed that the sign-in link is over (#3881): '
            + 'five daily tries, so gone weeks before the erasure. Deleted with the '
            + 'account in any case. Not exported: it is a live credential.',
    },
    {
        model: 'SignInLinkAttempt',
        columns: ['userId'],
        disposition: 'ERASE_ONLY',
        action: 'DELETE_ROW',
        reason:
            'A ten-minute attempt to add Google or Apple to the account (#3741), '
            + 'holding hashes and the provider subject. Deleted so no half-finished '
            + 'attempt outlives the account. Not exported: it is credential '
            + 'material, and gone within minutes of being made.',
    },
    {
        model: 'PlatformAuditLog',
        columns: ['actorUserId'],
        disposition: 'RETAIN_ONLY',
        reason:
            'The platform hash chain, append-only at the database via '
            + '`platform_audit_log_immutable`. Same reasoning as OrgAuditLog, and this '
            + 'one additionally carries the moderation history P5.9 writes — the '
            + 'record a regulator would ask for.',
    },
    {
        model: 'PromotionLead',
        columns: ['inquirerUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'PSEUDONYMISE_COLUMN',
        reason:
            'A promotion enquiry, already on a retention sweep of its own '
            + '(`promotion-lead-retention`). Erasure overwrites the person column '
            + 'ahead of that sweep rather than waiting for it.',
    },
    {
        model: 'StatementOfReasons',
        columns: ['recipientUserId'],
        disposition: 'RETAIN_AND_EXPORT',
        reason:
            'A DSA Art 17 statement addressed to this person, retained under Art '
            + '17(3)(b) with the notice it explains. Exported deliberately, which is a '
            + 'change of posture from P5.1: that phase gave the recipient NO read '
            + 'access because a row-level policy arm would expose `actionId` and '
            + 'through it the moderation rationale. An export is not a policy arm — it '
            + 'runs on the privileged path, for one named person, over their own rows '
            + 'only, and they were sent this text by email already. Withholding a copy '
            + 'of a letter we wrote to them would be indefensible under Art 15.',
    },
    {
        model: 'UserBlock',
        columns: ['blockerUserId', 'blockedUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'Person-to-person social blocks. Deleted at erasure in BOTH directions: a '
            + 'block made by a pseudonymised account protects nobody, and a block '
            + 'against one refuses nobody. Exported only as blocks this person MADE — '
            + 'see the usecase, where disclosing who blocked them would defeat the '
            + 'silence P5.2b exists to provide.',
    },
    {
        model: 'PersonProfile',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'P6.1 — a person\u2019s own public identity (displayName, about). DELETE_ROW '
            + 'rather than PSEUDONYMISE_COLUMN, because here the ROW is the personal '
            + 'data and not merely keyed by it: pseudonymising `userId` would leave a '
            + 'published profile carrying someone\u2019s name and self-description '
            + 'attached to a random pseudonym \u2014 the content still identifies them '
            + 'and now nothing can find it to remove. Exported, because a person asking '
            + 'for their data should receive what they wrote about themselves. '
            + 'The FK cascade does NOT cover this: `onDelete: Cascade` fires when a '
            + 'User row is DELETED, and P5.6 erasure PSEUDONYMISES the user instead, so '
            + 'the User survives and the cascade never runs. An entry here is what '
            + 'actually removes it.',
    },
    {
        model: 'ReferralCode',
        columns: ['userId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'P10.5 (#1201) — this person\u2019s own referral code and its two funnel '
            + 'counts. DELETE_ROW because the row has no meaning without the person: '
            + 'it names no second party (opens are a bare counter, never who), so '
            + 'nothing else loses its subject — the Account test, not the '
            + 'ExchangeBlock one. Deleting it kills the link wherever it was '
            + 'forwarded, which is right for a person who asked to leave, and its '
            + 'FK cascade removes the attributions that hung off it. Exported: the '
            + 'code and the counts are what the in-product page shows them.',
    },
    {
        model: 'ReferralAttribution',
        columns: ['inviteeUserId'],
        disposition: 'ERASE_AND_EXPORT',
        action: 'DELETE_ROW',
        reason:
            'P10.5 (#1201) — "this person registered a farm after following a '
            + 'referral link". DELETE_ROW for the same reason as ReferralCode: it '
            + 'is a fact about the invitee alone, and the inviter only ever sees a '
            + 'COUNT, so removing the row lowers a number rather than erasing '
            + 'anybody else\u2019s record. Exported as the date alone — WITHOUT the '
            + 'code or its owner: the invitee was never shown who invited them, and '
            + 'an export is not the place to start (the referralCodeId column is '
            + 'withheld by decision in the export guard).',
    },
    {
        model: 'PersonPushDeferral',
        columns: ['recipientUserId'],
        disposition: 'ERASE_ONLY',
        action: 'DELETE_ROW',
        reason:
            'A push that quiet hours held back, waiting for the 06:00 summary (#3020). '
            + 'DELETE_ROW because the row has no meaning without the person it was going '
            + 'to interrupt: it names no second party — the destination is kept as a '
            + 'channel, post or conversation id, never as a sender — so nothing else '
            + 'loses its subject, which is the test Account passes and ExchangeBlock '
            + 'fails. ERASE_ONLY rather than exported because it is transient delivery '
            + 'state rather than a record of anything: a row lives from the moment a '
            + 'notification is suppressed until the next summary sends it, and exporting '
            + 'the queue depth of an undelivered push answers no question the person '
            + 'asked. It carries no prose — the push text is composed at send time in '
            + 'the recipient\'s language — so there is nothing in it to read back.',
    },
];

/**
 * What erasure does to a person column on a TENANT-SCOPED model.
 *
 * - `DELETE_ROW` — the row exists because of the person (their assistant
 *   conversation, a session, a device token, a setting) and no farm record
 *   loses anything when it goes.
 * - `NULL_COLUMN` — the row is the farm's record and stays, but the person
 *   column is nullable and nothing needs to know who it was.
 * - `KEEP` — a farm record. The id stays and, once the `User` row is emptied,
 *   names nobody.
 * - `REVOKE_SESSION` — `UserSession` alone: the row is KEPT, revoked, and
 *   stripped of its IP address and user agent. Deleting it would weaken
 *   revocation, because the session check treats a MISSING row as not
 *   revoked. No job deletes it while that could matter: `personal-data-
 *   retention` deletes an ended session only 90 days later, past every token
 *   window, and only once `privacy.retention-sessions` is on.
 * - `END_MEMBERSHIP` — `TenantMembership` alone: done beside the loop by
 *   `eraseAccount`, because it needs the diary copy first and the last-OWNER
 *   exception (owner ruling 2026-12-22).
 */
export type TenantScopedAction = 'DELETE_ROW' | 'NULL_COLUMN' | 'KEEP' | 'END_MEMBERSHIP' | 'REVOKE_SESSION';

export interface TenantScopedEntry {
    readonly model: string;
    readonly columns: readonly string[];
    readonly action: TenantScopedAction;
    /**
     * Whether `exportPersonalData` returns these rows. When false for an
     * erased model, the export's `notIncluded` names the category instead.
     */
    readonly exported: boolean;
    readonly reason: string;
}

const AUTHORSHIP =
    'Authorship or attribution on a farm record (who created, owned, completed, '
    + 'assigned, reviewed or deleted it). The record belongs to the farm, which has '
    + 'its own retention duties, so it stays. After erasure the id points at an '
    + 'emptied User row and names nobody.';

const farmRecord = (model: string, columns: readonly string[]): TenantScopedEntry => ({
    model, columns, action: 'KEEP', exported: false, reason: AUTHORSHIP,
});

/** Every tenant-scoped person column in the schema. */
export const TENANT_SCOPED_PERSONAL_DATA: readonly TenantScopedEntry[] = [
    // ── Deleted with the account ──
    {
        model: 'AssistantConversation',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: true,
        reason:
            'A person\'s conversations with the assistant, and through the cascade '
            + 'every AssistantTurn in them: the full text of what they asked. The '
            + 'app tells them these are kept «докато съществува профилът Ви», so '
            + 'they go with the profile. Exported, decrypted per farm, because what '
            + 'they said is theirs.',
    },
    {
        model: 'UserSession',
        columns: ['userId'],
        action: 'REVOKE_SESSION',
        exported: false,
        reason:
            'A sign-in session: IP address, user agent, last activity. The IP '
            + 'address and user agent are cleared and the session revoked, but the '
            + 'row stays: the session check reads a missing row as not revoked, so '
            + 'deleting it would let a token for an already-revoked session work '
            + 'again. ssoTenantId stays: it names the farm a single-sign-on session '
            + 'was opened for, not the person, and ending the session already '
            + 'stops it. No job deletes it while a token could still name it: personal-data-retention '
            + 'deletes an ended session 90 days later, once privacy.retention-sessions is on. Not exported: '
            + 'it is session state, shown on «Моите устройства», and the export '
            + 'names the category.',
    },
    {
        model: 'NativeRefreshToken',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: false,
        reason:
            'A native-app refresh token (hashed). A credential: deleted so none '
            + 'outlives the erasure, never exported.',
    },
    {
        model: 'NativeAuthCode',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: false,
        reason:
            'A one-time native sign-in code (hashed). A credential artefact: '
            + 'deleted, never exported.',
    },
    {
        model: 'UserMfaEnrollment',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: false,
        reason:
            'A second-factor enrollment carrying an encrypted TOTP secret and hashed '
            + 'backup codes. A credential: deleted, never exported.',
    },
    {
        model: 'UserIdentityLink',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: false,
        reason:
            'A farm IdP link carrying the original e-mail (#3211). Deleted so the '
            + 'IdP stops resolving to this row; a credential linkage, never exported.',
    },
    {
        model: 'GoogleOAuthState',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: false,
        reason:
            'A single-use OAuth state for connecting Google Drive. Transient '
            + 'credential state: deleted, never exported.',
    },
    {
        model: 'PushSubscription',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: false,
        reason:
            'A device push token or Web Push endpoint, with the user agent. Exists '
            + 'only to reach this person\'s device. Not exported: the export names '
            + 'devices as a category.',
    },
    {
        model: 'Notification',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: false,
        reason:
            'An in-app notification addressed to this person. Its only reader is '
            + 'them, so it goes with them. Not exported: the export names in-app '
            + 'notifications as a category. NOT reached: notifications to OTHER people '
            + 'that quote this person — a seller\'s bell carries a buyer\'s enquiry '
            + 'text, and bells written before 2026-12-22 to a buyer\'s admins carry the '
            + 'seller\'s contact. They are keyed to the recipient, so erasure cannot find '
            + 'them; no retention applies to them yet (a period is proposed in the '
            + '2026-12-22 implementation note).',
    },
    {
        model: 'UserNotificationPreference',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: true,
        reason:
            'How this person asked to be notified in one farm. A setting has no '
            + 'meaning without the person, so it goes with them, and it is exported '
            + 'because they set it.',
    },
    {
        model: 'UserInterest',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: true,
        reason:
            'Keywords this person follows in one farm. Their preference, not a '
            + 'farm record, so it goes with them, and it is exported because they '
            + 'set it.',
    },
    {
        model: 'TaskWatcher',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: false,
        reason:
            'That this person watches a task. The TASK is the farm\'s and stays; '
            + 'the subscription is theirs and goes. Not exported: named as settings.',
    },
    {
        model: 'ExchangeThreadRead',
        columns: ['userId'],
        action: 'DELETE_ROW',
        exported: false,
        reason:
            'This person\'s read cursor on an exchange thread. The thread stays '
            + '(its person columns are pseudonymised by the tenantless registry); '
            + 'the cursor is theirs. Not exported: named as settings.',
    },
    // ── The farm's record stays; the person column is cleared ──
    {
        model: 'AiUsageEvent',
        columns: ['userId'],
        action: 'NULL_COLUMN',
        exported: false,
        reason:
            'AI spend accounting. The token counts are the FARM\'s budget record '
            + '(assertAiBudget sums them), so the row stays and the nullable person '
            + 'column is cleared. Not exported: it is accounting, named in the '
            + 'export as usage records.',
    },
    // ── Kept: farm records, chains, and two open questions ──
    {
        model: 'AuditLog',
        columns: ['userId'],
        action: 'KEEP',
        exported: false,
        reason:
            'The per-farm hash chain. Rewriting a row inside it breaks verification '
            + 'for every entry after it, so erasure works around it (the OrgAuditLog '
            + 'reasoning). The id names an emptied User row. New rows name a person, '
            + 'a contract and a file by id, and the audit screen puts the name back '
            + 'when it is read. OLDER rows are not clean and stay: before 2026-12-23 '
            + 'member, invitation and farm-creation events held the e-mail address, '
            + 'and before 2026-12-28 contract, delivery, evidence and journal-photo '
            + 'events held the counterparty or the file name.',
    },
    {
        model: 'UsageEvent',
        columns: ['userId'],
        action: 'KEEP',
        exported: false,
        reason:
            'Product telemetry, deleted for everyone after USAGE_EVENT_RETENTION_DAYS. '
            + 'Kept until then because the DSA Art 24(3) monthly count reads it; the '
            + 'id names an emptied User row, and the column carries an FK, so it '
            + 'cannot take a pseudonym.',
    },
    {
        model: 'TenantMembership',
        columns: ['userId', 'invitedByUserId'],
        action: 'END_MEMBERSHIP',
        exported: true,
        reason:
            'Owner ruling 2026-12-22, "copy to the diary, then remove". The ДНЕВНИК '
            + 'falls back to the assignee\'s membership for certificates an entry '
            + 'lacks, so those values are first copied into the person\'s diary '
            + 'entries (never overwriting one already there). Then agronomistName '
            + 'and both certificate numbers are cleared, with entraGateDeniedAt (when '
            + 'the farm\'s Entra gate last refused them), and the membership ended — '
            + 'except a farm\'s only ACTIVE OWNER, whose row stays (cleared) because '
            + 'the last-OWNER trigger would block the erasure. invitedByUserId is '
            + 'attribution on SOMEBODY ELSE\'s membership and stays. The person\'s '
            + 'name typed as ANOTHER member\'s agronomist (agronomistName on that '
            + 'member\'s row) also stays: it is free text with no id to match, it '
            + 'prints on that member\'s treatments, and the farm must keep the register. '
            + 'Exported (farm name, role, status, dates, certificates and agronomist), '
            + 'because erasure clears the certificates and this is the person\'s copy.',
    },
    {
        model: 'FarmIdentityClaim',
        columns: ['claimedByUserId'],
        action: 'KEEP',
        exported: false,
        reason:
            'The farm\'s claim to its identity. A farm record about the farm, kept; '
            + 'the claimant id names an emptied User row.',
    },
    {
        model: 'KnowledgeAcknowledgement',
        columns: ['userId'],
        action: 'KEEP',
        exported: false,
        reason:
            'That a farm member acknowledged a farm procedure. The farm\'s evidence '
            + 'record, kept; the id names an emptied User row.',
    },
    {
        model: 'MachineTracker',
        columns: ['driversInformedByUserId'],
        action: 'KEEP',
        exported: false,
        reason:
            'The farm\'s attestation that drivers were told about a tracker. A '
            + 'farm record, kept; the id names an emptied User row.',
    },
    {
        model: 'MachineTelematicsLink',
        columns: ['driversInformedByUserId'],
        action: 'KEEP',
        exported: false,
        reason:
            'The farm\'s attestation that drivers were told about a telematics '
            + 'link. A farm record, kept; the id names an emptied User row.',
    },
    farmRecord('Asset', ['deletedByUserId', 'ownerUserId']),
    farmRecord('AssetMaintenance', ['createdByUserId']),
    farmRecord('Contract', ['deletedByUserId']),
    farmRecord('CostEntry', ['createdByUserId', 'deletedByUserId']),
    farmRecord('CropPlan', ['deletedByUserId']),
    farmRecord('CropType', ['deletedByUserId']),
    farmRecord('CropVariety', ['deletedByUserId']),
    farmRecord('DataStream', ['deletedByUserId']),
    farmRecord('Evidence', ['deletedByUserId', 'ownerUserId']),
    farmRecord('FarmDocument', ['purgedByUserId', 'uploadedByUserId']),
    farmRecord('FarmMarker', ['createdByUserId']),
    farmRecord('FileRecord', ['deletedByUserId', 'uploadedByUserId']),
    farmRecord('GrainDelivery', ['deletedByUserId']),
    farmRecord('InventoryLot', ['deletedByUserId']),
    farmRecord('Item', ['createdByUserId', 'deletedByUserId']),
    farmRecord('KnowledgeArticle', ['deletedByUserId', 'ownerUserId']),
    farmRecord('Location', ['createdByUserId', 'deletedByUserId', 'ownerUserId']),
    farmRecord('LogEntry', ['createdByUserId', 'deletedByUserId']),
    farmRecord('LotDocument', ['createdByUserId']),
    farmRecord('LotLink', ['actorUserId']),
    farmRecord('OperationParcel', ['completedByUserId']),
    farmRecord('Parcel', ['deletedByUserId']),
    farmRecord('ParcelComment', ['createdByUserId']),
    farmRecord('ParcelCropSeason', ['createdByUserId', 'deletedByUserId']),
    farmRecord('ParcelSoilAnalysis', ['createdByUserId', 'deletedByUserId']),
    farmRecord('ParcelWeedObservation', ['createdByUserId', 'deletedByUserId']),
    farmRecord('Planting', ['deletedByUserId']),
    farmRecord('Season', ['deletedByUserId']),
    farmRecord('StockTransaction', ['actorUserId']),
    farmRecord('Task', ['assigneeUserId', 'createdByUserId', 'deletedByUserId', 'reviewerUserId']),
    farmRecord('TaskComment', ['createdByUserId']),
    farmRecord('TenantEntraGroupMapping', ['createdByUserId']),
    farmRecord('TreatmentCorrection', ['correctedByUserId']),
    farmRecord('YieldRecord', ['deletedByUserId']),
];

export const TENANT_SCOPED_BY_MODEL: ReadonlyMap<string, TenantScopedEntry> = new Map(
    TENANT_SCOPED_PERSONAL_DATA.map((e) => [e.model, e]),
);

/** Tenant-scoped models whose rows `exportPersonalData` returns. */
export const EXPORTED_TENANT_SCOPED_MODELS: readonly string[] = TENANT_SCOPED_PERSONAL_DATA
    .filter((e) => e.exported)
    .map((e) => e.model);

/** Fast lookup by model name. */
export const REGISTRY_BY_MODEL: ReadonlyMap<string, PersonalDataEntry> = new Map(
    PERSONAL_DATA_REGISTRY.map((e) => [e.model, e]),
);

/** Models whose person columns an export must read. */
export const EXPORTED_MODELS: readonly string[] = PERSONAL_DATA_REGISTRY
    .filter((e) => e.disposition === 'ERASE_AND_EXPORT' || e.disposition === 'RETAIN_AND_EXPORT')
    .map((e) => e.model);

/** Models whose person columns an erasure must overwrite or delete. */
export const ERASED_MODELS: readonly string[] = PERSONAL_DATA_REGISTRY
    .filter((e) => e.disposition === 'ERASE_AND_EXPORT' || e.disposition === 'ERASE_ONLY')
    .map((e) => e.model);

/**
 * Models that survive erasure, which is the list the privacy notice must match.
 *
 * Exported as data rather than prose so the notice and the code cannot drift —
 * #1597's third exit criterion is that they agree.
 */
export const RETAINED_MODELS: readonly string[] = PERSONAL_DATA_REGISTRY
    .filter((e) => e.disposition === 'RETAIN_AND_EXPORT' || e.disposition === 'RETAIN_ONLY')
    .map((e) => e.model);

// ─────────────────────────────────────────────────────────────────────
// Person references the two lists above cannot see (2026-12-22)
// ─────────────────────────────────────────────────────────────────────

/**
 * What erasure does with a column that points at, or reaches, a person but is
 * not spelled `…UserId`.
 *
 * - `KEEP` — attribution on somebody else's record, or a record about a
 *   different person (a landowner, a lead who consented on their own).
 * - `CLEARED` — set to NULL (or tombstoned) by `eraseAccount`.
 * - `DELETED` — the row goes, by the address or with its person row.
 * - `REVOKED` — a credential that acted in the person's name stops working.
 * - `NOT_A_PERSON` — matched by name, names no person.
 */
export type ReferenceDecision = 'KEEP' | 'CLEARED' | 'DELETED' | 'REVOKED' | 'NOT_A_PERSON';

export interface ReferenceEntry {
    readonly decision: ReferenceDecision;
    readonly reason: string;
}

/**
 * Keyed `Model.column`. `personal-data-registry-complete` §8 derives three
 * populations — scalar FKs to `User` not spelled `…UserId`, `…ById` columns
 * with no FK, and address-like columns (e-mail, phone, contact, IP, sign-in
 * identifier) — and requires every member here, with a reason.
 */
export const OTHER_PERSON_REFERENCES: Readonly<Record<string, ReferenceEntry>> = {
    // ── ids not spelled …UserId ────────────────────────────────────────
    'TenantApiKey.createdById': {
        decision: 'REVOKED',
        reason: 'A key authenticates AS its creator (ctx.userId = createdById), so every key the person created is revoked at erasure. The row stays as the farm\'s record that the key existed.',
    },
    'TenantApiKey.lastUsedIp': {
        decision: 'CLEARED',
        reason: 'The caller IP of the last request made with a key the person created; cleared when that key is revoked.',
    },
    'DeletionLedgerEntry.subjectId': {
        decision: 'KEEP',
        reason: 'The list of deletions waiting for, or sent to, the record a restore is checked against (#3762). An account id among them points at an emptied User row, and erasing it would lose the one fact the list exists for. Removed after 45 days, when no backup older than the deletion is left.',
    },
    'TenantInvite.invitedById': {
        decision: 'KEEP',
        reason: 'Attribution on SOMEBODY ELSE\'s invitation; the User row it names is emptied.',
    },
    'OrgInvite.invitedById': {
        decision: 'KEEP',
        reason: 'Attribution on SOMEBODY ELSE\'s invitation; the User row it names is emptied.',
    },
    'AccessKey.createdById': {
        decision: 'KEEP',
        reason: 'Platform staff attribution on an access key; the User row it names is emptied.',
    },
    'AccessKey.usedById': {
        decision: 'KEEP',
        reason: 'Which key admitted which account: the platform\'s record of an access grant, pointing at an emptied User row.',
    },
    'AccessKey.note': {
        decision: 'CLEARED',
        reason: 'Staff\'s note of who the key was for («Бележка (за кого е)»), usually the person\'s name, tied one-to-one to their account through the unique usedById. Cleared on the key the person redeemed; the row stays as the record of the grant (screening, 2026-12-22).',
    },
    'AccessKey.code': {
        decision: 'NOT_A_PERSON',
        reason: 'The generated key itself («AGR-7KQ2-M9XD»), random letters and digits chosen by the platform; spent once redeemed and says nothing about anyone.',
    },
    'IntegrationConnection.secretEncrypted': {
        decision: 'CLEARED',
        reason: 'A Google or SharePoint connection holds the OAuth grant of the person who authorised it, so farm documents would keep going into their private Drive. Each connection whose creation audit row names the person is switched off and its credential cleared; the row stays so an admin can reconnect with their own account (screening, 2026-12-22).',
    },
    'EvidenceReview.reviewerId': {
        decision: 'KEEP',
        reason: 'Authorship of a review on the farm\'s evidence record; the User row it names is emptied.',
    },
    'KnowledgeArticleVersion.createdById': {
        decision: 'KEEP',
        reason: 'Authorship of a knowledge article version; the User row it names is emptied.',
    },
    'PppRegisterImport.importedById': {
        decision: 'KEEP',
        reason: 'Platform staff attribution on an import of the public plant-protection register.',
    },
    'LandscapeFeature.decidedById': {
        decision: 'KEEP',
        reason: 'Authorship of a farm\'s decision on a landscape feature, a farm record.',
    },
    'EpordNotice.createdById': {
        decision: 'KEEP',
        reason: 'Authorship of a farm\'s ЕПОРД notice, a farm record filed with a public authority.',
    },
    'NativeRefreshToken.replacedById': {
        decision: 'NOT_A_PERSON',
        reason: 'The id of the refresh token that replaced this one, in the same rotation family; no person.',
    },
    // ── address-like columns ──────────────────────────────────────────
    'User.email': {
        decision: 'CLEARED',
        reason: 'Replaced by an unroutable tombstone, which also re-derives emailHash so the address is free to register again.',
    },
    'UserSession.ipAddress': {
        decision: 'CLEARED',
        reason: 'Cleared, with userAgent, on every session at erasure; the row itself is revoked and kept (REVOKE_SESSION).',
    },
    'UserIdentityLink.emailAtLinkTime': {
        decision: 'DELETED',
        reason: 'The whole link row is deleted (DELETE_ROW).',
    },
    'NotificationOutbox.toEmail': {
        decision: 'DELETED',
        reason: 'Every row sent or queued to the person\'s address is deleted by exact lower-cased equality; platform-audience mail is about a farm and is excluded.',
    },
    'TenantInvite.email': {
        decision: 'DELETED',
        reason: 'An invitation to the person\'s address is deleted by exact lower-cased equality.',
    },
    'OrgInvite.email': {
        decision: 'DELETED',
        reason: 'An invitation to the person\'s address is deleted by exact lower-cased equality.',
    },
    'VerificationToken.identifier': {
        decision: 'DELETED',
        reason: 'A sign-in verification token for the person\'s address is deleted by exact lower-cased equality.',
    },
    'ExchangeListing.sellerContact': {
        decision: 'CLEARED',
        reason: 'The contact the person chose to reveal on acceptance; cleared with sellerDisplayName on their listings, which stay for the counterparty.',
    },
    'ExchangeListing.sellerDisplayName': {
        decision: 'CLEARED',
        reason: 'The public name on the person\'s listings; cleared, the listings stay for the counterparty.',
    },
    'ExchangeInquiry.inquirerContact': {
        decision: 'CLEARED',
        reason: 'The contact the person chose to reveal on acceptance; cleared, the inquiry stays for the seller.',
    },
    'LandOwner.phone': {
        decision: 'KEEP',
        reason: 'A farm\'s record about a LANDOWNER, not about any account: the farm is its controller and answers the landowner\'s requests.',
    },
    'Company.contactName': {
        decision: 'KEEP',
        reason: 'A company\'s published business contact on the platform\'s promotions catalogue; not tied to any account.',
    },
    'Company.contactEmail': {
        decision: 'KEEP',
        reason: 'A company\'s published business contact on the platform\'s promotions catalogue; not tied to any account.',
    },
    'Company.contactPhone': {
        decision: 'KEEP',
        reason: 'A company\'s published business contact on the platform\'s promotions catalogue; not tied to any account.',
    },
    'ReferralLead.contactName': {
        decision: 'KEEP',
        reason: 'A third party\'s own consented contact, left on a referral page; not the inviting account\'s data, and retained on its own terms.',
    },
    'ReferralLead.contactPhone': {
        decision: 'KEEP',
        reason: 'A third party\'s own consented contact, left on a referral page; not the inviting account\'s data, and retained on its own terms.',
    },
    'ReferralLead.contactEmail': {
        decision: 'KEEP',
        reason: 'A third party\'s own consented contact, left on a referral page; not the inviting account\'s data, and retained on its own terms.',
    },
    'TenantIdentityProvider.emailDomains': {
        decision: 'NOT_A_PERSON',
        reason: 'The e-mail DOMAINS a farm\'s identity provider admits; no address.',
    },
    'TenantNotificationSettings.defaultFromEmail': {
        decision: 'NOT_A_PERSON',
        reason: 'The sender address a farm configures for its outbound mail; a farm setting, not an account\'s address.',
    },
    // ── names, addresses and mailboxes by column name (screening, 2026-12-22) ──
    'TenantNotificationSettings.complianceMailbox': {
        decision: 'CLEARED',
        reason: 'A farm sets an address for compliance mail, and it is often an owner\'s own. Cleared when it equals the erased person\'s address (exact, lower-cased); a different address is the farm\'s setting.',
    },
    'EmailVerificationCode.emailHash': {
        decision: 'DELETED',
        reason: 'A pending sign-up code, keyed by an HMAC of the address. Deleted for every candidate hash of the erased address; expires in 15 minutes anyway.',
    },
    'User.emailHash': {
        decision: 'CLEARED',
        reason: 'Rewritten by the PII middleware to the hash of the tombstone address when erasure overwrites `email`, so the original address matches nothing.',
    },
    'PublicFarmProfile.displayName': {
        decision: 'DELETED',
        reason: 'The public projection of a farm\'s name, which can be a sole trader\'s own (OD2). The row is deleted when the erased person was the farm\'s only active owner; otherwise the farm still answers for it.',
    },
    'PublicFarmProfile.displayNameLatin': {
        decision: 'DELETED',
        reason: 'The Latin transliteration of the same public farm name; goes with the projection row, on the same rule as displayName.',
    },
    'FarmBrand.displayName': {
        decision: 'KEEP',
        reason: 'The farm\'s own draft of its public name. Unpublished with the page when its only owner is erased, and kept as the farm\'s record; the farm can change it.',
    },
    'FarmProfile.producerName': {
        decision: 'KEEP',
        reason: 'The registered producer the БАБХ register is filed under (a farm record with a legal retention duty). It can be a sole trader\'s name; the farm, not the account, is its controller.',
    },
    'FarmProfile.address': {
        decision: 'KEEP',
        reason: 'The registered producer\'s address on the same farm record as producerName, kept for the same legal reason.',
    },
    'Asset.owner': {
        decision: 'KEEP',
        reason: 'Free text a farm types for who owns a machine or building. Not tied to any account, so erasure cannot find it; the farm is its controller.',
    },
    'Evidence.owner': {
        decision: 'KEEP',
        reason: 'Free text a farm types for who is responsible for a document. Not tied to any account, so erasure cannot find it; the farm is its controller.',
    },
    'LandOwner.fullName': {
        decision: 'KEEP',
        reason: 'A farm\'s record about a LANDOWNER, not about any account: the farm is its controller and answers the landowner\'s requests.',
    },
    'LandOwner.address': {
        decision: 'KEEP',
        reason: 'A farm\'s record about a LANDOWNER, not about any account, kept on the same terms as the landowner\'s name and phone.',
    },
    'ParcelLease.lessorName': {
        decision: 'KEEP',
        reason: 'The lessor named on a farm\'s lease (encrypted at rest): a third party\'s data in the farm\'s contract record, not the account\'s.',
    },
    'PersonProfile.displayName': {
        decision: 'DELETED',
        reason: 'The person\'s published name: the tenantless registry entry for PersonProfile is DELETE_ROW, so the whole profile goes at erasure.',
    },
    'Parcel.displayName': {
        decision: 'NOT_A_PERSON',
        reason: 'The name a farm gives a field (for example a cadastral number); not a person.',
    },
    'ScimGroup.displayName': {
        decision: 'NOT_A_PERSON',
        reason: 'The name of a directory group pushed by SCIM; a group, not a person.',
    },
    'ScimGroup.membersJson': {
        decision: 'KEEP',
        reason: 'The member ids of a SCIM directory group. Ids only, naming emptied User rows after erasure; SCIM is turned off (owner ruling 2026-11-18) and the next push replaces the list.',
    },
};
