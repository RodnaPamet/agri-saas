# 2026-12-22 — Erasure reaches the tenant-scoped personal data

## Design

Erasure (`eraseAccount`) was driven by one registry, `PERSONAL_DATA_REGISTRY`,
which covers TENANTLESS models only. Its docblock said every tenant-scoped
person column was farm authorship. That was false. The `User` row survives
erasure (Art 17(3)(b)), so no FK cascade runs, and these all survived:

- a person's assistant conversations and every turn in them;
- sessions, with IP address and user agent;
- device push tokens;
- e-mail outbox rows (address, subject, body);
- AI usage attribution.

Production had 0 erased and 0 pending accounts when this was found, so nobody
was affected.

The fix closes the class rather than the instances. A second list,
`TENANT_SCOPED_PERSONAL_DATA`, sits beside the first in the same file. It
classifies every tenant-scoped person column as one of:

- `DELETE_ROW`: the row exists because of the person;
- `NULL_COLUMN`: the row is the farm's record, and the person column is
  nullable;
- `KEEP`: a farm record, with its reason.

`eraseAccount` iterates the list inside the same transaction. §7 of
`personal-data-registry-complete` derives the population from the DMMF and
checks it in both directions: no unclassified model or column, and no stale
entry. Its printed reading is 53 models: 13 deleted, 1 cleared, 39 kept.

`NotificationOutbox` holds an address rather than a person id, so the
derivation cannot see it. Erasure deletes it by the e-mail it reads before the
tombstone overwrites it. The match is case-insensitive, on the plaintext
`toEmail` column of the legacy dual-write path. Statements of reasons do not
pass through it.

Art 15: the export gains `assistantConversations`, with turns decrypted per
farm through `readContentPerTenant`, as `PromotionLead.requestMessage` already
is. Three new `notIncluded` lines name the rest: sessions and devices;
settings and in-app notifications; usage records.

## Files

| File | Role |
|---|---|
| `src/lib/privacy/personal-data-registry.ts` | `TENANT_SCOPED_PERSONAL_DATA`, `TENANT_SCOPED_BY_MODEL` |
| `src/app-layer/usecases/account-erasure.ts` | iterates the new list; deletes outbox rows by address; the `UserIdentityLink` special case is now an entry |
| `src/app-layer/usecases/personal-data-export.ts` | `assistantConversations`; three `notIncluded` lines |
| `tests/guards/personal-data-registry-complete.test.ts` | §7: derived population, both directions, nullable check for `NULL_COLUMN`, the erasure and export wiring |
| `tests/integration/erasure-tenant-scoped-personal-data.test.ts` | two people, one erased; executing |

## Decisions

Deleted (`DELETE_ROW`):

- `AssistantConversation`, with `AssistantTurn` going by the FK cascade;
- `NativeRefreshToken` and `NativeAuthCode`;
- `UserMfaEnrollment`;
- `UserIdentityLink`, which was already deleted and is now listed;
- `GoogleOAuthState`;
- `PushSubscription`;
- `Notification`;
- `UserNotificationPreference`;
- `UserInterest`;
- `TaskWatcher`;
- `ExchangeThreadRead`.

Each of these exists because of the person, and no farm record loses anything
when it goes. Only the conversations are exported; the rest are credentials,
devices or settings, and `notIncluded` names them.

Cleared (`NULL_COLUMN`): `AiUsageEvent.userId`. The token counts are the
farm's budget record and stay.

Kept (`KEEP`):

- `AuditLog`: a hash chain, the same reasoning as `OrgAuditLog`.
- `UsageEvent`: telemetry swept for everyone at 90 days, and read by the DSA
  Art 24(3) count. Its `userId` is an FK, so it cannot take a pseudonym, and
  the id names an emptied row.
- `FarmIdentityClaim`, `KnowledgeAcknowledgement`, `MachineTracker` and
  `MachineTelematicsLink`: the farm's own records and attestations.
- 32 authorship columns (`createdBy` / `deletedBy` / `owner` / `assignee` /
  `reviewer` / `actor` / `uploadedBy` / `completedBy` / `correctedBy` /
  `purgedBy`). These are the standing ruling.

`TenantMembership` — owner ruling 2026-12-22, "copy to the diary, then
remove". It is the one entry the loop skips (`END_MEMBERSHIP`), because it has
an ordering and an exception:

- **Copy first.** `farm-record-diary.ts` prints a spray line's certificates
  with `lineCertificates` (#3803, owner decision on #3801): a saved value never
  changes, and an absent or null one — null means "not in the app that day",
  not "had none" — comes from the applicator's CURRENT membership, the
  agronomist's name and number as one pair. The applicator is the task
  assignee, else whoever completed the line last (`completedByUserId`,
  #3809). So erasure finds the person's register lines (assigned to them, or
  unassigned and last completed by them) and
  rewrites each entry the diary can read to hold what `lineCertificates`
  prints for it now. Same function, so there is no second copy of the rule,
  and every line prints the same before and after. Production has 15 entries
  with an explicit null `operatorCertNo`; they are filled like absent keys.
- **An earlier version of this PR skipped explicit nulls** (screening,
  2026-12-22). The owner's decision on #3801 reversed the reading of null,
  and the diary changed with it in #3803, so this PR follows.
- **Re-completion keeps the snapshot.** `markOperationParcel` re-snapshots
  certificates when a line is completed again or a correction adds a parcel.
  For an erased applicator it now keeps the prior entry's values (or a
  sibling entry's on the same task) instead of writing nulls over them.
- **A line with no journal entry keeps the copy on the line** (follow-up,
  2026-12-22). `OperationParcel.certificatesJson`, a nullable column written by
  erasure only, holds what the diary prints for a line of the person's with no
  entry (a farm with the journal off), in any status, so a line still pending
  at the erasure prints the same once it is done. The diary reads it after the
  entry's snapshot and before the membership, and a re-completion of an erased
  person's line takes it when the line has no entry of its own. Completing the
  line with anybody else as applicator removes it in the same write, so their
  work prints their certificates; a revert to PENDING keeps it. The job read
  (`getFieldOperation`, which a mechanisator and the offline snapshot receive)
  omits the column. Counted as `diary.linesFilled` and per farm as
  `diaryLinesFilled`. The earlier text here said such a line printed blank; it
  no longer does.
- **Measured in production 2026-12-22 (read only, by the coordinator):** 17
  DONE treatment lines, 1 of them with no `INPUT_APPLICATION` entry, and 0
  memberships carrying any certificate number or agronomist name. So an
  erasure today loses nothing from any ДНЕВНИК.
- **Then remove.** The three columns are cleared on every membership and each
  is set `REMOVED` — except a farm's only ACTIVE OWNER, whose row stays ACTIVE
  with the fields cleared, because the last-OWNER trigger would raise P0001 and
  make the erasure a retry for ever. (A sole owner of a farm with other members
  is warned and offered a handover before asking to delete; that is built
  elsewhere, and erasure never waits for it.)
- **The register's completeness nudge** (`farm-record-register.ts`, and the
  PDF job's gap check) looks for an ACTIVE member with a certificate. After the
  only certified person has left it reports «сертификат на оператора» as
  missing, which is true.

Retention for people who do NOT delete their account is out of scope (the
owner is being asked separately).

No migration.

## Second screening (same PR)

- **One lock.** `eraseAccount` takes `SELECT … FOR UPDATE` on the `User` row as
  its first statement and re-reads `deletionRequestedAt`, the 30-day cutoff
  and `pseudonymisedAt`; otherwise `applied: false`. `cancelAccountDeletion`
  and `liftSuspension` take the same lock first, so neither order loses the
  cancel. Tested both ways with a held lock.
- **One audit row per affected farm**, on the erasure's transaction:
  `MEMBER_ACCOUNT_ERASED` with the membership id, whether it ended, keys
  revoked, diary entries filled and whether the public page was withdrawn.
  No address, name or certificate text.
- **A farm whose only active owner is erased loses its public page.**
  `FarmBrand.published` false, `projectedHandle` null, the
  `PublicFarmProfile` row deleted; the farm's draft stays.
- **Recipients.** §3 of `address-matching-and-erased-recipients` now covers
  `findFirst` as well as `findMany`, and usecases that pick OWNER/ADMIN
  members, not only jobs. That found weather-pull's context, the ЕПОРД
  reminder assignee, exchange's two admin fan-outs, exchange messaging, the DM
  handle owner, assignable users, three job actors, and the seat count.
- **The seller's contact is no longer copied into buyers' notifications.**
  Rows written before this, and mail or bells quoting a person to other
  people, are not reached by erasure; the registry and the record of
  processing say so, with a proposed retention.
- **Organisations.** There is no trigger for an organisation's last
  `ORG_ADMIN` (the old comment said otherwise). The count goes in the outcome
  and the log; the handover is #3797.
- **Also cleared:** the AI consent columns, a compliance mailbox equal to the
  person's address, and their pending sign-up codes (all candidate hashes).
- **Column classification widened**: §8 now also derives names, postal
  addresses, mailboxes, member lists and the e-mail lookup hash.

## Screening fixes (same PR)

- **Address matches are EXACT.** `mode: 'insensitive'` compiles to ILIKE, where
  `_` and `%` are wildcards: erasing `ivan_petrov@…` also deleted
  `ivan.petrov@…`'s outbox. Erasure now runs `lower(col) = lower($1)` in SQL
  for the outbox, `TenantInvite`, `OrgInvite` and `VerificationToken`, and
  `address-matching-and-erased-recipients` §1 refuses an insensitive filter in
  any write in `src/`. Platform-audience mail (`PLATFORM_AUDIENCE_TYPES`) is
  about a farm and is excluded from the outbox delete.
- **Sessions are revoked and KEPT, not deleted** (`REVOKE_SESSION`). The
  session check reads a missing row as not revoked, so deleting rows would
  have weakened revocation. IP and user agent are cleared; no job deletes
  the row yet (a session retention sweep is planned). Native refresh tokens and auth codes
  stay `DELETE_ROW`: their checks refuse a missing row (`unknown`).
- **An erased account is refused** by `isAccountSuspended` (cookie and bearer
  both pass through it) and by `/api/auth/me`; the suspension cache is
  invalidated after COMMIT. It answers `ACCOUNT_SUSPENDED`: the account cannot
  be used, which is the true statement.
- **Exchange contact text** (`sellerDisplayName`, `sellerContact`,
  `inquirerContact`) is cleared before the registry pseudonymises the columns
  it is selected by. `ExchangeInquiry.message` stays, as the seller's record of
  the enquiry — the same class as an exchange thread message.
- **API keys the person created are revoked.** `authenticateApiKey` builds its
  context with `userId: createdById`, so a key would otherwise go on acting in
  an erased name.
- **`OTHER_PERSON_REFERENCES`** classifies the columns the `…UserId` suffix
  misses: FKs to `User` spelled otherwise, `…ById` ids with no FK, and
  address-like columns. Derived from the schema TEXT, because Prisma 7's DMMF
  carries no `relationFromFields`.
- **Audit rows still carry addresses, and that is a known gap.** Member,
  custom-role, invitation and farm-creation events write the address into
  `details` / `detailsJson`, and the hash chain keeps them after an erasure.
  Changing the writers was split out of this PR: from the first deploy every
  farm's audit screen would have shown ids instead of people, so that change
  needs read-time resolution and ships on its own.
- **Recipient reads skip erased accounts.** Every membership-picked recipient
  in jobs and notifiers filters `user.pseudonymisedAt: null` (an erased sole
  owner's row stays ACTIVE), and so do the task-due assignee, the field
  owner on agro signals, the digest and the SharePoint sync's actor. Held by §3
  of the same guard.
- **The outbox sender marks with `updateMany`**, so a row erased mid-send is a
  zero count rather than an exception that aborts the batch.
- **The erasure transaction has an explicit budget**: 60 s, 10 s to acquire.
- **The export caps assistant turns** per farm, keeping the newest, and says
  so in the collection's `truncated` (the shape #3766 documented, kept when the
  two were merged). It also splits the usage line: product events go after
  their own 90 days, AI usage loses the name at erasure.

## Third screening (same PR)

- **Access-key note.** `AccessKey.note` («Бележка (за кого е)») is staff's
  note of whom a key was for, usually a name, tied one-to-one to the account
  by the unique `usedById`. Erasure clears it on the key the person redeemed;
  the row stays as the record of the grant. §8 of the registry guard gained a
  fifth population that finds this class: text columns on a model with ONE
  row per person (a unique FK to `User`), unless the registry deletes the
  model whole.
- **Reopened lines.** The diary copy reaches the person's register lines of
  any status. A reopened line keeps its entry, and completing it again after
  the erasure keeps what that entry holds. `hasCertSnapshot` now requires a
  non-empty value, so an entry whose keys hold null or '' does not stop the
  search for a sibling that holds values. Neither changes a saved value.
- **Per-farm audit rows describe this run.** The memberships are read before
  anything ends them; `membershipEnded` is true only for a row this run ended,
  and a farm where nothing changed gets no row. The rows are written last,
  just before the `User` update, in farm-id order, so the chain locks are held
  briefly and always taken in the same order.
- **Farm page by the usable-owner rule.** A farm the person owned loses its
  public page unless another ACTIVE owner is neither suspended nor erased —
  the rule a suspension's takedown uses (#3759).
- **Google and SharePoint.** A connection holds the grant of the person who
  authorised it, so documents kept going into their private Drive. The
  connections whose `INTEGRATION_CONNECTION_CREATED` audit row names the
  person are switched off and their credential cleared, counted in the farm's
  audit row. Neither flow re-authorises a row in place, so the creator is the
  grant's owner. The grant at Google or Microsoft is the person's to revoke.
- **Attachment keys.** A storage delete that fails after COMMIT logs the keys,
  so an operator can remove the bytes by hand.
- **Not done: an entry for a line that has none.** A line with no journal
  entry keeps the copy on the line instead (above). Creating an
  `INPUT_APPLICATION` entry to hold the copy was measured and is NOT
  invisible: the season recap's activity count, the satellite briefing's
  journal count and possibly the journaling streak move; a later
  re-completion of that line finds the entry and records no stock
  consumption (`recordInputApplication` answers `already_applied`); and with
  a fresh treatment handle a withdrawal orphans it into the journal list. The
  decision went to the owner, and the line-level column above replaced it.

## Fourth screening (certificates-on-the-line PR)

- **Farm memberships are exported** (`farmMemberships`): farm name, role,
  status, dates, both certificate numbers and the agronomist, because erasure
  clears those fields. `TenantMembership` is `exported` in the tenant-scoped
  list, and the column guard and the export suite now range over the
  tenant-scoped exported models as well as the tenantless ones.
  `OperationParcel.certificatesJson` is not exported: erasure alone writes it,
  so there is no export afterwards to carry it.
- **Preferences reset.** `uiLanguage`, `bottomTabOrder`, `newsTagPreferences`,
  `channelDigestOptIn`, `channelDigestSentOn`, `epordReminderEnabled`,
  `navTrialLayout` and `isPrivateRelay` return to their schema defaults with the
  tombstone. Nothing after that point composes text in `uiLanguage`.
- **An undecryptable address stops the erasure.** The address is the only key
  for the outbox, invitation and code rows, and a failed decrypt reads back as
  NULL (the PII middleware) or as ciphertext (the field extension), which
  matches none of them. The erasure throws instead, so the
  sweep records the attempt and retries.
- **A token refresh in flight cannot restore a cleared secret.** The Google and
  SharePoint refresh write-backs update only a connection still enabled and
  still holding a secret.
- **Export wording.** The credentials line no longer says sessions are deleted,
  and the attachments line names voice notes and says they are removed at
  erasure.
