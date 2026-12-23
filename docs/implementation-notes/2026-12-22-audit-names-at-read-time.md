# 2026-12-22 — audit entries: names at read time, keyed log hash, person data out of diffs

The remainder of #3808 once #3818 had landed. #3818 already made the member
events write `user <id>`, invitations write the invited domain, dropped
`ownerEmail` from farm creation and redacted every encrypted field from the
extension's diffs, so none of that is repeated here.

## Design

- **Read time.** `listAuditLogs` passes each page through
  `resolveAuditSubjects`: on a `TenantMembership` entry, every `user <id>` is
  replaced by that member's current address, or by `(erased account)` once the
  account is erased. One read per page, against this farm's memberships only,
  so a person who was never a member here is never named. A member who has left
  is shown by address, which is what these entries held before the writers
  stopped storing it, and nothing more.
- **Login and verification rows** carry no `identifierHash`. They already carry
  the user id; the row outlives an erasure, and the value was an unkeyed
  SHA-256 of the address, recomputable by anyone holding the address. Rows
  written before this keep it: the chain cannot be rewritten.
- **Log lines** keep the correlation, keyed: `hashEmailForLog` calls
  `hashForLog`, an HMAC under the lookup key over `auth-log:<address>`, so it
  never equals a stored `emailHash`. It never throws; a missing key yields a
  fixed marker, so a sign-in cannot fail on a log field.
- **Diffs** redact plaintext person data through #3818's `protectedFieldsOf`,
  the one function: every `OTHER_PERSON_REFERENCES` column that holds a
  contact, name or address (all but ids and `NOT_A_PERSON`; a price-only
  listing edit used to copy the seller's phone into the chain), and a member's
  plant-protection certificates (`applicatorCertNo`, `agronomistCertNo`,
  `agronomistName`), on the membership and inside a spray entry's
  `conditionsJson` snapshot. Derived from the registry, so a column classified
  there is covered with no second list.
- **Rent payments** name the lease by id.

## Decisions

- `hashEmailForLog` is removed from `audit-calls-carry-no-protected-values`'s
  reducers: it is a log-line value, and an audit call carrying it is flagged
  like the address.
- The invitation half of the old read-time resolver is dropped: the stored
  entries carry the domain only, so there is nothing to resolve.
- Checked before keying the hash: nothing reads `auth.identifierHash` back from
  audit rows (no UI, export, stream mapping or document beyond `docs/auth.md`),
  and the lookup key is available wherever the function runs: a pinned
  `LOOKUP_HMAC_KEY`, else the encryption key's material, else the dev/test
  fallback. Production without `DATA_ENCRYPTION_KEY` refuses to start.
