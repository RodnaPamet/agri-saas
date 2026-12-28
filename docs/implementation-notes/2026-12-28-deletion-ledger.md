# 2026-12-28 — a record of deletions outside the database

Refs #3762, ADR 0002 OD64 and OD69.

## Design

A restored database does not know what was deleted after the moment it was
restored to. Until now the only list was the old cluster, so losing the disk lost
the list.

```
User / DirectMessage / ChannelPost
      │  compared once a minute (MISSING_ENTRIES_SQL)
      ▼
DeletionLedgerEntry  ──►  one small object per deletion, in its own bucket
      (sentAt NULL = still to send)         │  downloaded by an operator
                                            ▼
                    dist/reapply-deletions.mjs, on the restored database
```

## Files

| file | role |
|---|---|
| `src/lib/privacy/deletion-ledger.ts` | kinds, the object's shape, what is missing, what a restored account needs |
| `src/lib/privacy/deletion-ledger-bucket.ts` | configuration, and writing one object |
| `src/lib/privacy/deletion-ledger-capability.ts` | `capabilities.deletionLedger` on readyz |
| `src/app-layer/jobs/deletion-ledger.ts` | the minute job: note, send, tidy |
| `src/app-layer/usecases/deletion-reapply.ts`, `scripts/reapply-deletions.ts` | applying it, dry run by default |
| `src/app-layer/usecases/farm-deletion.ts` | deleting a farm, shared by the first deletion and the repeat |
| `src/lib/privacy/retracted-content.ts` | what an author's deletion writes, shared by the first deletion and the repeat |

## Decisions

- **The job derives the entries; the deletions do not write them.** An insert in
  the deletion's own transaction would abort the deletion when it failed, and one
  after the commit would be lost when it failed. Derived, neither can happen, and
  a deletion made by code nobody told about the ledger is recorded too. The price
  is up to a minute, and that a request made and withdrawn before the job saw it
  (inside one minute, or while the ledger was off) is not seen. A copy taken
  between the two would still erase the person, so the command names every
  pending request the ledger does not confirm and leaves it to a person.
- **A cancellation names the request it withdraws.** It is recognised after the
  fact, so its own time is only the account's last change, which can be later than
  a second request. Comparing by the named request makes the result independent of order.
- **Every object gets a new name.** Overwriting needs the delete permission the
  key does not have, and a second copy of an entry changes nothing.
- **The application cannot read the bucket.** The operator downloads it with
  their own account. A read permission on the server would have made the ledger
  readable to whoever took the server.
- **The erasure is `eraseAccount` itself**, after the request is put back, because
  the request is what hides the listings and takes down the farm page.
- **`--write` refuses while the worker's heartbeat is fresh or unreadable.** Every
  database here is reached through the same pgbouncer address, so its name cannot
  tell a restored copy from the live one; a worker at work can. On the live one a
  replay would put back a request the person has withdrawn since.
- **Who closed an account is not recorded.** The issue's kinds do not carry it. A
  moderator's closure returns as an ordinary request, and the decision is taken
  again from the notice.
- **Farms and «Борса» messages came second** (#4075, owner's decision
  2026-12-28), on the same pattern: the job derives them, nothing calls it.
- **A farm given back is an entry of its own**, naming the deletion it takes back,
  and the latest deletion not taken back wins. It is derived from `deletedAt`
  being empty again, so the operator's SQL needs no extra step that could be
  forgotten. Its time comes from `updatedAt`, which that SQL writes by hand, so
  the command applies what takes a deletion back whatever its time, and with it
  every withdrawal: `--until` must not cut between a deletion and its taking back.
- **`FARM_ERASED` also carries the deletion date.** The diary is kept for three
  years counted from it, and the farm's own entry may be older than the bucket.
- **Farms go last.** Erasing one can take messages with it, and prints a diary
  that an erased member's own step writes to first.
- **The erasure ignores `farms.erasure-sweep`.** That flag decides about farms
  still waiting; this one was already erased.
