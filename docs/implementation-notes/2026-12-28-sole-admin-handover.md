# 2026-12-28: an organisation's only administrator, and account deletion

Refs #3797, #3924. The farm half is `2026-12-22-sole-owner-handover.md`.

## Design

Erasure deletes a person's `OrgMembership` rows, and nothing stops that leaving
an organisation with no `ORG_ADMIN`. The farm decision of 2026-12-22 is applied
to organisations: warn first, offer a handover, and never hold the erasure back.

```
GET  /api/account/deletion/farms         + organizations: [...]
POST /api/account/deletion/org-handover  { orgSlug, newAdminUserId }
```

## Decisions

- **The caller keeps their role.** A farm changes hands because it has one
  owner to speak of; an organisation may have several administrators. A person
  who cancels the deletion has then lost nothing.
- **No trigger and no refusal.** #3797 lists "refuse", "promote the oldest
  member" and "leave it without one". The last is what a farm gets, and promoting
  somebody who was never asked would give them access to every farm under it.
- **One list, not a second request.** The screen settles a lost answer by
  re-reading the list, so both kinds come from one read.
- **The second factor of ANY farm is owed**, as in `getOrgCtx`.
- **The `Organization` row is where a role change and a new farm meet.** The
  farm's foreign key already takes KEY SHARE on it, so the role change takes it
  FOR UPDATE and nothing new is locked when a farm is created. The placing of
  administrators in a new farm takes KEY SHARE too, on its own transaction.
- **`User`, then `Organization`.** The erasure holds the person and then writes
  the organisation's log, whose foreign key takes KEY SHARE there. That log's
  writer therefore takes the people an entry names before the chain's lock; the
  other way round, an ordinary entry about the person and their erasure
  deadlock.
- **A removal decides under the locks too**: the role, the last-administrator
  check and the row itself are read again there.
- **The erasure's row in the organisation's log is on the erasure's
  transaction**, unlike every other writer of that log, which appends after
  commit and tolerates a failure. No membership ends without its row; the cost
  is that a broken chain writer would hold the erasure until the next night.

## Not done

`/t/{farm}/onboarding` stays: Агрент offers it (`farm.setup`), the iPhone's
contract file lists it, and `tests/e2e/onboarding.spec.ts` drives it.
