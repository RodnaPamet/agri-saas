# 2026-12-21 — P11.3: WAL archiving and the PITR restore drill

Part of #1202 (P11, launch). Owner decisions OD16 and OD30 (WAL archiving is a
launch prerequisite), plus the 2026-12-21 ruling: **no disk snapshots**. The
posture is the nightly `pg_dump` plus the WAL archive.

## Design

```
agrent-db (postgres 16 + pgbackrest from PGDG)
  archive_command ── archive-push ──►  gs://agrent-wal-hazel/agrent/archive/…
  archive_timeout=300                  (EU, soft-delete 30 d)
host timer 02:45 UTC ── docker exec … backup (full Sun / diff) ──► …/backup/…
                                        expire: retention-full=2 (7–14 d window)

restore-test.yml (monthly, in the runner)
  leg 1: restore-test-dump.sh   newest dump + globals  ┐ both: assert_social_tables
  leg 2: restore-test-pitr.sh   newest base backup     ┘  (restore-battery-social.sh)
                                + every archived WAL segment
```

The PITR leg proves the WAL half separately. It reads `archive max` from
`pgbackrest info` BEFORE it restores, and it fails unless the highest segment
recovery fetched (from the postmaster's log) is at least that. A restore that
stops at the base backup, or a `restore_command` that fetches nothing, cannot
pass on the strength of the base backup alone. Rehearsed against a local
`posix` repository: rows inserted after the base backup came back, a deleted
segment failed it as a gap, and a missing social table failed it by name.

## Files

| file | role |
|---|---|
| `deploy/postgres/Dockerfile` | `pgbackrest` from PGDG; postgres-owned spool/log/lib dirs |
| `deploy/postgres/pgbackrest.conf` | repository, retention, `archive-push-queue-max`; no secret |
| `deploy/docker-compose.vm.yml` | db `command:` archive flags, config + key mounts, `PGBACKREST_PG1_USER` |
| `deploy/backup/agrent-pgbackrest-backup{,.service,.timer}` | `check`, then full or diff base backup, daily |
| `deploy/backup/agrent-db-backup` | also copies the live Caddyfile to `agrent/config/` |
| `deploy/check-drift.sh` | hashes the three new backup files on the VM |
| `infra/scripts/restore-battery-social.sh` | the seven social tables, ONE list, sourced by both drills |
| `infra/scripts/restore-test-pitr.sh` | the PITR leg |
| `infra/scripts/restore-test-dump.sh` | now also asserts the social tables |
| `.github/workflows/restore-test.yml` | `WAL_BUCKET` preflight, PITR step with a WIF-minted token |
| `tests/guards/restore-drill-social-tables.test.ts` | list ⊆ Prisma models, both drills wired |
| `docs/backup-restore.md`, `docs/slos.md`, `docs/deployment.md`, `CLAUDE.md` | the truth about snapshots, the new mechanism, SLO 6 |

## Decisions

- **pgBackRest over wal-g.** It is in PGDG, which the image already trusts, so
  there is no release binary to download and pin by hash. It also has the one
  feature a shared disk needs: `archive-push-queue-max`, which drops WAL rather
  than let a dead archive fill `pg_wal` and take playerz down with agrent.
- **A key file, not the metadata server.** The VM's scope is
  `devstorage.read_only`, measured again on 2026-12-21, and widening it needs a
  VM stop, which means playerz downtime. Same trade as the dump, approved by the
  session holding `gcloud`.
- **A separate bucket**, `agrent-wal-hazel`, not a prefix of the dump bucket.
  That bucket's 30-day AGE lifecycle would delete `archive.info`, which
  pgBackRest writes once at stanza-create and never rewrites. pgBackRest also
  needs delete, because on GCS an overwrite is a delete, and the dump bucket is
  built so that nothing can delete. Protection here is soft-delete instead.
- **The CI identity can only read the WAL bucket.** A restored, promoted
  cluster is on a new timeline. Writing it back would corrupt production's
  archive, so read-only IAM is one of three independent locks, with
  `--archive-mode=off` and `-c archive_mode=off`.
- **Social tables: present and countable, never floored.** Several are
  legitimately zero before launch. A floor that a quiet week can breach turns a
  monthly drill red for no defect.
- **SLO 6 is not moved.** Archiving is designed for about five minutes. The
  objective changes only after it is live and the PITR leg has passed on the
  live bucket. That is written as a condition, not a date.
- **The Caddyfile rides along with the dump, and `.env` does not.** The
  Caddyfile is untracked, hand-edited and shared with playerz. `.env` is
  production secrets, and #2357 owns where the key lives.

## Addendum — the layer-cache premise failed on the VM, so production uses an overlay

The decision above to put pgbackrest in "its own layer so the extension layer
stays cached" assumed the VM still held the base and layer it was built from.
It did not: `postgres:16-trixie` was absent locally, so BuildKit resolved the
mutable tag fresh, the extension RUN re-ran against today's PGDG, and the
candidate image carried Postgres 16.16, pgvector 1.0.0 and PostGIS 3.7.0
against the running 16.15 / 0.8.6 / 3.6.4. The apply procedure's version gate
stopped it before anything running changed.

`deploy/postgres/Dockerfile.pgbackrest-overlay` replaces the rebuild for
production: `FROM ${BASE_IMAGE}` (no default), plus one
`apt-get install --no-upgrade pgbackrest`. The gate is now a diff of the FULL
`dpkg-query -W` list, where an added package is fine and a changed version is a
stop, because a dependency can move as well as the three named extensions.
`Dockerfile` remains what a fresh host and the restore drill build. That the
drill restores with newer extension binaries than production runs is the
existing state of the dump drill too, and it is recorded rather than fixed
here, because aligning them is the Postgres/extension upgrade this change
deliberately does not make.

## Addendum — the first live PITR drill (run 50828488155)

The dump leg passed. The PITR leg died saying the archive held "NO base backup",
while a full backup (`20261221-135116F`) had completed an hour earlier.
`pgbackrest info` exits 0 even when it cannot read a repository: it reports the
error as the stanza's `status` (code 99) with an empty backup list. The script
counted backups without reading that status, so an access or configuration
failure was reported as a backup failure. The script now prints the stanza
status first and dies on any code other than 0 or 2, quoting pgBackRest's own
message. The next run names the real cause.

With #3697 the second run (50838261498) named the cause: `[ProtocolError] HTTP
request failed with 401`. pgBackRest's `token` key type copies the key into the
`Authorization` header verbatim (`src/storage/gcs/storage.c`), so the key must
carry its scheme. The workflow now passes `Bearer <access token>` and masks the
token itself.

## Addendum — the drill passed, and SLO 6 moved

Run 50862604352 (main `cb71611d`, with #3697 and #3699) passed both legs. The
PITR leg restored `20261221-135116F_20261221-135856D` and replayed WAL through
`00000001000000000000009D`. Its newest recovered transaction was committed at
17:50:37 UTC, 85 seconds before the run started at 17:52:02.

SLO 6 moved from 24 hours to 5 minutes in a separate PR, as this note promised.
The dump-only 24 hours is kept as the stated fallback for a broken archive.
`oi-3-runbook-and-slos` now asserts the new objective, the drill script beside
it, and that fallback. Pages that described restoring from a snapshot were
re-priced against the archive where they named an RPO.
