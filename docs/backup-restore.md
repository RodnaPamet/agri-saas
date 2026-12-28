# Backup & restore — the production VMs

**Owner:** whoever is on call. **Last reviewed:** 2026-10-25 — both stacks' backup mechanisms were replaced on that date, and both are drilled.

This is the operator runbook for the production database's backup and
its restore drill. It supersedes the AWS RDS story that
`docs/slos.md` and `docs/incident-response.md` used to describe —
see [What changed](#what-changed-on-2026-08-01) at the bottom.

---

## What production actually is

**Two independent stacks**, both in `europe-west1-b` of project
`hazel-design-419410`, each a single GCE instance running Docker
Compose with Postgres in a local Docker volume on the instance's boot
disk:

| | `agrent` | `inflect-compliance` |
|---|---|---|
| Image | `ghcr.io/inflect-compliance/**agri-saas**` | `ghcr.io/inflect-compliance/**inflect-compliance**` |
| Built by | **this repo** | a different repo |
| Host | `app.agrent.bg` | `inflect.34-140-180-255.sslip.io` |
| Stack dir | `/opt/agrent` | `/opt/inflect` |
| PG volume | `agrent-pgdata` | `inflect_pgdata` |
| PG image | `agrent-db:local` (postgis+pgvector) | `postgres:16-alpine` |
| Encryption key in | `/opt/agrent/.env` | `/opt/inflect/.env.prod` |
| Disk | 80 GB `pd-balanced` | 50 GB `pd-balanced` |

They are **separate products that happen to share a GCP project**, not
two deployments of one codebase. This repo cannot affect the
`inflect-compliance` stack — its Watchtower watches an image this repo
never pushes to. It is documented and drilled here only because the
backup tooling lives here.

Neither has a managed database or a replica. For each, **everything is
on one disk in one zone.**

## The backups

**`agrent` is backed up by a nightly `pg_dump` to GCS.** Stood up 2026-10-25
to replace a snapshot schedule retired on 2026-10-12 — see
[the gap](#the-13-day-gap-2026-10-12-to-2026-10-25) below, which is the reason
the daily probe exists.

| Property | value |
|---|---|
| Unit | `agrent-db-backup.timer` → `agrent-db-backup.service` |
| Script | `/usr/local/sbin/agrent-db-backup` (root-only, 0755) — tracked at **`deploy/backup/`**, drift-checked by `deploy/check-drift.sh` |
| Cadence | daily **01:15 UTC**, `Persistent=true`, up to 300 s jitter |
| Destination | `gs://agrent-db-backups-hazel/agrent/YYYY/MM/DD/agrent-<UTC>.dump` **and** `…<UTC>.globals.sql` — see [why two](#why-two-objects-pg_dump-does-not-dump-roles) |
| Format | `pg_dump -Fc` (custom — `pg_restore` takes it directly) |
| Retention | **30 days**, by bucket lifecycle rule. Nothing else deletes. |
| Soft-delete | soft-delete 7 days (604800 s, effective 2026-10-25, read from GCP 2026-12-22): a dump the lifecycle deletes stays recoverable for 7 more days, so a dump exists for at most **37 days**. Nothing in this repository sets or checks it; re-read it with `gcloud storage buckets describe` before quoting it |
| Location | `eu` multi-region — survives the loss of `europe-west1-b` |
| Size | ~2.3 MB + ~900 B per night (54 MB database) |
| Identity | `agrent-db-backup@…` — `objectCreator` + `objectViewer` on this ONE bucket, **nothing at project level** |
| Key | `/etc/agrent-db-backup/sa-key.json`, root:root 0600 |

**Why 01:15 UTC.** An hour after the co-tenant's 00:15 dump, so two `pg_dump`s
never contend for this host's two vCPUs, and well before the 04:40 UTC
`Backup exists` probe — which must read a finished object rather than race the
writer creating it.

**Why a service-account key and not the metadata server.** This VM's default
service account carries the `devstorage.read_only` **scope**, and a scope caps
the token regardless of IAM, so no bucket binding would let it write. Changing
scopes requires the VM **stopped**, which is downtime for both products on this
host. The dedicated account holds neither role that can delete or overwrite, so
**nothing the backup script runs as** can destroy the history.

That is narrower than what stood here, which said a compromised box cannot
destroy the history. It does not follow: the box does not act as that account
for anything else it does. Measured 2026-10-25, with the role as it stands
since 2026-12-23 —

| | |
| --- | --- |
| VM's own identity | `880736019978-compute@developer.gserviceaccount.com` |
| its project roles | `roles/logging.logWriter` + `roles/monitoring.metricWriter` (it was `roles/editor` until 2026-12-23) |
| both buckets grant | `legacyObjectOwner` + `legacyBucketOwner` → `projectEditor` |
| what the scope adds | `devstorage.read_only`, whatever IAM says |

Until that change the delete protection was a **VM attribute**: the identity was
a project editor, and only the scope kept it from the buckets. It is no longer
one, so the `projectEditor` bindings do not reach it and the scope is a second
control. #2361 still tracks a retention policy, the control that does not
depend on who is asking.

**It is application-consistent**, unlike the disk snapshot it replaces — see the
warning at line 69 of the old section below, which this mechanism resolves
rather than inherits.

```bash
# Is it armed, and when does it next run?
systemctl list-timers agrent-db-backup.timer

# Did the last run succeed, and what did it say?
systemctl show agrent-db-backup.service -p Result -p ExecMainStatus
journalctl -u agrent-db-backup.service -n 20

# What exists? (needs the key; the VM's own token cannot read this bucket)
sudo CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=/etc/agrent-db-backup/sa-key.json \
  gcloud storage ls -l 'gs://agrent-db-backups-hazel/**'
```

**Verified end to end on 2026-10-25.** A run is not "uploaded and hoped": it
checks the dump is non-empty, that `pg_restore --list` parses it, that the
uploaded object's size matches, that a re-download is **byte-identical**, and
that the downloaded copy still parses to the same TOC entry count.

```
[agrent-db-backup] OK gs://agrent-db-backups-hazel/agrent/2026/10/25/agrent-20261025T092310Z.dump
                      size=2321429B toc_entries=1833 (local 1833) db=agrent_production
```

### `inflect-compliance` has the same mechanism, since 2026-10-25

This section used to be a warning that the sibling stack had **no backup at
all** — its snapshot schedule went in the same 2026-10-12 sweep and nothing
replaced it. That is no longer true, and the warning is kept in outline only
because the 13-day gap is the reason the daily `Backup exists` probe exists.

| | |
| --- | --- |
| Bucket | `gs://inflect-db-backups-hazel` — `eu` multi-region, UBLA on, `publicAccessPrevention: enforced`, 30-day lifecycle |
| Objects | `inflect/YYYY/MM/DD/inflect-<stamp>.dump` + `.globals.sql` sibling |
| Schedule | `inflect-db-backup.timer`, 02:15 UTC nightly |
| Identity | `inflect-db-backup@…` — `objectCreator` + `objectViewer` on this ONE bucket, **nothing at project level** |
| Key | `/etc/inflect-db-backup/sa-key.json`, root:root 0600 |
| Mechanism in repo | `deploy/backup/inflect-db-backup{,.service,.timer}` |

The identity caveat above does not carry over: that VM has run as its own
service account since 2026-12-03, not as the default one described there.

**Its globals half matters more than agrent's.** `pg_dump` omits roles while
emitting every GRANT that needs them, and this database has far more of them:

```
agrent   142 GRANTs
inflect  1010 GRANTs
```

so a dump restored without its `.globals.sql` fails over a thousand times.
Both roles it needs — `app_user` and `postgres` — are the same two agrent's
needs, which is why one battery serves both.

It remains a **different product in a different repository**. The mechanism is
recorded here because the backup tooling lives here and the drill below targets
both — not because the code is shared.

### Why two objects: `pg_dump` does not dump roles

Roles are **cluster**-level, so `pg_dump` omits them while happily emitting
every GRANT that depends on them. Measured on this database:

```
142  GRANT ... TO app_user
  0  CREATE ROLE / ALTER ROLE
251  mentions of app_user in the restorable SQL
```

Restored into a clean cluster, all 142 fail with `42704 role "app_user" does
not exist` — the same error class as #2319, arriving far from its cause and
reading like a permissions bug. **The data would land and the application's own
role would not exist.** The first version of this backup had exactly that
defect: it uploaded cleanly, matched its own size, round-tripped
byte-identically and parsed its own TOC, and was not restorable. Every one of
those checks was about the object; none was about whether it restores.

`pg_dumpall --roles-only` captures the missing half, as a sibling object with
the same timestamp. `--roles-only` rather than `--globals-only` because
tablespaces are unused here and would reference host paths absent on any
restore target.

The check is **derived**: the script extracts every role named by the dump's
own GRANTs and requires the globals to CREATE each one, so a role added to the
schema later cannot be silently missed. A hard-coded `app_user` would pass
forever and miss the next one.

### Restoring — and the rehearsal that proves it works

Restore the globals FIRST. Nothing else creates the roles the GRANTs need.

```bash
# 1. newest dump and its globals (the key; the VM's own token cannot read this)
export CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=/etc/agrent-db-backup/sa-key.json
NEW=$(sudo -E gcloud storage ls 'gs://agrent-db-backups-hazel/agrent/**.dump' | sort | tail -1)
sudo -E gcloud storage cp "$NEW" /tmp/d.dump
sudo -E gcloud storage cp "${NEW%.dump}.globals.sql" /tmp/g.sql

# 2. roles, then schema+data, into a throwaway on the SAME image production runs
sudo docker run -d --name restore-check -e POSTGRES_PASSWORD=x agrent-db:local
sudo docker cp /tmp/g.sql restore-check:/tmp/ && sudo docker cp /tmp/d.dump restore-check:/tmp/
sudo docker exec restore-check psql -U postgres -d postgres -f /tmp/g.sql
sudo docker exec restore-check psql -U postgres -c 'CREATE DATABASE restored'
sudo docker exec restore-check pg_restore -U postgres -d restored --no-owner /tmp/d.dump
```

Performed 2026-10-25. `pg_restore` reported **zero** errors, and the battery
against the restored database:

| check | result |
|---|---|
| `app_user` role exists | 1 |
| `tenant_isolation` policies | **93** |
| GRANTs to `app_user` | **554** |
| `Tenant` rows | 4 |
| `User` rows | 8 |
| migrations applied | 326 |
| `AuditLog` rows < 14 days | 283 |

RLS intact, role intact, grants intact, recent data present. That is a
disaster-recovery rehearsal rather than an assertion about an object, and it is
the first one this project has passed since 2026-10-02.

### The 13-day gap (2026-10-12 to 2026-10-25)

Worth keeping, because the failure was not in the backups — it was in the
monitoring, and the same shape can recur against the mechanism above.

The snapshot schedules were **deliberately** torn down on 2026-10-12. The audit
order proves intent rather than accident, since a policy delete fails while it
is still attached:

```
07:57:44–47  v1.compute.disks.removeResourcePolicies   detach from both disks
07:57:50–52  v1.compute.resourcePolicies.delete        delete both schedules
07:58:19+    v1.compute.snapshots.delete  × 60         delete the artefacts
```

Nothing replaced them, and nothing said so for 13 days. `restore-test.yml`
asserts exactly the right thing — schedule attached, newest snapshot under 26h
— and it was **never red**. It was *absent*: it last ran 2026-10-03, and its
next run was 2026-11-01.

```
2026-10-03  drill ran, passed
2026-10-12  teardown
2026-10-25  13 days, nothing reported — found by hand, chasing a different question
2026-11-01  the first run that would have failed
```

A correct check on a monthly cadence cannot see something that disappears
inside the month. That is why the daily **`Backup exists`** probe now asks the
cheap half of the question — "is there a recent backup" — and leaves the
expensive half — "does restoring it work" — to the drill. See #2329.

### What the mechanism was (retired 2026-10-12)

A GCE **snapshot schedule** attached to each disk:

| Property | `agrent` | `inflect-compliance` |
|---|---|---|
| Resource policy | `agrent-daily-snapshot` | `inflect-daily-snapshot` |
| Cadence | Daily, 02:00 UTC | Daily, 02:30 UTC (staggered) |
| Retention | 14 days | 14 days |
| Storage location | `eu` (multi-region — survives a zone loss) | same |
| On source-disk delete | `keep-auto-snapshots` — deleting the disk does **not** delete the backups | same |

```bash
# Is the schedule attached? (repeat for inflect-compliance)
gcloud compute disks describe agrent --zone europe-west1-b \
  --format='value(resourcePolicies)'

# What snapshots exist?
gcloud compute snapshots list --sort-by=~creationTimestamp \
  --format='table(name,status,storageBytes,sourceDisk.basename())'
```

### What this buys, and what it does not

- **RPO is about 5 minutes with the WAL archive, and up to 24 hours from the
  dump alone.** The dump is daily, so on its own a failure just before 01:15
  UTC loses nearly a full day of work. The WAL archive beside it (see
  [WAL archiving](#wal-archiving-pitr--p113) below) closes that to about five
  minutes. That figure is ACHIEVED, not just designed: on 2026-12-21 the PITR
  leg of the drill passed against the live bucket (run 50862604352), and its
  newest recovered transaction was 85 seconds older than the run. `docs/slos.md`
  SLO 6 states 5 minutes as the objective. The 1-hour target it carried before
  2026-09-10 was **retired** (#842), not met, and SLO 6 keeps that history.
- **The snapshot is crash-consistent, not application-consistent.** It
  captures the volume mid-transaction; Postgres replays WAL when it
  starts. This is a supported recovery mode, and the drill below
  exercises it deliberately rather than assuming it.
- **The encryption key rides along.** `DATA_ENCRYPTION_KEY` lives on
  the same disk as the data — `/opt/agrent/.env` for agrent,
  `/opt/inflect/.env.prod` for inflect-compliance — so a whole-disk
  restore recovers key and ciphertext together. Restoring the
  *database* alone somewhere else without that key yields unreadable
  ciphertext. Never treat a pgdata copy as a complete backup. The
  drill asserts the key is present on the restored disk, searching the
  stack directory rather than naming one file, precisely because the
  two stacks put it in differently-named files.

---

## WAL archiving (PITR) — P11.3

Owner decisions OD16 and OD30 (`docs/adr/0002-social-network-owner-decisions.md`):
the 24-hour recovery point was accepted for the beta, and WAL archiving is
approved and required before the national launch (#1202).

| Property | value |
|---|---|
| Tool | **pgBackRest**, from PGDG, installed in `deploy/postgres/Dockerfile`, so the archiver, production and the drill run one version |
| Config | `deploy/postgres/pgbackrest.conf`, mounted read-only at `/etc/pgbackrest/pgbackrest.conf` in `agrent-db`. It holds no secret |
| Repository | `gs://agrent-wal-hazel/agrent`, `eu` multi-region, uniform access, public access prevention enforced, soft-delete 30 days (2592000 s, read from GCP 2026-12-22) |
| WAL push | `archive_command = pgbackrest --stanza=agrent archive-push %p`, `archive_timeout = 300`, both on the db service's command line |
| Base backups | `agrent-pgbackrest-backup.timer`, 02:45 UTC daily: **full on Sunday, differential otherwise**. Tracked in `deploy/backup/`, drift-checked by `deploy/check-drift.sh` |
| Retention | `repo1-retention-full=2`, so two fulls and the WAL to replay from the older: a **7 to 14 day** point-in-time window |
| Identity | `agrent-wal-archive@hazel-design-419410.iam.gserviceaccount.com`, `roles/storage.objectAdmin` on THIS bucket only, nothing at project level |
| Key | `/etc/agrent-wal/gcs-key.json` on the VM, owner uid 999, mode 0400, bind-mounted read-only into `agrent-db`. **Never in this repository** |
| RPO | about **5 minutes**, achieved and drilled 2026-12-21: `archive_timeout` forces a segment closed at least that often, and a closed segment is pushed at once. Run 50862604352 recovered to 85 s before it started |

**Why a key and not the metadata server.** The same reason as the dump: this
VM's OAuth scope is `devstorage.read_only`, which caps a metadata token
whatever IAM grants, and widening it needs the VM stopped, which is downtime
for playerz too. `deploy/postgres/pgbackrest.conf` says `repo1-gcs-key-type=service`
for that reason.

**Why this identity CAN delete, unlike the dump's.** pgBackRest rewrites its
`backup.info` / `archive.info` on every backup and expires old backups itself.
Both need delete on GCS, where overwriting an object IS a delete. So the
protection against a compromised VM destroying the history is the bucket's
**30-day soft-delete**, not the role: a deleted object stays restorable for 30
days.

**The safety valve: `archive-push-queue-max=4GiB`.** If archiving breaks (a
revoked key, a deleted bucket), Postgres keeps every unarchived segment in
`pg_wal`, and this disk is shared with playerz. Past 4 GiB queued, pgBackRest
reports the segment archived and DROPS it. PITR is broken past that point until
the next full backup, and the database stays up. Watch for it:

```bash
# Archiving health: failed_count rising, or last_failed_time newer than
# last_archived_time, means WAL is NOT reaching the bucket.
sudo docker exec agrent-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select archived_count, last_archived_wal, last_archived_time, failed_count, last_failed_time from pg_stat_archiver"'
sudo docker exec -u postgres agrent-db pgbackrest --stanza=agrent info
sudo journalctl -u agrent-pgbackrest-backup.service -n 50 --no-pager
```

### Enabling it (first time) — the ORDER matters

1. Bucket, service account and key first. The key bind mount uses
   `create_host_path: false`, so `up` REFUSES while the key is missing, rather
   than mounting an empty directory (#2319).
2. Build pgbackrest ON TOP OF the running image, BEFORE the apply, with
   `deploy/postgres/Dockerfile.pgbackrest-overlay`
   (`--build-arg BASE_IMAGE=<the running image>`). Two things rule out the
   alternatives. `deploy/apply.sh` never rebuilds an image, so applying first
   would recreate the db with `archive_command` pointing at a binary the old
   image lacks. And `docker compose build db` is NOT safe: it builds the full
   `Dockerfile` from the mutable `postgres:16-trixie` and today's PGDG. On
   2026-12-21 that moved Postgres 16.15→16.16, pgvector 0.8.6→1.0.0 and
   PostGIS 3.6.4→3.7.0. The version gate caught it, and nothing running
   changed. Diff the FULL `dpkg-query -W` list of the running container
   against the new image. Only added packages are acceptable; any changed
   version is a stop. Expect exactly two additions: `pgbackrest` and
   `ca-certificates`. The base image has no CA bundle, and without it
   `stanza-create` aborts with error [095] "unable to get local issuer
   certificate" (measured 2026-12-21).
3. `deploy/apply.sh`. This recreates `agrent-db` (archive_mode needs a restart).
4. `pgbackrest --stanza=agrent stanza-create`, then `check`, then a first
   `--type=full backup`. Until stanza-create runs, archive-push fails and
   segments wait in `pg_wal`, so do it promptly.
5. Install the backup timer (`deploy/backup/README.md`) and dispatch the drill.

### Recovering to a point in time

On a FRESH stack, never over the live `agrent-pgdata`. Stop `app` and `worker`
first, so nothing writes into the cluster you are about to replace:

```bash
# 1. An empty volume, restored as the postgres user, archiving OFF so the
#    restored timeline can never be pushed back into the bucket.
sudo docker volume create agrent-pgdata-pitr
sudo docker run --rm -u postgres \
  -v /opt/agrent/deploy/postgres/pgbackrest.conf:/etc/pgbackrest/pgbackrest.conf:ro \
  -v /etc/agrent-wal/gcs-key.json:/etc/pgbackrest/gcs-key.json:ro \
  -v agrent-pgdata-pitr:/var/lib/postgresql/data \
  --entrypoint pgbackrest agrent-db:local --stanza=agrent \
  --type=time "--target=2026-12-21 09:30:00+00" --target-action=promote \
  --archive-mode=off restore
# 2. Point the db service at agrent-pgdata-pitr (or swap the volumes), start db
#    ALONE, and check the data before starting app and worker.
```

The monthly drill performs exactly this restore (to the newest point rather
than a time), so a passing drill is the rehearsal.

**Before step 2 starts `app`: [re-apply deletions made after the recovery
point](#re-apply-deletions-made-after-the-recovery-point).** A restore to a
time is the case that step exists for — and the old cluster is still on
`agrent-pgdata` because this procedure never restores over it, which is what
makes the list readable.

---

## The restore drill

`infra/scripts/restore-test-dump.sh`, monthly via
`.github/workflows/restore-test.yml` (04:00 UTC on the 1st) and runnable by
hand any time:

```bash
BACKUP_BUCKET=agrent-db-backups-hazel BACKUP_PREFIX=agrent/ \
PG_IMAGE=$(docker build -q deploy/postgres) \
  ./infra/scripts/restore-test-dump.sh
```

It fetches the newest `*.dump`, requires its `*.globals.sql` sibling, restores
**the globals first** into a clean Postgres built from `deploy/postgres/Dockerfile`
— the same image production runs, because the dump carries `postgis`, `vector`
and `pg_trgm` extension objects — and then runs the validation battery:
`SELECT 1`, `Tenant` and `User` readable, migrations applied,
`tenant_isolation` policies present, `app_user` present **and holding table
grants**.

### The PITR leg (P11.3)

A second step in the same job, `infra/scripts/restore-test-pitr.sh`, restores
the newest pgBackRest base backup from `gs://$WAL_BUCKET` and replays every WAL
segment archived after it. It fails unless the highest segment recovery
fetched is at least the archive's newest (`pgbackrest info`'s `archive max`),
so a restore that stopped at the base backup cannot pass on the strength of the
backup alone. It runs whether or not the dump leg passed, because the two
backups are independent. Both legs then assert the **social tables**
(`DirectMessage`, `Conversation`, `ChannelPost`, `ChannelMembership`,
`ContentReport`, `StatementOfReasons`, `ReferralLead`) are present and
answer `count(*)`, from one list in `infra/scripts/restore-battery-social.sh`.
The counts are printed rather than floored: several are legitimately zero
before launch.

The build's identity (`agrent-restore-drill`, below) needs
`roles/storage.objectViewer` on the WAL bucket and nothing that writes there,
and the workflow needs the repo variable `WAL_BUCKET`. The preflight fails by
name when the variable is missing.

Runnable by hand against a local `posix` repository, which is how it was
built:

```bash
PG_IMAGE=$(docker build -q deploy/postgres) \
PGBACKREST_REPO1_TYPE=posix PGBACKREST_REPO1_PATH=/repo \
PITR_DOCKER_ARGS="-v my-repo-volume:/repo:ro" \
  ./infra/scripts/restore-test-pitr.sh
```

### Where the drill runs (owner ruling 2026-12-22)

**In our project, in the EU — not on the GitHub runner.** Until this ruling
both legs ran on a GitHub-hosted runner, downloading the newest dump and the
base backup plus WAL onto it, and where that runner is GitHub's choice. Now
`.github/workflows/restore-test.yml` submits `infra/restore-drill/cloudbuild.yaml`
as a **regional Cloud Build in `europe-west1`** (default pool, e2-standard-2)
and waits for it. The scripts and every assertion are unchanged; only the
machine moved.

| | |
|---|---|
| runs as | `agrent-restore-drill@` — `objectViewer` on the two backup buckets, `objectViewer` + `objectCreator` on the staging bucket, `logging.logWriter`. Nothing else |
| submitted by | `agrent-restore-trigger@` — federated for ONE workflow file: the token's `workflow_ref` must be `RodnaPamet/agri-saas/.github/workflows/restore-test.yml@refs/heads/main`, and the provider's condition also requires the `production` environment. `cloudbuild.builds.editor`, `iam.serviceAccountUser` on the drill SA, and the staging bucket. **No role on either backup bucket** |
| source uploaded | the drill's own files (`infra/scripts`, `infra/restore-drill`, `deploy/postgres`), staged in the EU bucket `agrent-drill-staging-eu` (7-day lifecycle) |
| logs | Cloud Logging only (`CLOUD_LOGGING_ONLY`), in this project. Never streamed to GitHub |
| what GitHub receives | the build id, its final status, and `results/<build id>.json`: the build's own id, UTC time, the dump's object name and size, the WAL segment recovery reached and the last replayed transaction time, and table COUNTS. No row contents |
| when it is green | only when the build ended `SUCCESS` **and** that object exists, names this build, and records both legs passed. An empty or unknown status, a missing object, or an object from another build is red |
| teardown | Cloud Build workers are ephemeral. A cancelled or failed run cancels its build (`cancel-if-running.sh`), and the build's own 90-minute timeout kills it if even that is lost |
| cost | about 30-45 build-minutes a run, roughly $0.25, usually inside the default pool's free minutes |
| a failure | is a red workflow, which `ci-failure-issue.yml` turns into an issue exactly as before |

**What this does NOT remove, stated plainly.** The workflow's identity can
SUBMIT a build, and a build running as the drill SA can read the backups —
that is the job. So whoever holds the trigger identity could submit a
different build that reads them. What changes is that in the normal run the
data no longer leaves the EU, and that the identity is narrowed: one
workflow file on `main`, in the `production` environment, and no direct role
on either bucket.
`docs/compliance/gaps.md` G-18 carries the residual.

The runner image is built in the first step from two digest-pinned bases
(`infra/restore-drill/runner.Dockerfile`): the cloud-sdk image no longer ships
a docker client, so the static binary is copied from the official
`docker:*-cli` image, and nothing is installed at run time. The PITR leg
ships its pgBackRest configuration in a docker VOLUME rather than a bind
mount, because a bind mount names a path on the docker host, which inside a
build step is the worker, not the checkout.

**Enabling the Cloud Build API grants `roles/cloudbuild.builds.builder`
project-wide to the legacy `<project number>@cloudbuild.gserviceaccount.com`
account**, and that role can read objects in every bucket, the backups
included. Nothing here uses that account (the drill names its own), so the
grant was removed on 2026-12-22, right after enabling the API. Re-enabling the
API, or anything else that re-runs Google's default grants, may add it back:
check for it.

**Setting it up and undoing it** is a GCP change the owner's coordinator
makes; the ordered command list, each with its undo, is in the PR that
introduced this section. The old CI identity `github-restore-test@` LOST its
`objectViewer` on both backup buckets at 12:42 UTC on 2026-12-22, after the
first EU run was green on both legs (run 51050689369, Cloud Build `32de6860`
in europe-west1). It kept `legacyBucketReader` (list, no object read) on the
dump bucket, because the daily `Backup exists` probe runs as the same identity
and only LISTS it — and the probe was green with only that (run 51060326812).

**Its project roles were removed on 2026-12-22** (owner-approved, done by the
coordinator): `roles/compute.instanceAdmin.v1`, `roles/compute.storageAdmin`
and `roles/iap.tunnelResourceAccessor`, left over from the snapshot drill that
booted a VM. Undo:
`gcloud projects add-iam-policy-binding hazel-design-419410
--member=serviceAccount:github-restore-test@hazel-design-419410.iam.gserviceaccount.com
--role=<each of the three> --condition=None`.

**That removal broke the daily `Backup exists` probe**, and the evidence used
to justify it could not have shown it would. `.github/scripts/backup-exists.sh`
runs `gcloud compute snapshots list`, which needed `compute.snapshots.list`
from one of those roles: run 51005383242 failed at 08:48 UTC with "Required
compute.snapshots.list". The audit log had shown no compute call by the
identity, but LIST reads are Data Access logs, which are off by default, so
their absence there proves nothing. The probe's permission was restored the
same morning with a custom role holding only that permission,
`projects/hazel-design-419410/roles/agrentSnapshotList`, bound to the same
identity.

So what the probe needs is exactly: `agrentSnapshotList` on the project, and
list access on the dump bucket (`legacyBucketReader`). Step 11 of the setup
removed its `objectViewer` on the two agrent backup buckets on 2026-12-22,
after the first EU run was green (run 51050689369), and the probe run that
followed it passed (run 51060326812).

### What it asserts, and what it deliberately does not

It answers **"does restoring work"**. It does **not** gate freshness — the
daily `Backup exists` workflow owns that question (#2329), because a monthly
cadence is what let a total absence of backups go unreported for 13 days. The
age the drill prints is information; a months-old dump can answer the
restorability question perfectly well, and the probe is what says it is old.

Two flags in it are load-bearing and should not be "tidied":

- **`pg_restore --exit-on-error`.** By default `pg_restore` continues past
  errors and exits **0**, reporting them as warnings on stderr. Without the
  flag a restore that failed 142 GRANTs still "succeeds".
- **globals before database.** The globals create the roles the dump's GRANTs
  name. Reversed, every GRANT fails.

### It no longer boots a VM, and that removed a failure family

The previous drill (`infra/scripts/restore-test-gcp.sh`, now **retired** —
see its header) created a disk from a snapshot, booted a throwaway VM, mounted
the disk and let Postgres perform WAL recovery, which was the crash-consistent
snapshot's whole correctness argument. A `pg_dump` has no WAL to recover and no
disk to boot.

So the drill needs no GCE resources at all, which retires the
`exit 75 — NOT TESTED` path: on **2026-09-01** both targets hit
`ZONE_RESOURCE_POOL_EXHAUSTED` for a `pd-balanced` disk and the drill could not
report on the backups at all. A drill that cannot get hardware cannot answer.

### One stack is drilled

One matrix, one script, one image, one leg:

| leg | bucket variable | prefix |
| --- | --- | --- |
| `agrent` | `BACKUP_BUCKET` | `agrent/` |

`fail-fast: false` is load-bearing and `oi-3-backup-restore` asserts it, and it
stays with a ONE-entry matrix on purpose: its property — one product's restore
failing must not cancel the other's leg and report *nothing* about that stack —
returns the moment a second target is added, and a reader re-adding one must
not inherit the fail-fast default by omission.

### `inflect-compliance` is not drilled here

Removed from this drill on 2026-12-04 (owner ruling, #2652). **This is a
statement about THIS repository, not about that stack's backups**, which exist:
a nightly `pg_dump` to `gs://inflect-db-backups-hazel` at 02:15 UTC since
2026-10-25, with the mechanism tracked at `deploy/backup/inflect-db-backup*`
and graded by `tests/guards/backup-mechanism-is-tracked.test.ts`. Nothing about
that changed.

What changed is the honesty of the leg. **The inflect restore SUCCEEDED and
then failed agri-saas's extension declaration, every month.** There is one
shared "Build the Postgres image production runs" step and one
`deploy/postgres/required-extensions`, both describing this product's
catalogue, so the leg restored a different product's dump into this product's
image and graded it against this product's declaration. Measured on the last
two scheduled runs, identical both times:

```
Restore Test (agrent)              success
Restore Test (inflect-compliance)  failure
  restored cluster is MISSING declared extension(s):
    fuzzystrmatch postgis postgis_topology
```

inflect runs `postgres:16-alpine` and needs none of those. The drill was asking
it to be agri-saas.

A permanently-red leg costs the OTHER leg its signal: #2652 is the auto-filed
CI-failure issue for this workflow and could never self-close while one leg
failed monthly, so a future **agrent** restore failure would have arrived as
another comment on an already-red issue instead of as a new one. That is
degraded monitoring on the one backup this repository owns.

**What this costs, stated rather than argued away: this repository now has no
signal about inflect's backups at all.** Not this drill, and not the daily
`Backup exists` probe either — that workflow reads a single `BACKUP_BUCKET`
with no matrix and has only ever covered agrent. The drill inflect needs is
owed on its own repository, where its image, its extension set and its
validation battery live: **RodnaPamet/inflect-compliance#6096** (porting is cheap
— the backup tooling is shared and the battery was measured portable; it is the
image and the declared extension set that do not travel).

`tests/guards/restore-drill-targets-what-exists.test.ts` is what forces this
section to exist. It asserts every stack in the table at the top is in exactly
one of three states — drilled, declared unbacked, or declared not drilled here
— never none and never two, and it **refuses the third state to any stack this
repo builds**, deriving that from the `Built by` row above. So `agrent` cannot
leave the drill behind a sentence like this one; a sibling product can, with the
reason written down.

That guard has now forced three separate edits here, which is the notification
it exists to give: the leg was removed on 2026-10-25 when inflect had no
backup, added back the same day once it did, and removed again on 2026-12-04 —
and each time the runbook had to say so before CI would pass.

The CI identity `github-restore-test@` still holds `objectViewer` on the
inflect bucket, granted when the leg existed, and holds nothing else there — it
can read backups and cannot write or delete. Left in place deliberately: it is
read-only, and revoking it would have to be undone by whoever stands the
sibling drill up.

## Drill history

`tests/guards/oi-3-backup-restore.test.ts` points readers here for the drill's
last-run record, so it lives here rather than only in the Actions tab.

| date | trigger | outcome |
|---|---|---|
| 2026-07-01 | schedule | **failed — different workflow.** The old AWS RDS drill, dead at `Configure AWS credentials (OIDC)`. It tested infrastructure neither product runs; replaced 2026-08-01. |
| 2026-08-01 | schedule | **failed — same old workflow**, same AWS credential step. |
| 2026-08-21 | manual ×3 | first two failed while the GCP drill was being brought up; **the third PASSED — the first genuine restore verification either stack has ever had.** |
| 2026-09-01 | schedule | **exit 75 — NOT TESTED.** Both targets hit `ZONE_RESOURCE_POOL_EXHAUSTED` for a pd-balanced disk in `europe-west1-b`. The backups were fine: schedule attached and newest snapshot 6h old on both, verified before it stopped. This was the FIRST scheduled run of the current drill, and it is what the zone fallback above exists for. |
| 2026-09-01 | manual | **PASSED on both targets** (run 33512186670), re-run the same afternoon once capacity came back — the correct response to an exit 75. |
| 2026-10-01 | schedule | **failed — a defect in the drill, not in the backup** (run 36851363940, issue #1179). Both targets died at step 4 with `PGDATA_HOST: unbound variable` after a pile of `command not found`. Cause: the remote script was built with an UNQUOTED heredoc, so backticks in its own COMMENTS were command substitutions evaluated on the runner. #990 added a comment with an odd number of them; the unterminated substitution swallowed the rest of the heredoc and ran it locally — `apt-get`, a real `docker build`, then `docker run -v "$PGDATA_HOST"` with the variable unset. No SSH connection was ever opened, so the restore was never attempted and the whole validation battery was unreachable. Fixed by #1212 (escape every backtick in the body) with `tests/guards/shell-heredoc-no-live-backticks.test.ts` to keep it that way, plus `tests/guards/restore-drill-remote-script.test.ts`, which EXECUTES the drill against a stubbed `gcloud` and asserts the payload that reaches the VM is complete and `bash -n`-clean. |

| 2026-10-02 | manual | **PASSED on both targets** (run 36979511033, `12f52f0d` — i.e. main WITH #1212 and #1226). The first green drill since #1179 broke it, and the evidence that the backup itself was never the problem: snapshot restored to a WAL-recovered Postgres with migrations, RLS policies and `app_user` intact. 4m07s (agrent) and 3m40s (inflect-compliance) against `timeout-minutes: 45`. Dispatched rather than scheduled, because `gh run rerun` replays the original commit and could never clear a drill broken by a code defect. **#1225's change to the heredoc landed after this run and has NOT been exercised against real GCP** — the next scheduled run is 2026-11-01. |

| 2026-11-01 | schedule | **agrent PASSED, inflect-compliance failed** (run 41300435525) — and the failure was the DRILL's declaration, not the dump: inflect's restore completed and then missed `fuzzystrmatch postgis postgis_topology`, which `postgres:16-alpine` does not ship and inflect does not use. Re-dispatched the same day for agrent (41308018411, PASSED). This is the run that opened #2652. |
| 2026-12-01 | schedule | **agrent PASSED, inflect-compliance failed identically** (run 46758760484). Two consecutive months of the same wrong question, so the leg was removed on 2026-12-04 — see "`inflect-compliance` is not drilled here" above. **agrent's leg has been green on every run since 2026-10-03**; #2652 was held open entirely by the sibling. |

Three things that table is here to stop being misread:

- **Do not read the 07-01 and 08-01 rows as this drill failing.** They are a
  different workflow against different infrastructure. `gh run list --workflow
  restore-test.yml` returns both systems under one name, because the file was
  replaced rather than renamed — so a raw conclusion column reads as three
  consecutive failures of one thing when it is two failures of a dead thing and
  one of a new thing.
- **Exit 75 is not a failed restore.** It means every zone in the region was
  out of capacity, so the drill never got to test anything. The job still goes
  red — an unverified restore path deserves attention — but the summary says
  `NOT TESTED`, and the correct response is to re-run it, not to start an
  incident.
- **A drill that fails before step 4 finishes has told you nothing about the
  backup.** 2026-10-01 is the worked example: a red job, two red targets, and
  zero evidence either way, because the failure was in the drill's own string
  building. Read the step log for which of the five steps printed a `✓` before
  deciding whether to be worried. Steps 1 and 2 (schedule attached, snapshot
  fresh) passing is real information even when the rest never ran.
- **`gh run rerun` cannot clear this class.** A re-run replays the ORIGINAL
  commit, so a drill broken by a code defect fails identically forever. Push the
  fix and dispatch the workflow (`gh workflow run restore-test.yml`) once it is
  on `main`.

## Recovering for real

The procedure that stood here listed snapshots, built a disk from one and
swapped boot disks. **None of that is possible** — every snapshot and both
resource policies were deleted on 2026-10-12. Recovery is now restore-the-dump,
and the first step is not the database.

```bash
PROJ=hazel-design-419410

# 0. THE ENCRYPTION KEY, FIRST. Not because it is needed first, but because
#    discovering it is missing AFTER a restore is the worst moment to find out:
#    the rows come back and every encrypted column is unreadable.
gcloud secrets versions access latest \
  --secret=agrent-data-encryption-key --project "$PROJ"
#    (inflect-compliance-data-encryption-key for the other stack.)
#    This goes into the new host's env file as DATA_ENCRYPTION_KEY. It is NOT
#    in the dump and cannot be — a pg_dump carries no environment.

# 1. If the box is still reachable, salvage from the LIVE volume first.
#    The nightly dump is up to 24h stale and is the floor, not the ceiling.
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo docker exec agrent-db pg_dump -Fc -U inflect agrent_production > /tmp/salvage.dump"

# 2. Otherwise take the newest nightly pair. BOTH objects, same timestamp.
gcloud storage ls -l 'gs://agrent-db-backups-hazel/agrent/**' | tail -5
gcloud storage cp gs://agrent-db-backups-hazel/agrent/YYYY/MM/DD/agrent-<TS>.dump        .
gcloud storage cp gs://agrent-db-backups-hazel/agrent/YYYY/MM/DD/agrent-<TS>.globals.sql .

# 3. GLOBALS FIRST, then the database. The other order fails every GRANT with
#    `42704 role "app_user" does not exist` — see the section above.
psql      -U postgres -f agrent-<TS>.globals.sql
pg_restore -U postgres -d agrent_production --exit-on-error agrent-<TS>.dump
```

Then verify the stack: `/api/readyz`, `/manifest.webmanifest`, `/sw.js` — the
same three checks `deploy/apply.sh` health-verifies. `readyz` exercises the
encryption key, so a wrong or missing key fails there rather than silently
serving unreadable columns.

`infra/scripts/restore-test-dump.sh` performs steps 2–3 unattended every month
against a clean Postgres, so the half of this procedure that can be rehearsed
is rehearsed. Step 0 is not covered by that drill — the drill restores schema
and rows, which need no key.

**Then, before `app` and `worker` serve anybody: [re-apply deletions made after
the recovery point](#re-apply-deletions-made-after-the-recovery-point).** In
step 1's salvage case there is nothing to re-apply — the salvage IS the
newest state. Every other path restores to an older point.

### Re-apply deletions made after the recovery point

**Required after ANY restore into production, before `app` and `worker` are
started.** Owner ruling 2026-12-22 (ADR 0002 OD64): if the service is restored
from a copy, everything deleted after the moment restored to is deleted again
before the service reopens. The privacy notice will say so (draft in PR #3757).
`tests/guards/backup-restore-reapply-deletions.test.ts` requires this heading
and the links to it from both restore procedures.

A restored database does not know about those deletions. It holds the state at
the recovery point, so an account erased afterwards is back with its name and
email, a deletion REQUEST made afterwards has vanished (and so has its 30-day
clock), and a message or post the author retracted afterwards is readable
again. Nothing reopens until the list below has been worked.

**Where the list comes from.** Two places, and use both when both exist:

1. **The deletion ledger** (#3762), a record of deletions in its own bucket. It
   exists whether or not the old cluster does. It is off until the steps in
   [the deletion ledger](#the-deletion-ledger) are done; `/api/readyz` says
   which, in `capabilities.deletionLedger`.
2. **The OLD cluster**, while it exists. Both procedures above leave it in place
   (`agrent-pgdata`, never overwritten). Do not delete that volume until this
   step is done.

Nothing else records a deletion (measured 2026-12-22):

| candidate | why it is not a record |
|---|---|
| `PlatformAuditLog`, `AuditLog` | inside the database, so restored to the same point |
| container logs (`account-erasure.completed` carries the user id) | `json-file`, 10 MB × 3 per container, on the same disk: a few days at best, gone with the disk |
| the audit stream (Epic C.4) | per-TENANT SIEM delivery, configured by a farm; an erasure is tenantless and is not streamed |
| Sentry | errors only |

#### From the ledger

`T` is the recovery point, in UTC with its `Z` (for a dump, the dump's
timestamp). With the db, pgbouncer and redis containers up and **`app` and
`worker` stopped**. The order matters: a worker that starts first may erase a
person who withdrew their request after `T`.

```bash
# 1. YOUR OWN gcloud, not the server's key, which cannot read the bucket.
mkdir ledger
gcloud storage cp -r gs://agrent-deletion-ledger-hazel/deletions ledger/
chmod -R a+rX ledger
# Then copy the folder to the server, to /opt/agrent/ledger.

# 2. On the server. The copy may be older than the newest migration.
cd /opt/agrent
sudo docker compose -f docker-compose.vm.yml up -d db pgbouncer redis
sudo docker compose -f docker-compose.vm.yml run --rm --no-deps \
  --entrypoint ./node_modules/.bin/prisma app migrate deploy --schema=./prisma/schema

# 3. What it would do. Changes nothing.
sudo docker compose -f docker-compose.vm.yml run --rm --no-deps \
  -v /opt/agrent/ledger:/ledger:ro --entrypoint node app \
  dist/reapply-deletions.mjs --dir /ledger --since 2026-12-21T09:30:00Z

# 4. The same command with --write, once the worker has been stopped for 8
#    minutes: before that it refuses, because this may be the live database.
#    Repeating it is safe while app and worker are still stopped. NEVER after
#    reopening: it would put back a request the person has withdrawn since.
sudo docker compose -f docker-compose.vm.yml run --rm --no-deps \
  -v /opt/agrent/ledger:/ledger:ro --entrypoint node app \
  dist/reapply-deletions.mjs --dir /ledger --since 2026-12-21T09:30:00Z --write

# 5. Then remove the folder, here and on your own machine.
sudo rm -r /opt/agrent/ledger
```

Read these in the output (a line that starts with `{` is a log line, not part of it):

- **The first line names the database it is connected to**, by host and name.
- **The second line names the newest record.** Compare it with the moment the
  server was lost. Records are sent once a minute, so a deletion made in the last
  minute or so may be missing, and more if `readyz` was saying `behind`.
- **The last line must say `failed: 0`, `unreadable: 0` and `to check by hand: 0`**
  (exit code 0). Each failure is named above it by id. Run it again; if it still
  fails, do not reopen.
- **A `CHECK` line is an account or a farm whose deletion is pending in the copy
  but was never recorded.** Probably it was taken back while the ledger was
  off or behind, and the nightly sweep would erase it all the same. Look in the old cluster if it
  exists. If that settles nothing, start their 30 days again, which leaves them
  time to say so: `UPDATE "User" SET "deletionRequestedAt" = (now() AT TIME ZONE
  'UTC') WHERE id = '<id>';`. For a farm: `UPDATE "Tenant" SET "deletedAt" = (now()
  AT TIME ZONE 'UTC'), "updatedAt" = now() WHERE id = '<id>' AND "erasureStartedAt" IS NULL;`. Then run
  step 4 once more.
- **`FAILED erase-farm`** also gives the reason, which
  [the farm runbook](runbooks/farm-restore.md) explains. The farm is deleted
  either way, and nobody can open it. For `ACTIVE_SUBSCRIPTION` look at Stripe:
  the copy may be from before the subscription ended, and that notice will not
  come again. If it has ended, `UPDATE "BillingAccount" SET "status" = 'CANCELED'
  WHERE "tenantId" = '<id>';` and run step 4 once more.
- **`REFUSED`** means the worker finished a job in the last 8 minutes, or Redis
  could not be read. Make sure that both containers are stopped and wait. Add
  `--worker-is-stopped` only if you have checked with `docker ps`.
- **`not in this database`** counts accounts, farms and messages created after `T`. They
  need nothing, except the diary of a farm made after `T` and already erased:
  bring it over from the old cluster (below).

What it applies: erased accounts, deletion requests (with their ORIGINAL date,
so the 30 days are not restarted), withdrawn requests, direct messages, channel
posts and «Борса» messages deleted by their author, and farms: deleted, given
back within the 30 days, or erased for good. An erased farm's diary is printed
again and its three years are still counted from the original deletion. What it
does not:

- what an erased farm recorded after `T`. The copy does not have it, so the diary
  printed again ends at `T`. The original is in the old cluster: bring it over
  BEFORE step 4, which then keeps it (below);
- a farm deleted AND given back after `T`. It stays as the copy has it, so its
  page and listings, which that deletion took down, are up again;
- who closed an account. A closure by a moderator comes back as an ordinary
  request; the decision itself was lost with the database and is taken again
  from the notice. A closure that a moderator REVERSED after `T` comes back
  suspended, with no deletion pending: lift the suspension again.

`tests/integration/deletion-ledger-restore.test.ts` runs steps 3 and 4 on two
databases and compares them.

#### From the old cluster

Against the OLD cluster:

```sql
-- Accounts erased after T: re-run the erasure for each (eraseAccount(userId)).
SELECT id FROM "User" WHERE "pseudonymisedAt" > :T;
-- Deletion requests made after T and still pending: re-apply the request with
-- its ORIGINAL timestamp, so the 30-day clock is not restarted.
SELECT id, "deletionRequestedAt" FROM "User"
 WHERE "deletionRequestedAt" > :T AND "pseudonymisedAt" IS NULL;
-- Requests that existed at T and were CANCELLED after it: clear them, or the
-- sweep erases a person who asked to stay.
-- (compare: pending in the RESTORED cluster, NULL in the old one)
-- Content retracted by its author after T: set deletedAt again (and the body
-- to '' / attachment columns to NULL, as the delete usecases do).
SELECT id FROM "DirectMessage" WHERE "deletedAt" > :T;
SELECT id FROM "ChannelPost"   WHERE "deletedAt" > :T;
-- For a «Борса» message set "deletedAt" and nothing else: its own deletion keeps
-- the text.
SELECT id FROM "ExchangeMessage" WHERE "deletedAt" > :T;
-- For a farm set its original "deletedAt", and withdraw its page and listings.
-- One with "erasedAt" is erased again by the nightly job. A farm deleted in the
-- RESTORED cluster and not in the old one was given back: set
-- "deletedAt" = NULL and "updatedAt" = now(), as docs/runbooks/farm-restore.md does.
SELECT id, "deletedAt", "erasedAt" FROM "Tenant" WHERE "deletedAt" > :T OR "erasedAt" > :T;
```

**The diaries of farms erased after `T`** are documents a farmer may have to show
at an inspection, so bring the originals over before `--write` or any erasure
runs. With `psql` on the old cluster and then on the restored one:

```sql
\copy (SELECT * FROM "FarmDiaryArchive" WHERE "createdAt" > '<T>') TO 'diaries.csv' CSV
\copy "FarmDiaryArchive" FROM 'diaries.csv' CSV
```

They stay encrypted in the file. Delete it afterwards. If the old cluster is gone,
write down that those diaries end at `T`.

Rows the retention sweeps deleted after `T` need nothing by hand: each sweep
selects by age, so its next run deletes them again. Run each once before
reopening (`account-erasure-sweep` and the other retention sweeps in `schedules.ts`).

**When the old cluster is gone, so is the list**, unless the ledger is on. That
is the disk-loss case. Without the ledger the gap is the deletions of about the
last 5 minutes with WAL archiving healthy, and up to 24 hours with only the dump
left, and there is no way to find them. Say so in the incident record rather than
reopening as if the promise held. The owner accepted this gap for launch
(2026-12-22, OD69), and the notice states it as an exception. With the ledger on,
what remains is the last minute or so, plus whatever `readyz` was reporting as
`behind`.

### The deletion ledger

A small object per deletion, in a bucket of its own, holding an opaque id, the
kind and the time: `{"v":1,"kind":"ERASED","id":"…","at":"…"}`. Never a name, an
address or content. The `deletion-ledger` job writes them once a minute; design
in `src/lib/privacy/deletion-ledger.ts`.

| Property | value |
|---|---|
| Bucket | `gs://agrent-deletion-ledger-hazel`, `eu` multi-region |
| Identity | `agrent-deletion-ledger@…`, **`roles/storage.objectCreator` on this ONE bucket**: it can create objects, and cannot read, list, overwrite or delete them |
| Key | `DELETION_LEDGER_SERVICE_ACCOUNT_KEY` in `/opt/agrent/.env`, beside `DELETION_LEDGER_BUCKET` |
| Retention | 45 days (`DELETION_LEDGER_DAYS`), one more than the longest a backup copy lasts (`BACKUP_COPY_MAX_DAYS`), by lifecycle rule. A 44-day retention policy refuses an earlier deletion; it is not locked, so a bucket administrator can still remove it |
| When it fails | the deletion is not affected. The entry waits in `DeletionLedgerEntry` and is sent again every minute. `deletion-ledger.write_failed` in the worker log, and `readyz` says `behind` after 15 minutes |
| When it is not configured | off. The worker logs `deletion-ledger.off` once when it starts, and `readyz` says `off` |

**Turning it on.** Not done yet as of 2026-12-28. From an operator's machine:

```bash
PROJ=hazel-design-419410
BUCKET=agrent-deletion-ledger-hazel
SA=agrent-deletion-ledger@$PROJ.iam.gserviceaccount.com

# 1. The bucket. Soft-delete off, or an entry would outlive its 45 days.
gcloud storage buckets create gs://$BUCKET --project "$PROJ" --location=eu \
  --uniform-bucket-level-access --public-access-prevention \
  --soft-delete-duration=0 --retention-period=44d
printf '{"rule":[{"action":{"type":"Delete"},"condition":{"age":45}}]}' > lifecycle.json
gcloud storage buckets update gs://$BUCKET --lifecycle-file=lifecycle.json

# 2. An account that can only create objects, here and nowhere else.
gcloud iam service-accounts create agrent-deletion-ledger --project "$PROJ" \
  --display-name="Deletion ledger: create only"
gcloud storage buckets add-iam-policy-binding gs://$BUCKET \
  --member="serviceAccount:$SA" --role=roles/storage.objectCreator

# 3. Its key, as ONE line. Never print it.
umask 077
gcloud iam service-accounts keys create key.json --iam-account="$SA" --project "$PROJ"
{ echo "DELETION_LEDGER_BUCKET=$BUCKET"
  printf "DELETION_LEDGER_SERVICE_ACCOUNT_KEY='%s'\n" "$(python3 -c 'import json;print(json.dumps(json.load(open("key.json"))))')"
} > ledger.env

# 4. Prove what the key can and cannot do BEFORE using it.
echo '{}' > probe.json
export CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=$PWD/key.json
curl -sS -o /dev/null -w 'create %{http_code} (want 200)\n' -X POST --data-binary @probe.json \
  -H "Authorization: Bearer $(gcloud auth print-access-token)" -H 'Content-Type: application/json' \
  "https://storage.googleapis.com/upload/storage/v1/b/$BUCKET/o?uploadType=media&name=probe/setup.json"
gcloud storage cat gs://$BUCKET/probe/setup.json   # want 403, naming storage.objects.get
# Not `gcloud storage rm`: it reads the object first and never gets to the delete.
curl -sS -X DELETE -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  "https://storage.googleapis.com/storage/v1/b/$BUCKET/o/probe%2Fsetup.json"
                                                    # want 403, naming storage.objects.delete
unset CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE
```

The probe object is outside `deletions/`, so the restore step never reads it; it
goes after 45 days with everything else.

Then, on the server: back up `/opt/agrent/.env`, append the two lines of
`ledger.env`, and delete `ledger.env` and `key.json` everywhere. A new variable
needs the containers RECREATED, which no image update does, and both need it:
`worker` sends, `app` reports.

```bash
cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml up -d app worker
curl -s https://app.agrent.bg/api/readyz | python3 -c 'import json,sys;print(json.load(sys.stdin)["capabilities"]["deletionLedger"])'
```

It may say `behind` for a minute and then `ok`. The first run also records the
deletions of the last 45 days that the database still shows. It cannot record a
request already WITHDRAWN by then: after a restore to a time before the ledger was
on, those are the `CHECK` lines. No compose change
is needed: both services already read `.env`.

**Turning it off:** remove the two lines and recreate the two containers. Nothing
else depends on it. The entries already in the database go when they are 45 days
old, sent or not.

### The key is stored, and what that does and does not protect

| | |
| --- | --- |
| `agrent` | secret `agrent-data-encryption-key` |
| `inflect-compliance` | secret `inflect-compliance-data-encryption-key` |
| replication | user-managed, `europe-west1` + `europe-west4` (two EU regions) |
| source of truth | still the VM's env file — the secret is a DURABLE COPY, not the runtime source |

Each was verified on storage by comparing a SHA-256 of the stored version
against a SHA-256 of what the running container actually reports for
`DATA_ENCRYPTION_KEY` — equality, not presence, because a truncated or
banner-polluted payload stored as the recovery key would look like a backup
and fail only when it was needed.

**This is a durability control, not an access control.** Until 2026-12-23 this
VM's identity held `roles/editor`, which includes 18 `secretmanager.*`
permissions, so only the missing `cloud-platform` OAuth scope kept it from both
products' keys. It now holds `roles/logging.logWriter` and
`roles/monitoring.metricWriter` alone and can read neither. The other VM has run
as its own account since 2026-12-03. Having the app read its key at boot would
need both a role on that one secret and the wider scope, which is why it still
reads its env file and this is only a copy.

### Rotation must update the secret, or the copy goes stale silently

The stored copy is a snapshot of a value that can change. `DATA_ENCRYPTION_KEY`
rotation is supported (`DATA_ENCRYPTION_KEY_PREVIOUS` plus the sweep job), and
a rotation that does not add a new secret version leaves a durable copy of a
key that no longer decrypts anything — the same failure shape as a backup that
quietly stopped, and just as invisible.

`deploy/check-drift.sh` compares the live key's hash against the stored
version's hash for both stacks and fails on mismatch. It is **operator-run, not
scheduled**, so it catches a forgotten rotation at the next drift check rather
than immediately; adding the version is therefore a step in the rotation
procedure, not something to rely on a checker to notice.

---

## What changed on 2026-08-01

**Neither** production stack had an automated backup of any kind: no
cron, no systemd timer, no snapshot schedule, zero snapshots. The only
dumps anywhere were four ad-hoc pre-deploy `pg_dump`s on agrent from
1–4 July, sitting on the same disk as the database they were backing
up. `inflect-compliance` — 7 tenants, 18 users, audit rows written
that same day — had nothing at all.

It was nearly missed a second time: `CLAUDE.md` describes the
`inflect-compliance` VM as "being retired", and that was read as a
statement of fact rather than of intent. It is a live, separate
product still receiving auto-deploys. **Check what a VM is running
before believing a doc that says it is on its way out.**

Meanwhile a monthly "Restore Test" workflow had been failing since it
was written, and a guard test (`tests/guards/oi-3-backup-restore.test.ts`)
had ~25 green assertions about the shape of an AWS RDS restore script.
Both described infrastructure the product does not run: the workflow
died at the AWS credential step in 12 seconds every time, so the script
it existed to run had **never executed once**.

Fixed by: creating the snapshot schedule, taking an immediate first
snapshot, replacing the AWS drill with `restore-test-gcp.sh`,
re-pointing the workflow at it, and rewriting the guard to describe the
posture actually deployed. The AWS scripts (`restore-test.sh`,
`pg-dump-to-s3.sh`) were retired.

**Closed 2026-12-21:** the RPO was 24h, the stated objective since
2026-09-10 (#842). P11.3's WAL archive and its drilled point-in-time restore
brought it to about five minutes (`docs/slos.md` SLO 6). Detection is no longer the larger open item — a GCP uptime check and alert
policy have emailed an outage to one address since 2026-09-17 (#854). What
remains is that nobody is paged: response out of hours waits for someone to
read that inbox, accepted as the posture in #981 rather than tracked as a
gap.
