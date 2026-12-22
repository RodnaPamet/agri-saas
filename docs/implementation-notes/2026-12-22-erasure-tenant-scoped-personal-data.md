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
- `UserSession`;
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

- **Copy first.** `farm-record-diary.ts` prints a spray line's certificates from
  its `INPUT_APPLICATION` entry's `conditionsJson`, falling back to the TASK
  ASSIGNEE's membership in that farm. So erasure reads the person's assigned
  `OperationParcel`s and their entries (two queries, not per farm) and writes
  the membership's values into each entry that lacks them. A value already on
  an entry is never overwritten.
- **The diary's fallback is per ASSIGNEE, not per line.** Once one of a
  person's lines in the printed scope has no snapshot, their membership fills
  the gaps in their OTHER snapshots too. Copying into partial snapshots
  reproduces that for the filed register; in a scope that contains only the
  partial line, it now shows the person's certificate where it showed a blank.
  That is a fact about the diary, recorded here rather than changed.
- **A line with no journal entry has nowhere to hold the copy.** It prints
  blank afterwards. Counted as `diary.linesWithoutEntry` in the outcome and the
  `account-erasure.completed` log line, never hidden.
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
