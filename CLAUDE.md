# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Development
npm run dev               # Start Next.js dev server
npm run build             # Validate env + build
npm run typecheck         # tsc --noEmit --incremental false — COLD, minutes
npm run typecheck:fast    # warm; trustworthy ONLY for files the cache knows
npm run lint              # ESLint + the ceiling gate (scripts/lint-ceiling.ts)
npm run lint:raw          # Plain `eslint .`, no ceiling
npm run lint:fix          # Plain `eslint . --fix`

# Database
# The Prisma schema lives in a folder, not a single file — 28 files:
#   base (generator + datasource, never redeclared elsewhere), enums, auth,
#   work, files, assets, automation, audit, schema (transitional, empty),
#   plus one per domain (agriculture, agro, ai, channels, exchange,
#   farm-identity, grain, insurance, inventory, journal, knowledge, library,
#   machines, market, planning, promotions, public-profile, social,
#   telemetry). This line read "21 files" and named twelve domains until
#   #2980 — six domain files had landed since without it being revisited, so
#   do NOT re-derive the count from here; `ls prisma/schema/*.prisma` is the
#   authority and this is a timestamp.
#   `compliance.prisma` / `vendor.prisma` / `processes.prisma` were deleted
#   by GRC teardown phase 3 (#567) — do not recreate them.
# Prisma concatenates every `.prisma` file in the folder at generate /
# migrate time. No preview flag is involved: `prismaSchemaFolder` went GA in
# Prisma 6 and is gone entirely in Prisma 7 (we pin ^7.10.0), so base.prisma's
# `generator client` block carries no `previewFeatures` — the folder path
# comes from `schema:` in `prisma.config.ts`. See prisma/schema/README.md.
npm run db:generate       # Regenerate Prisma client after schema changes
npm run db:push           # Push schema to DB (no migration file)
npm run db:migrate        # Create + apply a named migration interactively
npm run db:reset          # Drop, recreate, and reseed the DB

# Tests
npm test                  # Jest (parallel)
npm run test:ci           # Jest (sequential, no coverage) — used by
                          # `scripts/ci-local.mjs`, NOT by CI: the CI `test`
                          # job invokes jest directly with
                          # `--runInBand --coverage --shard=i/6`
npm run test:coverage     # Jest with coverage report
npm run test:e2e          # Playwright browser tests

# Run a single Jest test file
npx jest tests/unit/golden-path.test.ts

# Run a single Playwright test file
npx playwright test tests/e2e/core-flow.spec.ts

# Docker (local dev stack — FIVE services, and docker-compose.yml declares no
# `profiles:`, so this starts all of them: postgres (PostGIS + pgvector, built
# from deploy/postgres/Dockerfile, :5437 for migrations), pgbouncer (the
# runtime DATABASE_URL, :5436), redis, clamav, ollama).
docker-compose up -d
# Ollama ships no model — pull the dev default once:
#   docker compose exec ollama ollama pull qwen3:1.7b
```

## Production VM

The production deployment runs on a single GCP VM, and **Claude has
`gcloud` access to it** — project `hazel-design-419410`, instance
**`agrent`**, zone `europe-west1-b`. It is served at
**`https://app.agrent.bg`**. The old `https://35-187-80-26.sslip.io` answers
only `/api/readyz` and redirects the rest there since 2026-12-24 —
the live Caddyfile serves both names, though the repo copy
(`deploy/Caddyfile`) listed only the sslip.io one until #842, because
`deploy/apply.sh` does not copy that file and `deploy/check-drift.sh`
does not hash it:

```bash
gcloud compute ssh agrent --zone europe-west1-b --command "…"
```

The VM hosts a Docker Compose stack at `/opt/agrent/`
(`docker-compose.vm.yml` — 11 services since the `tei` embedding server
landed on 2026-12-21: app, worker, watchtower, caddy, pgbouncer, redis,
redis-cache, db, clamav, zarnoborsa, tei; this line said 7 for months, so read
the services off the file). Docker commands on the VM need `sudo`.
`/opt/agrent/.env` and the Redis `--requirepass` value are real
secrets — **never echo them**.

**The `health-check` schedule is load-bearing — do not "tidy it away".**
`worker` reported `health=none` next to four healthy siblings until #809,
because a wedged worker (blocked event loop, dead Redis connection, every
concurrency slot held by a hung handler) keeps its container `running` with
the web tier green. The container healthcheck runs
`dist/worker-healthcheck.mjs`, which READS a Redis key that `scripts/worker.ts`
refreshes from BullMQ's `completed` event — never a `setInterval`, which keeps
ticking through a severed connection and would report a wedged worker as
healthy. So a pass means a job was pulled, run and returned.

Events need jobs, which is why `health-check` runs every two minutes. It looks
like a no-op ping — its executor had sat in `executor-registry.ts` since the
queue was built with **nothing ever dispatching it** — but deleting that
schedule makes a perfectly HEALTHY idle worker report unhealthy. It also means
a green healthcheck proves the SCHEDULER's repeatables are still registered,
since `scheduler.mjs` runs before `worker.mjs` in the same command. The key's
TTL is 8 minutes against that 2-minute cron — four missed beats — so the
container does not flap on one slow one.
`tests/guards/worker-heartbeat-wiring.test.ts` pins all four links, and
`tests/integration/bullmq-real-api.test.ts` EXECUTES the chain against a real
Redis, because a guard asserting source text proves nothing about behaviour.

**Ordering matters when changing it:** the image must carry the probe BEFORE
the compose healthcheck runs it, or the worker is marked unhealthy for a
missing file — a signal wrong in the alarming direction, worse than the
`health=none` it replaces. Merge → GHCR publishes → Watchtower pulls → verify
`dist/worker-healthcheck.mjs` exists IN THE RUNNING CONTAINER → then
`deploy/apply.sh`. Note `docker image inspect …:latest` on the VM reads the
LOCAL cache, not the registry; compare digests or read Watchtower's log.

**A NEW ENV VAR NEEDS A CONTAINER RECREATE, AND NO NUMBER OF DEPLOYS WILL DO
IT.** Watchtower rebuilds a container from the PREVIOUS CONTAINER'S CONFIG, so
it never re-reads `env_file` — a variable appended to `/opt/agrent/.env` is
invisible to every subsequent image update. Measured 2026-11-15:
`PRIVACY_CONTROLLER_NAME` / `_ADDRESS` / `_PHONE` were appended at 12:16,
Watchtower recreated `agrent-app` at 19:48 for an unrelated publish, and
`printenv` in the NEW container showed only `PRIVACY_CONTACT_EMAIL` while the
file listed all four keys. `docker compose up -d app` fixed it in one step.

The failure shape is what makes this worth a paragraph: the value is correct in
the file, the compose file declares `env_file`, the container is newer than the
edit, and the page reading the var still serves its FALLBACK — which reads as a
code bug. `/privacy` rendered "software operated by an organisation" instead of
the controller for seven hours on exactly this.

Two probes separate the two worlds without echoing anything:
`docker compose config | sed -n 's/.*\(KEY\):.*/\1/p'` says whether compose
WOULD pass it; `exec -T app printenv | sed -n 's/^\(KEY\)=.*/\1 PRESENT/p'`
says whether the running container HAS it. Names only — `/opt/agrent/.env`
must never be printed. And do not reason from `.Created` versus the `.env`
mtime alone: another session may have written the file later, which makes a
wrong explanation available.

**The repo is canonical; drift is DETECTABLE, not policy.** The compose
STRUCTURE lives at **`deploy/docker-compose.vm.yml`** in the repo and is
kept byte-identical to the VM. Watchtower auto-updates ONLY the `app` +
`worker` *images* (never the compose file); every STRUCTURAL change — a
new service, a resource limit, an env addition — lands in the repo file
and is applied with **`deploy/apply.sh`** (backup → scp → `docker compose
config` → `up -d` → health-verify `/api/readyz` + `/manifest.webmanifest`
+ `/sw.js`). **`deploy/check-drift.sh`** sha256-compares the repo file
against the VM (run it weekly); a mismatch means the VM was hand-edited
(reconcile it back into the repo) or the repo changed without an apply.
`deploy/env.prod.example` lists the prod-required env keys (parity with
`src/env.ts` is guarded by `tests/guardrails/deploy-env-parity.test.ts`).

**The operator runbook is `docs/runbooks/production-vm.md`** — the four
axes (deploy, rollback, scaling, backup/restore) with commands verified
against the running VM, and an inventory of what this deployment does
NOT have, because several docs still describe an EKS/AWS stack that was
never provisioned. `docs/incident-response.md` carries per-symptom
playbooks; read its banner first — only §1 and §6 have been corrected.
`tests/guardrails/vm-runbook-commands.test.ts` holds the runbook,
including a derived check that every repo path it names exists.

**Production outages are DETECTED and emailed; there is no rota (#854).** Since
2026-09-17 a GCP Cloud Monitoring uptime check
(`agrent-readyz-oKY0R5q09QU`) probes `https://app.agrent.bg/api/readyz`
every 60s from six regions, requiring a 2xx whose body contains
`"status":"ready"` — so a dependency outage fails it, not just a dead
process. Alert policy `agrent production is not ready (#854)` fires on
sustained failure from more than one region.
**That matcher does not say WHOSE readiness it is**, and the sibling
`inflect-compliance` emits the identical string. From 12:00–17:50 UTC on
2026-09-27 `app.agrent.bg` was served intermittently by a third app
(#1117/#1143) and the check went red only because that app happened not to
emit it — measured from the check's own series: 62 five-minute buckets with
>1 region failing, one unbroken ~5h50m run, zero on the six surrounding days.
So `/api/readyz`, `/api/livez` and `/api/health` now emit
`"service":"agri-saas"` from `SERVICE_ID` (`src/lib/service-identity.ts`) —
a LITERAL, because `package.json` still reads `inflect-compliance` and
deriving it from there would match the sibling exactly. **Both steps are DONE** (2026-09-29): the field
shipped in #1156, and the matcher was tightened to `"service":"agri-saas"`
once the live body carried it — verified afterwards at a 1.00 passing
fraction across all six probe regions. Keep that ORDER for any future change
to the probed body: serve it, verify on the live response, then require it.
Tightening first fails every probe and pages for an outage you caused.
That same measurement settles a question that was open: a deploy's restart
window CANNOT trip this alert (a restart is under a minute; the condition
needs >1 region sustained over 300s), so no deploy-suppression is needed. Detection latency is
therefore about two minutes, and a detection time MAY now be written
down — but only that one. An email notification channel is attached, and on
2026-09-17 it was proved to deliver END TO END rather than assumed: a
throwaway uptime check pointed at a path that returns 401 by design,
routed to the SAME channel, produced a real alert email, and both
throwaway resources were then deleted. The control that makes that
result readable was asserting the throwaway check was genuinely
FAILING (8 failing samples across 3 probe regions) — otherwise "no
email" and "the test never fired" are the same observation. GCP
reports no `verificationStatus` on an email channel, so nothing short
of a delivered message settles it. **There is still no rota and no pager** — one
address, one person, email — so
`docs/slos.md` SLO 7's 4 hours is still time-to-restore from the moment
a person starts. **#981 accepted one inbox as the posture** rather than
building a rota, so `docs/incident-response.md` now DESCRIBES it: the
15-minute PagerDuty acknowledge is gone from the severity table instead
of being annotated as aspirational, because a caveat under a wrong table
loses to the table for a reader mid-incident. Do not write an acknowledge or
alert-to-human time into any doc: an inbox is not an on-call rota. `infra/alerts/external-uptime.yml` records what runs
and why the probe is `readyz` rather than `livez` — the previous spec's
reasoning was imported from a multi-pod Kubernetes deployment and is
false for a single VM with one app container.

**A fail-closed gate with no signal is indistinguishable from an unconfigured
one, so `/api/readyz` reports the platform console (#1669).**
`assertPlatformSupport` is correctly fail-closed — unset `PLATFORM_TENANT_SLUG`
makes #12's console unreachable for every tenant rather than open for all of
them — and that produced no signal, so for a long time nobody noticed the var
was not set on the VM. Every route behind the gate (`admin/promotions`,
`admin/promotions/[id]/image`, `admin/companies/[id]`, `admin/market-prices`)
was inert in production from #12 until the slug was set, and until then the
global catalogues could only be changed by direct database access.

**It is SET now, and the console is LIVE.** Measured 2026-10-23:
`PLATFORM_TENANT_SLUG` is present in `/opt/agrent/.env`, and `/api/readyz`
reports `capabilities.platformConsole: { state: "reachable" }` — which is the
state that means the slug names a LIVE tenant, not merely that it is non-empty.
So those four routes are reachable in production to whoever holds
`PLATFORM_ADMIN_API_KEY`, and the global catalogues are editable through them.
Set deliberately by the owner (confirmed 2026-10-23).

The paragraph above is kept because the HISTORY is the lesson: an unset
fail-closed gate is invisible, which is why it stayed unset and unnoticed, and
why #1669 put it on `readyz` in the first place. Do not read either paragraph
as today's state — read `readyz`, which is the only thing that tells
`unconfigured` from `misconfigured` from `reachable`.

`capabilities.platformConsole` is the #781 treatment — WATCHED, not gated, and
OUTSIDE `checks`/`failed` like its three siblings, because this endpoint is the
GCP uptime check's target and a typo'd env var must never page anybody. Four
states, and the fourth exists to stop a false alarm: `unconfigured` (the
legitimate self-hosted state), `misconfigured` (a slug naming no live tenant —
**which the gate itself cannot distinguish from absent**), `reachable`, and
`unknown` for a lookup that could not run, because during a database incident
every probe would otherwise report a configuration fault that does not exist.

It also checks something the GATE does not: `isPlatformTenant` compares slugs
only, so a SOFT-DELETED platform tenant still opens the gate while being
invisible to every other consumer. That reports `misconfigured`.

**The client is PASSED in, not imported.** `@/lib/prisma` reads `Prisma.dmmf`
at module load, and three readyz suites mock `@prisma/client` with
`PrismaClient` alone — importing it inside the capability broke 28 tests across
3 suites before any of them ran. `readyz` already builds its own raw client for
the database check and hands that over, which is also the correct client:
`slug` and `deletedAt` are not encrypted, so the extension's per-tenant DEK
resolution would be work for nothing.

**`deploy/Caddyfile` is a record, not a deployment.** `deploy/apply.sh`
does not copy it and `deploy/check-drift.sh` does not hash it, so the
live `/opt/agrent/Caddyfile` is edited by hand and nothing detects the
two diverging. The `caddy` service declares neither `env_file` nor
`environment`, so no `{$VAR}` in that file can be supplied by this repo.
**One divergence is known and deliberate** — compared on the VM
2026-09-10, the two files differ in exactly one token: the live ACME
contact defaults to the operator's personal mailbox, and the repo keeps
the role address `admin@agrent.bg`. **This repository is public. Never
paste that personal address into a tracked file to make a doc
"accurate"** — reconcile by changing the VM, or by giving the `caddy`
service an environment that supplies `ACME_EMAIL`. The field routes
Let's Encrypt expiry notices only; nothing about TLS depends on it.
`tests/guardrails/caddyfile-divergence.test.ts` holds all of that,
including that every address in `deploy/Caddyfile` stays on the
`agrent.bg` role domain (#842).

**When a runtime change must be applied to the VM** — a one-off job run,
inspecting container logs, a manual restart — execute it directly via
`gcloud compute ssh`; do not ask the operator to do it by hand. But a
**structural** compose change goes through the repo + `deploy/apply.sh`,
NOT a hand-edit on the VM. Back up any file before editing it (the
`<file>.bak.<timestamp>` convention) — and **prune with
`deploy/prune-backups.sh`, which is how that convention stays bounded**
(#2082). `/opt/agrent/` reached 34 copies of `.env`, each a full set of
production credentials unencrypted beside the live file with no expiry, from
three naming styles and nothing that removed them. Nothing in this repo wrote
them: they came from ad-hoc commands and agent sessions, each sensibly backing
up and none cleaning up. The script is a DRY RUN by default, prints the DELETE
list rather than a keep-list (the earlier ad-hoc prune mixed a newline list
with a space-delimited `case` and deleted the three files it meant to keep),
and refuses to remove any `.env` backup holding a key NAME the live file lacks
— that check is what found a `DATA_ENCRYPTION_KEY_PREVIOUS` present nowhere
else. **`Caddyfile` is excluded by default**: it is the one file no repo
tracks, so its snapshots are the only record of the hand edits.

**Backups: a nightly `pg_dump` plus a continuous WAL archive, and NO disk
snapshots (owner ruling 2026-12-21).** Postgres lives in a local Docker volume
(`agrent-pgdata`) on the boot disk: no managed database, no replica. This
paragraph described a GCE snapshot schedule (`agrent-daily-snapshot`) until
P11.3, and that was stale for two months: every snapshot and both schedules
were deleted on 2026-10-12 (#2329), and measured on 2026-12-21 the project
holds no agrent snapshot and no agrent resource policy. What exists:

- **`pg_dump`, nightly ~01:15 UTC** — `agrent-db-backup.timer`, tracked in
  `deploy/backup/`, to `gs://agrent-db-backups-hazel/agrent/` (EU, 30-day
  lifecycle, a key that cannot delete). ~100 MB a night for a 230 MB database.
  Since P11.3 the same run also copies the live, hand-edited `Caddyfile` to
  `agrent/config/`.
- **WAL archiving (P11.3, OD16/OD30)** — pgBackRest in the db image pushes
  every segment to `gs://agrent-wal-hazel`, `archive_timeout = 300`, with a
  weekly full and daily differential base backup (`agrent-pgbackrest-backup.timer`)
  and a 7-14 day point-in-time window. A SEPARATE bucket, because the dump
  bucket's age lifecycle would delete pgBackRest's once-written `archive.info`
  and pgBackRest needs a delete permission that bucket is built never to grant.
  `archive-push-queue-max=4GiB` drops WAL rather than let a dead archive fill a
  disk shared with playerz.

**RPO: about 5 minutes, ACHIEVED and drilled on 2026-12-21; 24 hours from
the dump alone.** `docs/slos.md` SLO 6 moved to 5 minutes once BOTH halves
held. Archiving was live on the VM, with `pg_stat_archiver` showing no
failures after the CA fix (#3695). And the PITR leg passed against the live
bucket in run 50862604352, whose newest recovered transaction was 85 seconds
older than the run. Two fixes were needed to get the drill green: #3697 (the
script now reads `pgbackrest info`'s status) and #3699 (the token key is sent
with its `Bearer ` scheme).

The 24 hours is not history. It is what remains if the archive breaks, for
example when `archive-push-queue-max` drops WAL or the key is lost. The monthly
drill is what notices that.
**Deletions are recorded outside the database, once its bucket exists (#3762,
OD69).** A restore brings deleted people back, so `deletion-ledger` (every
minute) sends an opaque id, a kind and a time for each deletion to its own
bucket, with a key that can only create objects, and
`dist/reapply-deletions.mjs` applies them to a restored database BEFORE `app` and
`worker` start. **No deletion path calls it**: the job derives what is missing
from the database (`MISSING_ENTRIES_SQL`), so it can neither block a deletion nor
miss a new way to make one. A new KIND of deletion a person is promised needs a
branch there, a kind, and a step in `deletion-reapply.ts`. Unset is off;
`capabilities.deletionLedger` on readyz says which. Commands:
`docs/backup-restore.md`.

**What this posture does NOT back up**, by the same ruling: anything on the
disk that is not the database. `.env` (and with it `DATA_ENCRYPTION_KEY`, the
#2357 question), uploads, Redis, and the compose files are not covered, except
that the repo is canonical for compose.
Restores are drilled monthly by `.github/workflows/restore-test.yml`, which
SUBMITS `infra/restore-drill/cloudbuild.yaml` as a regional Cloud Build in
europe-west1 and waits (owner ruling 2026-12-22: the backups do not leave the
EU, and a GitHub-hosted runner is wherever GitHub puts it). The runner gets a
status and a small result object naming its own build id, never the log or a
row; it fails on anything but SUCCESS plus that object. Two legs:
`infra/scripts/restore-test-dump.sh`
(newest dump + globals into the production image) and
`infra/scripts/restore-test-pitr.sh` (newest base backup + every archived WAL
segment, which fails unless recovery fetched through the archive's newest
segment). Both assert the social tables (`DirectMessage`, `Conversation`,
`ChannelPost`, `ChannelMembership`, `ContentReport`, `StatementOfReasons`,
`ReferralLead`) from one list in `infra/scripts/restore-battery-social.sh`,
held against the Prisma schema by `restore-drill-social-tables`.
**That matrix holds `agrent` ALONE since 2026-12-04, so this repo
verifies no restore of `inflect-compliance` and no longer probes its
backup's existence either** (owner ruling, #2652;
RodnaPamet/inflect-compliance#6096 owes the sibling drill). The declaration
and the reasoning are in `docs/backup-restore.md`, which
`tests/guards/restore-drill-targets-what-exists.test.ts` requires.
**A heredoc in a drill script keeps a QUOTED delimiter.** The drill used to
ship its battery to the VM in an UNQUOTED `cat <<REMOTE`, and markdown
backticks in that body's comments became command substitutions on the GitHub
runner, which left the drill dead for a month (#1179/#1212/#1225). The drills
run locally now, but the rule stands for any heredoc they carry (the PITR
drill's `<<'PY'` is quoted for that reason), and
`tests/guards/shell-heredoc-no-live-backticks.test.ts` enforces it repo-wide.
Before 2026-08-01 there was no backup at all, and the monthly restore test
drilled AWS RDS — infrastructure neither product runs.

**A database restore is not the only rollback, and it is the wrong one
for a bad migration.** `prisma migrate deploy` runs from
`scripts/entrypoint.sh`, so shipping an image is what applies a
migration — and pinning Watchtower back reverts the CODE while leaving
the SCHEMA migrated. After a rename or a drop the previous image is
querying objects that no longer exist, so an image-only rollback fails
outright and the only remaining lever is a database restore: a point-in-time restore
to just before the migration from the WAL archive, which still throws away
every farm record written since then, to undo a UI regression (or up to 24
hours from the dump if the archive is broken). `deploy/rollback/` holds hand-written
inverse scripts for exactly those migrations (one transaction, and each
deletes its own `_prisma_migrations` row so a later roll-forward
re-applies rather than silently skipping). **Add one whenever a
migration would break the previous image** — renames a table / column /
enum value, drops a column still written, or rewrites persisted data
still read. Plain additive migrations need none. See
`deploy/rollback/README.md`. Two guards hold this at different depths:
`tests/guards/destructive-migration-has-inverse.test.ts` DERIVES the
destructive set by scanning every `migration.sql` for `DROP TABLE` /
`DROP COLUMN` / `DROP TYPE` / `RENAME TO` / `RENAME COLUMN` and requires
each to have a `.down.sql` (one transaction, deletes its own
`_prisma_migrations` row), with pre-convention migrations sitting in a
`PREDATES_RULE` baseline that is not meant to grow; and
`tests/guards/rename-rollback-inverse.test.ts` holds the rename
bijection for the one migration it names.

> **The `inflect-compliance` VM is NOT this product and is NOT idle.**
> The same GCP project runs a second GCE instance, `inflect-compliance`
> (`/opt/inflect/`, host `inflect.34-140-180-255.sslip.io`), serving a
> DIFFERENT product from a DIFFERENT repo — its image is
> `ghcr.io/rodnapamet/inflect-compliance` (verified on the VM itself),
> which this repo never pushes to: `ghcr-publish.yml` and `deploy.yml`
> both build `ghcr.io/${{ github.repository }}`, i.e.
> `ghcr.io/rodnapamet/agri-saas`. **The GHCR org is SHARED** — after the
> 2026-08-03 move to `RodnaPamet` (see
> `docs/implementation-notes/2026-07-04-vm-auto-deploy.md`) only the image
> NAME separates the two products, so read the WHOLE path before
> concluding an image is ours. It is live: Watchtower still
> auto-deploys to it, and as of 2026-08-01 its database held 7 tenants,
> 18 users and audit rows written that day. Earlier wording here said
> the VM was "being retired as part of the Agrent rebrand"; that was
> intent, not fact, and reading it as fact nearly led to deleting a VM
> with live users on it. **Check what an instance is actually running
> before acting on a doc that says it is on its way out.** Beyond the
> GCP project, the GHCR org and the backup tooling (see
> `docs/backup-restore.md`), this repo shares nothing with it.
> `deploy/docker-compose.prod.yml` is the older inflect-branded manifest,
> retained because the GAP-03 encryption-key guardrail asserts its
> `:?`-fail-fast syntax — it still pins the PRE-move
> `ghcr.io/inflect-compliance/inflect-compliance` path, which nothing
> runs; the live agrent stack uses `docker-compose.vm.yml`.

> **A THIRD product shares THIS host, and 14 of the 22 containers are its.**
> `agrent` is an `e2-highmem-2` — **2 vCPU, 16 GiB** — running three stacks:
> agrent (8 containers), **playerz** production (12) and playerz-staging (2).
> Measured 2026-10-24 (#2223). `playerz` is a **venue booking web and iOS
> app** (owner, 2026-10-24): a separate product, live, and **not this
> repo's to touch** — the same rule as the `inflect-compliance` block above,
> except that here the co-tenancy is on the same two vCPUs rather than a
> separate machine. Nothing was wrong on 2026-10-24 (4 of 15 GiB used, disk 54%); the
> point is that reasoning about this host's capacity from agrent's own
> container list undercounts by roughly two thirds.
>
> **The disk is the thing that fills, and it has an alert since 2026-12-18.**
> It reached 82% with none: another project's 18 GB under `/opt/scanent-pilot`
> (removed the same day), plus unused images and playerz build cache — 41%
> after both. On this host `ps` shows the postgres and redis CONTAINERS under
> whatever host user has uid 999, so never stop a user's processes by name
> without checking each PID's containerd-shim parent. `infra/alerts/disk.yml` records the policy (85% for 5
> minutes, or reporting stopped). Each agri-saas deploy needs ~3 GB free while
> the new image lands.
>
> Three places that reasoning actually bites:
>
> · **The host has TWO pgbouncers and two Postgres instances.**
> `PG_POOL_MAX`'s derivation — `floor((25 − 1) / 2) = 12` from
> `DEFAULT_POOL_SIZE: "25"` — is about **agrent's own** pgbouncer and the two
> agrent containers behind it, so it stays correct. But it reads as "the host
> has 25 connections", and the host does not.
>
> · **No disk snapshot covers this host (owner ruling 2026-12-21).** This
> bullet used to say `playerz-db` rode along inside agrent's disk snapshot.
> No such snapshot has existed since 2026-10-12. agrent's backups (`pg_dump` +
> WAL archive) cover agrent's database only, so playerz's data is whatever
> playerz backs up itself, and this repo does not own that answer.
>
> · **Its domains are in the live Caddyfile and ours is a PARTIAL copy.**
> Six addresses across four blocks — see `deploy/caddy-foreign-sites.txt`,
> which `deploy/check-drift.sh` enforces in both directions. An `scp
> deploy/Caddyfile` up takes a venue-booking product offline, and would read
> as a routine sync in the diff.
>
> The container split is NOT a thing to re-derive from a doc: read
> `sudo docker ps` on the host. This paragraph is a timestamp.
>
> **P11.1 (2026-12-21) put a CEILING on every agrent container.** Measured
> first: `e2-highmem-2`, 2 vCPU / 16 GiB, agrent ~1.5 GB and playerz ~0.5 GB
> at idle, and every agrent container ran with `Memory=0` (unlimited). Each
> service in `deploy/docker-compose.vm.yml` now carries
> `deploy.resources.limits`, the memory ceilings sum to ~12.1 GiB under a
> 12.5 GiB budget (`vm-compose-resource-limits`; 11 GiB until the owner raised
> it on 2026-12-21 for the 2 GiB `tei` embedding server, with the whole host
> measured at 4.3 GiB used), and `compare-running-state.py`
> reports a container still running unlimited as drift, because limits, like
> logging, are read at CREATE time. A ceiling below a real peak is an OOM kill
> plus a `restart: always` loop, so measure before lowering one.
>
> **There are TWO Redis containers since P11.1.** `redis` stays `noeviction`
> (BullMQ, rate limits, counters, pub/sub, the suspension / deletion /
> feature-flag caches, and `list-cache`, whose version counters make it unsafe
> under eviction). `redis-cache` is `allkeys-lru` with no persistence, reached
> through `getCacheRedis()` / `REDIS_CACHE_URL`, and holds only TTL
> read-through caches: ortho / soil / cadastre tiles, the AI cache, geocoder
> results, trends, parcel risk, index tiles and the field briefing. Unset, it
> falls back to the durable client. `cache-redis-boundary` derives the caller
> population both ways, so a new `getCacheRedis()` caller costs a line with a
> reason. Caddy is pinned by digest (`caddy:2.11.4-alpine@sha256:5f5c…`), and
> log rotation (#1507) was confirmed live on all nine containers.

## Architecture

### Framework baseline

**Next.js 16.3.3** (App Router) + **React 19.2** + **TypeScript 6.0**.
`next` is pinned EXACTLY (no caret) and is deliberately EXCLUDED from the
Dependabot `production` group, so it arrives as its own PR. We CARRIED
`patches/next+<version>.patch` and every bump required regenerating it; since
**16.3.5 fixes the nonce upstream** there is no patch to regenerate, but a
bump must still re-verify the property — see **"Bumping Next"** immediately
below.
The React 18 → 19 bump (#67) is complete: React 19 removed
`propTypes`, function-component `defaultProps`, string refs and
legacy context — the codebase carries none of those.
`forwardRef` still works in React 19 (which also accepts `ref` as a
plain prop); existing `forwardRef` call sites are fine and
modernising them is optional.
GAP-05 (2026-04-25) first migrated off the vulnerable `next@^14.2.0` line —
the two HIGH advisories (Image Optimizer DoS, RSC request
deserialization) were unfixable in 14.x. CI security gates restored
to their pre-workaround strictness, and on 2026-05-12 tightened one
further notch: npm audit blocks on **MODERATE+** (production deps),
Trivy blocks on `CRITICAL,HIGH` (container scan). The structural
ratchet at `tests/guardrails/security-gate-strictness.test.ts` fails
CI if either gate is silently re-lowered (`moderate` → `high` /
`critical`, or `CRITICAL,HIGH` → `CRITICAL`) or `next` is downgraded
back to 14.x.

**Bumping Next — the CSP nonce patch. FIXED UPSTREAM in 16.3.5; the patch is
gone.** Next's `createComponentStylesAndScripts` built a `<script>` with no
`nonce`, which `script-src 'nonce-…' 'strict-dynamic'` blocks. That was true
from the Next 14 line through **16.3.4**, and we carried
`patches/next+<version>.patch` to add it.

**16.3.5 carries the nonce itself**, in both readable sources and all four
prod bundles, so `patches/` now holds no patch — see `patches/README.md` for
how that was verified (pristine `npm ci --ignore-scripts`, the guard's own
regexes, and the ordering tell: our patch inserted `nonce` BEFORE `key:`,
upstream puts it AFTER). Do not re-add a patch to a version that does not
need one; you would be patching a fix.

**What did not change is the property, or who checks it.** The guarantee was
never "a patch file exists" — #929 is precisely a patch present in the tree
and green in CI while the image shipped unpatched for ~7 weeks. It is
`tests/guards/csp-nonce-component-scripts-patch.test.ts` (local
`node_modules`) and `scripts/verify-image-patches.mjs` (inside the BUILT
IMAGE), both asserting an ABSENCE of unnonced sites plus a positive control.
The patch machinery stays wired — `postinstall: patch-package`, and the
Dockerfile COPYs `patches/` before `npm ci` without `--ignore-scripts` — so a
future regression is a patch away.

**If a future Next regresses**, the procedure below is the one to follow. The
guard requires any patch present to match the INSTALLED next version, because
a patch silently drifting against a newer Next is how #929 happened:

1. `npm install next@<v> --save-exact`, delete the old patch file.
2. Add `nonce: ctx.nonce` to the component-script element in **all SIX**
   files — the two readable sources (`dist/server/...` + `dist/esm/server/...`)
   AND all four `dist/compiled/next-server/app-page*.runtime.prod.js` bundles.
   **The bundles are what `next start` executes**; patching only the readable
   sources is cosmetic and is exactly what #929 shipped for ~7 weeks.
3. `npx patch-package next`, then CONFIRM the patch names six files.
   patch-package regenerates by diffing a FRESH download, so bundle hunks
   vanish silently after a version bump — that is the #929 failure verbatim.
4. Run `tests/guards/csp-nonce-component-scripts-patch.test.ts` AND the
   end-to-end check, `tests/e2e/security/csp-nonce.spec.ts`. The guard reads
   bytes in `node_modules`; the spec renders real pages under `next start` and
   asserts every executable `<script>` in the SERVER-RENDERED HTML carries the
   nonce from that same response. Only the second one can catch an unnonced
   script that arrives for a reason other than our patch failing to apply.

In each minified bundle the injection is `,nonce:<ctx>.nonce` immediately
after ``key:`script-${…}` ``, anchored on the `${<ctx>.assetPrefix}` src
interpolation in the same object literal. Minifier-assigned names change per
release, so re-derive them; do not copy the letters from a previous patch.

**Two sites match that shape and only one is ours.** The sibling
`getLayerAssets` builds an identical-looking element and has carried a nonce
upstream all along — which is why a "does `nonce:` appear somewhere" check is
useless: the bystander satisfies it. Both the guard and
`scripts/verify-image-patches.mjs` therefore assert the **absence** of an
unnonced site, plus a **positive control** that the fingerprint still matches
something at all (16.2.x had two matching sites per bundle; 16.3.1 has one,
because `getLayerAssets` hoisted its `src` to a local). Without that control
the check fails OPEN on the exact release where the patch most likely broke.

`scripts/verify-image-patches.mjs` runs inside a BUILT IMAGE — the Dockerfile
must COPY `patches/` before `npm ci`, without `--ignore-scripts`, or the image
ships unpatched while CI stays green.

> **It runs in TWO places, and they are not the same image.** CI's `docker`
> job builds one, gates it, and DISCARDS it; that build passes no
> `build-args` (so an empty `NEXT_PUBLIC_MAPTILER_KEY`) and comes from the
> MUTABLE `node:22-alpine` tag, so it is a twin rather than the artifact.
> Read a green CI run as *"an image built from this commit was patched"*,
> never as *"production is patched"*.
>
> Since #826 `ghcr-publish.yml` runs the same three gates against the image
> it is about to push, then re-reads the digest FROM THE REGISTRY and
> re-verifies the pulled bytes, so a gate cannot pass by failing to see.
> That is the signal that describes production. CI's `docker` job keeps its
> copy on purpose: it gates the PR, where feedback belongs.
>
> This paragraph twice claimed `verify-image-patches.mjs` was "the only one
> of these signals that describes production". It was not, and #838 retracted
> it before #826 made it true.

**In-image verification is now the house pattern for any claim about what
shipped**, and there are two such scripts: that one, and
`scripts/verify-image-deps.mjs` (#801), which asserts no test tooling reaches
the runtime image. The second exists because `npm prune --omit=dev` CANNOT
remove playwright — `next` declares `@playwright/test` as an OPTIONAL
peerDependency, so npm resolves it through a PRODUCTION edge and marks every
node `dev: false`. The Dockerfile's prune comment claimed for two releases that
the prune removed it. Both scripts assert a POSITIVE CONTROL alongside the
absence they check, because "not present" and "I resolved the wrong tree" are
the same observation and the second fails toward green.

**A third belongs to the same family but checks the BROWSER's payload rather
than the image: `scripts/ci/check-public-chunk-payload.mjs` (#1971).** It runs
on the Lighthouse `public-farm` leg, maps every Script URL in that run's reports
back to a file in `.next`, and fails when a provider-only library reaches
`/f/{handle}` — a page with no toaster, no palette and no dialogs. It exists
because `public-surface-skips-app-chrome` asserts which BRANCH of the root
layout a component sits in, and `layout.tsx` imports `Providers` statically, so
a chunk from that subtree ships whether or not the branch renders.
Two measured facts worth not rediscovering: a build manifest CANNOT answer this
(the client-reference manifests for `/f/[handle]` and `/login` list the same 134
clientModules, so that file has no discriminating power), and its positive
control is load-bearing — it caught `SWRConfig` and `floating-ui` being findable
nowhere in a production build, which had made two of #1971's own "confirmed
absent" claims unfalsifiable.

Async-request-API: GAP-05 is **complete**. Every dynamic route
handler under `src/app/api` types `params` as `Promise<…>` and
`await`s it (the Next 16 contract, enforced by
`tests/guards/async-params-route-typing.test.ts`), the runtime
transparent-await shim was removed from `withApiErrorHandling`, and the
last vestige — the `AsyncifyParams` type transform that bridged the
sync-params middleware to the Promise-shaped export — is also gone.
`requirePermission` now resolves the params Promise once and forwards
the RESOLVED params to its inner handler (so handlers read `params.foo`
directly), and its returned `RouteHandler` types `params` as a Promise,
so `withApiErrorHandling` exports the Next-shaped signature with no type
bridge. Tests invoke wrapped routes with `{ params: Promise.resolve(...) }`.
See `docs/implementation-notes/2026-04-25-gap-05-next15-migration.md`
and `docs/implementation-notes/2026-06-17-gap-05-asyncify-removal.md`.

### Layer Structure

```
src/app/api/           → Next.js route handlers (HTTP boundary only — parse input, call usecases, return responses)
src/app-layer/usecases/→ Business logic orchestration (thin: validate → call policy → call repo → emit event)
src/app-layer/policies/→ Authorization checks (assertCanRead/Write/Admin/Audit) — always called before data access
src/app-layer/repositories/ → All Prisma queries (every query must filter by tenantId)
src/app-layer/jobs/    → BullMQ job definitions (background tasks)
src/app-layer/services/→ Cross-cutting domain services (draft/publish lifecycle, SLA computation). The canvas↔AutomationRule sync and the governance graph lived here until #3470 retired «Процеси».
src/app-layer/events/  → Audit event writers (immutable, hash-chained audit trail)
src/lib/               → Shared infrastructure (auth, observability, storage, rate-limiting, permissions)
src/components/        → React components

prisma/schema/         → Multi-file Prisma schema (GAP-09):
                            base.prisma         — generator + datasource (sole owners)
                            enums.prisma        — every shared enum
                            auth.prisma         — Tenant/User/Membership/Session/SSO/Billing
                            work.prisma         — Task family (THE farm task system)
                            files.prisma        — FileRecord + Evidence + EvidenceReview
                            assets.prisma       — Asset + maintenance + key sequence
                            automation.prisma   — AutomationRule/Execution + Notification +
                                                  Integration + the process-map models
                            audit.prisma        — AuditLog + OrgAuditLog (PLATFORM)
                            schema.prisma       — transitional sediment file (currently empty)
                          …plus one file per agri domain (agriculture, agro, ai,
                          exchange, grain, insurance, inventory, journal,
                          knowledge, market, planning, promotions).

                          THE GRC TEARDOWN IS COMPLETE. This codebase was spun out
                          of a GRC SaaS; the inherited surface was removed in three
                          phases — see
                          docs/implementation-notes/2026-08-12-grc-teardown-plan.md
                          for the KILL/KEEP lists and
                          docs/implementation-notes/2026-08-15-grc-teardown-phase3.md
                          for the schema drop. `compliance.prisma`, `vendor.prisma`
                          and `processes.prisma` NO LONGER EXIST, and `audit.prisma`
                          keeps only the two platform audit-log models. Do not
                          recreate those files — a new model goes in the matching
                          agri domain file.
                          See prisma/schema/README.md for the full layout + conventions.
                          Adding a new model: pick the matching domain file. Generator
                          and datasource ONLY live in base.prisma — Prisma rejects
                          duplicates across the folder.
```

### Request Context (`RequestContext`)

Every usecase and repository receives a `RequestContext` (defined in `src/app-layer/types.ts`) containing `userId`, `tenantId`, `role`, `permissions`, and `appPermissions`. This is propagated via AsyncLocalStorage — never thread through manually. Access via `getRequestContext()` from `src/lib/observability`.

### Multi-Tenant Isolation

Two layers, both load-bearing:

1. **PostgreSQL Row-Level Security** (Epic A.1). Every tenant-scoped
   table has `tenant_isolation` + `superuser_bypass` policies and
   `FORCE ROW LEVEL SECURITY`. Tenant context is bound per-transaction
   via `runInTenantContext` from `@/lib/db/rls-middleware`. The DB
   returns zero rows if the context is unset on an `app_user`
   session — isolation is architecturally impossible to bypass by
   accident. **See `docs/rls-tenant-isolation.md`** for the full guide
   including the bypass model, the policy shapes for nullable /
   ownership-chained tables, and how to add a new tenant-scoped model.

2. **Application-layer `tenantId` filters** — every repository query
   also filters by `tenantId`. Defence in depth; makes error messages
   clear when the app is working correctly.

Guard tests: `tests/guardrails/rls-coverage.test.ts` (DB-backed — CI
fails if a tenant table is missing RLS) and
`tests/unit/tenant-isolation-structural.test.ts` (code-pattern scanner).

### API Rate Limiting (Epic A.2 + GAP-17)

Three tiers, each scoped to a different traffic class. Operator runbook:
[`docs/rate-limiting.md`](docs/rate-limiting.md).

- **Mutation tier** — `API_MUTATION_LIMIT` (60/min) on POST/PUT/DELETE/PATCH
  for every route wrapped in `withApiErrorHandling`, keyed on the PERSON BY
  DEFAULT. The wrapper resolves the userId itself; `getUserId` is an OVERRIDE
  for the rare route whose budget should be bounded by a TARGET user. Stricter
  presets (`LOGIN_LIMIT`, `SIGNUP_LIMIT`, `API_KEY_CREATE_LIMIT`,
  `EMAIL_DISPATCH_LIMIT`) are applied per route.
  **The signed-in key carries NO IP**, on the read tier either: a phone changes
  address all day and each change was a fresh budget. The IP keys only a
  signed-out caller. Do not add a per-IP ceiling for signed-in traffic —
  carrier NAT puts thousands of subscribers behind one address.
- **`getBucket` caps a SHARED resource** and REPLACES the per-caller portion
  of the key — appending it keeps the per-caller split and changes nothing.
  Reach for it when the cost lands on somebody ELSE. **Derive the bucket from
  the URL**: the resolver runs BEFORE the handler, so a database read there is
  work an abusive caller can compel inside the check meant to stop them. It
  fails CLOSED onto the per-caller key.
- **Read tier** — `API_READ_LIMIT` (120/min) at the Edge for tenant-scoped
  **GETs AND HEADs**, keyed `(userId, tenantSlug)`. Health probes and
  `/api/docs` are excluded: operators must keep monitoring access during an
  attack.
  **HEAD is charged since #3315, and the method rule lives in ONE place** —
  `isThrottledReadMethod` in `src/lib/rate-limit/read-methods.ts`. Next
  implements HEAD on a route exporting only GET by running the GET handler in
  full (`methods.HEAD = handlers.GET`, read out of the installed Next), so a
  HEAD costs exactly what the GET costs — the same queries, and on the
  cadastre lookup an enqueued walk of a third party's portal from the VM's
  address. (That read «the cadastre routes … an outbound walk» until #3325,
  when the parcel OVERLAY stopped calling АГКК inline and became an indexed
  read; the lookup still reaches КАИС, through a bounded job.) All THREE read tiers spelled `method !== 'GET'` and the mutation
  tier covers POST/PUT/PATCH/DELETE, so a HEAD had no budget on any tier. The
  two public ones are worse than the tenant one #3315 reports:
  `publicReadRateLimit` and `publicMediaRateLimit` need no credential, and the
  second SERVES BYTES. OPTIONS is deliberately NOT charged — Next answers it
  as a static 204 with an `Allow` header, so it never reaches a handler.
  **A new read tier calls that predicate rather than spelling its own check**;
  `tests/guards/read-tiers-count-head.test.ts` derives the tiers from
  `src/lib/rate-limit/` and refuses an inline method comparison, and it also
  holds the count of routes exporting their own `HEAD` at zero — #3310's
  cadastre 405 was a stopgap for this class and was retired by the fix.
- **Auth tier** — tiered per-endpoint at the Edge. **One mobile operator's
  address is thousands of people** (#3869), so only a PASSWORD attempt
  (`isPasswordAttempt`) keeps the tight per-address number and the
  `LOGIN_LIMIT` lockout. Provider sign-in, native legs, renewal, invitations
  and the referral page are counted under what the person holds (a hash of the
  session, refresh token or invitation) plus an address ceiling with no lockout.
  A new anonymous step on the way in names one of the `*_ADDRESS_LIMIT`
  presets, never `LOGIN_LIMIT`; the sum behind them is in
  `docs/rate-limiting.md` and `shared-address-traffic.test.ts` executes it.
  The User-Agent tells nobody apart: every iPhone on one version sends the same.
- **An in-memory counter is written with `putCounter`** (`bounded-store.ts`),
  never `map.set`, so no key a caller invents can grow a Map for ever.
- **Storage is Upstash with an in-process Map fallback**, degrading
  fail-to-local on a Redis error, never fail-open. **The Map is only correct on
  a single node** — behind a load balancer the real limit is `N × preset`, and
  the live stack pins `RATE_LIMIT_MODE: redis` (P1.8 — the VM's own Redis, so
  counters survive a deploy; measured on the VM 2026-10-11, and this line said
  `memory` until then). A second replica is still the first thing to
  change when a second replica appears.
- 429s carry `Retry-After` + `X-RateLimit-*` + `x-request-id`.
  **Body never contains IP/userId/tenantSlug.** Presets live in
  `src/lib/security/rate-limit.ts`.

**See [`docs/epic-a-security.md`](docs/epic-a-security.md)** for the reasoning,
including why 343 of 346 wrapped routes once keyed `anon`.

### Cold-start data cost (Roadmap-6 P3)

Three seams keep a PWA relaunch cheap on rural LTE — see
`docs/implementation-notes/2026-07-11-cold-start-datacost.md`.

- **Persistent SWR cache.** `providers.tsx` mounts ONE
  `<SWRConfig provider>` via `SWRPersistenceProvider`, backed by the
  disk-backed Map in `src/lib/swr/persistent-cache.ts` (localStorage read
  + IndexedDB backfill, versioned + 24h-evicting, graceful
  fallback). **Never add a second `<SWRConfig provider>`** — extend this
  one.
  - **On a full page load the saved rows go in AFTER hydration, and through
    SWR's `mutate`.** The server rendered those lists empty, so a cache that
    already holds them during hydration is React error 418: the served page is
    discarded and redrawn. `mutate` rather than `map.set`, because a page
    inside a Suspense boundary hydrates later and must still be given what the
    key held before. `tests/rendered/swr-saved-lists-hydration.test.tsx` holds
    both.
  - **An ALLOWLIST decides what reaches disk.** `PERSISTABLE_PATHS` in
    `persistent-cache.ts` — journal / farm-tasks / locations /
    exchange-listings, plus the treatment form's reads (`items`, `units`,
    `parcels/by-crop`) since #1845. Everything else is memory-only.
    **`parcels/by-crop` is the first parcel GEOMETRY this cache writes to
    disk** and was ruled on rather than defaulted (owner, 2026-10-15): it is
    the operator's own farm, not a third party, and `/locations` already
    wrote the farm owner's name in plaintext. Do not extend that to
    `/leases` or `/reports/rent-roll` by analogy — `ParcelLease.lessorName`
    / `lessorEik` are the personal-data case the allowlist exists for, and
    the guard names those paths so the analogy fails loudly. This is an
    allowlist and not a denylist on purpose: `ParcelLease.lessorName` /
    `lessorEik` are in `ENCRYPTED_FIELDS` *because* they are personal
    data about a third party, and they still reached plaintext
    `localStorage`, because persisting them required nobody's decision —
    only that the Rent page use `useTenantSWR` like every other list. A
    forgotten denylist entry writes PII to a phone; a forgotten allowlist
    entry costs one refetch. Adding an entry means deciding that response
    is acceptable on a phone that may be lost, sold or handed on. Capped
    and enforced by `tests/guards/swr-persist-allowlist.test.ts`.
  - **The bucket is namespaced by USER **and** tenant.** Tenant alone let
    a second operator on a shared device rehydrate the first one's rows —
    and because this codebase renders an error only when there is nothing
    to show (`isError && rows.length === 0`), a subsequent 403 would not
    even display. `RootLayout` resolves the id via `auth()` (a cookie
    decode, no DB) and passes it down; it namespaces a cache key and is
    never a credential.
  - **Bump `SWR_CACHE_VERSION` to erase what is already on devices.** The
    24h TTL only fires when that namespace is hydrated. `parseBucket` drops
    a wrong-version bucket wholesale. The IndexedDB tier is aged by the
    retention sweep and emptied by a sign-out (`purgePersistentCaches`),
    which also stops every writer: leaving the page fires `pagehide`, and
    the flush would otherwise put back what the purge removed.
- **Conditional revalidation.** Every hot list-read GET returns a weak
  ETag via `jsonWithETag(req, payload)` from `src/lib/http/etag.ts`
  (honors `If-None-Match` → 304). Wired into journal / farm-tasks /
  locations / exchange-listings. New cacheable list GETs SHOULD use
  `jsonWithETag` instead of `jsonResponse`.
- **Cursor-paginated journal.** The journal list server-renders a
  bounded first page (`JOURNAL_PAGE_SIZE = 50`) and pages forward over
  the `?limit`/`?cursor` path via `useCursorPagination` (its additive
  `reload()` reseeds the accumulator on a filter/optimistic change).
    The paginated `/journal` branch returns `{ rows, nextCursor }`; the
    bare `/journal` (no params) still returns a flat array, kept for
    BACKWARD COMPATIBILITY with clients that predate the cursor branch.
    **Nothing in this repo or in the iOS client reads it** (#1881, owner
    ruling 2026-10-15: keep it, fix the sentence). This line said "offline
    outbox replay depends on it" until then, which was the only recorded
    reason the branch survived the move to cursor pagination, and it was
    false: no `useTenantSWR` or `apiGet` in `src/` requests it (the two
    `buildUrl('/journal')` hits are POSTs), `src/lib/offline/**` never
    reads `/journal` at all, `public/sw.js` — the outbox's parallel
    reimplementation, and the one place a `src/` sweep would be blind —
    does not contain the word, and the iOS journal always sends
    `?limit=50` while its outbox replays writes only. Retiring it would
    therefore be defensible, and is deliberately NOT done: it is `live` in
    the append-only `src/generated/route-inventory.json`, so removal is an
    act with a written reason, and nobody has established that no shipped
    iOS build calls it — #1087 is what a silent route removal costs (five
    renamed routes, an iOS client 404ing for four days). If you are about
    to reason from this branch having a dependant: it has none.

### Offline outbox durability

The outbox holds unsynced field work in IndexedDB, which the phone is free to
evict. The rules, each of which has cost something to learn:

- **One queue truth: `src/lib/offline/outbox-state.ts`** — counts, loss record
  and the SHARED flush lock. `useOfflineSync` is a thin subscriber. **Never
  reintroduce a per-instance `flushing` ref**: five surfaces mount the hook.
- **Never claim "synced" without evidence.** An evicted IndexedDB rebuilds
  empty and is indistinguishable from a clean drain, so the UI carries three
  base states — `pending > 0`, `pending === 0`, and `lost !== null`. The lost
  record is STICKY: a later success must never wipe it.
- **`blocked` is a strict SUBSET of `pending`, not a sibling.** Surface "N
  waiting, of which M cannot move" — never two numbers an operator has to
  reconcile in a field.
- **A poison item is PARKED, never deleted** — `flushOutbox` has exactly ONE
  removal, and since #1870 it is guarded by a completeness verdict rather than
  by `res.ok` alone. Park through `parkIfStillQueued`, because `store.update`
  is an upsert and the page and service worker drain the same queue. A
  `refused` park MUST be surfaced with a per-item discard.
  A 403 stops the pass only for a code in `SESSION_REFUSAL_CODES` or when no
  code can be read; any other coded 403 is `refused` and the pass goes on. A new
  403 about the session or account joins that list and its copy in
  `public/sw.js` (`outbox-session-refusals-mirror-the-sw`).
- **A 2xx is delivery for every write but one.** `POST /journal/treatments` is
  RESUMABLE rather than atomic — the per-parcel mark writes each ДНЕВНИК entry
  — so it can answer 201 having recorded fewer parcels than were sent. An item
  may therefore carry `completeWhen: { field, equals }`, and a 2xx that does
  not satisfy it RETAINS the item for a re-send under the same
  `Idempotency-Key`. It is DATA, not a predicate function: the row is written
  to IndexedDB and replayed later, possibly by `public/sw.js` with no page at
  all, and a closure survives neither. An expectation that cannot be
  evaluated — unreadable body, missing field, wrong type — counts as NOT
  finished, because retaining costs a deduped retry while the other direction
  drops field work out of a compliance register.
  **THREE senders have to honour it**, and `public/sw.js` cannot import from
  `src/`, so its copy is by hand: `use-offline-sync.ts` (`submit`, online-first),
  `sync.ts` (`flushOutbox`, page) and `public/sw.js` (`flushOutbox`, Background
  Sync). A sender that treats every 2xx as delivered DELETES an item the others
  are deliberately retaining — and leaves a delivery receipt, which is the one
  trace the page uses to tell a drain apart from an eviction, so the register
  ends short while every signal says it is fine.
  `tests/guards/outbox-completion-mirrors-the-sw.test.ts` enforces the mirror
  that the 426 arm's own comment records as enforced by nothing;
  `tests/unit/offline/outbox-completion-expectation.test.ts` executes both
  drains, the worker included.
- **Request `navigator.storage.persist()` at the FIRST ENQUEUE**, not on first
  paint, and read the CACHED verdict (`agri.offline.durability.v1`) rather than
  re-measuring. Installed PWA grants on iOS; Safari refuses — so Add-to-Home-
  Screen is a real durability mitigation, not packaging taste.
- **A removal writes a RECEIPT first** (`noteDelivered`, then `store.remove`).
  Any removal path not immediately followed by a page-side refresh MUST write
  one, or a service-worker drain reads as eviction and reports false loss.
- **`OUTBOX_DB_VERSION` is a ONE-WAY DOOR.** IndexedDB refuses to open at a
  lower version: roll clients forward, never back.
- **Every enqueue path stamps `attribution()` from `outbox.ts`**, and every
  outbox-bound sender builds headers through `outboxHeaders()` so the FIRST
  attempt carries the same `Idempotency-Key` as its replays. A new path that
  skips either is #786 or #924 again.
- **Not every write belongs here.** The insurance quote (#1120) is deliberately
  NOT an outbox surface — a queued lead would email figures the farmer may have
  since corrected.
  Neither is a direct message (#4079, owner ruling 2026-12-28): its words must
  not lie in the clear on a phone, so one with no signal waits in the MEMORY of
  the open page only — `src/lib/messaging/waiting-messages.ts`. Never persist it.

New offline surfaces subscribe to the shared state; they do not add another
count or another flush loop.

**See [`docs/offline-outbox-durability.md`](docs/offline-outbox-durability.md)**
before changing any of it — the eviction-detector's blind spot on iOS (where
eviction is class-wide, not selective), the #923 silent-destruction incident,
the service worker's parallel reimplementation and why it cannot import from
`src/`, and the receipt/manifest reconciliation in full. That document is the
reasoning; this is the contract.

### Client data retention

Epic B's encryption boundary stops at the Postgres row. Anything a client
persists is outside the KEK/DEK hierarchy entirely — plaintext, on a phone
that gets lost, sold or handed to another worker. Two rules:

- **`sweepClientStores()` bounds how long the device keeps a farm.** Runs
  once per launch (`ClientDataRetentionSweep` in the root layout), 24h
  default. It covers field snapshots (`agri.offline.fieldop.v1.*`, which had
  no timestamp and no expiry — `clearFieldSnapshot` had zero callers), the
  persistent SWR buckets (whose own TTL only fires on hydrate, so a tenant
  the operator stopped visiting never expired), and the tenant Cache Storage
  buckets.
  - **The Cache Storage half DEFERS while offline**, and that exception is
    load-bearing. The buckets are deleted whole rather than aged, justified by
    "the SW repopulates on next use" — true with a network, false without one.
    Since the sweep runs once per LAUNCH, an offline cold launch was served
    from `PAGE_CACHE`, then deleted it, and the NEXT cold launch had nothing to
    serve: offline cold launch worked exactly once per online session. So
    `sweepCaches()` returns early on `navigator.onLine === false`. Deferral,
    not exemption — the next online launch sweeps as before. `onLine === true`
    does not prove reachability, but `false` is a reliable negative, and that
    asymmetry is the whole basis for the check. Both directions are pinned by
    `tests/unit/offline/client-data-retention-caches.test.ts`, which is also
    the first thing that ever executed this function: jsdom defines no
    `caches`, so it had always returned 0 at its own guard.
- **The share-target stash (P11.5) is aged per ENTRY, not deleted whole.** The
  routine sweep can run on the very launch Android handed over a photo, so it
  removes only entries older than `SHARE_STASH_MAX_AGE_MS` (1h); a sign-out
  purge removes the bucket.
- **Every way a session ends here purges**: `signOutAndPurge` for a sign-out
  (`<SignOutButton>` on a server-rendered page; there is no server-side
  `signOut`), and `await purgeDeviceCaches()` before a screen that revoked its
  own session navigates to `/login`. `sign-out-purges` holds both.
- **The sweep NEVER touches the outbox** — that is what makes it safe. An
  earlier design purged the queue too, and every serious failure it had came
  from that: clearing the manifest without the queue is exactly the shape the
  loss detector reads as "this phone deleted your work" (a sticky FALSE
  banner); `flushOutbox`'s `store.update()` is an upsert, so a flush in
  flight writes items back into a cleared store; and queued work exists
  nowhere else, so deleting it is unrecoverable. Scoped to caches, none of
  those are reachable. The one outbox read is protective: a snapshot whose
  task still has queued work is never evicted.

`public/sw.js` caps `DATA_CACHE` / `PAGE_CACHE` by BYTES. Ageing them is the
window's job (`caches.delete`), deliberately kept out of the service worker —
install skips `skipWaiting`, so a bug there waits on operator consent to fix.

### Auth Brute-Force Protection (Epic A.3)

`authenticateWithPassword` applies `LOGIN_PROGRESSIVE_POLICY`:
3 failures → 5s delay, 5 → 30s, 10 → 15-min lockout. Timing is
equalised via `dummyVerify` so lockout is indistinguishable from
wrong-password. Signup rejects known-breached passwords via
`checkPasswordAgainstHIBP` (k-anonymity, fail-open on HIBP outage).

**Password change + reset.** Three routes under `/api/auth/`:
`change-password` (authenticated — verifies the current password),
`forgot-password` (issues a token, enumeration-safe), and
`reset-password` (consumes the token). Reset tokens are
`SHA-256`-hashed at rest in `PasswordResetToken`, single-use
(conditional-`updateMany` claim), and expire after 1 hour. Both
set-password routes run `validatePasswordPolicy` + the HIBP check;
every success revokes ALL of the user's sessions (`sessionVersion`
bump + `UserSession.revokedAt`). Logic lives in
`src/lib/auth/password-management.ts`. Any future password-accepting
route MUST wire HIBP the same way — the Epic E.4 guardrail enforces
it.

**See `docs/epic-a-security.md`** for the unified operator runbook
(verification commands, rollback procedure, observability signals)
and `docs/rls-tenant-isolation.md` for the RLS deep dive.

### Field Encryption (Epic B)

Business-content fields (`Task.description`, `Task.resolution`,
`TaskComment.body`, `ParcelLease.lessorName`, `FarmProfile.eik`,
`Contract.terms`, …) are encrypted at rest by a Prisma `$extends({ query })`
client extension (`src/lib/prisma.ts`). The manifest is
`src/lib/security/encrypted-fields.ts`.

**The rules, each of which has cost something to learn:**

- **NEVER add or remove encrypted columns outside the manifest.** Until #1222
  this was aspirational: a model absent from the manifest resolved to `'*'`,
  which matches field NAMES across the whole manifest without telling models
  apart, so 18 `(model, field)` pairs were encrypted by collision rather than
  by decision. Both paths now pass the real model, so the rule is enforced
  rather than hoped for.
- **A field carrying a manifest field NAME that should stay plaintext goes in
  `DELIBERATELY_PLAINTEXT`** (same file), keyed `Model.field` — per FIELD, not
  per model. Each entry needs a written reason;
  `tests/guards/deliberately-plaintext-is-honest.test.ts` enforces no stale
  entries and no contradiction with `ENCRYPTED_FIELDS`.
- **Narrowing stops DECRYPTION too, so order matters.** Declaring a field must
  land in the same change as — or before — any narrowing. A field left
  undeclared with ciphertext in it becomes unreadable to everyone, with no
  error and no log. Measure first with `npm run preflight:fanout`, which counts
  `v1:` AND `v2:` per affected pair (both envelopes deliberately: a `v1:`-only
  row once hid from a "misplaced v2" check).
- **The WRITE path does not trust the `v1:`/`v2:` prefix (#3204).** It used to
  skip any value that looked encrypted, so somebody else's envelope pasted in as
  a task description was stored verbatim and read back DECRYPTED. A write now
  skips only a ciphertext the extension itself put into that same args object
  (`ENCRYPTED_HERE`, a `WeakMap` keyed by the data object), so a retried call or
  an object shared by `create`/`update` still encrypts once. Anything that must
  store existing ciphertext as-is goes through raw SQL, as the rotation jobs do.
- **`Tenant.encryptedDek` is master-KEK ciphertext in NEITHER manifest** — a
  second encryption the field manifests cannot see.
- **Do NOT use "zero `v1:` rows" as a rotation stop condition.** The count
  never reaches zero; see the doc for what to use instead.
- **The master KEK is REQUIRED in production.** Three independent checks refuse
  to start a prod process whose `DATA_ENCRYPTION_KEY` is missing, under 32
  chars, or equal to the dev fallback — the zod schema in `src/env.ts`, and
  startup hooks in `src/instrumentation.ts`, `scripts/worker.ts` and
  `scripts/scheduler.ts`.
  **Those two scripts are the population TODAY, not the definition** (#2972).
  `encryption-gate-covers-every-app-process` derives it from
  `deploy/docker-compose.vm.yml`: every service on this repo's image, and
  within its `command:`, every `node dist/<name>.mjs` must have a
  `scripts/<name>.ts` that AWAITS the gate. So a THIRD long-lived process is
  covered the day it is added to compose rather than when somebody remembers
  this sentence. The web container is excluded by construction (no `command:`,
  so it runs the image entrypoint where `instrumentation.ts` holds the gate),
  and a sidecar in its own image — `zarnoborsa` — by its IMAGE rather than by
  an exemption list, because a list is what goes stale.

Key hierarchy: `DATA_ENCRYPTION_KEY` (master KEK) wraps a per-tenant DEK on
`Tenant.encryptedDek`. Ciphertexts carry a `v1:` (global KEK, legacy) or `v2:`
(per-tenant DEK) envelope and the extension dispatches per value on read.

**See [`docs/epic-b-encryption.md`](docs/epic-b-encryption.md)** for the key
hierarchy in full, the sentinel's failure modes, the #698 worker/scheduler
divergence, rotation and fan-out preflight, the lookup-hash population, and
deployment order. That document is the detail; this is the contract.

### Defense-in-Depth (Epic C)

Five complementary controls. Treat them as one system — each sub-epic has the
others as backstops.

- **C.1 — Wrap every privileged API handler in `requirePermission('<key>', …)`**
  from `@/lib/security/permission-middleware`, and add the rule to
  `src/lib/security/route-permissions.ts`. The legacy `requireAdminCtx` /
  `requireWriteCtx` / `requireRoleCtx` helpers no longer exist and must not
  return — `tests/guardrails/no-legacy-admin-guard.test.ts` fails CI if they do.
- **C.1a/b/c — A surface the Edge cannot authenticate must be in
  `PUBLIC_PATH_PREFIXES` *and* authenticate itself in the handler.** That covers
  SCIM (opaque bearer), signed webhooks (Stripe, AV, integrations) and
  uncredentialed browser beacons (the CSP sink, `/api/metrics`, the manifest).
  **Spell a beacon path as the CONSTANT that goes into the header**, never a
  literal. **Opening a prefix opens EVERY method on it** — gate the privileged
  ones in the handler in the same diff. Write the trailing slash on a prefix
  entry.
- **C.2 — Secrets: patterns live in `.secret-patterns`, one source of truth**
  for the pre-commit hook and the CI guardrail. Carve out with
  `// pragma: allowlist secret`, or put fixtures under `tests/fixtures/secrets/`.
- **C.3 — Sessions are rows.** `UserSession` is minted per sign-in and verified
  on every JWT pass; per-tenant policy caps concurrency and max age. **For a
  NATIVE client that cap is an IDLE window, not an absolute age** (#3004): a
  successful `/api/auth/token/refresh` slides `expiresAt` to
  `now + sessionMaxAgeMinutes`, so a phone in regular use never signs out and
  one left in a drawer does. The slide uses the TENANT's number, so lowering
  the policy still tightens; the web is untouched because `recordNewSession`
  takes `min(input.expiresAt, now + policy)` and the web's 14 days is the
  smaller one. `SESSION_MAX_AGE_DAYS` (14, web) and
  `SESSION_IDLE_MAX_AGE_MINUTES` (43200, the column default) are therefore
  different numbers ON PURPOSE — making them agree doubles every web session.
- **C.4 — Audit events stream out HMAC-signed**, fail-safe: the audit row is
  already committed, so a broken SIEM never undoes the write. Free-text
  `details` is dropped; actor is an opaque id, never an email.
- **C.5 — Sanitise user-supplied rich text at the USECASE layer**, with
  `sanitizeRichTextHtml` / `sanitizePlainText` from `@/lib/security/sanitize` —
  never at render time only, because the row is also read by PDF export, share
  links and SDK consumers. Do not widen the allowlist without a security review.
  **`sanitizePlainText` is IDEMPOTENT, since #2854** — it decodes entities to a
  FIXED POINT, then strips, then decodes once. It did not until 2026-11-08: it
  stripped first and decoded afterwards, so an encoded `&lt;script&gt;` passed
  the stripper as inert text and the trailing decode turned it into literal
  markup in the stored row, and a SECOND call walked a doubly-encoded payload
  one step closer to markup rather than further from it. Two call sites had
  reasoned carefully about that non-idempotence — the assistant stream route and
  the DM link card (#2874) — so both carry corrected history rather than a
  deleted claim. Decode-then-strip is NOT the fix and was measured: sanitize-html
  re-encodes `<`/`>`/`&` after stripping, so it turns `цена < 100 лв/дка` into
  `цена &lt; 100 лв/дка`. A second call is now redundant, never harmful; prefer
  one, at the usecase, because that is where `sanitize-rich-text-coverage`
  verifies the field by name.
  **`sanitizePlainText` TRIMS, since #1825**, so the repo's standard blank
  check — `const name = sanitizePlainText(x); if (!name) throw …_REQUIRED` —
  now refuses a whitespace-only value, and no stored plain-text field keeps
  leading or trailing whitespace. It did not until 2026-10-15: `'   '` was
  truthy, so a name of three spaces passed a check whose own code says it is
  required, and 17 of the 28 blank-check sites had independently reached for
  a local `.trim()` to compensate — which is what made trimming inside the
  one function the right fix (owner ruling) over a helper or 28 edits. Only
  the ENDS are trimmed, so multi-line notes keep their internal newlines. A
  **zero-width space (U+200B) survives** and is still truthy — `String.trim`
  does not match it — recorded and asserted rather than fixed, because
  widening past `String.trim` means deciding which characters count as blank.

**When you add an auth scheme that is not the session cookie, add an HTTP-level
test that crosses the middleware.** `token.error`, the `iflk_` API key and SCIM
were all complete, unit-tested mechanisms severed at that seam.

**And the EIGHTH instance was the Art 16 notice form, which 401'd for seven
weeks (#1745).** `POST /api/public/notices` is anonymous by legal duty — DSA
Art 16 requires a mechanism any person can use to notify illegal content — and
it was never added to the Edge list, so every anonymous notice was refused
before the handler ran. Measured on production, three times, and found only by
trying to consume a rate limit as a positive control for something else. A
closed door and an empty queue look identical from inside.

What makes this one worth its own paragraph is that the repo had ALREADY argued
the route was public, carefully, in the right place:
`public-routes-self-authenticate.test.ts` carries "anonymous by design, and by
LEGAL DUTY" against that exact path. **That guard asks whether the HANDLER
needing no credential is deliberate. `isPublicPath` decides whether the EDGE
admits the request. Nothing compared the two lists.** One half of the repo
declared the duty; the other silently refused it; both halves were individually
correct.

`tests/guards/public-route-exemptions-are-edge-reachable.test.ts` joins them,
and derives its strongest population from the FILESYSTEM — every route under
`src/app/api/public/` must satisfy `isPublicPath`, so a new one is covered the
moment it exists rather than when somebody remembers to list it. The exemption
map is parsed as a second population for the anonymous routes that do NOT live
under that segment (signed webhooks, health probes), with a floor so an
extraction that stopped matching fails instead of passing over nothing.

**And the NINTH instance moved the population again, because neither of those
two could contain it (#2644/#2645).** The native Google Drive callback was
complete — atomic single-use state claim, closed error set, active-admin
re-check — and on no public list, so the Edge answered `unauthorizedJson()`
before any of it ran. `public-routes-self-authenticate` ranges over routes that
are ALREADY public, so a route that SHOULD be public and is not is invisible to
it; `public-route-exemptions-are-edge-reachable` derives from
`src/app/api/public/`, and the callback is not under that segment.

`tests/guards/cookieless-auth-routes-are-edge-reachable.test.ts` is the third
direction: **a route whose handler reaches a function that authenticates
WITHOUT a session cookie must satisfy `isPublicPath`.** The property is
cookie-less authentication and deliberately NOT "externally called", which
over-reports — `/api/integrations/sharepoint/callback` is correctly private,
because it is web-only (an `sp_oauth_state` cookie plus `getTenantCtx`), so
Microsoft's top-level redirect always carries the session cookie. What
separated Google's branch is that it authenticates with a server-held
single-use token INSTEAD of a session, which is why `GoogleOAuthState` is a
database row rather than a cookie.

The authenticator list is an enumeration (no pattern tells "verifies a
single-use token in place of a session" from "reads a row by id"), so every
NAME is asserted to exist — my first draft guessed five and **four did not
exist**, each a silently inert entry that reads exactly like a covered case.
The route population is derived from the filesystem through the shared
`scripts/lib/api-routes.ts`, and the real `isPublicPath` is IMPORTED rather
than re-parsed: a regex over `PUBLIC_PATH_PREFIXES` truncated at 25 of ~50
entries, dropped `/api/auth`, and reported four blocked routes including both
SSO callbacks, where running the function reports one.

**See [`docs/epic-c-security.md`](docs/epic-c-security.md)** for the operator
runbook and the reasoning — including three occasions when a working mechanism
was Edge-severed and nobody noticed for months.

### Isolation & Sanitisation Completeness (Epic D)

Three gaps Epic C left, each now held by a CI ratchet.

- **D.1 — `UserSession` RLS uses a SINGLE asymmetric policy**
  (`USING (tenantId IS NULL OR own) WITH CHECK (own)`), not a split pair. The
  column is nullable, so a separate insert policy would be a permissive sibling
  letting `app_user` claim a NULL row for any tenant. It is listed in
  `SINGLE_POLICY_EXCEPTIONS` and a "simplify" PR that strips either clause fails
  CI.
- **D.2 — Encryption is not sanitisation.** A field being encrypted at rest says
  nothing about the renderer that decrypts it, so every encrypted free-text
  write path sanitises too.
- **D.3 — `requirePermission(...)` is the only admin-authorization guard.** The
  legacy role-tier helpers threw 403 without writing an `AUTHZ_DENIED` audit row
  and were invisible to the C.1 guardrail.

**See [`docs/epic-d-completeness.md`](docs/epic-d-completeness.md)** for the
runbook and [`docs/epic-c-security.md`](docs/epic-c-security.md) for the
reasoning behind the asymmetric RLS shape.

### Observability & Operational Hardening (Epic E)

- **E.2 — Outbound webhook headers come from `buildOutboundHeaders(...)` and
  dedupe keys from `computeBatchId(...)`** in
  `src/app-layer/events/webhook-headers.ts`. Never spell an outbound header name
  inline and never hand-roll a dedupe key. `X-Agrent-*` is canonical;
  `X-Inflect-*` is dual-emitted at an identical value until every consumer SIEM
  has migrated.
- **E.3 — `installShutdownHandlers()` drains audit buffers, then OTel, then
  Sentry**, each `Promise.race`d against a per-stage budget so a slow exporter
  never outlives the container grace period. It never calls `process.exit` —
  `next start` owns the lifecycle. A paired shutdown helper lives beside each
  `init*`, and must stay bounded, idempotent and non-throwing.
- **E.4 — Every route ingesting a user-chosen password MUST import AND call
  `checkPasswordAgainstHIBP`.** Declare the request schema in `@/lib/schemas`
  and import it BY NAME — resolution is per-symbol, so a namespace import has
  no symbol to follow and the scan goes blind.

**See [`docs/epic-e-observability.md`](docs/epic-e-observability.md)** for the
runbook and the reasoning.

### Finishing Touches (Epic F)

Small, independent remediations that close the long tail after
Epic E. Each landed as a focused PR; treating them as one "epic"
was purely a scheduling convenience.

**F.2 — `rotateTenantDek` reserved (since superseded).** Originally
landed as a stub at
`src/lib/security/tenant-key-manager.ts::rotateTenantDek(tenantId)`
that threw a runbook-carrying error pointing at the master-KEK
rotation workaround. The reservation included a new
`Tenant.previousEncryptedDek String?` column from migration
`20260424010000_add_tenant_previous_encrypted_dek`, paired with a
CHECK constraint (`previousEncryptedDek IS NULL OR !=
encryptedDek` — silent key-mixing guard) and a partial index for
the eventual sweep-rotations query.

The real implementation has since landed (see the "Field
Encryption" section above). The reservation paid off: the
implementation slotted in without a schema change and without any
caller-signature break (the function now takes an options object
instead of a single id; the only previous caller was the stub
test itself). Integration test renamed to
`tests/integration/tenant-dek-rotation.test.ts` — happy-path swap
+ double-rotation rejection + the original CHECK-constraint
assertion preserved verbatim.

**F.3 — `HttpMethod` union + sentinel comment.** The route
permission matcher previously did
`rule.methods.map((m) => m.toUpperCase()).includes(upperMethod)`
per gated-route request. The new `type HttpMethod = 'GET' | 'POST'
| 'PUT' | 'PATCH' | 'DELETE'` union enforces uppercase at compile
time, so the hot path drops the `.map(...)` allocation.
Ratchet: `tests/guardrails/route-permissions-uppercase.test.ts`
catches `as` casts, lowercase union-member additions, and type
widening back to `readonly string[]`. Separately, `encryption.ts:141`
now carries a three-state sentinel comment explaining that
`_lastPreviousKeySource: string | null | undefined` uses all three
states deliberately (undefined = never checked, null = checked-no-key,
string = checked-with-key-source).

**F.4 — SECURITY.md + detect-secrets.** `SECURITY.md` now documents
GitHub Security Advisories as the private-by-default primary
reporting channel (no fabricated security email). `scripts/detect-secrets.sh`
uses `git diff --cached --name-only --diff-filter=ACMR` so renamed
files with staged secrets still get scanned.

**See `docs/epic-f-finishing-touches.md`** for the Epic F operator
runbook (verification commands, rollback procedures, how to add a
new DEK-lifecycle verb to `tenant-key-manager`).

### Access Control & Tenant Onboarding (Epic 1)

Authentication and tenant membership are orthogonal: signing in authenticates a
person, tenant access needs an explicit grant.

- **Six roles: `OWNER | ADMIN | EDITOR | READER | AUDITOR | MECHANISATOR`.**
  OWNER is strictly superior to ADMIN (`admin.tenant_lifecycle`,
  `admin.owner_management`). **Any `switch` on `Role` MUST give MECHANISATOR an
  explicit arm** — the switch in `getPermissionsForRole` ends
  `case 'READER': default:`, so a missing arm silently grants the restricted
  machine-operator persona a view of every screen. Its real confinement is
  `isOperatorAllowedPath`, asked TWICE: by the middleware from the claim, and
  by `getTenantCtx` / `getTenantServerContext` from the membership row
  (`src/lib/auth/session-holds.ts`), which also re-ask the access-key, terms
  and age holds. It is never an SSO-mappable target.
  **That confinement is by ADDRESS, and the assistant's tools run behind one
  address**, so there it protects nothing (agrent-ios#915). What does is
  `ai/assistant/operator-scope.ts`: a closed list of named tools and screens,
  read from the request's own role wherever a tool is offered or run, behind the
  flag `assistant.mechanisators`. `ASSISTANT_TOOLS` is never consulted for this
  role, so a new tool is refused to it until somebody adds it to that list.
  Anything else that runs many usecases behind one route owes the same.
- **Membership creation is EXPLICIT and allowlisted.** Only the modules listed
  in `tests/guardrails/no-auto-join.test.ts` may write a `TenantMembership`
  row, each with a written reason; any site not on that list fails CI. There is
  no auto-join path: no invite ⇒ no membership. **An ORGANIZATION is no
  exception**: `POST /api/org/{slug}/members` issues the same `OrgInvite` as
  `/invites` and writes no `User`, `OrgMembership` or `TenantMembership` until
  the person accepts, because an ORG_ADMIN is also placed in every farm under
  the org. The answer and the org ledger are the same whether or not the
  address has an account.
- **The tenant-access gate reads `memberships[]`, never the single
  `tenantSlug` claim** — that claim is the oldest membership, kept for
  backward compatibility, and gating on it denies a legitimate member of a
  second tenant. A slug-miss on a TRUNCATED list defers to the DB-backed server
  check rather than denying.
- **Last-OWNER protection is two layers**: the usecase counts ACTIVE OWNERs,
  and a DB trigger raises P0001 on any UPDATE or DELETE that would leave a
  tenant with none. Transfer promotes before demoting, so the trigger is
  satisfied throughout.
- **Invite redemption runs in the `jwt` callback, NOT `signIn`.** A first-time
  OAuth user's `user.id` in `signIn` is the IdP subject, not our `User.id` — the
  adapter creates that row only after `signIn` returns — so redeeming there
  wrote a membership against a non-existent FK and stranded the invitee.
- **The emailed link is OPTIONAL**: an OAuth sign-in whose IdP-VERIFIED email
  matches a pending invite provisions the membership. OAuth only — the
  credentials provider's email is self-asserted, and honouring an invite there
  would hand a tenant to whoever guessed an invited address.
- **Terms acceptance is captured on `register/start` and at `/accept-terms`.**
  A first-time Google sign-in creates its row inside NextAuth's
  `PrismaAdapter`, recording none — so an unconsented session is HELD by the
  Edge rather than stamped, which would file an agreement nobody gave.
  **An acceptance of a version in `RETIRED_TERMS_VERSIONS` holds too (#3846)**,
  so a new Terms version is asked once, on the same `/accept-terms` screen,
  which then says the terms changed. `isTermsPending` (`src/lib/legal/terms.ts`)
  is the one rule, and `termsPendingWhere` its `where` for the acceptance
  write. It lists RETIRED versions, not accepted ones, so a version a build
  does not know passes: a rollback holds nobody and cannot overwrite a newer
  acceptance. Moving `TERMS_VERSION` for a meaning change retires every
  earlier version in the same diff; `2026-12-31-draft`, the first Terms with
  «Агрент ООД», retired both drafts before it (launch step 0).
- **Minimum age is 18, by DECLARATION (OD33, owner ruling 2026-12-21;
  supersedes OD20's 16+).** «Потвърждавам, че съм навършил 18 години» is a
  required checkbox (`AgeDeclarationCheckbox`, one key:
  `common.ageDeclarationLabel`), recorded as `User.ageConfirmedAt`. No date of
  birth is collected. Every NEW account declares whatever any flag says:
  `register/start` and `accept-terms` both refuse `400 age_not_confirmed`
  without `ageConfirmed: true` — so a provider sign-in (Google/Apple/Entra)
  declares at `/accept-terms`, where the terms gate already holds it. An
  EXISTING account (`ageConfirmedAt` NULL) is held ONCE at `/confirm-age` —
  `agePending` claim, `403 AGE_CONFIRMATION_REQUIRED` on an API, way out
  `POST /api/auth/confirm-age` — only while the runtime flag
  **`auth.age-confirmation`** (default OFF, resolved PER USER, so ON with no
  cohorts asks everybody) is on. The claim is resolved at sign-in and in
  `buildSessionClaims` (so native refresh picks it up), re-read only while
  pending, and its flag lookup fails OPEN — the population is accounts already
  consented and let in. `isAgeConfirmationAllowedPath` is DERIVED from the
  terms allowlist plus `/confirm-age` and `/access-key`, so sign-out, deletion
  cancel/export, the policy pages and `/api/auth/*` stay reachable. All three
  hold pages mount `HeldAccountExits` — the account page's own export and
  deletion sections — and the allowlists carry `/api/account/deletion/farms`
  and `/deletion/{handover,org-handover}` with them, so a held person can leave from the web. The Terms
  clause carries its own «awaiting legal review» notice (OD10), and
  `TERMS_VERSION` moved to `2026-12-21-draft`.

**See [`docs/epic-1-access-control.md`](docs/epic-1-access-control.md)** for the
runbook and the reasoning.

### RBAC & Permissions

- `src/lib/permissions.ts` — `PermissionSet` (granular UI flags) resolved from the user's role
- Built-in roles: `OWNER`, `ADMIN`, `EDITOR`, `READER`, `AUDITOR`,
  `MECHANISATOR` (Prisma enum `Role`)
- **Any `switch` on `Role` MUST give `MECHANISATOR` an explicit arm** — the switch in `getPermissionsForRole` ends `case 'READER': default:`, so a missing arm does not fail, it silently grants the restricted machine-operator persona view of every screen. See the Epic 1 "Role model" section above for the middleware lockdown and the SSO exclusion that go with it.
- Custom roles: `TenantCustomRole` model with `permissionsJson` overrides, referenced via `TenantMembership.customRoleId`
- `appPermissions` on `RequestContext` is already custom-role–aware

### Observability

All structured logging, tracing, and metrics flow through `src/lib/observability/index.ts` (barrel export). Use `log(level, message, fields)` or `logger.info(...)` for logging — the request context is picked up from AsyncLocalStorage inside `log`, never passed in. Use `traceUsecase()` / `traceOperation()` for OpenTelemetry spans. Never `console.log` in application code.

### Auth

NextAuth v4.24.15 (stable) is configured in `src/auth.ts`. Providers: Google OAuth, Microsoft Entra ID (via the v4 `azure-ad` provider — same OAuth endpoints, Microsoft renamed the product), Apple (native), and Credentials.

**The web does NOT offer «Вход с Microsoft» (owner ruling 2026-12-21).** Production's Entra app admits a single directory (#2140), so most farmers who tapped it failed. Only the BUTTON is gone: the provider is still registered and the Entra provider rows and group mappings are kept. **But nothing starts a Microsoft sign-in while the button is hidden**: the native handoff (`/api/auth/native/start`) redirects to `/login`, which no longer offers it. Reverting the change brings it back. `oauth-buttons-match-registered-providers` records it as deliberately hidden and fails if the button returns without a ruling.

**Sign-in and registration are «Google and Apple only» (OD71, owner ruling
2026-12-23), plus passkeys for existing accounts.** Production sets
`AUTH_CREDENTIALS_UI_HIDDEN=1`, and since OD71 that flag is more than the login
form: `passwordAccountsClosed()` (`src/lib/auth/password-accounts.ts`) also makes
`register/start`, `register/verify`, `forgot-password` and `reset-password`
answer 403 `PASSWORD_ACCOUNTS_CLOSED`, sends the two password pages to `/login`,
and turns step 1 of `/start` into the provider buttons. A new route that gives an
account a password calls `assertPasswordAccountsOpen()`. Unset, everything
password-shaped works as before (self-hosted, E2E); the credentials provider and
stored hashes are untouched. A provider sign-up records the terms and the 18+
declaration at `/accept-terms`, never before the trip: there is no account yet.
`/start` sends a person who owes a hold to its page itself, because the Edge
holds only farm and person paths. `signin=1` on `/start` marks a visit that came through
signing in (`src/lib/auth/registration-path.ts`): such a person is asked for a
farm only when they belong to none (`placeAfterSignIn`); without it a signed-in
person is adding another farm. `/login` links there with a plain `<a>` (a
client-side navigation keeps `/login`'s strings and the wizard shows its keys)
and offers no registration during the phone's hand-off.
`POST /api/me/farms` takes an `Idempotency-Key`: the farm's slug ends in a hash
of it, so a retry finds the farm the first attempt made.

**Tenant SAML / OIDC SSO and SCIM are TURNED OFF — dormant, not removed (owner ruling 2026-11-18).** The code is still there (`src/app/api/auth/sso/{saml,oidc}/{start,callback}`, `/admin/sso`, `/admin/scim`, `/api/scim/v2/**`) and so is every row (`TenantIdentityProvider`, `UserIdentityLink`, `ScimGroup`, SCIM tokens), but each entry point answers 404 while its runtime flag is off: `auth.tenant-sso` and `auth.scim`, both resolved with NO user by `src/lib/auth/tenant-sso-availability.ts`. No row exists in production, so both are off; turning one back on is `enabled = true` with NO cohorts from the flag console — a cohort-gated row answers off for every request, because none of these requests carries a user. SCIM's single choke point is `authenticateScimRequest`, which refuses before it looks at the token so a dormant surface does not confirm a token is live. **A farm's own provider is trusted only inside that farm**, which is what has to stay true before the flag goes on: it links or creates people only in an email domain the farm proved by DNS (`verifiedDomains`), it never writes `User.emailVerified`, and its session (`UserSession.ssoTenantId`) ends once the person reaches beyond that farm and cannot add a passkey or change the password (`src/lib/auth/sso-session-origin.ts`). **Entra is NOT behind either flag** — an `ENTRA_ID` provider row, its group mappings and its sign-in role sync are kept (though since 2026-12-21 the web offers no Microsoft sign-in to reach them, see above) — but SCIM was Entra's push channel, so a person removed in Entra is no longer removed here until somebody does it by hand. People the SSO or SCIM paths created have no password and no OAuth link; while `auth.tenant-sso` is off, `issuePasswordReset` sends such an account (no `passwordHash` AND no `Account` row) a reset link to set a first password. Not where passwords are closed (OD71): production is, so such a person has no way in until their Google or Apple is linked (#3741). An account with any linked OAuth account stays a no-op — for Entra, the group gate's verdict (`TenantMembership.entraGateDeniedAt`, enforced per farm by `lib/auth/entra-gate.ts` on every request) is refreshed only at an Entra sign-in, so a password would let the last one go stale. The E2E specs that exercise the dormant UI turn the flag on for their own duration with `tests/e2e/feature-flag-fixtures.ts`; the off state is asserted in `admin-sso.spec.ts`, `scim-provisioning.spec.ts` and `tests/unit/tenant-sso-turned-off.test.ts`. The JWT carries `tenantId`, `role`, `mfaPending`, `memberships[]`, and the Epic C.3 `userSessionId`. Token refresh logic lives in `src/lib/auth/refresh.ts`.

**Google and Apple can be connected to an existing account (#3741), and the
provider's answer alone never attaches anything.** `usecases/sign-in-methods.ts`
joins two proofs in a `SignInLinkAttempt`: a session opened within 15 minutes
(`RECENT_SIGN_IN_REQUIRED`, read from `UserSession.createdAt`, which a refresh
does not move; adding or removing a passkey asks the same) and the provider's
answer, which yields a one-time code only that
session can spend. It returns to NextAuth's own callback address, and
`[...nextauth]/route.ts` tells ours apart by the state's prefix. An identity on
another account moves only if that account is EMPTY (`empty-account.ts`, derived
from the erasure registry: a new person column counts as content until it is
listed in `NOT_CONTENT`), and the empty account closes through
`requestAccountDeletionOnTx`. **Any route that removes a way to sign in calls
`assertWayInRemains` under the `User` row lock**, passkeys included. An account's
address and its provider's can now differ, so never take a provider's address for
the account's. See `docs/implementation-notes/2026-12-23-connect-sign-in.md`.

**Bounded JWT membership payload.** The JWT is a fixed-size cookie credential — `memberships[]` / `orgMemberships[]` are capped at `MAX_JWT_MEMBERSHIPS` (50) in the `jwt` callback. Over the cap, `membershipsTruncated` / `orgMembershipsTruncated` is set and the middleware's `checkTenantAccess` / `checkOrgAccess` defers a slug-miss to the authoritative DB-backed server gate (`TenantLayout` / `getTenantCtx`) instead of denying. UI that needs the COMPLETE list (the `/tenants` picker) does its own server-side DB lookup — the JWT list is a bounded fast-path, not the source of truth. Old sessions (pre-cap, no flag) degrade gracefully: an absent flag reads as `false`, so they behave exactly as before until natural re-mint. Locked by `tests/guardrails/jwt-membership-bound.test.ts`.

**GAP-04 — type augmentation pattern.** `src/auth.ts` declares two module augmentations: `next-auth` for `Session.user` (id/tenantId/role/mfaPending/memberships) and `next-auth/jwt` for the full JWT shape (every custom field the codebase stores). Middleware reads typed `token.role` / `token.memberships` directly via `getToken({ req, secret })`. There are zero `as any` casts in the auth-critical path; the structural guardrail at `tests/guardrails/auth-stack-pinning.test.ts` fails CI if any are reintroduced.

**There is NO `<SessionProvider>`, so `useSession()` is not available — and
re-minting a token is a POST you make yourself (#1738).** Both `layout.tsx` and
`providers.tsx` say why: mounting it adds a client-side `/api/auth/session`
fetch on EVERY page load, which produced "Failed to fetch" noise whenever a
page unmounted mid-request. The session is resolved server-side by `auth()`,
and `signIn`/`signOut` work without the provider.

The consequence is easy to miss. `memberships` is a JWT CLAIM and the Edge gate
reads it rather than the database — there is none on the Edge — so **a
membership gained after sign-in is invisible until the token re-mints.**
Creating a farm while signed in therefore locked the OWNER out of it and sent
them to `/no-tenant`, which advises asking an administrator for an invite
(#1738; the row was correct, the token was not). The `jwt` callback's
`trigger === 'update'` branch exists for exactly this and nothing called it.

Without the provider, replicate what next-auth 4.24.15's `update()` does —
read out of the installed package, not guessed:

```ts
const csrfToken = await getCsrfToken();           // no provider needed
await fetch('/api/auth/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csrfToken, data: {} }),
});
```

`SessionProvider`'s update is `getCsrfToken()` then `fetchData("session", …,
{ req: { body: { csrfToken, data } } })`, and `fetchData` sets
`Content-Type: application/json`, `JSON.stringify`s the body and switches to
POST whenever a body is present (`client/_utils.ts`). A form-encoded body is
silently rejected and the re-mint does nothing.

**A person may OWN at most 10 farms at once** (`MAX_FARMS_PER_PERSON`,
`farm-limit.ts`), counted under a per-person advisory lock in the transaction
that writes the OWNER row, on `POST /api/me/farms` and
`POST /api/org/{slug}/tenants` alike: `403 FARM_LIMIT_REACHED`. Both spend one
`FARM_CREATE_LIMIT` (10/hour per person). The platform console is not bound by
the ceiling. A third door that makes a caller OWNER of a new farm calls
`assertFarmCapacityOnTx` too.

**Any write that grants a membership owes this call**, awaited, before the UI
offers the new tenant. The sign-up walk is immune only by accident — it ends in
`signIn`, which mints a token after the membership exists.
Both invitation `accept-redirect` routes pay it through `/invite/accepted`, which
awaits `remintSession()` (`@/lib/auth/remint-session`) before opening the farm or
organization; a new accept surface redirects there too. A page that finds a person-level hold has ENDED owes it
as well: the claim is in the cookie, so a redirect meets the Edge's old copy and
comes back. `/access-key`, `/accept-terms` and `/confirm-age` refresh in the browser and
then go on (#3847); a new hold page does the same.

**An organization read lists farms PER PERSON.** `getOrgTenantIds(orgId, userId)`
and `GET /api/org/{slug}/tenants` go through `withoutHeldFarms`
(`src/lib/auth/entra-gate.ts`), which leaves out a farm whose Entra gate holds
the reader out. A new read of an organization's farms does the same;
`entra-ei3-enforcement` derives them.

**Compat shim.** `auth()` returns `Session | null`, which keeps the 15+ server-component import sites stable across the v5→v4 migration. The `signOut` shim is gone: a server cannot clear a device.

**`auth()` stopped being a bare alias for `getServerSession(authOptions)` in #601.** It tries the COOKIE first and returns that session unchanged when one resolves — the web path is bit-for-bit as before — and only with no cookie falls back to `resolveBearerSession()` from `@/lib/auth/native/bearer-principal`. That fallback exists because native clients hold a NON-COOKIE session: `getToken()` accepts an `Authorization: Bearer` header, so middleware authorises a bearer unchanged, but `getServerSession()` reads `sessionStore.value` — cookies ONLY — so without it a bearer clears the Edge and then 401s at `requirePermission → getTenantCtx → getSessionOrThrow → auth()`, the chain every `/api/t/**` route runs. `resolveBearerSession` reuses the same `getToken` locator and the same `authOptions.callbacks.session` shaper, so the two paths cannot disagree on claims; a bearer principal deliberately carries no `email`. A route the phone calls that needs the person's own address reads it with `accountEmailOf` (`@/lib/auth/account-email`), never `session.user.email` alone (#3842).

The token surface is `POST /api/auth/token` (exchanges the current session for an access + refresh pair bound to the SAME `UserSession` row, refusing `session_not_tracked` when the session has no lineage — no unkillable credential is ever minted), `/api/auth/token/refresh`, and `/api/auth/native/{start,complete,exchange,adopt}` for the system-browser PKCE handoff. Hand-minted sessions rebuild their claims through `buildSessionClaims` in `src/auth.ts` (SSO, native exchange/adopt, refresh); `POST /api/auth/token` deliberately RE-ENCODES the existing claims instead, because `applyMembershipClaims` is the only producer of `memberships` / `membershipsTruncated` and a second producer that missed its ACTIVE filter or 50-item slice would be silently more permissive than the cookie.

So do NOT reach for `getServerSession(authOptions)` on anything a native client can reach — use `auth()`, or the `getSessionOrThrow` chain, which already does. **The `/api/account/` family is NOT the exception this paragraph used to name.** It read "calling it directly is still right on a surface that is cookie-only by design: the self-service `/api/account/**` routes do, pinned by `tests/guards/ui-profile-name-capture.test.ts` and `tests/guards/avatar-renderer-convergence.test.ts`" — wrong on all three counts, and corrected by #1299. Every `/api/account/**` route (`profile`, `language`, `bottom-tabs`, `avatar`, `avatar/[userId]`) calls `auth()`; both of those guards pin `auth()` and the avatar one's own comment records that pinning the raw helper "was enforcing a cookie-only route by accident"; and none of the five is cookie-only — iOS reads them over a bearer, which is why the two that are described (`bottom-tabs`, `avatar/{userId}`) carry the `bearerToken` scheme. Measured 2026-09-20 by `tests/guards/native-bearer-auth-parity.test.ts`: five routes DID import the raw helper, and all five were account-level features a native client needs on day one; that guard now holds the count at zero across every file under `src/app/api`. So the sentence has no live referent — if you think you have found a cookie-only surface, the bar is a guard pinning it, not a sentence here.

### Environment Validation

`src/env.ts` uses `@t3-oss/env-nextjs` for type-safe env vars. Tests set `SKIP_ENV_VALIDATION=1` to bypass this. Never add raw `process.env` access — add the var to `env.ts` first.

### Background Jobs (BullMQ)

Job definitions are in `src/app-layer/jobs/`. The BullMQ worker dispatches through `executorRegistry.execute(name, payload, ctx)` from `src/app-layer/jobs/executor-registry.ts`, which gives fault isolation and `recordJobMetrics` but **no context and no span** — instrumentation is the executor's own responsibility, as that registry's docblock says. Most executors (**29 of the 67 registered executors**, measured 2026-11-17) therefore wrap their body in `runJob(name, fn, { tenantId })` from `@/lib/observability/job-runner`, which mints a fresh `jobRunId`, opens a NEW observability context (`runWithRequestContext({ requestId: jobRunId, route: 'job:<name>', … })` — `asyncLocalStorage.run` REPLACES the store, it never merges) and wraps the body in a `traceOperation('job.<name>')` span with metrics and Sentry capture. Nothing is inherited from the enqueuing request — in a worker process there is no such context to inherit — and the app-layer `RequestContext` that usecases and repositories take is likewise SYNTHESIZED per job, from the payload's `tenantId` plus an ACTIVE membership (`buildJobContext` / `buildCtx`) or as an explicit system context (`makeSystemCtx`). A new job wraps itself in `runJob` and builds its own context; no job calls `traceUsecase`. **That ratio is a TIMESTAMP, not a spec** — it read "26 of the 45 job modules" until 2026-11-17, when the real figures were 29 and 67, so the drift had gone unnoticed for long enough that the denominator was out by half. `grep -c 'executorRegistry.register(' src/app-layer/jobs/executor-registry.ts` and `grep -l 'runJob(' src/app-layer/jobs/*.ts` are the authority; do not re-derive either number from this sentence. Note the stale "45" was close to the SCHEDULED job count, which is a different population — a job module needs no schedule and several are enqueued on demand.

**A custom BullMQ `jobId` is built with `jobIdFor(kind, ...parts)`** from
`@/app-layer/jobs/job-id` (re-exported by `queue.ts`), never a template.
BullMQ 6 throws `Custom Id cannot contain :` for a colon id that does not split
into exactly three parts. Until 2026-12-22, `push-summary`'s four-part id threw
for every quiet-hours farm notification, so there was no push and no 06:00
summary. `sync-pull`'s five-part id meant no webhook-triggered pull was ever
queued. Both stayed green because the unit suites mock the queue.

`jobIdFor` joins its parts with `/` and hashes any part that is not a plain
token. `enqueue` refuses any colon id, naming the job.
`bullmq-job-ids-built-by-helper` derives the call sites, and
`bullmq-real-api.test.ts` adds each real id twice to a real Queue.

### Knowledge-base / RAG seeding

`scripts/import-knowledge.ts`, `scripts/rag/ingest-satellite-guide.ts`,
and `scripts/rag/ingest-corpus.ts` are DEV-ONLY via their `npm run
import:knowledge` / `rag:ingest:satellite` / `rag:ingest` `tsx`
scripts — the production runtime image ships no `tsx` and no source
`scripts/` tree (devDependencies are pruned before the runner stage),
so none of the three can run there directly. **Production seeding goes
through `dist/seed.mjs`** — `scripts/seed.ts`, one CLI with
`knowledge`/`satellite`/`corpus`/`channels`/`library`/`all` subcommands,
calling the exact same idempotent exported functions as the three scripts
above. (`channels` arrived with P9.2 and `library` with #2980; this list named
four until the second of them, which is why `seed-deployment` now asserts the
COUNT from the declaration rather than only the names it remembers.)
**`library` is the one subcommand `all` does NOT run** — it needs a `--file`
the operator supplies, because the book text is deliberately not in this
public repository, so there is nothing for `all` to default to. It is
esbuild-bundled by `npm run build:seed` (mirroring `build:worker`
exactly — same mechanism, same esbuild config shape), wired into the
Dockerfile right after `build:worker`, before the dev-dependency
prune; the existing whole-directory `COPY --from=builder .../app/dist
./dist` ships it, no separate COPY needed.
`tests/guards/seed-deployment.test.ts` fails CI if the build step, the
entrypoint, or the `dist` COPY is dropped. The `corpus` subcommand
requires a configured embeddings backend (`AI_EMBED_BASE_URL` +
`AI_EMBED_API_KEY`, or `AI_BASE_URL` as a self-hosted-Ollama fallback)
and fails loudly, naming the missing var, instead of silently writing
a chunk with no usable embedding — see
`assertEmbeddingBackendConfigured` in `scripts/rag/corpus.ts`.
`corpus --keyword-only` is the EXPLICIT way to seed without a backend
(owner decision 2026-12-18; production held 0 `KnowledgeChunk` rows and no
embeddings backend): chunks are written without vectors and found by the
keyword branch only, and the next plain `corpus` run with a backend embeds
every GLOBAL chunk of the corpus still missing its vector. Never make the
plain mode fall back to this: the refusal is what stops a keyword-only seed
nobody chose. **Two embedding backends are wired, and production runs the
self-hosted one** (owner ruling 2026-12-21): `AI_EMBED_BACKEND=tei`
(multilingual-e5-base behind Text Embeddings Inference) is the `tei` service
in `deploy/docker-compose.vm.yml`, image pinned by digest and model by
revision, with the seven `AI_EMBED_*` keys in the app and worker
`environment:` blocks rather than `.env`. `AI_EMBED_BACKEND=openai`
(text-embedding-3-small, the ONLY backend sent `dimensions: 768` — a hosted
OpenAI URL without that value does not embed at all) stays wired and unused:
choosing it would make OpenAI an external recipient of chunk text and
questions. The question path waits at most `QUERY_EMBED_TIMEOUT_MS` (3 s, one
attempt) for its query embedding and then answers keyword-only: the SDK's
default of 10 minutes and 2 retries would otherwise hold every advisor
question behind a hung TEI. **The vector branch's rollback is the runtime flag
`ai.keyword-only-retrieval`** (A5, owner decision 2026-12-22): turned ON (a row
with no cohorts), `retrieve()` skips the embedding exactly as with no backend
configured, within the flag cache's 30 s, with no env edit and no recreate.
No row means vectors on, so it is in `DELIBERATELY_ROWLESS_FLAG_KEYS`, and a
lookup that fails reads as off. `FEATURE_FLAGS_FORCE_OFF` also selects
keyword-only: this is the one key whose ON state is the safe one, and the kill
switch must land on the safe side. e5's `query: ` /
`passage: ` prefixes are `AI_EMBED_QUERY_PREFIX` / `AI_EMBED_PASSAGE_PREFIX`,
applied by `asEmbeddingQueries` in retrieval alone and `asEmbeddingPassages`
in both ingest paths; `tests/guards/embedding-prefix-sides.test.ts` makes a
new embed call name its side. **A re-run of `corpus` applies the corpus in the
image**: a corrected passage is rewritten and its vector cleared and rebuilt, a
withdrawn one is deleted. Otherwise it fills only NULL vectors, so
switching backend, model, revision or prefix needs the stored vectors cleared
first or the corpus is searched in another model's space — nothing enforces
that; `docs/runbooks/production-vm.md` §1d says how. `AI_EMBED_REVISION`
must equal the `--revision` TEI is started with
(`tei-embedding-wiring` checks it): it is in the query cache's key.

**No embedder call is made inside a transaction (`embed-chunks`).** TEI has one
CPU and Prisma gives an interactive transaction 5 seconds, so a call inside one
rolls back an ordinary article. The job reads, embeds in requests of at most
`EMBED_BATCH_MAX`, and writes each in its own short transaction, only where the
vector is still NULL and the text unchanged. A farm with more than one batch
re-enqueues itself, and the hourly `embed-chunks-sweep` picks up what a failed
job or a model switch left without a vector. **A chunk with no vector is ranked
below every chunk that has one**, so `retrieve()` keeps up to two places for
strong keyword matches that have none; when every chunk is embedded the result
is unchanged. Vector search is EXACT (no ivfflat or hnsw index): the ivfflat
index built on an empty table dropped true nearest passages, measured 4 of 12
found. `/api/readyz` reports both failures as `capabilities.embeddings`,
watched and never gating; its `missingVectors` leaves out deleted farms, as the
sweep does, so change the two together. Run the seed CLI
on the `agrent` VM via `docker compose exec app node dist/seed.mjs
<subcommand>`. **See the "Knowledge-base seeding (production)" section
of `docs/deployment.md`** for the full operator runbook.

**Only the shared library's passages and a farm's PUBLISHED articles can be
cited, and that is asked at READ time** (`CITABLE_SQL` in `retrieve.ts`). An
article's passages are written in the transaction that changes the article
(`syncArticleChunks`), so a lost `reindex-knowledge-article` job cannot leave
the old text in an answer; the job and the hourly sweep add vectors, and
only to `sourceType = 'KB'` rows. **No text of an article is dropped**,
only the tags HTML has (`ai/rag/chunk.ts`; «a<b, c>d» is text): text with no block tags (Markdown) divides at blank lines, and
a block over `MAX_CHUNK_CHARS` becomes several passages. That limit is 3999, not
4000, because a stored passage of exactly 4000 characters is one the old code cut:
`runKnowledgeResync`, first in the hourly sweep, finds published articles by it, and
those with no passage at all, and writes them again. Anything that inserts a
published article calls `syncArticleChunks` in the same transaction, as
`importKnowledge` does. **A passage tagged for another crop, growth
stage or region never grounds an answer about the one asked**
(`ai/rag/applicability.ts`); an untagged passage applies to every one, and so does
one whose tags ALL name no crop we know, because hiding a farm's own article for
its wording would be silent. «Жита» in a question beside another crop means the
cereals; alone it narrows nothing. A new tag, crop word or pest named after a crop
(«памукова нощенка») joins the vocabulary there, with its near miss in the test.
`/knowledge/ask` answers `searchMode` (`hybrid` | `keyword`), which is what the
search DID rather than what is configured.

**Retrieval quality has floors in CI, keyword-only.**
`tests/integration/retrieval-recall-corpus.test.ts` seeds the real corpus in the
`test` job and holds recall@1/3/5 on both question sets. Hybrid recall needs an
embedding service, so it is measured by hand: `npm run eval:advisor`, one JSON
record per run in `docs/reasoning/runs/`, the commands and the spending stop in
[`docs/runbooks/advisor-evaluation.md`](docs/runbooks/advisor-evaluation.md). A
report names the branch each question really took; a run that mixed branches has
no delta (`compare` says so and prints none), and a half-embedded corpus is NOT ASSESSED. Answer grading never reads
the response cache, and judges an answer against the passages it CITES. The
80-question set is a second development set: decisions were made on it. So is the
44-question `fresh` set since 2026-12-25. The `unseen` set (44, 2026-12-31) is for the next
search decision and is used up by it: never run it to have a look. Only it,
the farm articles and the conflict pairs are still drafts. A set
marked draft prints UNREVIEWED and decides nothing until the owner reviews it.

**Every knowledge answer goes through the safety guard, and no flag turns it
off** (owner decision 2026-12-24; `ai.advisor-routing` is retired, and a row
left for it is read by nothing). `/knowledge/ask` calls `askAdvisor`, never
`askKnowledgeBase` directly. The vector branch has no similarity floor, so
"sources came back" never means "this was answered": the model's own refusal is
returned with NO sources, a dose, mixing or regulatory answer must cite one, and
any amount or waiting period an answer states must be in a passage it cites
(`ai/safety/answer-support.ts`), or the farmer gets the safe fallback and an
`AI_ADVISORY_REFUSED` row naming why. What an amount is PER is part of it, with its
count («На десет декара са нужни 300 мл» is 30 мл/дка), an unknown "per" counts only
against the same words, and a length of time is supported only by one for the same
purpose (a respray interval is not a waiting period). A length that does not say what
it is for is for what the QUESTION asked: «7 дни.» to «Какъв е карантинният срок?» is a
waiting period. A new name for one joins `WAITING_PERIOD`, a new verb `HARVESTING` or
`ENTERING` in `waiting-words.ts`, and a new thing a time can be said of `OTHER_WORK`. For the same reason a caller that wants
passages ABOUT something says so in the query's `where` (`retrieve()`'s
`cropNames`), never by trusting the top results. A new question pattern in
`classify-intent.ts` adds a row to BOTH tables in its test: what must match and
what must not. These patterns run synchronously in the web process on text a
model wrote, so none may read one character two ways (a class that is both a
separator and part of a word): one that did froze the process for forty seconds
on forty colons. `answer-support.test.ts` times them; a new one joins it.

**Published figures about the country are a TOOL, not corpus passages.**
`farm_sector_statistics` answers how many farmers and farms Bulgaria has from
`FarmSectorFigure`, which the weekly `farm-sector-figures` job refreshes out of
the documents `source-document-discovery` finds, and from the 2023 farm survey
in `src/lib/agro/sector-statistics/survey.ts` (every three years, by hand; the
job emails the owner when a new one is out). A number that contradicts a known
year is refused, never stored. See
`docs/implementation-notes/2026-12-29-farm-sector-statistics.md`.

### Billing & entitlements (GAP-18)

The codebase has two billing modes, decided by a single env var:

  • `STRIPE_SECRET_KEY` set → **SaaS mode**. Per-tenant plan
    (`FREE` / `TRIAL` / `PRO` / `ENTERPRISE`) is read from
    `BillingAccount.plan` and enforced at the mutation boundary
    via `assertWithinLimit(ctx, resource)` from
    `src/lib/billing/entitlements.ts`. **`ai_tokens` is the exception**:
    it is a monthly SUM, not a row count, so it is enforced at the
    MODEL-CALL boundary instead — `assertAiBudget(ctx)` in
    `src/app-layer/ai/budget.ts`, reached through `withAiBudget`
    (`budget-reservation.ts`), which every completion path uses:
    `completeWithRouting`, invoice scan, photo hint and the agronomy copilot. The wrapper reserves
    an estimate in Redis for the length of the call, so calls started together
    count each other (`AI_BUDGET_IN_USE`, 409; a lost reservation expires in 5
    minutes; no Redis means the ledger check alone). The same gate also holds
    ALL farms together to `AI_DEPLOYMENT_TOKENS_MONTHLY` (default 50M,
    `AI_DEPLOYMENT_LIMIT_REACHED`, 503, watched as
    `capabilities.aiDeploymentBudget`). It reads the
    SAME `PLAN_LIMITS` row via `getLimit` + `getAiTokensUsedThisMonth`
    (never a second limits table), but throws
    `codedForbidden('AI_BUDGET_EXCEEDED', …, { plan, limit, used })` — NOT
    `plan_limit_exceeded` —
    and returns a non-blocking `softWarn` at 80% of the cap. No call
    site passes `'ai_tokens'` to `assertWithinLimit`.
    **A farm that is not verified gets a smaller allowance (OD72, owner
    ruling 2026-12-23, replacing OD11's "no budget until verified"):**
    `AI_UNVERIFIED_MONTHLY_TOKEN_CAP`, default 100,000, applied in
    `farmLimit` (`ai/budget.ts`) as a `min` with the plan's limit. It binds in
    SaaS mode and, in self-hosted mode, only when `PLATFORM_TENANT_SLUG` is
    set, because without a platform farm nobody could verify one. The platform
    farm is exempt. When it is spent the code is still `AI_BUDGET_EXCEEDED`,
    with `reason: 'unverified_farm'` selecting the sentence that says a
    verified farm gets more; the assistant's `ASSISTANT_SPEND_CEILING` halt
    carries the same reason.
    SaaS tenants without a
    `BillingAccount` row resolve to `FREE`.

  • `STRIPE_SECRET_KEY` unset/empty → **self-hosted mode**.
    Every tenant resolves to `ENTERPRISE`, and `user` and `location` are
    unlimited. `ai_tokens` and `exchange_listing` keep a mode-scoped
    ceiling in `getLimit`: the listing one is `EXCHANGE_MAX_ACTIVE_LISTINGS`,
    default **100** ACTIVE per farm, because the marketplace feed is shared
    and nothing else bounded one farm's share of it. No DB query happens for
    plan resolution.
    **`ai_tokens` is NOT unlimited here any more (#2666).** It was,
    and that was the defect: the declared caps bound nobody, so the
    only live bound on assistant spend was a per-minute burst limit.
    `getLimit` now returns `AI_MONTHLY_TOKEN_CAP` — default
    **1,000,000** tokens per tenant per month — for the
    `(ENTERPRISE, ai_tokens)` pair **in self-hosted mode only**.
    Two things about that scoping, because both are easy to get
    wrong. It is MODE-scoped rather than a flat table entry because
    TRIAL already allows 1M and PRO 5M, so a flat ENTERPRISE cap of
    a million would make the top paid tier stingier than a cheaper
    one — the ladder upside down. And self-hosted is where a cap is
    the only cap there is, because `getEffectivePlan` returns
    ENTERPRISE unconditionally and FREE/TRIAL/PRO are unreachable.
    The env var is the operator's lever and is read PER CALL, so a
    deployment that hits the ceiling mid-month recovers with a
    restart rather than a rebuild. An unset value is still a BOUND,
    never unlimited — the default. One million is derived, not
    rounded: measured in production, one answered assistant question
    is ~2,300 tokens (~1.5 US cents), so it is ~435 questions or
    ~$6.50 a month, against ~690k for a farm asking ten a day.

The decision is read once at module load. Four resources are gated
today — `user` (FREE 3 / working tiers 25), `location` (5 / 50),
`exchange_listing` (5 / 50) and `ai_tokens` (a monthly token budget:
50k / 1M / 5M) — with ENTERPRISE unlimited on SaaS and CAPPED on
`ai_tokens` and `exchange_listing` in self-hosted mode (see above). The fifth,
`practice`, went with the GRC teardown.
Adding a new gated resource is a one-line change in `PLAN_LIMITS`,
a `switch` arm in `getCurrentCount`, and one
`await assertWithinLimit(ctx, '<resource>', db)` call at the create-site,
inside the create's transaction: the gate takes a per-(tenant, resource)
advisory lock there, which is what makes the cap exact under concurrency.

**A failed payment is a SECOND, separate gate, and it is not a plan (#1325).**
`BillingAccount.status = 'PAST_DUE'` keeps full access for **14 days**
(`PAST_DUE_GRACE_DAYS`), then withholds a named list of CAPABILITIES —
exchange, trends, `task.create`, `upload`, `journal.create` — via
`assertNotPastDueRestricted(ctx, '<capability>')` from
`@/lib/billing/entitlements`. `plan` is never touched. Owner-ruled: read what
you have, add nothing new, and the two market surfaces close.

- **Keep the two failures distinguishable.** The refusal is a 403 carrying
  `PAST_DUE_RESTRICTED` in `code` (the #1388 / #1405 convention, via
  `codedForbidden`) and sends the user to the billing PORTAL;
  `plan_limit_exceeded:` is a prose `forbidden()` and sends them to a plan
  picker. Different destinations, and a tenant sent to the wrong one cannot get
  out. Do not collapse the gates: "have you room on your plan" and "is your
  account in good standing" are different questions with different fixes. Note
  the new gate does NOT copy its sibling's prose message — the user-facing
  sentences are in `billing.pastDue.*` in both locales, and
  `no-server-authored-user-copy` is ratcheting the prose ones down.
  **The "different destinations" half is true of the WEB client only (#1490).**
  App Store guideline 3.1.1 keeps the native client from pointing anyone to pay
  outside the app, so on iOS both refusals are statements with no routing —
  different Bulgarian sentences, the same (absent) destination. That does NOT
  weaken the rule above: the codes must stay distinct because a farmer should be
  told a payment failed rather than that they lack permission, which is what the
  generic FORBIDDEN string was saying. It does mean the justification is the
  WORDING on one client and the ROUTING on the other, so do not reach for the
  destination argument when the surface in question is native. The spec's own
  description of the code therefore names no remedy — a documented remedy only
  one client can perform is the same defect as a code only one client can read.
  `PAST_DUE_RESTRICTED` IS in the spec now, in the shared 403 description in
  `src/lib/openapi/paths/helpers.ts`; it was the first entry ever deleted from
  `UNDOCUMENTED_BASELINE` rather than added to it.
- **There is NO sweep, deliberately.** The restriction is COMPUTED from
  `pastDueSince` at request time, so a `payment_succeeded` that clears the
  column unrestricts the tenant on the very next request. #1325 specified a
  scheduled job and then named the race it would have with the webhook; both
  dissolve this way. Do not "optimise" it into a cron.
- **Only `pastDueStatusPatch` may write `pastDueSince`.** Stripe fires
  `invoice.payment_failed` on EVERY smart retry, so a site stamping `now()`
  each time pushes the deadline out ~4× and the restriction never fires — a
  14-day grace that silently lasts for ever, with every "entering PAST_DUE
  sets the clock" test still green. All five `status` writes in
  `src/lib/stripe.ts` spread that helper so the two columns cannot be written
  apart.
- **A NULL `pastDueSince` on a PAST_DUE row means IN-GRACE, never expired.**
  That is every row that predates the column; reading it as expired would
  restrict every already-failing tenant on the first request after a deploy.
- **The restriction is the unpaid tenant's OWN view.** Their ACTIVE listings
  stay visible to every other farm and inbound threads keep arriving — pulling
  them would break live negotiations with PAYING buyers and would need a
  suppressed-not-withdrawn state to restore from. Nothing is restored on
  payment, which is what makes the narrow scope safe.
- **Gate at the usecase, except where the usecase has no tenant.** Trends is
  gated at its three ROUTES because `getPriceTrends` / `getMarketNews` take no
  `RequestContext` and their payload is Redis-cached across tenants. Uploads
  are gated at **every path that stores bytes**, which is five call sites and
  not one: `ingestUploadedFile` plus `uploadEvidenceFile`,
  `uploadLogEntryPhoto`, `stageLocationSpatialImport` and the evidence-imports
  route. This paragraph used to call `ingestUploadedFile` "the choke point
  every record-backed upload reaches"; measured 2026-10-23 it was reached by
  two of six, and the other four stored bytes past the gate (#2030).
  `tests/guards/past-due-capability-coverage.test.ts` is what keeps the claim
  true: §1-§4 derive an exchange/trends population from the filesystem, and
  §5 derives an upload population from **who calls
  `FileRepository.markStored`** — so a new upload surface fails until it gates
  or is recorded as exempt. Do not re-write this as a single choke point
  without making it one first.

**See `docs/billing.md`** for the full operator + developer runbook,
the reasoning behind plan limits, the failure-shape contract
(`forbidden('plan_limit_exceeded: …')` → 403), and the "what NOT to
do" list (no UI-only gating, no second mode-detection mechanism, no
duplicating the limits table).

## Testing Conventions

### Which tests to run before a push — `npm run verify:changed` (#2018)

**Do not hand-pick a subset.** Sixteen test roots, and several guards fire on
the *shape* of a change rather than on the code it touches, so the correct
subset is not inferable from reading a diff. Three different wrong subsets cost
three CI cycles in one day; a later change missed a fifth fake fixture that only
CI found.

```bash
npm run verify:changed              # derive the population from the diff, run it
npm run verify:changed -- --explain # print the population and WHY, run nothing
```

It derives on **two axes**, and the second is where hand-picking goes wrong:

- **path rules** — which roots care about files in this directory
- **content rules** — what this diff now *treats differently*. A new
  `codedBadRequest('X')` pulls in the Bulgarian-entry guard and the OpenAPI
  contract, neither of which lives near the throwing file. A stripper that
  starts refusing a format pulls in every suite holding a fixture of it.

**The mapping is data, not prose: `scripts/verify-changed.rules.json`.** Each
rule carries its `why`. It is deliberately not duplicated here — a second copy
would rot, and this paragraph would become the stale one.
`tests/guards/verify-changed-rules-resolve.test.ts` asserts every path a rule
names still exists, because a rule pointing at a renamed root contributes zero
tests and still reads as a pass.

Three things it does not do, stated so they are not assumed:

- It is **not CI**. It prints `this is the DERIVED population, not CI` on
  success for that reason.
- It does not run `npm run lint`, which is a **ratchet** over five counters, not
  eslint. A ceiling measured before your last edit is stale — one of the three
  failures above was exactly that. The script warns when your diff adds an
  `eslint-disable`.
- It does not run `npm run typecheck` (two `tsc` invocations, ~8 minutes). Gate
  that on its **exit code**, never on a grep: a bare `npx tsc` on this repo dies
  at exit 134 (OOM) and prints zero errors.
- It says nothing about whether a PR is **mergeable**. That is
  **`npm run pr:gate <PR>`** (`scripts/pr-gate-status.sh`), which reads branch
  protection LIVE, scores the PR against the required contexts BY NAME, and
  prints **`ABSENT`** as its own state — distinct from a failure and from
  pending, which is the distinction the whole problem turns on. It also refuses
  a STALE head, because a green rollup on a base that is behind main is the
  right answer to a question you did not mean to ask.

  **That freshness line means "this HEAD contains every commit on main" only
  since #2812.** Before that it compared `baseRefOid` with the base branch's
  tip, which asks a weaker question — "has the base moved since GitHub last
  recorded it for this PR" — and that check is real: measured 2026-11-07, it
  reported STALE on four open PRs at once.

  What it could not see is the case that matters. `baseRefOid` tracks the base
  branch's head rather than the commit your branch forked from, so once it has
  caught up to the tip the line reads FRESH whether or not your BRANCH contains
  the base. Measured on #2810: `baseRefOid` and main were both `589f1ea35`
  while the branch's merge-base was `155939fc7` — 27 commits behind, six of
  them files that PR also changed — and it printed `FRESH (main @ 589f1ea35)`.

  It now asks `compare/<headRefOid>...<base>` for `ahead_by`, which is strictly
  stronger in both directions: it catches a behind branch however `baseRefOid`
  happens to be sitting, and it does not report a false STALE after you have
  merged the base in. A non-numeric answer is UNKNOWN rather than zero.

  Worth knowing how I got this wrong, because the same shape will recur: I
  measured `baseRefOid == tip` on ONE PR and concluded the comparison was
  tautological. One observation of two values being equal does not establish
  that they are always equal — and the old check reporting STALE an hour later
  is what corrected it. Reach for it before
  hand-rolling a `gh pr view --json statusCheckRollup` filter: two agents
  rebuilt a worse version of it six times between them, every time with this
  rule written down somewhere neither of them was reading (#2777, #2778).

- **Unit tests**: Mock dependencies with `jest.mock()` declared **before** imports. Use `makeRequestContext(role?, overrides?)` from `tests/helpers/make-context.ts` to construct test contexts. Note `jest.clearAllMocks()` clears CALLS but not IMPLEMENTATIONS — a test that installs a throwing `mockImplementation` poisons every later test in the file unless the mock is `mockReset()` in `beforeEach`.
- **Integration tests**: Use `prismaTestClient()` and `resetDatabase()` from `tests/helpers/db.ts`. Hit a real DB — do not mock Prisma in integration tests.
- **Guard tests** (`tests/guards/`): Static analysis tests that enforce architectural rules (no `as any`, no unsafe patterns). These are regular Jest tests that scan source files with regex. They assert on source TEXT and contribute **no runtime coverage** — see "Green is not the same as executed" below before treating one as proof a feature works.
- **Rendered tests run as a PHONE by default.** `tests/rendered/setup.ts`
  stubs `matchMedia` to answer `matches: false` to every query, and
  `useMediaQuery` derives the device from two `min-width` probes — both
  false resolves to `isMobile: true`. That default is deliberate (this is
  a mobile-first product), but it decides which branch a test executes:
  `<DataTable mobileFallback="card">` renders `<MobileCardList>` on a
  phone, and `MobileCardList` **omits every column without
  `meta.mobileCard`**. So a test that means to assert the desktop
  `<table>` MUST call `setViewport('desktop')` from
  `tests/rendered/viewport.ts` before `render`, with
  `afterEach(restoreViewport)`. Tests that mean the phone branch should
  call `setViewport('mobile')` rather than inherit the default silently.
  Note `useMediaQuery` starts at `device = null`, so DataTable paints the
  table first and swaps to cards on the mount effect — render *counts*
  cannot tell you which branch a test saw, only the final DOM can. The
  mechanism is executed (not just asserted about) by
  `tests/rendered/viewport-helper.test.tsx`; the audit that found three
  suites green about a branch they never ran is
  `docs/implementation-notes/2026-07-30-rendered-suite-viewport-audit.md`.
- **E2E tests**: Playwright in serial mode (`workers: 1`). CI cuts
  wall-clock by CROSS-JOB sharding, not intra-run parallelism: the
  `e2e-shard` matrix in `ci.yml` runs `--shard=i/2` on two runners (each
  with its own isolated DB, each still serial), aggregated by the `E2E`
  gate job — `workers>1` was tried and reverted for flaking timing-
  sensitive specs. **Structural isolation, not shared state** (`chore/e2e-isolation`):
    - **Read-only specs** (list pages, filters, a11y, theme, tooltips,
      responsive, display checks — navigate + assert, never
      create/edit/delete) keep the SHARED seeded tenant via
      `loginAndGetTenant(page)` / `DEFAULT_USER`. They need the seed
      data and read-only access cannot cascade.
    - **Mutating specs** (anything that creates/edits/deletes) import
      `{ test, expect }` from `./fixtures` and declare the
      `isolatedTenant` / `authedPage` fixture. Each `test()` gets its
      own fresh, EMPTY tenant via `createIsolatedTenant` — writes can
      never touch the shared tenant or another test. An isolated
      tenant starts empty: the spec creates the resources it needs in
      its own body or a `beforeEach`.
    - **No cross-test `let` cascade.** A `let`/`var` assigned inside
      one `test()` and read by another is banned — a failed setup
      step would cascade. Make each test self-contained, or collapse
      a true sequence into ONE `test()` with `test.step(...)`
      sub-steps. Assigning a top-level `let` in a `beforeEach` /
      `beforeAll` is fine. Enforced by
      `tests/guards/e2e-isolation.test.ts`.
    - **A flake that is already known is quiet; a NEW one is not.** `retries: 2`,
      so a spec that fails an attempt and passes on retry leaves the shard
      green — and in the log it is byte-identical to one that has done so every
      run for a month. That is #1076: its spec needed a retry on essentially
      every run, stayed a `::notice` every time, and surfaced only when the
      retries ran out and it blocked an unrelated dependency bump (#1036).
      `ci.yml`'s "Name the failing specs" step now classifies each flake
      against **`tests/e2e/known-flakes.json`** — ledgered ones stay a notice,
      unledgered ones become a warning with their own step-summary section.
      **When your spec starts flaking, either fix it or add it to that ledger
      with an issue and a written reason** — an unledgered flake is the only
      kind that shouts, which is what keeps the shouting worth reading.
      The split is KNOWN vs NEW and deliberately NOT flake vs failure:
      annotating every green-run flake as an error was tried, measured on run
      35427726541, and reverted, because a step that cries wolf on clean runs
      is one people learn to ignore — the same ending as the silence it was
      written to fix. Matching is on spec file + title SUBSTRING, never a line
      number (a comment added above a test moved one from `:24` to `:51`
      inside a single PR). `tests/guards/known-flake-ledger.test.ts` holds the
      ledger's hygiene, and its load-bearing assertion is that every ledgered
      title still occurs in its spec: a renamed-but-shortened title would
      otherwise start matching a DIFFERENT test and silently excuse a flake
      nobody ledgered. It deliberately does NOT assert a flake has stopped —
      absence is not observable from one run — so pruning a fixed entry is a
      human review.
    - Use existing HTML `id` attributes — do NOT add `data-testid`
      attributes.
    - Scope `#id` / role locators to `getByRole('main')` where a
      Next streaming duplicate of the page could match — never a
      bare page-level locator (the lesson came from the since-removed
      risk-matrix E2E spec).
  See `docs/implementation-notes/2026-05-21-e2e-isolation.md` and
  `tests/e2e/fixtures.ts`.
- **The map surface is network-hermetic under E2E, held by TWO EXECUTING
  assertions — not a guard, and not the DNS blackhole.** Every run that
  mounted a map used to fetch `demotiles.maplibre.org`; it had already failed
  on GitHub runners and been harmless only by luck of which specs assert what
  (#764). MapLibre reaches it from three routes — `/locations/{id}` (whose
  detail page DEFAULTS to the Map tab, so merely opening a location mounts
  it), `/field/{taskId}` and `/farm-tasks/{taskId}` — so ~16 specs were
  exposed, most with no map intent at all. That breadth is why the fix is an
  app-level seam rather than a per-spec stub.
    - **Client:** `NEXT_PUBLIC_MAP_BASEMAP_FIXTURE=1` makes
      `resolveBasemapStyle` (`src/lib/geo/basemap-style.ts`) return an inline,
      sources-free style **object** — zero requests. `NEXT_PUBLIC_*` is
      inlined at **BUILD** time, so it belongs on the build step:
      `ci.yml`'s `Build Next.js app` and `scripts/e2e-local.mjs`. Setting it
      on `playwright test` is inert.
    - **Server:** `E2E_BASEMAP_FIXTURE_TILES=1` makes the per-location basemap
      proxy serve a checked-in 38-byte vector tile and never call `fetch`.
      Separate from the client flag because that fetch runs in the **Node**
      process, which Playwright route interception cannot see. A plain runtime
      var, so ONE site — `playwright.config.ts`'s `webServer.command` —
      covers CI, `e2e-local` and a bare `npx playwright test`.
    - **`NEXT_PUBLIC_MAPTILER_KEY` must never be set in CI.** The fixture
      branch is checked FIRST precisely so a runner that carries one stays
      hermetic anyway.
    - **The enforcement is `tests/e2e/map-basemap-hermetic.spec.ts`** (a live
      `page.on('request')` observer against a written allowlist, plus an
      absence-of-`AJAXError` assertion) **and the `X-Basemap-Source: fixture`
      header** asserted in `offline-basemap.spec.ts` — the only observable
      that separates "server half wired" from "server half unwired but the CDN
      was up", because a 200 looks identical either way. The 204 paths carry
      the same header for the same reason: an unreachable upstream and a
      genuinely empty tile are BOTH 204 and mean opposite things, and until
      #780 the download button counted both as a cached tile — so an outage
      produced a full sweep of 204s and a confident "Offline map ready" over
      an empty pack. The `/etc/hosts` blackhole in `ci.yml`
      is belt-and-braces only: **blocking the CDN does not turn the suite
      red** — `maplibregl-canvas` is created synchronously in the Map
      constructor before any style fetch, the map specs' controls are React
      siblings of `<Map>`, and nothing asserts on console output. Both
      runner-up designs proposed that blackhole AS the ratchet; it was
      measured inert.
    - **The suite is now fully hermetic and `ALLOWED_EXTERNAL` is EMPTY** —
      basemap (#764), ISRIC soil (#782) and the web fonts (#779) are all
      same-origin. An empty allowlist is NOT the proof: `expect(external)
      .toEqual([])` is satisfied by a page that never loaded. What makes it
      mean something is that the spec RENDERS the map and toggles Soil view,
      so the requests whose absence it asserts are requests the page would
      have made. **Never delete an entry without a phase that exercises it.**
    - **Which basemap production resolves is WATCHED, not gated** (#781).
  `/api/readyz` reports `capabilities.basemap` by scanning the shipped bundle's
  inlined env (#790), and `.github/workflows/basemap-provenance.yml` probes it
  daily; a red run becomes an issue via `ci-failure-issue.yml`. A publish-time
  gate was designed and REJECTED on proportionality — the failure is "map
  served by the wrong provider", not data loss, while gating would restructure
  the publish pipeline, and that design's own review found a flaw
  (`--push --load` redefines `steps.build.outputs.digest` from the index to
  the platform manifest) that would have stopped GHCR publishing on the first
  merge. **`blind` is treated as RED, not as a pass** — a scanner that cannot
  classify the build does not know which basemap ships, and reporting unknown
  as fine is the defect its positive controls exist to prevent.
- **Web fonts are SELF-HOSTED** (#779) — vendored byte-identical from
      Google under `public/fonts/`, declared by the generated
      `src/styles/fonts.css`, pinned by `src/styles/fonts.lock.json`. Re-vendor
      with `npm run fonts:vendor -- --write-lock`; the default mode VERIFIES
      and exits 1 on drift, because regenerating both the files and their
      hashes in one step would make a changed font program a green diff.
      A lock change is a FONT PROGRAM change: keep the whole weight set, since
      trimming Onest's unused weights swaps a variable font for a static
      instance (measured) and moves metrics.
      **One file per (family, subset), never one per weight (#2199).** Every
      vendored woff2 is a variable font carrying the whole `wght` axis, and
      Google's css2 answers all 72 faces with 17 distinct URLs — so a file per
      weight is the same bytes under several names: 1,950,912 B on disk for
      431,792 B of program, and, because a different filename is a different
      URL, a 3-weight page fetched one 15,860 B file three times. `fonts.css`
      still declares all 72 faces at their discrete `font-weight` values, which
      is what keeps browser weight matching and variable-axis clamping
      unchanged — `font-[560]` still rounds to 600. Collapsing them into ranged
      faces WOULD change rendering and is tracked separately on #2203.
      This is not only CI hygiene. `public/sw.js` passes cross-origin requests
      through untouched, so the Google-hosted files were never cacheable — an
      operator with no signal fell back to system-ui for every string.
      It also retired an ordering hazard rather than working around it: a
      remote `@import` cannot be inlined, so it had to be the FIRST statement
      in `globals.css`, and on 2026-05-21 it drifted below
      `@import "tailwindcss"` and 500'd every page. A relative import is
      inlined; there is no ordering left to get wrong.
- `SKIP_ENV_VALIDATION=1` is set in `jest.setup.js` to prevent env loader crash in unit tests.
- Coverage thresholds live in `jest.thresholds.json`, NOT in `jest.config.js`:
  jest 29.7's per-project (and multi-project top-level) `coverageThreshold` is
  silently unenforced — the run exits 0 at 9% against a 99% floor. Global floors
  are branches 63 / functions 65 / lines 70 / statements 70, set at measured−2
  and capped at 70 as a brittleness ceiling (the #233 policy).
  **Re-floor from the ENFORCED number, never the summary.** Because this file
  carries path-specific keys (`usecases/`, `policies/`, `events/`, `lib/`),
  jest SUBTRACTS those paths from the `global` group — so the `Coverage
  summary` table (branches 69.78) and what `global` is actually checked
  against (65.46) differ by ~4 points. Take the value from the
  `does not meet "global" threshold` line; re-flooring from the summary broke
  main on 2026-08-20.
  **The gate runs on PULL REQUESTS as well as main pushes**, because coverage is
  collected by the `test` job (see below). `npm run test:coverage` prints the
  same numbers locally but does not fail.

- **Coverage is collected by the `test` job, 6 shards, and the floors are
  scored once on the merged map.** As its own `--runInBand` job it outgrew its
  ceiling three times (25 → 35 → 60) and past ~24,600 tests began CANCELLING at
  60 on consecutive main pushes — a cancelled job loses its log buffer, so the
  gate reported neither a number nor a diagnosis. Sharding fixed that; folding
  it into `test` fixed something else.

  **Why folded:** while coverage had its own `if: github.event_name == 'push'`
  job it could only ever detect a regression AFTER the merge, and adding it to
  branch protection in that shape would have been THEATRE — a job skipped by
  `if:` reports as SKIPPED, and a skipped required check counts as PASSING. The
  `test` job already ran the whole suite on every PR without coverage, so the
  two events were paying for two full runs. Now `test` runs `--shard=i/6
  --coverage` (instrumentation costs ~1.5x, a 6-way split is ~1.5x finer — they
  cancel, so shards stay 5-9 min and PR wall clock stays under E2E's ~16 min),
  and `coverage-gate` merges the six reports with `scripts/merge-coverage.mjs`
  before scoring them with `scripts/check-coverage-thresholds.mjs`.

  **The fold CHANGED THE POPULATION, deliberately.** `test` sets
  `REDIS_URL_TEST`, `BULLMQ_SMOKE_REQUIRE_REDIS=1` and
  `RLS_GUARDRAIL_REQUIRE_DB=1` and declares a redis service; the old coverage
  job had postgres only. So `tests/integration/bullmq-real-api.test.ts` — which
  gates on `REDIS_URL_TEST` and had NEVER been in the denominator — now
  executes. `.github/workflows/coverage-reference.yml` must match `test`'s
  `env:` and `services:` exactly or the parity comparison is measuring two
  different populations; that is held by
  `tests/guards/coverage-parity-env-match.test.ts`, which derives both sides
  from the live YAML.
    - `check-coverage-thresholds.mjs` is a line-for-line port of jest 30's
      `_checkThreshold`, because `--coverageThreshold` only applies to a live
      jest run and the merged map is not one. It prints all five group rows
      unconditionally — jest prints them only on failure, which is what made
      the enforced number guessable and the 2026-08-20 re-floor possible.
    - `merge-coverage.mjs --expect N` is load-bearing. istanbul's merge UNIONS
      the file set, so a missing shard does not depress coverage — it removes
      files from the DENOMINATOR and the percentages **RISE**. Measured:
      dropping 3 of 315 files from `./src/lib/` moved it statements
      84.96 → 85.06. Never remove `--expect`, and never let a shard failure be
      non-fatal.
    - `scripts/lib/coverage-groups.mjs` holds jest's group-assignment algorithm
      ONCE, shared by the checker and the differ. Do not fork it.
  All four are executed — not merely guarded — by
  `tests/unit/coverage-tooling/coverage-scripts.test.ts`.

- **Every jest project must compile with the SAME TypeScript target.**
  `jest.config.js` declares `node` and `jsdom`, each handing ts-jest a tsconfig.
  Until 2026-08-23 those disagreed (ES2017 vs ES2020). `?.` and `??` are ES2020,
  so under ES2017 ts-jest DOWNLEVELS them — and istanbul instruments the emitted
  JS, not the source. The same file therefore got a different coverage shape
  depending on which project loaded it, and when both ran in ONE process jest
  merged the two instrumentations into an inflated map (**50 statements for a
  26-statement file**). Coverage totals became dependent on load order. Held by
  `tests/guards/jest-project-instrumentation-parity.test.ts`, which derives each
  project's tsconfig from `jest.config.js`. See
  `docs/implementation-notes/2026-08-23-jest-project-instrumentation-divergence.md`.

- **`.github/workflows/coverage-reference.yml` proves the sharded merge is
  faithful, and it HAS.** Dispatch-only (a ~60-90 min single-process run is
  exactly the cost sharding removed): it runs the suite unsharded on a named
  commit, downloads that commit's sharded merge, and diffs file set, per-file
  covered/total, and the five group rows via `scripts/diff-coverage.mjs`.
  Proven 2026-08-24 on `fe56063d` (run 32769512898): identical file set
  (1382/1382), **all 1382 files identical**, all five groups identical to the
  decimal — which is why the gate ENFORCES rather than running `--report-only`.
  That re-run was prompted by a POPULATION change, not a mechanism change:
  coverage moved into the `test` job, which has redis, so
  `bullmq-real-api.test.ts` entered the denominator for the first time. No
  guard demanded it — the mechanism pins all stayed green — and that is the
  point: the previous constant was still DEFENSIBLE, and a constant asserting
  a proof should mean the proof, not an argument for why the proof probably
  still holds.
  Re-run it when the merge MECHANISM changes — a jest or istanbul major, an edit
  to `merge-coverage.mjs`, a change to the shard count. Those three inputs are
  pinned beside the run id in `PARITY_PROOF` in
  `tests/guards/coverage-parity-proof-current.test.ts`, which fails CI when one
  of them moves. **If it fails, find the divergence; do not move the floors.**

  Getting there took four fixes, and three of them were invisible rather than
  wrong: a `| tee` with no `pipefail` reported a failed comparison as a green
  job; `actions/checkout` silently rejects a SHORT sha; the two jest projects
  instrumented the same file differently; and three `setTimeout` callbacks were
  covered only when a run happened to be slow enough
  (`audit-stream.ts` 5s periodic flush, `filter-context.tsx` bare-pathname arm,
  `CostEntryFormModal.tsx` deferred autofocus — each now pinned by a real test,
  because a tolerance would have hidden untested behaviour rather than fixed
  it).

### Green is not the same as executed

Several mechanisms in this repo let a check pass without verifying
anything. All read as green forever, so all are named here.

**A denominator goes in the step summary, and it needs a `[tag]` (#1879).**
Many guards here print their population, for the reason
`a-gate-narrow-enough-to-always-pass` gives: a floor separates zero from
nonzero, and the reading is what shows a population quietly shrinking while
still above its floor. Those prints went nowhere for as long as the
convention existed — **jest's default reporter drops `console.log` entirely
once a run has more than one suite** (measured: 1 suite prints, 2 print
nothing, `--verbose` restores it), and CI shards the whole tree with no
`--verbose`.

`tests/reporters/denominator-summary.cjs` collects them now. It takes any
console line whose first non-space characters are a kebab `[tag]` and appends
it to `$GITHUB_STEP_SUMMARY`, labelled with the shard. So: **start the line
with a `[tag]`, and tag EVERY line of a multi-line reading** — collection is
per line, so an untagged continuation is silently dropped and the reading
arrives truncated. 32 tags / 46 readings across the 750 guard + guardrail
suites today.

It is a READING, never a gate: the floor is still what fails the build. The
reporter is wrapped so it cannot fail a run, and `formatSummary` returns an
empty string rather than an empty heading, because a "Guard denominators"
section with no rows reads as "the guards found nothing" when it means
"nothing was collected".

**Guards assert on source text, not behaviour.** Every file under
`tests/guards/` — and most of `tests/guardrails/` — `readFileSync`s a
source file and matches a regex. They execute the *test*, never the
*subject*, so they contribute **zero runtime coverage**: a heavily-guarded
file can sit at 0%. Two measured examples. `FilterRangePanel` was named by
eight guards while every decision point inside it was unexercised, until a
rendered test took it 0% → 88.76% branches
(`docs/implementation-notes/2026-07-28-coverage-wave-14.md`).
`tests/guardrails/jwt-membership-bound.test.ts` greps `src/auth.ts` for
`.slice(0, MAX_JWT_MEMBERSHIPS)` — it proves the JWT membership cap exists
in source and never once runs it (wave 15). The third and worst was the
COVERAGE GATE ITSELF: `merge-coverage.mjs`, `diff-coverage.mjs`,
`check-coverage-thresholds.mjs` and `coverage-groups.mjs` were 675 lines
deciding whether the gate passes, and every test naming them was a guard.
Neutering BOTH seams at once — the differ hardcoded to report parity, and
`--expect` ignored so a missing shard passes silently — left **28 of 28 tests
green** (2026-08-22). Both failures point TOWARD GREEN, which is why it
mattered: a gate green over less code is worse than a dark one, because
darkness at least prompts someone to look. A guard is the right tool for
"this pattern is present / this banned token is gone". When you need the
guarantee that the code *behaves*, write an executing test under
`tests/unit/`, `tests/rendered/`, or `tests/integration/`. The four-tier
model is `docs/frontend-assurance-model.md`; the curated structural-ratchet
↔ rendered-test pairing is
`tests/guards/behavioural-coverage-registry.test.ts`.

**A skipped suite is indistinguishable from a passing one.** The
`const describeFn = DB_AVAILABLE ? describe : describe.skip` gate used
across `tests/integration/**` means a run gets *greener* by running less —
observed live on `tests/guardrails/rls-coverage.test.ts`, which failed six
assertions against a stale DB and then went silent when that DB became
unreachable. If you add such a gate, keep the skip derived from a flag (a
hard `describe.skip(` never re-arms) and make the non-execution visible:
`rls-coverage.test.ts` carries an always-running execution-status test that
prints a banner naming what did not run, plus the
`RLS_GUARDRAIL_REQUIRE_DB=1` escalation for environments that guarantee a
database. The structural half of that contract lives in
`tests/guards/rls-coverage-skip-visibility.test.ts`, modelled on
`tests/guards/tooltip-kill-switch-consistency.test.ts`.

**And `DB_AVAILABLE` — the flag that whole gate reads — could not tell "no
database" from "could not look".** `tests/integration/db-helper.ts` probes
Postgres once at module load with `spawnSync`, and ended
`return result.status === 0`. **`spawnSync` sets `status: null` on a
TIMEOUT**, so a probe that was merely too SLOW returned `false`, and `false`
means absent: every integration suite became `describe.skip`. The failure is
load-correlated, which is the worst possible shape — integration coverage
thins exactly when the machine is busy, and a busy machine is what CI is.
Measured 2026-09-29: under a mutation sweep holding the box at load ~12 the
30s probe timed out and a fresh integration suite reported `1 skipped`, while
the database answered in 1.1s when asked directly.

The probe has THREE outcomes now (`classifyProbe` in
`tests/integration/db-probe.ts`): `'ok'`, `'refused'` — the probe FINISHED
and said no — and `'unknown'` for a timeout, a signal, or a spawn failure.
**Only exit 1 is an answer about the database**, because that is the probe
script's own `.catch`; every other non-zero exit is the probe itself
breaking, and reading that as absence is how a broken probe silently
disables a tier. `'unknown'` retries once at 90s, then prints a banner
saying which of the two it is, and `INTEGRATION_REQUIRE_DB=1` turns either
into a hard failure — set on the `test` job (and its
`coverage-reference.yml` twin, which the parity guard requires to match)
because that job runs `prisma migrate deploy` against a declared service.
The classifier lives in its OWN module so a test can import it without
paying the module-load probe: a test that had to spawn would be flaky under
exactly the load it exists to catch, and green otherwise.

**A mocked dependency cannot report that the dependency changed.** `bullmq`
5 → 6 (a MAJOR) went 19/19 green while nothing in the repo executed one line of
BullMQ: `tests/integration/bullmq-queue.test.ts` and `bullmq-scheduler.test.ts`
both open with `jest.mock('bullmq', …)`, `redis-connection.test.ts` maps
`ioredis` to `ioredis-mock`, and the only files that actually construct a
`Worker` or register a scheduler — `scripts/worker.ts` and `scripts/scheduler.ts`
— sit **outside `tsconfig.json`**, so not even `tsc` reads them. A rewritten
constructor or a renamed scheduler verb would have passed CI and surfaced as a
worker that will not start behind a healthy web tier. The closure is
`tests/integration/bullmq-real-api.test.ts` — real Redis, no mocks, asserting
`jest.isMockFunction(Queue) === false` so the file cannot be quietly neutered —
plus a `redis:7-alpine` service on the `test` job with
`BULLMQ_SMOKE_REQUIRE_REDIS=1`, which turns a skip into a failure where Redis is
guaranteed. **When you add a BullMQ verb to `queue.ts` / `worker.ts` /
`scheduler.ts`, add it there too.** The general rule: when a test mocks the
thing whose behaviour you actually depend on, it verifies your wiring and
nothing about the dependency — so a dependency bump needs a path that runs the
real thing. See
`docs/implementation-notes/2026-08-17-bullmq-real-api-smoke.md`.

**A fail-safe write path reports nothing, so a dead subsystem reads exactly
like a working one.** The audit extension logs `audit.write_failed` and
SWALLOWS, because the business write has already COMMITTED and failing it
afterwards would be worse (#1269). That decision is right and it stays — and
it means a green E2E run with 275 swallowed audit failures and a green E2E run
with 275 successes are the same observation. On main `e1acca2c5` it was the
first: 275 attempted audit writes on shard 1 and 85 on shard 2, **zero**
successes, 28 models, every run green, for an unknown period. #1288 fixed the
cause (the bundled Next runtime could not resolve the chain writer), and note
which tests did NOT catch it — `audit-write-failure-is-loud.test.ts` and
`before-commit-audit-queue.test.ts` both execute the writer and assert rows
appear, and both passed throughout, because jest resolves the module fine. The
defect lived only in the bundled runtime. So the closure is a STEP inside the
`e2e-shard` job (#1289), never a new job — a skipped required check counts as
PASSING, so a new job is both a protection change and a thing that can pass by
not running. `scripts/check-e2e-audit-writes.mjs` reads that step's own tee'd
log and requires BOTH `audit.write_failed` at 0 and the positive control
`pii.middleware_registered` above 0: the count alone is satisfied perfectly by
an unreadable, empty or moved log, so the control is the half that stops a
broken input from reading as a clean run. Measured on the four real shard logs
— 275/85 failures before, 0/0 after, control at 2 in every one.
**When you add a fail-safe path — a catch that logs and continues so a
committed write survives — add the check that counts its log line in the same
diff.** `tests/guards/e2e-audit-writes-not-silently-zero.test.ts` holds the
wiring and EXECUTES the checker, including that it fails on an empty log.

**A required aggregate cannot tell "nothing to run" from "the detector
broke" — unless it reads the prerequisite's result.** Three of the ten
required contexts are summary jobs that register AFTER the work: `Test`
(`test-summary`), `E2E` (`e2e`) and `Docker Build & Scan`
(`docker-summary`). The heavy job skips on a content-only diff and the
summary passes on `skipped`, which is correct — a docs-only PR genuinely
needs no E2E run, and making every skip fail reddens every docs PR.
#1301 is the other half: a GitHub API 503 inside `dorny/paths-filter`
failed `Detect changes`, both `e2e-shard` jobs were skipped because they
are gated on its outputs, and `E2E` passed on `skipped` with no E2E test
executed and the #1289 gate above skipped along with it. **Both causes
arrive at the aggregate as `skipped`; only `needs.<job>.result` separates
them.** So `e2e` and `docker-summary` now list `changes` and `build` in
`needs:` purely to read their results, and fail when either is `failure`
or `cancelled` — *not* on `!= success`, which would redden the legitimate
schedule / merge-queue skip chains. `test-summary` needed no change and
the reason is worth knowing: `test` has no `needs:` and no path filter, so
nothing upstream can skip it, and that step already fails on any result
but `success`. The contract is executed, not asserted about:
`tests/guards/ci-aggregate-upstream-failure.test.ts` lifts each
aggregate's `run:` block out of `ci.yml`, substitutes scenario values into
its `${{ needs.X.result }}` expressions, and runs it under `bash -e` for
the exit code — plus it fails if any job in an aggregate's `needs:` has no
result read, since `needs.X.result` for an undeclared `X` is the empty
string and the check is then inert. Adding a prerequisite to one of these
jobs means handling its result in the same diff.

**Under jsdom the app is a PHONE, so a whole branch may be unreachable.**
`tests/rendered/setup.ts` stubs `matchMedia` to answer `matches: false` to
*every* query. `useMediaQuery` derives the device from two `min-width`
probes, and both false resolves to `isMobile: true`. Two consequences that
have each cost real time:

- `<DataTable mobileFallback="card">` renders **cards**, and
  `MobileCardList` omits every column without `meta.mobileCard`. The
  desktop `<table>` branch never mounts, so a suite can be green about a
  branch it has never executed. The 2026-07-30 audit found **three** such
  suites — `ag-pages-a11y` (the WCAG axe sweep: four of its six surfaces
  are card-fallback, so the table markup its docblock names had never been
  through axe), `org-drilldown-load-more`, and `grain-contracts-error-state`
  — plus one outright broken (`access-reviews-list`, asserting rows against
  a hidden sidecar of empty `<span>`s; that suite went with its surface in
  #3484, and the audit's finding is what it was). Searching for table SELECTORS finds
  almost none of this: the damage is in suites whose stated purpose is the
  table, not in their locators. Only a dynamic probe settles which branch
  ran, and note `useMediaQuery` starts at `device = null`, so DataTable
  paints the table first and swaps to cards on the mount effect — render
  counts are ambiguous, only the final DOM is authoritative.
- Any component branching on a coarse-pointer or hover media query has
  that branch dead under jsdom. This is how a tooltip touch regression
  shipped: tap-to-toggle was added, `tooltip.test.tsx` passed, and the
  coarse-pointer path it added had never executed
  (`docs/implementation-notes/2026-07-29-tooltip-touch-uniformity.md`).

The phone default is deliberate — a phone is the operator's real device on
this product — so do not flip it globally. When a test genuinely means to
assert the desktop branch, override the stub for that test and restore it
in `afterEach`; the shared `setViewport` / `restoreViewport` helpers live in
`tests/rendered/viewport.ts` (extracted there by #464 from a local helper that
used to sit in `tests/rendered/inventory-client.test.tsx`, which remains a
reference call site — it pins the desktop `<tr>` branch and the phone card
branch in adjacent tests). If you assert on a media-query
branch, say in the test which viewport it is asserting, or the next reader
cannot tell whether the pass was earned.

### Index & query-shape guardrails

Two structural guardrails enforce database-performance hygiene. Both
read the LIVE Prisma schema / `src/app-layer` source — no DB, no
migration-file coupling. The structured schema parser they stand on
is `tests/helpers/prisma-schema-models.ts` (`parseSchemaModels()`).

- `tests/guardrails/schema-index-coverage.test.ts` — four index
  layers. **A** (auto): every model with a `tenantId` field must have
  a `tenantId`-leading `@@index`/`@@unique`/`@@id`. **B** (auto):
  every foreign-key scalar field must be indexed — leading an index,
  or (on a tenant model) the 2nd column of a `[tenantId, fk]`
  composite. **C**
  (curated): `LIST_QUERY_INDEXES` — composite indexes backing
  specific list filter+sort shapes. **C-completeness** (auto): every
  tenant-scoped model that is `findMany`'d in `src/app-layer` must be
  in `LIST_QUERY_INDEXES` or `LIST_MODELS_TENANT_INDEX_SUFFICIENT`.

- `tests/guardrails/query-shape-guardrails.test.ts` — two query
  layers. **D1**: no Prisma READ call inside a loop (N+1).
  **D2**: a one-way-down budget on unbounded (`take:`-less)
  repository `findMany` calls.

**When you add a model:** Layers A/B/C-completeness fire
automatically. If the model has a `tenantId`, add a
`@@index([tenantId])` (or a tenantId-leading composite). Index every
FK column (a `[tenantId, fk]` composite counts) or expect Layer B to
flag it. The first `findMany` on the
model forces a Layer C-completeness triage — add it to
`LIST_QUERY_INDEXES` (with a real composite index) or to
`LIST_MODELS_TENANT_INDEX_SUFFICIENT` (with a written reason).

**When you add a `findMany`:** keep it bounded with `take:`. An
unbounded repository `findMany` must either add `take:` or carry
`// guardrail-allow: unbounded` with a reason. A read inside a loop
trips D1 — hoist it to one `findMany({ where: { id: { in: [...] } } })`
plus an in-memory map, or (for an intentional bounded-loop
idempotency check) add `// guardrail-allow: n+1` or a
`KNOWN_N_PLUS_ONE` entry with a reason.

**A `take:` whose cut nobody reports is a wrong answer.** «Bounded» is half
the rule. The lot trace read 500 links a level and stopped, and a cut trace
looked exactly like a whole one. So a read that can hit its cap does four
things: it asks for **one row past the cap**, so a cut is seen rather than
guessed; it states **a deterministic order** that ends in a unique column, and
one that says which rows a cut drops; it **names the reason** to whoever reads
the result (the caller's return value, then the screen), and never calls a cut
result complete or concludes «none» from it; and the order is **checked in the
SQL Prisma sends**, not in the source. Prisma 7 adds `ORDER BY id` to a `take`
that declares no order, and with `distinct` it may send no `LIMIT` at all.
`src/lib/inventory/trace-walk.ts` is the worked example. No guard holds this:
D2 counts a missing `take:`, not a silent one.

All exempt/baseline maps carry a written reason per entry and a
"no stale entries" test — when a real index lands or an N+1 is
fixed, delete the entry in the same diff.

### Codebase-hygiene ratchets

Four codebase-hygiene invariants are held by structural guardrails
— **see `docs/codebase-hygiene.md`** for the contributor guide:

- **The `Lint` gate counts SUPPRESSIONS, not just warnings.**
  `npm run lint` runs `scripts/lint-ceiling.ts`, because ESLint excludes
  inline-disabled findings from BOTH `errorCount` and `warningCount` —
  they move to `suppressedMessages`, which a `--max-warnings` ceiling
  never reads. Measured at `0a109317b`: 121 warnings against **1,580
  suppressions**, so 93% of findings sat outside anything a warning
  ceiling could see, and 13 of them mute rules the config sets to
  severity 2. The invariant is that **converting a warning into a
  suppression changes no total** — muting relaxes the warning ceiling by
  one and breaches the suppression ceiling by one, so silencing costs
  what leaving it costs. The gate also floors the LINTED-FILE COUNT: a
  config that stops resolving reports zero findings and satisfies every
  ceiling, which is the empty-selection defect one level up. Ceilings may
  be lowered freely and drift sentinels force them down; raising one is a
  visible line in the diff. Proof is `tests/guards/lint-ceiling-has-teeth.test.ts`
  (13 mutations of a passing baseline plus a control).

- **`as any` stays on a downward ratchet.** The `src/` count is 4
  (documented staged debt). `tests/guardrails/no-explicit-any-ratchet.test.ts`
  caps it via `CURRENT_BASELINE` with a drift sentinel (slack cannot
  accumulate); `tests/guards/no-explicit-any-ratchet.test.ts` caps
  `: any` / `<any>` / `as any` / `@ts-ignore`. Removing casts ⇒
  lower the baseline/caps in the same PR. `@typescript-eslint/no-explicit-any`
  is intentionally `warn` (a large `: any` debt makes `error`
  infeasible) — the ratchet is the enforcement.
- **Logging discipline applies to adapted code too.** No `console.*`
  in server code (`tests/guardrails/logging-import-hygiene.test.ts`).
  The vendored `src/lib/dub-utils/` tree that motivated the rule is
  GONE (deleted by #829), but the guard still pins `lib/dub-utils/`
  OUT of the allowlist and `codebase-hygiene-integrity.test.ts`
  requires that anchor to survive — so the exemption cannot be quietly
  re-added under a future vendored tree. The live carve-outs are three
  named files (`lib/observability/edge-logger.ts`, `lib/api-client.ts`,
  `instrumentation.ts`), four `components/ui/` prefixes, and a blanket
  skip for any file whose first line is `'use client'`.
  **Every exemption map in that file is SHRINK-ONLY and pinned to disk**
  — the two console lists and the `require()` allowlist each have a
  no-stale-entries test asserting the key still names something under
  `src/` (#1285). Four `require('@/env')` entries had outlived the
  vendor-questionnaire usecases the GRC teardown (#547) deleted, which
  kept those four PATHS pre-approved for whatever was created there
  next; nothing detected it, because this was the one baseline in the
  repo with no existence test. Delete an entry in the same diff as its
  file.
- **Route handlers type `params` as `Promise<…>`.** Next 15+
  contract; `tests/guards/async-params-route-typing.test.ts` blocks
  a regression. The old transparent-await shim is retired.
- **Web-platform identifiers are off-limits to renames.**
  `tests/guards/web-platform-identifiers.test.ts` pins the canonical
  spelling of names this codebase does not own — `Cache-Control`,
  `Access-Control-Allow-*`, `aria-controls`, `AbortController`, the
  `control` keyboard-modifier alias — and bans the mangled forms.
  Every one of these is a *string literal*, so TypeScript cannot help:
  the Control→Practice rename silently turned 39 `Cache-Control`
  headers into `Cache-Practice` (dropping `no-store` on evidence and
  avatar downloads) and 5 `aria-controls` into `aria-practices`, and
  the whole suite stayed green. Before any project-wide identifier
  sweep, add the at-risk standard names here.

`tests/guards/codebase-hygiene-integrity.test.ts` is the meta-ratchet
over the first three bullets' four guardrail files. The web-platform
guard stands alone — it carries its own mutation proof instead.

### The API route surface is a contract with native clients

**A path cannot leave this API silently.** `src/generated/route-inventory.json`
is an APPEND-ONLY ledger of every path template served — 450 entries as of
2026-11-01, each
`live` or `retired` with a written reason — regenerated by
`npm run routes:inventory` and held by
`tests/guards/route-inventory-ledger.test.ts`.

It exists because #1087 renamed five satellite-tile routes and the native iOS
client went on calling the old shape: every request 404'd, no vegetation
overlay mounted, and nobody knew until the owner opened the map on a phone four
days later. The rename was CORRECT — it moved a location id out of a query
string, which Apple's networking layer writes to the device log below anything
an app can suppress — and it deliberately shipped without a shim, reasoning
that "the app is pre-release so a coordinated change costs a version bump
rather than users". The coordinated change never happened, and **both suites
stayed green throughout**, because a route rename is invisible to a repo that
only checks its own callers.

- **The generator never retires anything.** It adds new paths and resurrects
  returning ones; a path that LEAVES the filesystem stays `live` and the guard
  fails until a human writes `status: "retired"` with a reason. A generator
  that rewrote the list wholesale would make a removal cost exactly what an
  addition costs — the `fonts:vendor` lesson, where writing files and hashes in
  one step makes a changed font program a green diff.
- **`documented: false` means the route EXISTS and no schema describes it.**
  A client checking against the spec ALONE would report `/api/auth/token`,
  `/api/account/profile` and much of the admin surface as nonexistent, so the
  inventory carries the distinction rather than hiding it.
  **The undocumented set is NOT simply the baseline.** This line read "214 of
  the 430 LIVE paths are in `openapi.json`; the other 216 sit on
  `tests/guards/openapi-undocumented-baseline.json`" — a partition that stopped
  holding on 2026-12-04 (#3080), and whose figures were four chunks stale
  besides. An undocumented live path is in exactly one of THREE states:
    · on `openapi-undocumented-baseline.json` — undescribed, and the ceiling
      there only ever ratchets down;
    · in `NON_SURFACE_ROUTE_FILES` — not our surface at all (NextAuth's
      catch-all), so it is absent from the inventory too;
    · in `NOT_AN_API_OPERATION` — ours, serving no API resource, and still IN
      the inventory because it still exists. `/api/docs` and
      `/api/docs/assets/{asset}` are the two (owner ruling 2026-12-04): they
      render a Swagger UI page and stream its static files, so no schema can
      describe them.
  The third set is deliberately NOT the shared one: the inventory is
  append-only, so excluding a live route there reports it as `vanished` and the
  only way to satisfy that guard would be a `retired` status that is false.
  **Do not re-derive any count from this paragraph** — it is a timestamp, and
  it has been wrong once already. `npm run routes:inventory` prints the live
  figures, and note its undocumented count legitimately EXCEEDS the baseline's
  length by the size of `NOT_AN_API_OPERATION`.
  **THE BASELINE IS NOW CLOSED (#3080).** Its whole addressable tail is
  described, so the first set above holds EXACTLY the twelve dormant SSO/SCIM
  paths the owner ruled stay undescribed while their flags are off — and
  `openapi-paths-complete` asserts set equality against a `DORMANT_SURFACES`
  enumeration in both directions. So a NEW undocumented route can no longer be
  parked on the baseline: it is documented, exempted with its reason, or a
  dormant surface added to that enumeration with its flag named. If you are
  adding a route and looking for somewhere to put it, the answer is the spec.
- **The route derivation is held ONCE**, in `scripts/lib/api-routes.ts`, shared
  by the generator and by `openapi-paths-complete.test.ts` — which carried it
  inline until this landed. Two copies of a selection rule is how two answers
  diverge. Do not fork it.
- **This is the SERVER half of a two-direction control**, and agrent-ios#132 is
  the client half (every path that app builds must exist in the inventory).
  Neither subsumes the other: a client-side check cannot fail on the diff that
  causes the break, and a server-side check cannot know what a client calls.
  Same argument as `public-routes-self-authenticate.test.ts`, where "either
  half alone is worse than neither".
- **A new write, download or page also needs an entry in
  `src/lib/assistant/actions`** (or a reason in its `exclusions.ts`), then
  `npm run assistant-actions:generate`.
  `tests/guards/assistant-actions-complete.test.ts` prints the entry to add;
  `docs/implementation-notes/2026-12-24-assistant-action-registry.md` says how
  to choose its `way`.

## Runtime feature flags and the social dark-launch rail

Every social route and page the roadmap builds (P2-P6) sits behind a runtime
feature flag that defaults to OFF. That is the only agreed way to turn one of
those surfaces off in production — the alternative is shipping an image — so a
social route that forgot its gate is a surface with no off switch.

**`src/lib/feature-flags.ts` holds three rules, in precedence order, and the
order is the design:**

  1. `FEATURE_FLAGS_FORCE_OFF=1` turns EVERYTHING off, within one request. Read
     from `process.env` per call and never cached, because a kill switch
     defeated by a warm cache is a suggestion. It is deliberately **not
     reachable from the API** — an endpoint that could clear it is an endpoint
     that can be compromised into clearing it, and the switch exists for the
     case where the application is the thing going wrong. Turning it off is an
     operator action on the VM.
  2. A flag absent from the table is OFF. There is no code path treating
     "unknown" as enabled.
  3. `enabled` **AND** cohort membership. A non-empty `cohorts` array NARROWS;
     read as OR, an enabled flag with cohorts set would expose the surface to
     the whole deployment.

**Never `NEXT_PUBLIC_*` as a feature switch** — it is inlined at `next build`,
so flipping it needs a rebuild, an image push and a rollout.
`NEXT_PUBLIC_NOTIFICATIONS_SSE` was the worked example and is now FIXED (#1982):
it gated the notifications SSE channel from the client, reached no Dockerfile
`ARG` and no `ghcr-publish.yml` build-arg, and so baked `undefined` into every
image — the channel was unreachable rather than off (measured 2026-10-16: zero
requests to `/api/notifications/stream` in production with a live tab). The
switch is now the `notifications.sse` flag row, read per request by the route.

The flag TABLE is cached in Redis for 30s under one key, so a flip propagates
in ≤30s. **Cohort membership is NOT cached** — it is per-user, and a stale
membership is a wrong answer about one person rather than bounded staleness
about the deployment. That asymmetry decides what each write path does: a flag
flip calls `invalidateFlagCache()`, a membership change calls nothing.

**The console is `/api/admin/feature-flags` (GET list, PUT upsert) and
`/api/admin/feature-flags/cohorts` (GET, POST, DELETE).** Platform-admin-key
gated via `verifyPlatformApiKey`, not a tenant permission: `FeatureFlag` has no
`tenantId`, so `admin.manage` would let an ADMIN of any one tenant launch a
feature for every other. Four things worth knowing before touching it:

- **It is in `PUBLIC_PATH_PREFIXES`/`PUBLIC_PATH_EXACT` and has to be.** The
  Edge calls `getToken()`, which understands only a NextAuth cookie, so an
  `x-platform-admin-key` request is 401'd before the handler runs — the
  SCIM / `iflk_` / signed-webhook shape, six prior instances. It is opened as
  an EXACT entry for the console plus a `'/api/admin/feature-flags/'` prefix
  for its children, rather than one bare prefix, so a future
  `/api/admin/feature-flagsomething` is not opened too.
  `tests/unit/admin-feature-flags-console.test.ts` asserts both halves —
  reachable, and not widened.
- **GET returns the RAW table plus `forcedOff`**, never a resolved per-caller
  view. An operator opens this screen to see that a flag is
  enabled-but-cohort-gated, which `/api/auth/me` deliberately collapses to one
  boolean. `forcedOff` rides along because it overrides every row; without it
  the console would show `enabled: true` while every client sees the flag off.
- **`FeatureFlag.updatedByUserId` is left NULL.** The credential is an API key,
  so there is no user in scope; accepting an actor id from the body would put a
  caller-supplied name in an attribution field, which is worse than an absent
  one. The record is the operator's access to the key plus the `INFO` log line.
  A real platform audit chain is **P1.9** (`PlatformAuditLog`), and this route
  is one of its first writers.
- **Membership is by `userId`, not email.** Resolving an email would add a 17th
  `hashForLookup` call site the week before **P1.1** re-keys that derivation
  onto `LOOKUP_HMAC_KEY`. `GET /cohorts` with no argument lists cohort SIZES,
  because a flag naming a cohort with zero members reads as a live rollout and
  is off for everyone.

**`FLAG_KEY_PATTERN` + `FLAG_KEY_MAX_LENGTH` live in `@/lib/feature-flags`, and
three artefacts share them**: the console validates writes against the pattern,
and `tests/guards/social-routes-flag-gated.test.ts` holds every key a social
route gates on to it. A route gated on a key the console refuses is a surface
with a gate and no way to open it — permanently off, reading as not-yet-built.
Do not restate the regex at a call site.

**`tests/guards/social-routes-flag-gated.test.ts` enforces the gating rule, and
its population is ZERO until P2.** So it is built for that: it prints the
denominator on every run, proves the detector against synthetic gated/ungated
sources (the only mutation proof available before a real social route exists),
and defends its own roots — every route or page path with a `social` SEGMENT
must fall under a declared root, so landing a social surface at
`api/t/[slug]/social` costs a visible line adding that root rather than a silent
exclusion from the population. Account deletion and the DSA notice endpoints are
LEGAL DUTIES and exempt; `FLAG_EXEMPT` is empty today and an entry lands in the
PR that adds its route, with the duty named.

A gate counts as a call to `assertFeatureEnabled` / `isFeatureEnabled` with a
**string literal** key — an operator holding the console has to be able to find
the flag that gates a route, and a key assembled at runtime is not findable by
reading the route. The guard's own mutation proof is what caught the
interpolated-template hole: `` `social.${surface}` `` contains no quote
character, so a naive literal matcher read a computed key as a static one.

This is the SERVER half. The iOS flags store (P0.9) is the client half, and
neither subsumes the other.

### `nav.hub-trial` — RETIRED, and the one field that outlives it

ADR 0003's two-layout bottom-bar trial was retired by owner ruling 2026-12-21:
the bottom bar stays, resolved from `User.bottomTabOrder` exactly as before
(the trial never read or wrote that column, which is why retiring it lost
nobody's arrangement). The `/hubs/*` pages, `src/lib/nav/hub-trial.ts`, the
layout switch and `PUT /api/account/nav-trial` are gone; the route is
`retired` in the inventory ledger, and `nav.hub-trial` is no longer a key any
code gates on (a production row for it now counts as an `orphanRows` retired
flag).

**Two things deliberately remain, for the phone.** `/api/auth/me` still
returns `user.navTrialLayout`, ALWAYS `null`, so a shipped iOS build that
mirrored the trial decodes it as "the normal bar"; and `USAGE_SURFACES` still
accepts the four `/hubs/*` values that build may send. Both leave with the
`User.navTrialLayout` column, in a later change with an inverse script per
`deploy/rollback/README.md` — and only once an iOS build without the mirror
has shipped. Do not drop the column first: a client reading a field that
vanished is #1087's shape.

### P5.1 — trust & safety tables, and the one policy arm that constrains a schema

Four tenantless tables (#1553): `ContentReport`, `ModerationAction`,
`StatementOfReasons`, `UserBlock`. Schema only — P5's rule ships tables one
release before the code that writes them, so no route, UI or flag lands with
them.

**Three of them deny `app_user` outright, and the fourth is the exception that
shapes the schema.** `ContentReport` carries
`content_report_reporter_read` — `FOR SELECT USING ("reporterUserId" =
current_setting('app.user_id', true))` — so a reporter can read their own
notice back and "my reports" needs no second read path.

**Postgres RLS is ROW-level, not column-level.** That arm exposes EVERY column
of the reporter's own row, so the three-table split is load-bearing rather than
tidy: the decision, the rationale and `moderatorRef` live on
`ModerationAction`, which denies `app_user` entirely. Anything added to
`ContentReport` is by construction reporter-visible, and
`tests/guards/content-report-columns-are-reporter-safe.test.ts` refuses a new
column without a written note saying why that is acceptable.

**`app.user_id`, not `app.actor_user_id`.** Two different variables set by two
different runners, and picking the wrong one fails SILENTLY — the unset one
yields NULL and the arm matches nothing. `runInUserContext` sets `app.user_id`
and no tenant (person-scoped); `runInTenantContext` sets `app.actor_user_id`
alongside a tenant. Reports and person↔person blocks have no tenant, so they
are person-scoped. `ExchangeBlock` uses the other one because the exchange runs
in a tenant context — the two block tables look alike and are keyed
differently.

**`UserBlock` is ADDITIONAL to `ExchangeBlock`, never a replacement.** Person↔person
and social, versus tenant↔person and commercial. Collapsing them would silently
un-block every person already blocked on the exchange. Its policies are SPLIT
per command for `ExchangeBlock`'s reason: the blocked party must be able to
SELECT the row that refuses them, and a single `USING` clause would govern
DELETE too and let them unblock themselves. This is deliberately the opposite
of `UserSession`'s one-policy rule, which exists to stop an UPDATE rewriting
`tenantId` — a column these tables do not have.

**A refused UPDATE or DELETE does not raise; a refused INSERT does.** With no
permissive policy for the command, the rows to change are selected by a
USING clause that is effectively false, so the statement affects ZERO rows and
returns normally. A `WITH CHECK` violation on INSERT raises `42501`. So every
negative in `tests/integration/p5-1-trust-safety-rls.test.ts` asserts a row
COUNT or a code, never that a call returned — and every positive asserts a
NON-ZERO count, because a silently-unset session variable also produces zero.

**All three encrypted columns are in `GLOBAL_KEK_MODELS`.** `detail`,
`rationale` and `bodyRendered` are tenantless and encrypted, which
`global-kek-models-covers-tenantless` requires — and here the global KEK is the
only correct key rather than a compromise: every reader is either a platform
admin with no tenant context or, for `ContentReport.detail`, the reporter
reading through `runInUserContext`, which sets no tenant either. This is not
the `PromotionLead` case, which is tenantless and deliberately on a per-tenant
DEK because exactly one farm reads it.

`ReportReasonCode` is PROVISIONAL — an enum rather than free text so a count by
reason needs nobody to read a `detail` field (DECISION 6), but the category
list itself is a product and legal choice still open on #1553. Adding a value
is a trivial migration.

### P5.2a — the notice routes, and three places the obvious shape is wrong

Two routes (#1593): `POST /api/public/notices` (anonymous, Art 16) and
`POST`/`GET /api/social/reports` (signed-in). `ReportSnapshot` holds the
evidence. The block half is P5.2b.

**`/api/t/[slug]/reports` cannot work, and would fail silently.** A tenant
route runs `runInTenantContext`, which sets `app.actor_user_id` and
deliberately NOT `app.user_id`. The reporter-read arm matches `app.user_id`, so
under a tenant context it matches nothing and "my reports" returns **zero rows
with no error** — indistinguishable from having filed none. Person-scoped
surfaces go under `/api/social/` (which is what `isOperatorBlockedPersonPath`
covers, so they get the operator-persona refusal) and authenticate with
`getUserCtx`, not bare `auth()`.

**The read and the write run in different contexts, on purpose.** Reading goes
through `runInUserContext` because only that runner sets the variable the
policy needs. Writing goes through the privileged client because there is
deliberately no `app_user` INSERT arm — a reporter who could insert directly
could forge `reporterUserId` or set any `status`. Nothing in
`usecases/trust-safety.ts` may put a client value into `reporterUserId`: the
anonymous path writes NULL, the signed-in path writes `ctx.userId`, and
`FileReportSchema.strip()` drops a client-supplied one rather than rejecting it
(so a caller cannot learn from an error that the field exists).

**The snapshot is a table, not a column, and retention is why.** The
reporter-read arm is ROW-level, so a snapshot column on `ContentReport` would
hand a reporter a durable decryptable copy of a private message *after* its
author deleted it. `ReportSnapshot` denies `app_user` outright.

**The response discloses nothing about the subject.** `SUBJECT_NOT_FOUND` goes
to the snapshot for the moderator, never to the notifier — a notice form that
told a real id from a made-up one would be an enumeration oracle on an
unauthenticated route. `tests/unit/trust-safety-routes.test.ts` pins the
response to exactly `{id, status}`.

**A HIDDEN listing is not copied (P11.9).** The LISTING capture reads through
the same visibility as the marketplace — ACTIVE, unexpired, not
`suppressedForDeletionAt`, not `removedByModerationAt` — and a listing that
exists but fails it records `SUBJECT_NOT_VISIBLE` with an empty body. Copying
it would hand a moderator content the notifier could never have seen, and the
deletion freeze promises that a leaving seller stops being visible at once.
The response is unchanged, so this is not an oracle either.

**Neither reporting route is flag-gated**, and both exemptions are the same
legal duty rather than two judgement calls: a flag defaulting OFF means an Art
16 obligation is unmet until someone flips it. `FLAG_EXEMPT` keys are
repo-relative FILE paths under a declared social root — a URL-shaped key is an
exemption the population never selects. The public route has no `social`
segment so it is not in that guard's population at all; its unauthenticated
nature is exempted in `public-routes-self-authenticate` instead.

**`PUBLIC_NOTICE_LIMIT` is 10/min per IP** — a tuning choice, not a new
mechanism. `withApiErrorHandling` already defaults every mutation to
`API_MUTATION_LIMIT` (60/min) keyed on the person, or on the IP when
anonymous. 10 rather than 60 because the harm is a flood burying real notices
in the triage queue; not lower, because carrier-grade NAT puts a village behind
one IPv4 and a genuine burst about one bad listing is what an incident looks
like.

### P5.2b — person blocks, and two block tables with OPPOSITE disclosure rules

`UserBlock` enforcement plus `POST`/`DELETE`/`GET /api/social/blocks`
(#1593). **This is the most confusable thing in P5**, so:

| | `ExchangeBlock` | `UserBlock` |
|---|---|---|
| who refuses whom | a seller FARM refuses a person | a PERSON refuses a person |
| disclosure | **tells** the buyer — `THREAD_BLOCKED` plus a sentence | reveals **nothing** |
| session variable | `app.actor_user_id` (tenant context) | `app.user_id` (person context) |
| direction enforced | the inquirer only | whichever party is blocked |

Both are correct. The exchange is commercial, where "this seller will not deal
with you" is information a buyer is entitled to; a social block must be silent
(owner ruling 2026-10-10). `UserBlock` is ADDITIONAL, never a replacement —
collapsing them would silently un-block everyone already blocked on the
exchange.

**Silence is achieved by reusing the genuine not-found, not by a new code.** A
person-blocked caller gets `LISTING_NOT_FOUND` on open and `THREAD_NOT_FOUND`
on read/list/send — the same code, message and status a missing subject
returns. `tests/unit/person-block-is-silent.test.ts` asserts this as a
COMPARISON (run the call twice, blocked and innocent, require every observable
to match) because "it was refused" is not the property.

**Hiding the thread is what makes it silent.** Refusing the write alone would
leave a visible conversation whose composer fails, and that inconsistency is
itself the signal. So read, list and send all answer not-found for the blocked
party, while the blocker keeps full history. The cost is real: a buyer blocking
a seller makes a deal in progress vanish from the seller's view, with no
explanation.

**Two predicates, because contact and visibility are not symmetric.**
`personBlockExists` is bidirectional and governs contact (blocking is mutual
silence). `amIBlockedByAnyOf` is one-directional and governs visibility (the
blocked party loses sight, the blocker does not). Both live beside `isBlocked`
in `exchange-messaging.ts`, and the visibility check sits in `requireParty` —
the choke point every thread read and write reaches — so one check covers five
paths instead of five that drift. `createInquiry` is contact WITHOUT a thread,
so it asks both block tables itself, with `openExchangeThread`'s two answers.

**The thread list filters IN THE QUERY, not after.** That query takes
`limit + 1` rows to learn whether another page exists, so a post-filter would
shrink the page and make `hasMore` wrong — turning a block into a pagination
bug.

**`listOwnBlocks` filters to blocks you MADE, and that `where` is
load-bearing.** The SELECT policy admits both sides of a row — it must, since
enforcement runs in the blocked party's context and a row they cannot see
cannot refuse them — so the API is what withholds it. Removing that clause
would leak every block against the caller.

**What is NOT claimed: timing.** A person block costs an extra indexed lookup
and the listing stays visible in the marketplace while one person gets a
not-found. A determined blocked user can infer a block.

**The routes are GATED on `social.person-blocks`**, unlike the notice routes
next door — blocking is a product feature, filing a notice is a legal duty.
The key is a string LITERAL at each call site because the guard extracts
literals only, so an operator can find the flag by reading the route. And
`DELETE` takes a body rather than a path parameter: iOS logs the full URL
unsuppressably, and a third party's user id in a device log is the disclosure
this phase exists to prevent.

### #1664 — the person block did not enforce, and the two session variables are why

**`UserBlock`'s SELECT policy keys on `app.user_id`. The enforcement runs under
`app.actor_user_id`.** `requireParty` — the choke point P5.2b credits with
covering five paths — reads through the transaction `runInTenantContext` gives
it, and that helper sets `app.tenant_id`, `app.request_id` and
`app.actor_user_id`, never `app.user_id`. So `personBlockExists` and
`amIBlockedByAnyOf` selected from an empty view and returned `false` for every
pair, always. Blocking somebody had no effect on any thread path and nothing
errored.

Measured with a positive control — same row, same helper, two contexts: **1
under a user context, 0 under a tenant context.** P5.1's own migration comment
predicted this exact shape: *"picking the wrong one fails SILENTLY — the unset
one yields NULL and the arm matches nothing."*

**Fixed by a SELECT-ONLY arm keyed on `app.actor_user_id`**
(`user_block_select_actor`). It admits exactly the same two people in the other
context, so it widens nothing. Writes stay `app.user_id`-keyed because the
social block routes are person-scoped — and a tenant-context DELETE arm would
hand the blocked party a way to unblock themselves, which is why P5.1 split
these policies per command.

**Two fixes that look better and are worse:**

- **Reading `UserBlock` through the privileged client.** `requireParty` runs
  INSIDE a `$transaction`, so a global-client read takes a SECOND pool
  connection while the first is held — #1191's P0.8 deadlock at `PG_POOL_MAX`
  12.
- **Setting `app.user_id` in `runInTenantContext`.** One line, and it starts
  admitting `ContentReport`'s reporter-read rows inside every tenant
  transaction. P5.2a's design depends on that arm NOT matching there, which is
  why reporting lives under `/api/social/`.

**Why two green suites missed it, and what that means for the next one.**
`tests/unit/person-block-is-silent.test.ts` mocks Prisma, so its double returns
a block row when asked and cannot express "the policy hides this row".
`tests/integration/p5-1-trust-safety-rls.test.ts` covers the table's policies
under `runInUserContext`. Both correct about their own axis; neither covering
the seam. **A policy keyed on a session variable needs a test that runs in the
context the production caller runs in** — asserting the table's policies from
the right context proves the policy, not the feature.
`tests/integration/p5-2b-person-block-enforces.test.ts` is that test, with
controls in both directions: an outsider must see ZERO (so the fix is not a
disclosure) and the blocked party must still fail to DELETE (so it stayed
SELECT-only).

### P5.3 — «Сигнализирай» and «Блокирай», two controls that must not read alike

One `ReportDialog` for every subject kind, three thin `ReportButton` triggers
(listing, message, thread), and a `BlockPersonButton` (#1594). All under
`src/components/trust-safety/`.

**The report control is NOT gated; the block control is.** Filing a DSA Art 16
notice is a legal duty and cannot default OFF, so `ReportButton` takes no
`enabled` prop at all — if one is ever added, the rendered test is where it
shows. `BlockPersonButton` gates on `social.person-blocks`, resolved on the
SERVER page and passed down: there is no client-side flags hook in this
codebase, and adding one would be a second source of truth for a kill switch.
With the flag off it renders **nothing** — not a disabled button, which would
advertise a feature that does not exist.

**Both block controls sit on the same thread header with opposite disclosure
rules.** The copy carries the distinction, because nothing else can:

| | exchange block | person block |
|---|---|---|
| label | «Блокирай купувача» | «Блокирай потребителя» |
| who presses it | the seller only | either person |
| the other party | **is told** — sees «Този продавач не приема съобщения от Вас.» | told **nothing**; the thread disappears from their side |

`blockPerson.notTold` says so to the BLOCKER, the only person who can read it —
concealing a person's own action from themselves would be the wrong kind of
silence. `blockPerson.distinctFromExchange` is the other half, for a seller who
has both controls.

**Paths are literal, not `useTenantApiUrl()`.** Every other call in the
exchange code builds `/api/t/{tenantSlug}/…`, so reaching for that helper here
is the natural mistake — and these routes are deliberately person-scoped
because the reporter-read and block policies key on `app.user_id`, which only
`runInUserContext` sets. A tenant route would read zero rows with no error.

**The person-block control appears only once the other party has written.** The
thread payload names people only on messages, so the counterparty is the sender
of the first message that is not `mine`. That matches `blockExchangeParty`'s own
standing rule — "you can only block someone who has already written to you" —
rather than being a limitation to work around.

**«Сигнализирай» is not offered on your own messages or on a deleted one.**
`remove` is the control for your own; offering both would read as a choice
between them. A deleted message has nothing to capture, and its snapshot would
be an empty body indistinguishable from a capture failure.

**The reason list is a `Combobox`** — `epic55-native-select-ratchet` caps native
`<select>` and may only go down. `MISLEADING_LISTING` carries its hint inside
the option label ("the grade, quantity, origin or certification is wrong")
because it is the agricultural case a generic category list would miss.

### P5.4a — the moderation console, and what `moderatorRef` can honestly hold

`/api/admin/moderation/notices` (queue + act) and `/api/admin/moderation/statements`
(queue a statement + the undelivered view), behind `verifyPlatformApiKey` (#1595).
Usecases in `src/app-layer/usecases/moderation.ts`.

**`moderatorRef` records a key GENERATION, not a person.** There is one
`PLATFORM_ADMIN_API_KEY` for every operator, and `verifyPlatformApiKey`
returned `void` — no identity at all. It now reports which generation
authorised the request (additive; 17 call sites ignored the return, and no
timing change because both comparisons already run by that line *deliberately*).
`platform-key:current` narrows a compromise window to one side of a rotation
and is strictly more than a constant — but a regulator asking "who decided
this" still gets "somebody holding the key". **#2735 owns the credential model
that would make it a person**, and until then the trail is honest about its
limit. P5.8 (#1599) was expected to own it and closed COMPLETED without it —
it shipped the triage alert and the DSA contact point, and
`verifyPlatformApiKey` still returns a key generation and no person — so for a
while this sentence pointed the reader at finished work.

**`StatementOfReasons` IS the outbox.** `NotificationOutbox` is tenant-scoped
with a non-nullable `tenantId`, and an Art 17 statement goes to a PERSON who
may have no farm or several — resolving one would invent a tenant for a
person-scoped obligation. P5.1 already shaped `deliveredAt` as "NULL until the
push succeeds", so a queued row is the queue and the `GET` is the drain view.

**Surfacing undelivered statements is part of the duty, not an operational
nicety.** A statement that never went out is a compliance failure whose danger
is that nothing else shows it: the action is recorded, the notice reads
ACTIONED, and the recipient simply never heard.

**The triage queue never returns `reporterUserId`** — only `anonymous:
boolean`. A moderator decides on the CONTENT; knowing who reported it invites
deciding on the reporter, and it is why Art 16 notices are answerable without
the notifier being identifiable at all.

**Acting is ONE transaction.** A notice marked ACTIONED with no action row, or
an action beside a notice still RECEIVED, are states a queue cannot tell from a
crash. `actionKind: NONE` is a decision (→ REJECTED), not a no-op: "looked and
did nothing" must be distinguishable from "never looked".

**A notice is decided ONCE (P11.9).** Acting on one already ACTIONED or
REJECTED answers 409 `NOTICE_ALREADY_DECIDED` and writes nothing. The check is
made twice — before the transaction for a clean answer, and as a conditional
`updateMany` inside it, because two moderators submitting together both pass
the first read. Without the second, a double submit recorded two actions and
queued two statements of reasons about one decision. Reversal is the restore
route, never a second decision.

**A channel ban is the one act that can be ADDED to a decided notice (#3785)**,
because «remove the post, then ban its author» is two decisions. `CHANNEL_BANNED`
is either the notice's own outcome (the post stays up) or a second action on an
ACTIONED notice, through `…/moderation/channel-bans`; `DELETE` there lifts it by
the ban's action id. The channel and the person are read off the POST, never
taken from the caller. So a notice can hold several actions: read
`latestAction` (which skips the ban kinds, or «Възстанови» would lose the
removal's id), never "the newest row". A ban on somebody who had left creates
their row with `joinedAt = bannedAt`; it is not counted in `memberCount` and the
lift deletes it. `ChannelMembership.bannedAt` is written only by
`usecases/channel-bans.ts`. Note:
`docs/implementation-notes/2026-12-28-channel-ban.md`.

**`/api/admin/moderation/` needed a `PUBLIC_PATH_PREFIXES` entry**, and
`public-routes-self-authenticate` caught its absence within minutes. The Edge
401s an `x-platform-admin-key` request before any handler runs, so both routes
would have been unreachable while looking perfectly implemented — the seventh
instance of that shape in this repo. Every `admin/*` platform route is
enumerated there individually for the same reason.

### #3758 — a moderator can OPEN the saved copy, one notice at a time

`ReportSnapshot` was written by every notice and read by nothing until
2026-12-22 (owner ruling on #3758, part 1). It is read now through
`openNoticeEvidence` (`usecases/moderation-evidence.ts`), behind two doors:
`GET /api/admin/moderation/notices/{noticeId}/snapshot` (platform key) and its
session twin under `/api/t/{slug}/admin/moderation/…` (`admin.manage` +
`assertPlatformSupport`), which the «Сигнали» console calls from «Отвори
запазеното копие». `no-store`; never the reporter, never the conversation. It also carries
`accountIds` (#3850): the live accounts behind a listing, exchange message,
channel post or farm page, resolved by `resolveContentRecipients` and, for a
page, through the farm PINNED at capture. Empty when the capture was refused.
«Попълни в решението» fills the account field and never picks the outcome.

**The audit entry is the control, so it is written FIRST and the text is
withheld without it.** `MODERATION_EVIDENCE_OPENED` (notice id, subject kind,
`moderatorRefFor` — never the text or the subject id) is appended before
anything is returned, and a failed append is 503
`MODERATION_EVIDENCE_UNRECORDED`. That is the OPPOSITE of `actOnNotice`'s
best-effort append, deliberately: there the write has already committed;
here the read has not happened yet, and an unrecorded read of a private
message is what the entry exists to prevent. The queue still ships no bodies.
A copy this server cannot decrypt goes through `readableOrNull` and answers
`not_captured` / `COPY_UNREADABLE`, never the `v1:` envelope as the words.

**A reported photo or voice note is COPIED at filing (part 2), under a key of
its own (`dsa-evidence/…`)**, so the author's deletion and account erasure do
not reach it. Channel posts and direct messages only: nothing else carries
media. It is opened by `…/snapshot/media`, through the same two doors and the
same record-first rule (`part: 'media'`). Four rules:

- **Filing never fails for it, and waits 2 seconds at most.** The snapshot row is written first,
  naming the key with `mediaCaptureError: MEDIA_COPY_PENDING`; the copy
  finishes on its own after those 2 seconds.
  `MEDIA_COPY_FAILED` means the text is all there is.
- **One request is one opening**, so the route ignores `Range` and the console
  plays a voice note from a `blob:` it fetched once (`media-src 'self' blob:`).
  Never give `<audio>` the route itself.
- **Notices about one item share a copy**, or an anonymous sender could fill
  the disk. So `dsa-record-retention` deletes a file only when no other notice
  names it, deletes it BEFORE the row, and keeps the whole case
  (`held.mediaNotDeleted`) when the delete fails. For the same reason one
  AUTHOR's copies stop at 1 GiB (`MEDIA_COPY_OVER_LIMIT`): deleting a photo
  frees their own limit but not the copy. Never surface that to the author.
- **The key never leaves the usecase**, logs included (a filesystem error's
  message spells it out, so its code is logged), and the copy is unencrypted and not in
  the backups, like the original.

**The console's SESSION door admits a PERSON, never a farm API key.** Every
`/api/t/{slug}/admin/moderation/*` handler calls `assertModerationConsolePerson`
(`@/lib/auth/moderation-console-gate`): `assertPlatformSupport`, then a 403
`API_KEY_FAMILY_NOT_ENABLED` for any `ctx.apiKeyId`. An `iflk_` key on the
platform farm with `*` resolves to `admin.manage`, and would otherwise record
its decisions as `user:<the key's creator>`. Machine access is the keyed door.
`moderation-console-api-key-refused` derives every handler in that directory.

**And the console calls `useTenantApiUrl()`'s builder; it never interpolates
it.** All five action buttons once requested `` `${apiUrl}/…` ``, which
stringifies the function's source, so none reached a route while the queue
(an SWR read) looked fine. `tenant-api-url-is-called` refuses that for every
binding of the hook.

### P5.4b — statement dispatch, where the recipient's language is only knowable at send time

`src/app-layer/jobs/statement-dispatch.ts`, every 10 minutes, draining
`StatementOfReasons` rows with `deliveredAt` NULL oldest-first (#1595).

**The stored body is composed AT SEND TIME, which makes the console's
`bodyRendered` a draft.** Two P5 requirements pull apart here: P5.1 stores the
body RENDERED because "what was sent is a fact, and re-rendering later from a
since-changed template answers a different question", while Art 17 requires the
recipient's own language — which is not knowable when a moderator queues the
row. So dispatch resolves the locale, composes the final text, and writes
`locale` + `bodyRendered` back BEFORE stamping `deliveredAt`. That keeps "stored
rendered = as sent" literally true rather than nearly true.

**The fallback is `bg`, and `en` would be a bug.** `resolveRecipientLocale`
(`@/lib/email/recipient-locale`) falls back to `RECIPIENT_FALLBACK_LOCALE`,
deliberately NOT `DEFAULT_LOCALE` — which is `en` and documented for
UNAUTHENTICATED surfaces. A statement recipient is a known user whose
`uiLanguage` column defaults to `bg`, so reaching for the unauthenticated
constant would hand English to a Bulgarian farmer whose preference merely
failed to load. This is the same rule as every other outbound email; the
difference is only that the obligation is legal rather than courteous.

**`attempts: 1`, which is the opposite of every other entry in `JOB_DEFAULTS`,
and the retry lives per-ROW instead.** The job stamps `deliveredAt` only after a
send resolves, so retrying the RUN would re-send every statement that already
went out in the failed batch. A per-row failure is caught, counted as
`itemsSkipped`, and left undelivered — which is a retry at the right
granularity, because the queue IS `deliveredAt IS NULL` and a later run picks
it up. The run therefore reports `success: true` with a non-zero skip
count: the RUN worked, and the undelivered rows are the finding.

**A failure is RECORDED, so it cannot hold the head of the queue (#2574).**
"Oldest undelivered first" with no memory of failure meant a row that could
never be sent — recipient or action gone, no mailbox — was re-read at the front
of every batch, and once 50 existed no newer statement was ever reached. Each
failure now bumps `deliveryAttempts` and stamps `lastAttemptAt`; the batch is
ordered by attempts FIRST, a failed row waits an hour before a retry, and a row
that cannot succeed (or has failed five sends) gets `deliveryFailedAt` —
TERMINAL, but still `deliveredAt IS NULL`, so it stays in the undelivered view
with its `lastFailureReason`. `queueStatement` also refuses an `actionId` or
`recipientUserId` that names nothing (`STATEMENT_ACTION_NOT_FOUND` /
`STATEMENT_RECIPIENT_NOT_FOUND`), so such a row is not written in the first
place. The erasure sweep has the same shape on `User.erasureAttempts`: a
blocked erasure goes behind every request not yet refused, and is never dropped.

**A failed send must leave the row undelivered**, and that is the assertion
worth protecting. A row marked delivered on a failed send is the worst available
outcome — it removes a compliance gap from the console's undelivered view, which
is the one place it is visible, and the recipient still never heard.
`tests/integration/p5-4b-statement-dispatch.test.ts` is mutation-proved against
stamping before the send, rethrowing instead of skipping, and falling back to
`en`.

**Every 10 minutes, not nightly and not every 2.** P5's exit criterion is a
median notice handling time measured from `createdAt` to `deliveredAt`, so a
nightly drain would add up to 24 hours of regulator-visible lag for no
operational gain. A tighter beat buys nothing: a moderation decision is a human
act, not a stream, so the queue is empty almost always.

**A test asserting on this queue must scope itself to its own rows.** The queue
is global and ordered oldest-first, so `mockRejectedValueOnce` lands on whichever
row the run reaches first — which may be one another suite left stuck. Aim a
failure at a RECIPIENT, not at a call index.

### P5.5a — slow mode, and the one route class it must never touch

An account that is **unverified OR younger than 7 days** gets
`SLOW_MODE_MUTATION_LIMIT` (15/min) in place of `API_MUTATION_LIMIT` (60/min).
Owner ruling 2026-10-10 (#1596). Policy in `src/lib/security/slow-mode.ts`,
applied at the `withApiErrorHandling` choke point.

**The OR is the design, and each half alone is nearly free to defeat.** Age
alone costs an attacker patience; verification alone lets a throwaway-but-
confirmed mailbox reach the full budget in its first minute. Together, full
speed costs a real mailbox AND a week.

**A reduced BUDGET, never a cooldown.** A per-action minimum interval is
stricter and worse: it makes a legitimate new farmer's first session feel
broken, which is a retention cost paid against a speculative attack.

**The claims are raw TIMESTAMPS, not a `slowMode` boolean.** `emailVerifiedAt`
and `accountCreatedAt` go on the JWT and the verdict is computed per request.
A baked boolean would keep an account throttled past the age threshold until
its token happened to re-mint — a real user penalised for a caching decision.

**`applyMembershipClaims` is the ONLY producer, and that is load-bearing.**
Every hand-minted session (SSO, token refresh, native exchange, webview adopt,
Apple) reaches `buildSessionClaims`, which calls it, so a credential cannot be
minted without the claims. A second producer that forgot one would be a
silently more permissive path — the same argument that keeps
`POST /api/auth/token` re-encoding existing claims rather than rebuilding them.
The `include` in that query returns every scalar, so both claims cost no query,
exactly like `uiLanguage`.

**An ABSENT claim reads as NOT slow.** Every session minted before this shipped
carries neither timestamp, and reading absence as slow would throttle every
logged-in user on deploy day. That is the `membershipsTruncated` precedent, and
it is the one fail-OPEN direction in the feature — justified because the
population is already-authenticated users and the window is one token lifetime.
Only an explicit `null` means "never confirmed"; collapsing `null` and
`undefined` would make every old session look unverified.

**Slow mode narrows a per-caller tier LOOSER than itself, and never a tighter
one.** It read "the DEFAULT tier ONLY" until P11.9, which held because every
explicit preset was tighter than 15/min; `CHANNEL_POST_LIMIT` (20/min) is the
first that is not, so `resolveRateLimitScope` now compares RATES. The
exclusions are the existing semantics of those options rather than new
exceptions:

| | why it is excluded |
|---|---|
| a route with an explicit `config` at or below 15/min | overriding it would LOOSEN the route |
| a `getBucket` route | the bucket REPLACES the per-caller key and caps a SHARED resource; narrowing it throttles everyone sharing it |
| a `getUserId` override route | the id bounding that budget is the TARGET user, not the caller |
| an anonymous or unreadable caller | slow mode is a statement about an ACCOUNT; applying it to a per-IP key punishes a whole CGNAT egress |

**The way OUT of slow mode must never sit on the default tier.** An unverified
account throttled on the route that verifies it cannot escape, and the tighter
the tier the worse it gets. It holds today by construction — `verify-email` is
an unwrapped GET, and `verify-email/resend` is unwrapped with its own per-email
limiter because its response must be uniform whether or not the limit tripped
(a 429 would leak whether an address is registered). A reasonable "wrap every
route for consistent error handling" PR would break it silently, so
`tests/guards/slow-mode-escape-is-not-throttled.test.ts` pins it, permits an
explicit preset, and carries a mutation proof because all three routes are
currently compliant.

**The slow bucket is keyed separately** (`…-slow`), so the two populations'
counters stay attributable rather than one tier's consumption appearing in the
other's.

### P5.5b — the shadow score, where the GUARD is the deliverable

`notice-score` runs every 15 minutes, scores unscored `ContentReport` rows for
abuse likelihood, and writes `NoticeScore` (#1596). Nothing reads a score.

**"Shadow mode" is a property somebody has to keep, so it is held by two
controls at different depths.** `tests/guards/notice-score-is-shadow-only.test.ts`
is the source half — no file outside the writing path and the two retention
sweeps that DELETE scores may name the model — and
the migration is the database half: `NoticeScore` has `superuser_bypass` as its
ONLY policy, so a request-path read sees zero rows even if the source changed.
Neither subsumes the other, because a platform-key route runs privileged and
would read those rows fine — and that route is the moderation console, which is
exactly what the guard is about.

**The violation to expect is a SORT, not a read.** "Order the triage queue by
score" looks like an improvement and is an unevaluated model deciding which Art
16 notices a human sees first. So the guard's matcher is deliberately coarse
(any mention of the model outside the writing path) rather than a rule about
`orderBy`: a rule about sorts passes a threshold filter, and a rule about
thresholds passes a sort. It strips comments first, so a file may EXPLAIN why it
does not read the score without being reported as reading it.

**`NoticeScore` is a table, not a column on `ContentReport`** — the
`ReportSnapshot` reasoning exactly. That table carries
`content_report_reporter_read`, a ROW-level SELECT arm, and Postgres RLS is
row-level rather than column-level, so every column on it is reporter-readable.
A score there would be readable by the person it was computed about.

**Idempotence is the UNIQUE index on `reportId`, not a flag.** The queue is
"notices with no score row, younger than `NOTICE_SCORE_RETENTION_DAYS`", so a
re-run cannot double-charge the platform AI budget and there is no `scored`
boolean for anything to forget to set. The age bound is what stops a score
being written again after `personal-data-retention` deletes it at 90 days
(OD67); do not remove it.

**Two queries, and the split is load-bearing.** The anti-join is RAW SQL so the
database does it under a `LIMIT` — collecting every scored `reportId` into a
`notIn` would grow without bound. The row read then goes through PRISMA,
because `ContentReport.detail` is encrypted and the client extension is what
decrypts it. Fold the two together and the model scores CIPHERTEXT, returning a
confident number about nothing with nothing failing;
`tests/integration/p5-5b-notice-score.test.ts` asserts the plaintext reaches
the scorer for that reason.

**It is the fourth member of the `field-briefing` family**, and the first whose
volume is set by the public rather than by a schedule over data we already hold.
A notice arrives because somebody filed one on an endpoint needing no
credential, so `isPlatformAiSpendAllowed('notice-score')` (#1423) is
load-bearing here in a way it is not for its three siblings:
`PUBLIC_NOTICE_LIMIT` makes a flood slow at 10/min per IP, and slow is not
bounded. It is recorded in `ai-spend-gate-covers-embeddings`'s
`DELIBERATELY_UNGATED` map with that reason — "ungated" there means no
per-TENANT assertion, which a person-scoped notice structurally cannot make.

**The prompt asks for no recommendation.** A shadow period exists to find out
whether the scoring is any good BEFORE anything depends on it; a model asked
"should this be removed" produces an artefact somebody will act on. It is also
told to be conservative, because a farmer reporting a real problem may be terse,
upset, or writing in a second language — and `anonymous` is passed while the
reporter's id is not, the same rule the triage queue applies for the same
reason.

**`attempts: 1`, for a different reason from its neighbour.**
`statement-dispatch` uses 1 because a retry would re-SEND; this uses 1 because a
retry would re-SPEND. The quarter-hourly cadence is a SAMPLING choice, not a
latency one — nothing waits on a score, and an even spread across the month
beats spending the whole budget in a few runs and leaving the rest of the month
unscored.

**And it is OFF: `moderation.notice-score`, default OFF** (owner ruling OD32,
2026-12-21) — DSA notice scoring stays off until a lawyer signs off a
legitimate-interest assessment. The job reads the flag FIRST, with no user,
before the queue query and the budget check, so while it is off it reads no
notice, calls no model, writes no `NoticeScore` and spends nothing, and logs
`notice-score.skipped` with `skippedReason: 'flag_off'`. Production has no row,
which is the decided state (`DELIBERATELY_ROWLESS_FLAG_KEYS`). The key is not
`trust-safety.…` because `FLAG_KEY_PATTERN` allows no hyphen in the first
segment. **The LIA must exist first**; then
`PUT /api/admin/feature-flags` with `x-platform-admin-key` and
`{"key":"moderation.notice-score","enabled":true}` — NO cohorts, because a job
carries no user — and delete the rowless entry in the same change.

### P5.9 — suspension, and why the check is in `getSessionOrThrow` of all places

`User.suspendedAt` is read on every authenticated request but ONE, so a suspension takes
effect on the next one (#1600), and `verifyApiKey` reads it for a key's creator,
together with their ACTIVE admin membership. Policy in `src/lib/auth/suspension.ts`, the
platform verbs in `src/app-layer/usecases/account-suspension.ts`.

**It closes #1635, which is the thing to understand first.**
`ACCOUNT_SUSPENDED` had been a recordable outcome since P5.1 and an announced
one since P5.4b — the Art 17 statement tells the recipient «не можете да
отваряте стопанството си» (it said «не можете да публикувате или да изпращате
съобщения» until #1668, which was accurate for P5.4b and understated what P5.9
does) — while `User` had no suspension column
and `actOnNotice` wrote the row and stopped. Each phase was individually
correct; nobody shipped the enforcement, and an unused enum string fails no
guard. So `ActOnNoticeSchema` now REQUIRES `suspendUserId` for
`ACCOUNT_SUSPENDED` / `ACCOUNT_TERMINATED`: the outcome cannot be recorded
without being performed.

**`suspendUserId` is supplied, never derived**, for the reason
`recipientUserId` is on a statement: a notice names CONTENT, and a reported
listing belongs to a FARM whose members are several. Which account to lock out
is a judgement, not a lookup.

**The suspended screen says how to object (#3863), from ONE function.**
`resolveObjectionRoute()` (`statement-body.ts`) answers `write` (the DSA
contact address), `reply` (no DSA address, but the statement email's reply
address is read) or `none`, and both `/suspended` and `/api/auth/me`'s
`ACCOUNT_SUSPENDED` params (`objection`, `objectionAddress`) use it. Never
invite a reply outside it: with nothing configured, a reply goes to the
no-reply sender. A decision that produced no statement at all is listed on the
moderation console («Решения без изложение на мотивите»).

**One route opts OUT, and the rule is the one P5.5a already wrote.**
`DELETE /api/account/deletion` passes `allowSuspended` (#1667): a way out must
never be gated on the condition it escapes, and `ACCOUNT_TERMINATED` sets
`suspendedAt` as well as `deletionRequestedAt`, so the check was refusing
exactly the person entitled to stop the erasure — while the phone's recovery
screen offered them the button. Cancelling clears one column on the caller's own
row and does NOT lift the suspension: they stop the erasure and stay locked out.
`POST` on the same route keeps the refusal, so a suspended account may stop an
erasure and may not start one, and
`tests/guards/suspension-escape-is-not-gated.test.ts` holds the call-site count
at one.

**The check lives in `getSessionOrThrow` because the Edge cannot do it.**
"Within one request" belongs in `src/middleware.ts`, which is the one reader of
`token.error` and covers cookie and bearer alike — and middleware declares no
runtime, so it is EDGE, and `redisBucket.ts` states the consequence: *"ioredis
is Node-only, and so is Prisma, so the Edge has no persistent store available at
all in this deployment."* Upstash is absent in production. Setting
`token.error` from the `jwt` callback fails too: that callback runs on
re-issue, not per request, which is why the `sessionVersion` check is throttled
at all. `getSessionOrThrow` is the Node choke point for the CTX RESOLVERS — all three
call it, and it goes through `auth()` (cookie first, bearer fallback).

**It is NOT every authenticated request, and this paragraph implied that it
was.** `isAccountSuspended` has exactly one caller, and **ten route files
resolve a session with a bare `await auth()`**, so none of them reach it. The
two that matter are `auth/change-password` and the invite-acceptance pair: a
suspended account could rotate its own credential, or join a second farm and
carry on there. `/api/auth/me` is fixed (403 `ACCOUNT_SUSPENDED`, #1619) because
it hands out the `deletion` field that drives the native recovery screen, and a
TERMINATED person — suspended AND erasure-pending — was being shown a recovery
screen whose cancel the server refuses. **The remaining nine were #1652, CLOSED by
#1658**, which built `src/lib/auth/session-gate.ts` and
`api-routes-resolve-sessions-through-the-gate.test.ts` — the guard holding the
direct-`auth()` count under `src/app/api` at zero, with `/api/auth/me`
allowlisted because it reads `suspendedAt` off the row it already fetches.

**The class appeared a THIRD time, outside that guard's population.** #1665
found four SERVER-RENDERED PAGES that rendered farm data to a suspended
account, because `getTenantServerContext` takes a `userId` parameter and so
never reaches `getSessionOrThrow`. Pages are not under `src/app/api`, so the
#1658 guard could not see them. `tests/guards/server-pages-check-suspension.test.ts`
now covers `src/app` EXCLUDING `src/app/api`, by subtree, derived from the
filesystem — 251 non-API files, 21 resolving a session, 3 gates covering 11, 10
allowlisted with reasons. **So the two guards now PARTITION `src/app` between
them** rather than leaving a gap, which is the only reason the scoped wording
above is safe to read as complete. Ten API routes, then four pages: when a gate
is named without its denominator, the denominator is usually smaller than the
sentence implies. That
PR deliberately kept TWO helpers rather than one, because those ten routes
answered an absent session in four different shapes and collapsing them inside
a security fix would have been a breaking change riding along.

Found by the native client reading this section against the route, not by a
test. The lesson is `count-the-routes-a-gate-covers`: a gate named correctly,
with a population nobody printed.

**A suspension also hides the person's ACTIVE listings (OD73, #3851)**, all of
them, in its own transaction, under `ExchangeListing.hiddenForSuspensionAt` — a
third marker beside `suppressedForDeletionAt` and `removedByModerationAt`,
because each restore clears only its own. `liftSuspension` clears it, and when
it stops a moderation erasure it also runs `restoreListingsAfterCancel`, which
nothing else could reach. `listing-hiding-columns-are-filtered` holds every read
to all three. An open exchange thread answers `counterpartyUnavailable` for a
suspended person as for a leaving one and for a deleted FARM, and never says
which.

**A lift emails the person that they can use their account again** (owner ruling
2026-12-28), as an `ACCOUNT_SUSPENSION_LIFTED` action through the statement
outbox. It carries no reason and is never listed as an unexplained decision. If
they are suspended again or erased before it went out, the dispatch withdraws
it, and it waits for an older statement to the same person that is still to be
sent, so the suspension's own email never arrives after it.

**The two fail directions are OPPOSITE, and that asymmetry is the design.**
Redis unreadable falls THROUGH to Postgres, because Redis is an optimisation
over the authority rather than the authority. Postgres unreadable fails CLOSED —
and that costs nothing new, because a request that cannot read
`User.suspendedAt` cannot do the work it came for either. That is why
`src/middleware.ts` can keep failing open on an unknown SESSION answer while
this fails closed on an unknown SUSPENSION answer; do not "fix" that catch by
reference to #1600.

**The cache TTL is a backstop, not the revocation window.** `suspendAccount`
invalidates the key through `afterCommit`, so the TTL only matters if that is
lost. Invalidating BEFORE the commit would be worse than not invalidating: a
request in the window would re-populate the pre-suspension value and pin it for
the full TTL.

**`suspendAccountOnTx` takes the caller's transaction.** `actOnNotice` is
deliberately one transaction, and a second pool connection inside an open one is
the #1191 P0.8 deadlock. The post-commit effects queue through `afterCommit`, so
a rolled-back decision cannot leave a suspension announced in the audit chain.

**Three writes, one transaction:** `suspendedAt`, `sessionVersion` incremented
(so the throttled path also ends the session — belt and braces), and
`UserSession.revokedAt` on every live row (so the console agrees with reality).
Re-suspending does NOT re-stamp `suspendedAt`: that timestamp is what an appeal
and a regulator date from. Lifting does NOT decrement `sessionVersion` or
un-revoke sessions — reinstatement restores the ability to sign in, not
credentials that may since have been shared.

**A cache test needs Redis mocked, not a real one.** There is no `REDIS_URL` in
`.env.test`, so `getRedis()` returns null and every cache path is dead code in
integration tests. A test asserting cache behaviour there passes whatever the
code does — found by mutation proof, where deleting the invalidation reddened
nothing. The cache is covered in `tests/unit/suspension-cache.test.ts` (the
helper) and `tests/unit/account-suspension-wiring.test.ts` (that anybody calls
it); between them they cover the SEAM that the two halves alone did not.

### #1619 — moderation decisions in the hash chain, and the ruling that made it best-effort

`actOnNotice` and `queueStatement` append to `PlatformAuditLog` under scope
`moderation`: `MODERATION_ACTION_RECORDED` and `MODERATION_STATEMENT_QUEUED`.

**Best-effort by owner ruling, and the alternative was measured.** The append
runs AFTER the transaction commits, inside a try/catch, so a chain-writer
failure cannot undo a moderation decision. #1287 is why: that writer failed on
**275 of 275 attempts** under one runtime, and a moderation queue that cannot be
worked because an audit subsystem is sick is its own compliance failure with the
DSA clock running. The cost is a crash window between COMMIT and the append, and
`tests/integration/moderation-audit-chain.test.ts` asserts the shape of it
rather than pretending it away.

**It is a DIRECTLY AWAITED try/catch, not `afterCommit`.** The ruling said
"best-effort — via `afterCommit`", and `afterCommit` is the house pattern for
announcing a write — but it only DEFERS when a scope is open, and a scope is
opened by the `src/lib/db-context.ts` helpers, not by a bare
`prisma.$transaction`. `actOnNotice` uses the latter, so `afterCommit` fired
`void runEffect(...)` un-awaited and the test saw **zero chain rows**. Same
best-effort semantics, honestly spelled.

**Two verbs, not one with a field.** Art 17 makes "decided" and "explained" two
obligations, so an action with no statement is visible in the chain rather than
inferred from a missing field.

**Neither entry carries the rationale or the statement body.** `detailsJson` is
not an encrypted column; the rationale lives on `ModerationAction.rationale`,
which is, and the chain records `hasRationale` instead. The body is additionally
REPLACED at send time by P5.4b, so a copy here would be a draft the chain
presented as final.

**`actorUserId` is NULL and `moderatorRef` is `platform-key:<generation>`** —
there is one `PLATFORM_ADMIN_API_KEY`, so there is no person to name. #1599 owns
the credential model that would change it, and the chain test PINS the
generation string so that change is visible when it lands.

**`ACCOUNT_TERMINATED` now finalises** (owner ruling 2026-10-11): terminate
suspends AND calls `requestAccountDeletionOnTx`, so the Art 17 statement ("we
closed your account") is true of the data as well as of access. It takes the
caller's `tx` for the P5.9 reason — a second pool connection inside an open
transaction is #1191's P0.8 deadlock. `ACCOUNT_SUSPENDED` deliberately does NOT
queue an erasure: the two statements describe two different things, and a
suspension that silently queued one would be #1635 inverted.

**A terminated person cannot cancel the erasure**, which is what makes wiring a
moderation outcome to a self-service path safe: they are suspended, so the
cancel route refuses them. That argument now depends on #1652 — the suspension
check does not cover every route — so it holds for `DELETE
/api/account/deletion` (a ctx-resolver route) and is the reason `/api/auth/me`
had to be fixed in the same change.

### P5.6a — one registry for export and erasure, derived from the DMMF

`src/lib/privacy/personal-data-registry.ts` classifies every person-naming
column (#1597). `GET /api/account/export` is its first consumer;
the erasure is the second.

**ONE registry, two consumers, and that is the whole design.** A column
exported but not erased is a promise broken in one direction; a column erased
but not exported is data destroyed without ever being shown. Two lists would
drift, so there is one, and each entry carries a `Disposition` both consumers
read: `ERASE_AND_EXPORT`, `ERASE_ONLY`, `RETAIN_AND_EXPORT`, `RETAIN_ONLY`.

**It is DERIVED-complete.** `tests/guards/personal-data-registry-complete.test.ts`
walks `Prisma.dmmf.datamodel.models` and fails when a model gains a
person-naming column that nobody has classified — which is what #1597 asked
for, because pseudonymisation is an UPDATE across enumerated columns rather
than a cascade and "a new table holding a person id is a new place to forget".
The guard prints its populations; do not re-derive them from here.

**The tenant-scoped half is classified too, since 2026-12-22.** This said the
tenant-scoped models were all "farm records, out of scope", and that was the
gap: a person's assistant conversations, sessions (IP, user agent), device
push tokens, e-mail outbox rows and AI usage attribution all sat on
tenant-scoped tables and survived erasure. `TENANT_SCOPED_PERSONAL_DATA` in the
same file now classifies every tenant-scoped person column as `DELETE_ROW`,
`NULL_COLUMN` or `KEEP` (a farm record, with its reason), `eraseAccount`
iterates it, and §7 of the guard derives that population from the DMMF in both
directions. `NotificationOutbox` holds an ADDRESS, not a person id, so the
derivation cannot see it: erasure deletes it by the e-mail read before the
tombstone. `TenantMembership` is `END_MEMBERSHIP` (owner ruling 2026-12-22,
"copy to the diary, then remove"): the ДНЕВНИК prints a spray line's
certificates with `lineCertificates` (`farm-record-diary.ts`, #3803) — a value
saved with the treatment never changes, and an absent or null one (null means
"not in the app that day", owner decision on #3801) is filled from the
applicator's CURRENT membership, the agronomist's name and number as one pair;
the applicator is the assignee, else whoever completed the line last
(`completedByUserId`, #3809). So erasure first
rewrites each of the person's register entries to hold what
`lineCertificates` prints for it now — the same function, never a second copy
of the rule — then clears `agronomistName` and both certificate numbers and
sets every membership REMOVED, except a farm's only ACTIVE OWNER, whose row
stays ACTIVE (cleared), because the last-OWNER trigger would otherwise block
the erasure for ever. What prints before the erasure prints after it. A
done treatment line with NO journal entry (a farm with the journal off) gets
the copy on the line itself — `OperationParcel.certificatesJson`, written by
erasure only and read by the diary after an entry's snapshot and before the
membership; the outcome counts it as `diary.linesFilled`. The copy is frozen:
re-completing or correcting an erased person's line keeps the certificates of
the prior snapshot, else the line's saved copy, else a sibling's, rather than
writing nulls over them. The copy reaches lines of ANY status, so a reopened line completed
again after the erasure keeps them too.

**Erasure takes the `User` row lock first** (`lockUserRow`, `SELECT … FOR
UPDATE`) and re-reads the request and the 30-day cutoff under it;
`cancelAccountDeletion` and `liftSuspension` take the same lock first, so a
cancel that lands during the sweep is never overwritten. Per farm where THIS
run changed something it appends one `MEMBER_ACCOUNT_ERASED` audit row on the
same transaction, last and in farm-id order (ids and counts only; a farm left
long ago with nothing held gets none), and a farm left with no other USABLE
owner (ACTIVE, not suspended, not erased — the suspension takedown's rule) has
its public page withdrawn (`FarmBrand` unpublished, `PublicFarmProfile`
deleted). Google and SharePoint connections the person authorised (their
`INTEGRATION_CONNECTION_CREATED` row names them) are switched off and their
credential cleared, and the note on the access key they redeemed is cleared. An
organisation left without an `ORG_ADMIN` is counted, not prevented: the person
was warned and offered the handover (#3797, below), as for a farm. Each
organisation's own log gets an `ORG_MEMBER_REMOVED` row (`reason:
'account_erased'`, ids and the role only) on the same transaction, after the
farms' and in organisation-id order (#3924). Notifications and mail written TO
OTHER PEOPLE that quote the erased person are not reached; the buyer's
accept notification no longer copies the seller's contact for that reason.

**The person column is matched by SUFFIX, not by a list of spellings.** The
schema uses at least seven — `reporterUserId`, `blockerUserId`, `blockedUserId`,
`recipientUserId`, `inquirerUserId`, `senderUserId`, `actorUserId` — and a list
of them is the thing that goes stale.

**Farm records are kept deliberately.** A journal entry naming a farmer
is authorship; the record belongs to a farm with its own retention duty (БАБХ
ДНЕВНИК), and a farmer's own compliance diary is not theirs to take away from
the farm. The boundary is stated in the export response's `notIncluded` rather
than left implicit, because Art 15 is a right to know what is held and a silent
omission is a worse answer than a named one.

**The export runs PRIVILEGED, so the `where` clause IS the control.** No
session context can read the set — `StatementOfReasons` denies `app_user`,
`ContentReport` admits only a reporter through `app.user_id`, the exchange
models are tenant-scoped — so one query shape cannot satisfy three policies.
That inverts the usual arrangement where RLS is the backstop: here a dropped
clause exports the database. Every test therefore asserts a SECOND person's
rows are ABSENT; a presence-only test would pass while the route leaked
everything.

**Statements of reasons ARE exported, which reverses P5.1's posture
deliberately.** That phase gave a recipient no read POLICY because a row-level
arm would expose `actionId` and through it another party's moderation
rationale. An export is not a policy arm: privileged, one named person, their
own rows, and the text was emailed to them already. Withholding a copy of a
letter we wrote to them would be indefensible under Art 15. `actionId` is
omitted.

**Credentials are `ERASE_ONLY`.** A live refresh or reset token in a
downloadable file is a credential leak and answers nothing the person asked.
`emailHash` is likewise never exported — a lookup derivation, not information
about the person, and publishing it hands out the input to a correlation attack
against any other system using the same HMAC.

**A rate limit on a GET must be enforced INLINE.** `resolveRateLimitScope`
returns `null` for anything outside `MUTATION_METHODS`, so `rateLimit: { config }`
on a GET is a control that cannot execute — I shipped exactly that first, with
a docblock explaining the budget. The route now passes `rateLimit: false` and
calls `enforceRateLimit` itself. The Edge read tier is no help either:
`API_READ_LIMIT` covers `/api/t/**` GETs, not `/api/account/**`.

**`tsc` does NOT catch a wrong `select` key on the extended client.** Five
column names in the export were wrong (`tenantId` for `sellerTenantId`,
**`npm run typecheck` is COLD on purpose (#1829).** `tsconfig.json` sets
`incremental: true`, and with a `tsconfig.tsbuildinfo` present `tsc --noEmit`
reported **0 errors for a newly added file that had 12** — wrong props, a
`string` where a `Date` was wanted, and an argument in the slot that takes a
Zod schema, so an `Idempotency-Key` header was silently never sent. Deleting
the cache reported all twelve.

The only observation that separates "this file is clean" from "this file is
not being read" is a deliberate error: inserting
`const __probe: number = 'x';` and still seeing zero. So the default pays the
~2–6 minutes and matches what CI runs; `typecheck:fast` keeps the warm path
for a tight edit loop on files the cache already knows. A new file wants the
cold one.

`cohort` for `cohortKey`, …) and typechecked clean; they failed at runtime as
`PrismaClientValidationError`. Verify column names against the DMMF, not
against a green typecheck.

### P5.6b — erasure by pseudonymisation, and the row that deliberately survives

`deletionRequestedAt` → 30 days → `account-erasure-sweep` (daily 04:15 UTC) →
`eraseAccount`. Routes at `POST`/`DELETE /api/account/deletion` (#1597).

**The `User` row SURVIVES, and that is the Art 17(3)(b) ruling rather than an
oversight.** `ContentReport.reporterUserId` keeps pointing at it, so a
moderation history stays answerable and repeat-abuse detection survives a
re-registration — which means **erasure is incomplete**, and the privacy notice
says so in those words. What goes is the identifying content: `name` NULL,
`email` a tombstone at an unroutable domain.

**Writing `email` is what frees the address**, not an explicit
`emailHash: null`. `src/lib/security/pii-middleware.ts` derives
`data.emailHash = hashForLookup(data.email)` on every write that sets `email`,
so an explicit null there is dead code the middleware overrides — I wrote one,
and the test asserting the hash was gone received a hash of the tombstone
instead. Right outcome, wrong mechanism; the stored hash no longer matches the
original address, so the person may register again.

**Every erasable person column is REQUIRED**, so NULLing is not available. All
thirteen are `String` with no `?` — measured against the schema TEXT after a
DMMF probe reported them all nullable. That probe was reading `isRequired`,
which **Prisma 7 no longer emits**, so the property was `undefined` for every
field and the probe returned the same answer whatever it was asked. A uniform
answer across every input is the tell.

**Hence two actions on the TENANTLESS list, and the registry says which
applies where.** `DELETE_ROW` where the row has no meaning without the person
(credentials, cohort memberships, social blocks). `PSEUDONYMISE_COLUMN` where
the row is also somebody ELSE's record — a listing the farm still sells, a
conversation the counterparty is still in. The guard asserts every PSEUDONYMISE
target carries a tenant column, which is what makes "somebody else's record"
checkable. **The tenant-scoped list (2026-12-22) has five**: `DELETE_ROW`,
`NULL_COLUMN`, `KEEP`, and two that apply to one model each — `REVOKE_SESSION`
(`UserSession`: revoked and stripped of IP and user agent but KEPT, because the
session check reads a missing row as not revoked) and `END_MEMBERSHIP`
(`TenantMembership`, below). Address-keyed rows (outbox, invitations,
verification tokens) are deleted by EXACT lower-cased equality in SQL — never
`mode: 'insensitive'`, which compiles to ILIKE where `_` and `%` match other
people's addresses. `address-matching-and-erased-recipients` holds that, and
that no recipient read — in a job, the notification code or a usecase picking
OWNER/ADMIN members — returns an erased account. Audit rows still carry
member and invitee addresses after an erasure; that is a known gap, fixed
separately with read-time resolution. An erased account is refused by
`isAccountSuspended` (cookie and bearer) and by `/api/auth/me`.

**The pseudonym is per-user and RANDOM, not a shared `deleted-user`.**
`ExchangeThread` carries `@@unique([listingId, inquirerUserId])`, so two deleted
people who both enquired on one listing would collide on a shared value.
Generated at erasure time and stored nowhere, so those rows are anonymised
rather than pseudonymised.

**A channel post's FARM and a person's MEDIA go too (P11.9).** Pseudonymising
`ChannelPost.authorUserId` left `authorTenantId`, which renders a farm name that
can be a sole trader's own (OD2), and left every photo and voice note.
`clearAuthoredMedia` in `account-erasure.ts` NULLs `authorTenantId`, clears the
attachment columns on the person's channel posts and DMs (marking an
attachment-only row `deletedAt`, or the `*_says_something` CHECK refuses it),
and the bytes are deleted after COMMIT like the avatar. It runs BEFORE the
registry loop, which overwrites the columns it selects by.

**It works AROUND the hash chains.** `OrgAuditLog` and `PlatformAuditLog` are
`RETAIN_ONLY`: rewriting a row inside a chain breaks verification for every
entry after it, and `platform_audit_log_immutable` would refuse the UPDATE
anyway. #1597's real exit criterion is that the chain still verifies AFTER an
erasure, so the test runs `verifyPlatformChain` — and writes an entry FIRST,
because verifying an empty chain proves nothing. The verdict is
`{ intact, entries, brokenAt }`, not `{ valid }`.

**A blocked erasure is a RETRY, not a partial success.** `eraseAccount` is one
transaction and Postgres aborts on the first error, so tripping the last-OWNER
trigger rolls the whole thing back: `pseudonymisedAt` stays NULL and tomorrow's
sweep tries again — behind every request not yet refused, because the sweep
counts the refusal on `User.erasureAttempts` and orders by it (#2574). Catching per statement would need a savepoint per model and
would leave half-erased accounts — data still present, and nothing left saying
it should go.

**The freeze revokes sessions, which is what makes recovery coherent.** The
person signs in again and cancels explicitly; signing in does NOT silently
cancel, because a background session refresh would then undo a deliberate
request. Asking twice does not restart the clock, or nobody could ever be
deleted.

**`deletionRequestedAt` is SEPARATE from `suspendedAt`** though both withhold
something: the cause differs and so does the remedy. Collapsing them would send
an Art 17 statement to somebody who asked to leave, and would let a person
cancel their own suspension.

**The privacy notice is guarded against the registry.**
`tests/guards/privacy-notice-matches-erasure.test.ts` reads `RETAINED_MODELS`
and requires the notice to disclose the specific survival in BOTH locales,
because a notice and an implementation drift silently and the drift direction
here is "telling people their data was erased when it was not". It also pins
`{graceDays}` as an interpolation rather than a literal, so the notice and the
sweep cannot disagree about the date.

**A sole owner is offered a handover first (owner decision 2026-12-22, #3792).**
The only owner's membership row survives erasure (#3784 keeps it), so the
farm is left with no owner anybody can sign in as. An administrator can still
invite people and change roles, but nobody can appoint an owner.

`GET /api/account/deletion/farms` lists every farm where the caller is the only
USABLE owner. A suspended, leaving or erased co-owner does not count.
`POST /api/account/deletion/handover` makes a colleague owner and the caller
ADMIN. Four things hold that are easy to get wrong:
- **The promotion clears `customRoleId`.** A custom role would replace the
  OWNER role's rights. #3795 is the same gap in the two older promote paths.
- **Both membership rows are locked FOR UPDATE in id order** before the checks,
  so two handovers at once leave one owner. The caller's and the candidate's
  `User` rows are share-locked BEFORE them (#3815): `User` first, then
  memberships, is the erasure's order, and any transaction locking both takes
  it (`src/lib/db/user-row-lock.ts`). An audit insert locks the actor's row too.
  A verb that grants a membership then calls `refuseErasedAccount` on the locked
  row: the erasure may be what it waited for.
- **The farm's second factor is checked per farm** against the context's
  `mfaPendingTenantIds`, because a native bearer passes `getUserCtx` while still owing a farm's code
  (#3199).
- **A handover is permanent.** Cancelling the deletion does not undo it, and
  the web confirms it in a dialog that says so.
- **A farm whose factor is owed is flagged `needsSecondFactor`**, with no
  candidates, so a client asks for the code rather than saying nobody can take
  over. Presenting it works during the freeze (below).

The web screen (`DeleteAccountSection`, `/account/security`) renders the
notice's own `privacy.delete*` paragraphs, so the two cannot drift. Its confirm
is a typed word, because SSO and OAuth accounts have no password. A failed farms
check never blocks the deletion, and a 2xx request is never reported as "not
recorded". See
`docs/implementation-notes/2026-12-22-sole-owner-handover.md`.

**A sole ORG_ADMIN is offered the same (#3797).** `GET /deletion/farms` also
returns `organizations`, and `POST /api/account/deletion/org-handover` makes a
member an ORG_ADMIN beside the caller, who is NOT demoted. It goes through
`changeOrgMemberRole`, which locks the people, then the `Organization` row FOR
UPDATE (`src/lib/db/org-row-lock.ts`, #3924): creating a farm takes KEY SHARE on
that row through its foreign key, so a role change and a new farm each see the
other. Lock `User` before `Organization`, never after, and before an
organisation's log too: `appendOrgAuditEntry` takes the people it names, then
the chain, because the erasure writes there while holding the person.

### Erasing a deleted FARM — 30 days, and every farm column has a decided end

Owner decision 2026-12-23: a deleted farm is kept `FARM_RETENTION_DAYS` (30)
after `Tenant.deletedAt`, then erased for good by `farm-erasure-sweep`
(daily 04:50 UTC), **behind the flag `farms.erasure-sweep`**, default OFF and ON in
production since 2026-12-24 (owner). While OFF it only logs `farm-erasure-sweep.dry_run` with counts. Runbook, including
restoring a farm: `docs/runbooks/farm-restore.md`. Note:
`docs/implementation-notes/2026-12-23-farm-erasure-sweep.md`.

**A new model with a `*tenantId` column must be classified in
`src/lib/privacy/farm-erasure-registry.ts`** — `farm-erasure-registry-complete`
derives the population from the DMMF. The default is DELETE. An exception is for
a row that is also another farm's (strip) or a person's (clear), with a reason.
Never DELETE a `UserSession` there: a missing row reads as not revoked, and a
phone's refresh tokens cascade away with it.

- **The plant-protection diary is the one record of the farm's own kept** (owner decision
  2026-12-24), `FARM_DIARY_RETENTION_YEARS` (3) from the deletion, as ONE printed
  PDF in `FarmDiaryArchive`: global KEK, bypass-only, read by the operator command
  `dist/farm-diary.mjs`. `keepFarmDiary` runs before the first delete, and a
  diary it cannot save blocks the farm (`DIARY_NOT_SAVED`). Never move it later
  or let its failure pass: the farm's key goes at the end. It reads the `farm`
  scope of `gatherFarmRecord`, which has no row limit on purpose, and names the
  block and field on every row, because no other record is left to say where a
  treatment was. Expired copies go in the same job whatever the flag says.
- **It is many short transactions and must stay resumable.** `erasedAt`, written
  last after re-checking every table, is the only claim that a farm is gone.
- **A stored object goes before its `FileRecord`.** The row is the list of what
  is left to delete, so a failed deletion is found again.
- **A new table whose trigger refuses DELETE** calls `farm_erasure_permits(...)`,
  as `AuditLog`, `StockTransaction`, `LotLink` and the last-OWNER guard do. A
  migration that redefines one of those four functions must keep that call, or
  the erasure stops with `UNEXPECTED_ERROR`.
- **The farm's row stays as a tombstone** with both keys destroyed.
  `ensureTenantDek` refuses to mint a new one for it.

### #1655 — the freeze the privacy notice was already promising

`privacy.deleteRequest` tells people, in both locales, that asking to be
deleted means their account "stops being visible to other farms straight away".
**That sentence shipped in #1648 and was false.** The request wrote
`deletionRequestedAt`, bumped `sessionVersion` and revoked sessions — and
nothing read that column outside the erasure path, so ACTIVE listings stayed in
the marketplace, inbound inquiries kept arriving, and signing back in restored
full write access for the whole 30 days.

**#1597's three Exit criteria were all MET.** Export proven to include the T&S
rows, erasure with the chain still verifying, notice disclosing what survives.
The grace-period BEHAVIOUR — the owner's "frozen but recoverable: sessions
revoked, no new content" — was never on that list, which is how two thirds of it
went unbuilt with every check green. When a ruling picks a behaviour, put the
behaviour in the exit criteria.

**Two halves, two mechanisms:**

- **No new content** — `isDeletionPending` at the `withApiErrorHandling`
  mutation choke point, the seam P5.5a's slow mode already uses. Refuses with
  `ACCOUNT_DELETION_PENDING`, never `ACCOUNT_SUSPENDED`: the cause and the
  remedy differ, and a person who asked to leave must not be pointed at an
  appeal. Deliberately **not** in `getSessionOrThrow` — that choke point governs
  READS too, and both escape hatches resolve through it, so a check there would
  block the route out of the freeze.
- **Not visible to other farms** — `ExchangeListing.suppressedForDeletionAt`,
  set at request and cleared at cancel.

**`/api/auth/` is exempt by PREFIX; `/api/account/` by an explicit list
(P11.9).** Every route under `/api/auth/` is session lifecycle — `auth/logout`,
`auth/token`, `auth/token/refresh`, the four native sign-in POSTs — and a
forgotten opt-out would strand a person inside the freeze, so a prefix is the
right shape there. Write the trailing slash. `/api/account/` was a prefix too
until P11.9, and that exempted `PATCH /api/account/profile` (the display name)
and `POST /api/account/avatar` (the photo) — both shown to other farms, while
the notice promised the account had stopped being visible. Both are frozen
now; `src/lib/auth/deletion-freeze-exempt.ts` lists the account routes that
stay open as `[path, methods]` — the way out (`account/deletion`, both
methods), lifecycle (`sessions`, `passkeys`), private settings
(`language`, `bottom-tabs`, …) and REMOVING one's own data (avatar DELETE,
assistant memory). The inversion of risk is handled by
`privacy-notice-freeze-is-enforced`, which derives every account mutation from
the filesystem and requires each to be exempt there or named as deliberately
frozen, so a new account route fails CI until somebody decides.

**Three FARM routes are open too, and only those three (#3792):** POST on
`/api/t/{slug}/security/mfa/challenge/verify`, `/enroll/start` and
`/enroll/verify`. These are anchored, with one segment for the slug. A
person who asked to be deleted, signs back in, and whose farm REQUIRES a
factor, must present it before the cancel or the handover will run, since
both refuse `MFA_REQUIRED`. Freezing the code step trapped them. The farm's
MFA policy and removing an enrolment stay frozen.
`tests/unit/frozen-owed-factor-can-cancel.test.ts` runs the whole way out.

**`status: 'ACTIVE'` in the suppression's `where` is the correctness argument.**
The restore clears every row the column marks, so the suppression must mark only
rows it is responsible for hiding. A listing the seller had WITHDRAWN themselves
is left alone — otherwise cancelling resurrects listings they deliberately took
down, which is worse than the bug. And it is a separate column rather than a
fifth `ExchangeListingStatus`: reusing `WITHDRAWN` would destroy the information
the restore needs and conflate a platform action with a human one.

**Four reads had to be covered, not one.** The browse feed, the deep-link detail
read, the inquiry path and `openExchangeThread` — which filtered on `id` alone,
so a saved link could start a conversation against a hidden listing. All four
answer the SAME not-found a genuinely missing listing gets: naming the state
would disclose that the seller is being deleted. The browse filter goes **in the
`where`**, never a post-filter — that query takes `limit + 1` as its `hasMore`
probe, so dropping rows afterwards turns a privacy control into a pagination
bug (P5.2b's thread list carries the identical note).

**`isDeletionPending` fails OPEN on an unreadable Postgres — the opposite of
`isAccountSuspended`, deliberately.** P5.9's "failing closed is free" argument
does not transfer: that check guards a request that could not do its work
anyway, while this one runs before a handler that may be perfectly healthy.
Failing closed would refuse every mutation on the platform during a database
blip. The data is not erased for 30 days, so a missed block costs ~nothing and a
false block costs a field record.

**`requestAccountDeletion` now DELEGATES to `requestAccountDeletionOnTx`.** It
was a near-verbatim copy differing only in opening the transaction, so the
suppression would have landed on one path and not the other — a
moderator-driven termination freezing listings while a self-service request did
not. Both cache invalidations are **directly awaited after the commit**, not
`afterCommit`: these are bare `prisma.$transaction` calls, which open no scope,
and #1619 shipped exactly that mistake.

**The guard is on the OTHER AXIS from the existing one.**
`privacy-notice-matches-erasure` ranges over `RETAINED_MODELS` — what SURVIVES
— and was green throughout. `privacy-notice-freeze-is-enforced` ties the
grace-period claim to the enforcement as a BICONDITIONAL, so the notice and the
code cannot drift apart in either direction, and pins the seller's own
management view as deliberately UNfiltered.

**Still open: inbound messages on EXISTING threads.** Hiding the listings stops
new conversations, which is what the notice claims; a counterparty mid-
negotiation silently losing their correspondent is the #1325-shaped harm and a
separate product question. Tracked on **#2755** (closed) — #1655 built the freeze and
closed COMPLETED, so it is not where this is held.

### P5.8 — the triage alert, and why it is one mail per RUN

`notice-triage-alert` runs every 10 minutes and mails the DSA contact point
about notices awaiting triage (#1599). The queue is `alertedAt IS NULL`.

**ONE message per run, however many notices arrived.** `POST
/api/public/notices` needs no credential and `PUBLIC_NOTICE_LIMIT` is 10/min per
IP, so a per-notice email would let anyone send 600 messages an hour to the one
mailbox that has to stay readable during an incident. Batching is what makes
the alert survive the flood it is most needed during — and it is why this is a
JOB rather than an `afterCommit` hook on the notice write, which is otherwise
this repo's way to announce a write: `afterCommit` would be per-notice, and the
rate would be the attacker's to choose.

**The notice TEXT is never in the mail.** `ContentReport.detail` is encrypted at
rest, and a mailbox is outside that boundary; a moderator opens the console.

**`alertedAt` is reporter-visible and is NOT a triage clock.** Every column on
`ContentReport` is readable by its reporter (the arm is ROW-level), and this one
is acceptable on its own terms — it says somebody was notified, which Art 16
entitles a notifier to know. But P5's median-handling criterion runs from
`createdAt`, never from this column.

Where it runs TO was stated two ways in this repo — the `ModerationAction`
here and in the runbook, `StatementOfReasons.deliveredAt` in #1595's exit
criterion and the statements route. They are different duties (how fast we
DECIDE vs how fast the AFFECTED person is told why under Art 17) and neither
subsumes the other, so both are reported with separate denominators. See #1595.
Neither is the REPORTER being told: that is Art 16(5), `notice-outcome-dispatch`
stamping `ContentReport.outcomeNotifiedAt` (#3848). Its mail says whether we
acted and never names the measure, and it is not a `StatementOfReasons`, whose
body does.

**Nothing is marked until the send resolves, and nothing is marked at all while
`DSA_CONTACT_EMAIL` is unset.** The second half matters more than it looks: if
the unconfigured branch stamped rows, then configuring the address correctly
would silently skip every notice filed beforehand.

**`DSA_CONTACT_EMAIL` is PRESENT on the VM** as of 2026-10-13 (measured with
the PRESENT/ABSENT probe in `docs/runbooks/dsa-moderation-contact.md`), so
`/dsa-contact` renders a `mailto:` and a notice reaches a human — notice
`cr-16c17d7f`, delivered 21:30:04, operator-confirmed. This block said ABSENT
until then; the runbook carries the current status.

It is **not** a role mailbox and not on `agrent.bg`, which is a deliberate
unblock: #1760 — every `agrent.bg` recipient bounces, because the domain's MX
points at a host that is not where the mailbox lives and answers `550` for
every address, invented ones included. Three Art 16 alerts were stamped as
alerted and bounced before that was found, which is also what #1753 exists to
make visible.

**Two i18n traps, both hit while writing this.**

- **`env` from `@t3-oss/env-nextjs` is a Proxy with ZERO own keys.** Measured:
  `Object.keys(env).length === 0` while `env.DATABASE_URL` is a string. So
  `jest.mock('@/env', () => ({ env: { ...actual.env, X } }))` produces an EMPTY
  env — every variable reads `undefined` and Prisma falls back to port 5432. To
  override one key, wrap the real `env` in a `Proxy` and forward the rest.
- **`translateFor` is a simple `interpolate`, with NO ICU support.** An ICU
  plural comes back as the literal template, and the i18n drift check reads
  `{no urgent}` as a placeholder named `no`. Where a count needs grammatical
  agreement, put the number AFTER a label ("спешни: 1") — grammatical at any
  count in both languages, and the only option this interpolator supports.

### P8.1 — direct messages, and the policy rule that costs a whole feature to learn

Four tenantless models (#2795): `Conversation`, `ConversationParticipant`,
`DirectMessage`, `MessageReaction`. Schema only — P8's rule ships tables one
release before the code that writes them, so no route, usecase, UI or flag
lands with them.

**A POLICY ON A TABLE MAY NOT QUERY THAT TABLE.** The request rule — a stranger
gets one message until accepted — was first written as
`NOT EXISTS (SELECT 1 FROM "DirectMessage" ...)` inside
`direct_message_insert`'s WITH CHECK, reasoning that a WITH CHECK resolves its
own table through the SELECT policy and therefore does not recurse. Postgres
answers `ERROR: infinite recursion detected in policy for relation
"DirectMessage"` and refuses **every** insert, whatever the command. The same
rule is why `conversation_participant_select` admits the caller's OWN row only:
a policy admitting "every participant of a conversation I am in" must ask that
table whether I am in it.

So the invariant lives on `Conversation.lastMessageAt` — a REQUEST admits a
message while that column is NULL, and the sending write stamps it. **That
column carries a security property, not just the inbox sort**, and its docblock
says so, because a change that stopped stamping it would silently let a
stranger send without limit.

**What caught the recursion was a POSITIVE control.** All three `REFUSES …`
cases passed while the rule enforced nothing, because nothing could insert at
all. A suite of only-negatives would have shipped it green — the standing
reason every refusal here is paired with the same operation by somebody
entitled to it.

**A block is therefore NOT enforced in SQL.** With the participant policy
narrowed to the caller's own row, SQL cannot name the counterparty, so a WITH
CHECK asking "has the counterparty blocked me" is **vacuous** — the subquery
returns only the caller. A vacuously-true clause that reads as a control is
worse than none, so there is none; blocks are enforced in the usecase with
`personBlockExists`, and the silence is kept by the 404.

**A SECOND OWNER IS A FARM *OR* ANOTHER PERSON.**
`personal-data-registry-complete` proved "somebody else owns this row too" by
looking for a `*TenantId` column, which was sufficient while every shared row
in this product was commercial. A direct conversation's counterparty is a
person, named in `ConversationParticipant`, and these tables have no tenant at
all. Under the narrow property the only available classification was
`DELETE_ROW` — which the sibling assertion calls out by name as destroying "a
counterparty's conversation", so the narrow property would have forced exactly
the mistake its neighbour forbids. The widening is derived (a model qualifies
by hanging off `Conversation`), not an allowlist.

Erasure and export are both **driven by the registry** —
`account-erasure.ts` iterates it and resolves a delegate by camelCasing the
model name — so a registry entry wires both consumers with no code change.
That is the reason a new tenantless table holding a person id must be
classified in the same diff as its migration.

**`DirectMessage.body` is under the GLOBAL KEK**, with `ExchangeMessage` as the
precedent one axis over: a two-party row under either party's DEK is
unreadable by the other.

**Editing an already-applied migration does nothing locally.** `globalSetup`
runs `prisma migrate deploy` against a per-checkout base database and the
per-worker clone is TEMPLATE-copied from it, so a corrected migration whose
name is already in `_prisma_migrations` is skipped and the clone keeps the old
objects. Drop the objects and the migration row, then let globalSetup
re-apply — which is also a check that the file applies from scratch the way CI
will apply it.

### P8.2 — the DM API, and a trigger that works for the wrong reason

Nine operations over seven routes under `/api/social/` (#2796), gated on
`social.direct-messages`. The schema is P8.1 above.

**A message to a farm reaches that farm's ACTIVE OWNER** (owner ruling
2026-11-06). A handle names a FARM and a DM targets a PERSON; the tie-break
when a farm has several owners is the oldest membership, then id. Measured
2026-11-06: 4 farms have an active owner, none has more than one — so the
tie-break is for a shape the schema permits, not one the data shows.

**The resolution's bound is the ORDER of its reads**, and it has its own
`runWithoutRls` reason (`dm-recipient-resolution`). The PUBLISHED projection is
asked first, so an unpublished farm never resolves to a tenant at all —
reversing the first two reads turns it into a handle→tenant oracle for farms
that never chose to be public, which is exactly the coupling P6 kept `tenantId`
off `PublicFarmProfile` to avoid. Only a bare `userId` comes back.

**SENDING IS PRIVILEGED, AND A `SECURITY DEFINER` TRIGGER IS THE TRAP HERE.**
The WITH CHECK already encodes the request rule, so inserting under user
context looks right — but it cannot stamp `Conversation.lastMessageAt`, which
the rule reads, and a privileged write inside an open user-context transaction
is #1191's deadlock. A trigger solves that and **works for a reason not to rely
on**: the `role` GUC does NOT change inside a `SECURITY DEFINER` function
(measured — `current_user` becomes the definer, role GUC stays `app_user`), so
`superuser_bypass`'s `current_setting('role') != 'app_user'` never applies and
the write crosses RLS purely on the definer's `rolsuper`/`rolbypassrls`. The
test role is `super=true bypassrls=true`; production's app role was a superuser
too, and #4099 moves it to `agrent_app`, which is not. So the mechanism depends
on the app running as a superuser and breaks SILENTLY when that is hardened —
leaving a stranger able to send without limit. No such trigger shipped: no
function in `public` is `SECURITY DEFINER` (db-runtime-role runbook §2).

Do not reach for a `SECURITY DEFINER` trigger to cross an RLS boundary in this
repo. The bypass predicate reads a GUC the function does not change, so what
actually carries the write is a role attribute nobody declared.

**A block is enforced in the usecase, and SQL could not do it.**
`conversation_participant_select` admits the caller's own row only (forced by
the recursion rule in P8.1 above), so SQL cannot name the counterparty and a
WITH CHECK asking whether they blocked the sender would be **vacuously true** —
worse than no clause, because it reads as a control.

**`DM_OPEN_LIMIT` is 5 per HOUR, and the window is the lever.** The abusable
act is opening threads with people who never asked. `API_MUTATION_LIMIT`'s
60/min covers "one sender messaging 100 strangers" — P8's own criterion — in
under two minutes; slow mode's 15/min in about seven. A per-minute cap of any
size is defeated by patience. It bounds the CALLER rather than being a
`getBucket`: the harm is spread across 100 unrelated people, so there is no
shared resource to key on.

**Typing was deliberately absent until #2809 shipped the person channel.** The
bus addressed a (tenant, person) or the whole deployment, and a DM has no
tenant — a typing indicator is pure transport, so what cannot be delivered
cannot be built. `person:<userId>` is now that address, and live DM delivery
rides it. Typing itself is still unbuilt (it needs an ephemeral event the bus
does not persist, which is a product decision rather than a transport one), and
P8.9's "a block cuts the stream within 1s" now has the channel it needs.

**The block predicates live in `person-blocks.ts`**, moved there from
`exchange-messaging.ts` by this phase because that module owns `UserBlock`.
They work in both session contexts only because `UserBlock` carries an arm for
each — `user_block_select` and #1664's `user_block_select_actor` — so removing
the second as "redundant" now breaks TWO features, silently.

### «Видяно», and who writes without asking first (#3859)

**OD19 — receipts are on by default and symmetric.** `User.readReceiptsEnabled`,
`PUT /api/account/read-receipts`, `user.readReceipts` on `/api/auth/me`;
`readConversation` returns `readReceipt: { messageId, readAt } | null` for ONE
message, the newest of the caller's own that was seen.

- **`lastReadAt` is not the receipt and must never be shown.** It moves on every
  visit, so it would tell when somebody was last online, and it is the client's
  clock. The receipt is `receiptThroughAt` / `receiptAt` on the participant row,
  written by the server's clock the first time a message is passed.
- **Consent is asked when it is RECORDED and again when it is SHOWN**, in one
  function, `receiptsShared`: ACCEPTED, both switches on, no block either way,
  neither person awaiting deletion. Only a message the reader's cursor had NOT
  passed is recorded, so what was read with the switch off, or before receipts
  existed, stays untold. Accepting a request records what was read in it. A `null` never says why.
- **A client marks read only what was on the screen**: it sends the newest shown
  message's own `createdAt`, in a visible tab. The web marked on arrival until
  this, while opening at the OLDEST message.

**OD13 — an active member of a VERIFIED farm writes directly.** The server opens
the conversation as `ACCEPTED`; `direct_message_insert` is unchanged and there is
no second rule in the send path. It needs `tenantSlug`: verified is the farm the
person speaks AS, not any farm of theirs. Blocks and `DM_OPEN_LIMIT` come first.
Opening again promotes only the caller's OWN waiting request, sent as that same
farm. `Conversation.openedDirectly` keeps it apart from a conversation somebody
agreed to: its opener sees no «Видяно» until the other person has written.

**On the web a reaction's control stays visible on a coarse pointer**, unlike the
swipe-backed reply: Android takes a long press on text for selecting it.

### P8.5 — one inbox, and why it is TWO queries where the phase says one

`listInbox` plus `GET /api/social/inbox` (#2799). Two Prisma reads over
`Conversation` and `ExchangeThread`, merged on one `(lastMessageAt, id)` keyset
that serves both because both are ordered that way.

**A raw `UNION` cannot decrypt, and that is the deciding fact.** Bodies are
encrypted and the Prisma client extension is what decrypts them, so a raw read
returns the envelope — both DM suites assert `$queryRawUnsafe` on
`DirectMessage.body` matches `/^v[12]:/`. An inbox preview built that way
renders `v2:…` to the operator and trips #2814's ciphertext-egress detector on
the way out. A `UNION` would also be a SECOND SPELLING of the exchange block
filters, which is the #1664 class, and a divergence there is a disclosure
rather than a wrong sentence.

So the phase's "one query" is honoured where it matters — **no per-farm loop,
one pagination** — and not literally. Do not "fix" this into one statement
without re-reading those two paragraphs.

**`...before` beside a sibling `OR` SILENTLY DROPS THE CURSOR.**
`keysetBefore` returns `{ OR: [...] }`, so a second `OR` key in the same object
literal replaces it and every page returns page one. `listExchangeThreads`
carries the note; P8.5 shipped the bug in its first draft and both `where`
clauses are built on `AND` now. Any keyset query in this repo that also needs
an `OR` must use `AND: [before, { OR: … }]`.

**`none: { userId: { notIn: blockers } }` empties the whole list.** It excludes
every conversation having any participant who is not a blocker — which includes
the caller. The correct form is `{ in: blockers }`. The failure is silent: an
empty inbox is indistinguishable from having no conversations, which is why the
blocking test asserts an innocent row is PRESENT in the same breath.

**The inbox is PERSON-scoped, including its exchange half.** A row appears when
the caller is a PARTY — `inquirerUserId`, the listing's `sellerUserId`, or a
participant row. It deliberately does NOT reproduce
`exchange_thread_audience`, which also admits either farm's OWNER/ADMIN, so an
owner does not see a colleague's exchange thread here. The tenant-scoped
exchange inbox is untouched and remains the place for that. Starting narrow is
the reversible direction; widening later is additive.

**`awaitingMyAnswer` is `boolean | null`.** `false` on a request the caller
opened — waiting for an answer is not owing one — and `null` on an exchange
row, because the exchange has no request state and `false` there would read as
"already answered".

### Who a DM is from — one attribution rule for channels and DMs (2026-12-22)

Owner ruling 2026-12-22: a direct message, its header and its inbox row show
the sender's PUBLISHED `PersonProfile.displayName` plus the farm they speak AS
in that conversation, or the farm alone, or a neutral «Потребител» / "Member".
**Never `User.name`**, never an id and never an empty header. The DM push stays
neutral, so it needs no rule.

**There is one spelling, `usecases/person-attribution.ts`.** It holds the
published-name read, the farm-name reads (registered and published), the
`farmLabel` rule and the acting-farm check (ACTIVE
membership of a live tenant, else `NOT_A_MEMBER_OF_THAT_FARM`). Channels'
author line delegates to it. A third surface that names a person calls it; it
does not copy it. `PersonProfile` has RLS DISABLED, so `published: true` is the
only thing withholding a name.

**A farm is NAMED by its PUBLISHED public name, not `Tenant.name`.** The
registered name of a sole trader is often the person's own (OD2), and the
public page withholds it on purpose. So `farmLabel` in the shared module takes
an explicit `writerSpokeAsFarm`: the published name whenever the page is live
(`FarmBrand.published` AND a `PublicFarmProfile` row), else the registered name
only for a person who has WRITTEN in that conversation, else null. A recipient
reached through a handle who has not answered is never shown by the registered
name, including after the page is withdrawn. Channels keep showing the
registered name; their author always wrote as that farm.

**`counterparty.userId` is null while you opened the conversation and the
other person has not written.** Otherwise a handle gives a stranger the
owner's id, and with it their avatar. A block takes its target from a message.

**A person awaiting deletion has no published name.** `resolvePublishedNames`
filters on `deletionRequestedAt: null`, which covers channels and DMs alike. The
#1655 notice says they stop being visible at once, and cancelling restores the
name.

**The farm is `ConversationParticipant.farmTenantId`, and the first write wins.**
- At open, the opener's farm comes from the optional `tenantSlug`. The
  recipient's farm is the farm whose handle was used.
- On a send (text or photo), the caller's OWN row is filled only while it is
  NULL. `recordActingFarmOnce` writes with `farmTenantId: null` in the `where`,
  and that is the whole rule.
- Reopening the pair through another handle, or as another farm, changes
  neither row. Nothing overwrites a recorded farm, so a person who leaves a
  farm is not relabelled.

**The identities are read PRIVILEGED, after visibility.**
`conversation_participant_select` admits the caller's own row only, so the
other person's farm needs the global client. `resolveConversationIdentities`
therefore runs only on conversations the caller is already allowed to see:
after `assertMaySeeConversation`, or the inbox's own block-filtered query. A
blocked person's responses are unchanged. It takes a FIXED three statements
per inbox page, never one per row, and
`tests/integration/dm-sender-identity.test.ts` counts that at the driver.

**A deleted DM keeps `sender`**, unlike a hidden channel post's `author`. The
header already names the other person, so withholding it would hide nothing.
Erasure NULLs `farmTenantId` (`clearAuthoredMedia`), and the export carries it.

### P8.3 — the chat primitives, and the row list that makes windowing possible

Five components under `src/components/chat/`, one hook, and one optional prop
added to the Epic 68 primitive (#2797). Presentational only — P8.4 mounts them.

**`MessageTimeline` FLATTENS messages into a row list**, and that is the shape
everything else follows from. react-window addresses rows by INDEX, so a nested
"day → messages" tree has no index to address; day pills and the «Нови
съобщения» divider therefore become rows alongside the bubbles, and the plain
and windowed branches render the identical list. `buildTimelineRows` is
exported so the grouping and divider rules — the actual deliverable — are
asserted on the row shape rather than inferred from the DOM, where "grouped"
and "the sender label happened to be undefined" look the same.

**`VirtualizedList` gained `dynamicRowHeight`, and `itemSize` became
optional.** A chat bubble's height is neither fixed nor a deterministic
function of its index — it depends on how its text wraps at the current
width — and react-window absolute-positions rows from the height it is given,
so an estimate is not a near-miss but overlapping rows. It stayed INSIDE the
primitive because `react-window@2.5.3` exports `useDynamicRowHeight`, `List`'s
`rowHeight` accepts the object it returns directly, and that object measures
through `observeRowElements`, which `List` owns — so the extension forwards one
value and changes nothing about the `renderItem` contract. Epic 68's two-seam
rule therefore holds: `virtualized-list.tsx` and `virtual-table-body.tsx` are
still the only importers of the engine. Do not reach for `useDynamicRowHeight`
at a call site.

**ONE threshold, mirroring `DataTable`'s raised 1000** (owner ruling
2026-11-07) — `virtualize?: boolean | { threshold: number }`. A farm with
1,200 messages in a thread and a farm with 1,200 journal rows are the same
problem, and two thresholds is how one of them drifts. Below it the rows are
plain DOM, which keeps find-in-page working on every normal thread.

**The divider's position is a PROP the caller holds still.** If the timeline
derived `firstUnreadId` from `lastReadAt`, marking the thread read while the
operator is looking at it would make the divider vanish under their eyes.

**Grouping is by (sender, day), and the day half is not redundant.** A day pill
sits between two messages either side of Sofia midnight, and a grouped bubble
renders with no sender label and tight spacing — so grouping across a visible
date boundary would read as one continuous run. The divider breaks a run for
the same reason. `chatDayKey` pins `Europe/Sofia` explicitly, so the one test
that would catch a `toISOString().slice(0, 10)` rewrite uses an instant whose
UTC day and Sofia day DIFFER; every other case in the suite passes either way.

**`modifier: 'auto'` means ⌘/Ctrl+Enter sends on EVERY device.** It does not
branch on the pointer, and an earlier docblock here claimed it did. A phone's
return key carries no modifier, so on a phone the send BUTTON is the only way
to send — which is why it is always rendered and merely `disabled` while the
body is blank, rather than appearing on the first keystroke and moving the
layout under the thumb that is typing.

**`useKeyboardInset` is the repo's first and should stay its only
`visualViewport` reader.** The LAYOUT viewport does not shrink when the soft
keyboard opens; the VISUAL one does, so the inset is `innerHeight -
(vv.height + vv.offsetTop)` and nothing in CSS reports it —
`env(safe-area-inset-bottom)` is the home indicator, not the keyboard, and
conflating them puts the composer 34px up on a device with no keyboard open. A
second listener computing its own answer is how two parts of one screen
disagree about where the keyboard is. Absent API ⇒ zero inset, which is the
safe direction: a missing inset leaves the composer where every desktop
browser puts it, a wrong one puts it mid-screen.

**Two mutations survived a green suite here, and both are the same class.**
Removing the negative-inset clamp reddened nothing, because CSS forbids
negative padding and jsdom's CSSOM DROPS the declaration — the assertion was
grading the browser's sanitisation, and it reads the hook's value now. And a
fixed `itemSize` in place of `dynamicRowHeight` produces byte-identical DOM
under jsdom, which has no layout engine, so that one property is asserted on
the SOURCE (the `take: limit + 1` precedent from P8.2). **When a rendered
assertion passes through a DOM or CSS layer that can normalise your value, ask
what the assertion would say if the code were absent.**

**Calling `onSend` inside a `setState` updater fires it TWICE.** The first
draft read the body inside `setBody((current) => …)` to dodge a stale closure.
There is no stale closure — every keystroke re-renders and re-attaches
`onKeyDown` — and React 19 invokes updaters twice precisely to surface that
impurity.

**The long-press reaction gesture is on the BUBBLE, and it is never the only
way in.** A long press targets one message, so putting it on the scroll
container would mean hit-testing to find out which bubble was held.
`useLongPress` (new, in the Epic 60 barrel beside `usePullToRefresh`) attaches
on `(hover: none), (pointer: coarse)` — the SAME query string as
`tooltip.tsx`, so one answer governs every touch affordance rather than two
that can disagree — cancels on drift, release, pointer-cancel or scroll, and
calls `preventDefault()` NOWHERE, because #449 put it on a tooltip trigger's
`onPointerDown` and made every wrapped link inert on touch.

`<SwipeRow>`'s rule comes with it and is the part to keep: **a gesture is an
enhancement over a control, never the control.** A gesture is invisible to a
keyboard and to a screen reader, so the same callback also sits on an
`<IconAction>` that is in the DOM whether or not anybody pressed anything —
`opacity-0` and revealed on hover or focus, because `hidden` is not tabbable.
A new gesture in this product owes its rendered test a coarse `matchMedia` AND
an assertion that the keyboard path exists.

**Swipe-to-reply is absent because the SCHEMA has no reply target.**
`DirectMessage` carries no `replyToMessageId`, and P8 ships schema a release
ahead of the code that writes it, so that is a later phase rather than
something to work around in a component (#2829).

**A chat timeline is the only surface in the product that grows at the TOP, and
that is where `<VirtualizedList>`'s rule 4 runs out.** react-window v2's
measurement cache is keyed by INDEX (`getRowHeight(index)` /
`setRowHeight(index, size)`) and v2 REMOVED `itemKey` — the primitive still
accepts the prop and ignores it — so prepending older messages re-points every
cached height at a different message. The NODE BUDGET survives (measured: 1,200
rows paged up three times by 200, ≤30 rendered nodes every time), but the
estimated extent of the content above the viewport is wrong until it has been
scrolled through, so a prepending caller owes its own scroll anchoring. See
`docs/list-virtualization.md` → "Measured heights and a list that grows at the
TOP"; #2826 tracks it as a P8.4 prerequisite.

**«Нови съобщения» did NOT already exist**, though #2797 says it did. The four
existing values are «Съобщения»; measured 2026-11-07. Before reusing a string
on a phase note's word, grep the catalogues for the exact value.

**A DEAD module-level selector is EXTRACTED, not deleted.** `Selector teeth`
reported `ui-hooks-barrel.test.ts`'s `slugToHookName() → return '' SURVIVED`
when P8.3 touched the hooks barrel and pulled that guard into the audit
population. Deleting the dead function was the obvious fix and CI refused it
too: with **no** module-level selector a file becomes `NOT AUDITED`, and that
population has a CEILING — the count went 200 → 201 and
`selector-teeth-reports-its-denominator` failed, naming the rule ("a guard
whose selecting happens inline inside `it()` cannot be mutation-audited, so it
passes whether or not it selects anything").

Extracting the derivation instead exposed what deletion would have buried: with
`expected = ''` the export regex degrades to `export \{[^}]*\}`, which matches
any re-export block, and `toContain('')` is trivially true — so that guard
could never fail on a WRONG hook name. It carries a control on the derivation
now (`expect(expected).toMatch(/^use[A-Z][A-Za-z0-9]*$/)`), which is the
"control proving its selector can select" the tool's own message asks for.
**A SURVIVED selector is a question about the ASSERTIONS, not only about dead
code**: ask what the assertion would say if the selector returned nothing, and
if the answer is "still pass", the teeth are missing whether or not the
function is reachable.

### P8.4 — direct messages live on the EXCHANGE messaging screen, and the gate is a disjunction

Owner ruling 2026-11-07, two parts: **«Съобщения» stays with the exchange**
("no need of a duplicate, only exchange stays") and **DMs go INTO that
surface**. So there is **no `/messages` route and no new bottom-bar tab**, and
`/t/{slug}/exchange/threads` is the one inbox (#2798). A DM conversation is
`threads/dm/{conversationId}` — a STATIC segment beside the existing
`[threadId]`, which Next resolves first, so neither route inspects the other's
ids.

**#2798's premise was WRONG and that is why the ruling was needed.** It says
P8.5's merge dissolves the name collision. Measured: it does not.
`listInbox` is person-scoped and deliberately does not reproduce
`exchange_thread_audience`, so the tenant-scoped exchange inbox was always
going to persist alongside it. Both surfaces exist; only one may carry the
name.

**THE PAGE GATE IS A DISJUNCTION, NOT `requireModule`.** It used to be
`requireModule(ctx, 'EXCHANGE')`, which is right for exchange threads — the old
docblock's reason was "a thread only exists because two farms are negotiating on
the marketplace" — and **wrong for a direct message, which depends on no
module**. Left alone, a farm that switched the marketplace off would lose its
direct messages, and because the gate REDIRECTS the symptom is "my messages
vanished" rather than an error. Measured on production first: **3 live tenants,
0 with customised `TenantModuleSettings`, so 0 with EXCHANGE off** — it costs
nobody today, which is why it would have shipped. Each half now gates on its
own condition (`isModuleAvailable(EXCHANGE)` for threads, the
`social.direct-messages` flag for DMs) and the original redirect fires only
when NEITHER is available. Do not "simplify" it back, and do not relax the
module gate wholesale instead — that opens exchange threads to a tenant whose
plan excludes the marketplace.

**`listInbox`'s exchange half must NOT back this screen.** Using it is the
tidy-looking regression: it admits the caller only as the inquirer or the
listing's `sellerUserId`, while `exchange_thread_audience` also admits either
farm's OWNER/ADMIN — so an owner would silently STOP seeing a colleague's
negotiation, on a change meant to add DMs. The screen keeps its own
tenant-scoped query and takes `?source=dm` from the social inbox.

**`?source` is a DISCLOSURE lever, so an unrecognised value is a 400.** A
fallback to "both" would add person-scoped exchange rows beside the
tenant-scoped ones the screen already fetched — the same thread twice, from two
audiences that disagree about who may see it. `tests/unit/social-inbox-source-param.test.ts`
asserts `listInbox` was NOT CALLED on a refusal, not merely the status.

**A DM list is identical under every farm.** The route is `/t/{tenantSlug}/…`
and a DM has no tenant, so a member of three farms sees the same conversations
under all three. Raised before the ruling and chosen anyway — do not try to
scope it, because the DM policies key on `app.user_id`, which
`runInTenantContext` does not set (#1664).

**The read cursor is FROZEN on the first payload.** The screen marks itself read
on arrival, so a divider derived from live data vanishes under the reader a
moment after they get there.

**Two mutations survived that suite's first green run**, both on the properties
its docblock argues hardest for, and the shapes recur:

- *"marks read once per conversation"* — the rerender passed the SAME `data`
  object, so `useEffect`'s `[data, path]` deps never changed and React did not
  re-run it. **A rerender with an unchanged dependency does not exercise an
  effect's guard.** A real poll parses new JSON; the fixture must too.
- *"the divider is frozen"* — the suite never asserted the divider, and
  `lastReadAt` never moved, so recomputing gave the same answer. It now moves
  the cursor past the unread message between renders, with a control asserting
  a caught-up reader gets NO divider — otherwise "always on" satisfies the
  freeze.

**Reporting a DM IS offered, per message, and it is the one subject kind that
checks WHO IS ASKING (#2833).** It was not until 2026-11-08: `captureSnapshot`
resolved `MESSAGE` against `prisma.exchangeMessage`, so a notice about a direct
message filed with `SUBJECT_NOT_FOUND` evidence — and the response discloses
nothing about the subject by design, so the reporter could not tell that from
success.

`DIRECT_MESSAGE` is a SEPARATE kind from `MESSAGE`, not a widening of it: the
two live in different tables under different policies (`ExchangeMessage.body`
is per-tenant DEK, `DirectMessage.body` is under the GLOBAL KEK), and a
resolver trying both would be guessing which table an id belongs to. Same
reasoning as `ACCOUNT`.

**The capture asserts the reporter is a PARTICIPANT, which no other kind has
had to do.** Every other subject is something the reporter could see anyway — a
listing is public, an exchange message is in a thread they are party to. A DM
is not, and `captureSnapshot` runs PRIVILEGED, so without that check a crafted
id pulls two strangers' private conversation into the moderation queue and the
reporter gets the same `{ id, RECEIVED }` either way: the notice form becomes a
read oracle whose answer is delivered to a moderator. The metadata is read
WITHOUT the body first, so a non-participant never causes the plaintext to
exist rather than having it decrypted and discarded.

**The anonymous Art 16 route refuses this kind outright**, in its own uniform
`invalid_request` shape rather than a code of its own — a distinct code would
confirm that the kind exists and is merely not accepted there. It has no
principal to check participation against, and a private message is not
publicly accessible content, so the Art 16 duty does not reach it.

**A moderator cannot REMOVE a direct message** (owner ruling 2026-11-08):
suspension is the remedy. `DirectMessage` carries no `removedByModerationAt`,
and `DIRECT_MESSAGE` is deliberately absent from `REMOVABLE_SUBJECT_KINDS` —
which `assertPerformable` enforces. That absence is held by
`tests/guards/dm-is-reportable-not-removable.test.ts` and NOT by the
behavioural suite, measured: adding the kind to that list leaves all nine cases
of `moderation-content-removal` green, because `removeSubjectOnTx`'s `default:`
arm throws the identical code. Two deliberate layers, one observable — so the
outcome and the ruling need separate probes.

The control is PER MESSAGE (a notice names one message) and the gating lives in
`MessageBubble`: never on your own message — `remove` is the control for
that — and never on a deleted one. A caller passes the callback
unconditionally.

**«Заявки» is spoken for.** Owner kept `exchange.nav.myInterests` as «Моите
заявки», so a DM request bucket cannot take that noun. The row carries a
phrase («Чака Вашия отговор») instead, and a named bucket needs a ruling.

### P8.6 schema stage — a nullable `body`, one photo, and the guard that moved the link cards

Schema only (#2800), P8.1's rule. `DirectMessage.body` is **nullable** and the
table carries `attachmentKey` / `attachmentMime` / `attachmentBytes` /
`attachmentSha256`, a CHECK and a partial index. Two owner rulings
(2026-11-07): **a photo alone is a complete message**, and **one photo per
message** — so columns, not a link model, because several photos are several
messages.

**NULL and `''` now mean different things in `body`, by accident of history.**
`deleteDirectMessage` writes `''` to destroy the plaintext while keeping the
row, so NULL means "photo-only" and `''` means "retracted". **Read
`deletedAt`, never the emptiness of the field.** The widening is safe because
`encryption-middleware` returns early on null on the encrypt path AND both
decrypt paths — checked, not assumed — and because `DirectMessageView.body`
was already `string | null` for a deleted message.

**A DM photo is the RECORD-LESS upload class, and `FileRecord` is why.**
`LogEntryFile` is the in-repo attachment precedent and it links to
`FileRecord`, whose `tenantId` is NOT NULL — a direct message has no tenant.
Inventing one (the sender's farm) would file a person-scoped photo as a farm
record and then hide it from a recipient in a different tenant, because
`FileRecord` is RLS-scoped by tenant. So: `scanOrRefuse` BEFORE the write (no
download gate to defer to) and an egress route that authorises by
**participation**.

**The CHECK's `deletedAt` arm is load-bearing.** The code stage must clear
`attachmentKey` on delete so a retracted photo stops being served, and a
deleted photo-only message then has nothing left — without that arm the
database would refuse the clearing and the DELETION would fail rather than the
photo stopping.

**DECLARING A FIELD ENCRYPTED CREATES A SANITISATION OBLIGATION, so the
link-card columns moved out of this stage.** They were here, with `linkTitle`
/ `linkDescription` in `ENCRYPTED_FIELDS`. `sanitize-rich-text-coverage`
refused it: a declared field must be sanitised BY NAME at its write path, and
`RICH_TEXT_COVERAGE` points `DirectMessage` at `direct-messages.ts`, which P8.2
made a live writer — a schema-only stage has no write path to sanitise in, and
`SEAM_COVERED` verifies a seam that exists rather than promising one. Shipping
the columns unencrypted "for now" is worse in the direction that matters, so
they land WITH their writer. **That is a deliberate weakening of
schema-a-release-ahead**: the rule exists so a NEW TABLE precedes its writer
and a rollback stays safe, and an additive nullable column on an existing table
carries neither risk.

**`attachmentKey` is credential-SHAPED and excused, not redacted.**
`audit-redaction-covers-the-schema` flags any `*Key` column. It got its own
entry rather than joining `pathKey` / `storageKey`, whose stated reason is "a
stable slug chosen by the tenant" and describes neither: this is a generated
locator that authenticates nothing, because the egress route authorises by
participation rather than by possession of the key.

**Every new column on these tables needs a counterparty-safety note.**
`conversation-columns-are-counterparty-safe` (#2807) fired on all four
attachment columns, which is exactly its job: the policy is ROW-level, so the
other party reads every column of the row.

**Two false negatives from this stage, both worth knowing:**

- **Probing `DATABASE_URL_TEST` reported the CHECK constraint ABSENT while the
  suite asserting its refusal was passing with SQLSTATE 23514.** jest's base is
  a per-checkout `agri_saas_test_<hash>`; three such databases existed and only
  one had the migration. **The contradiction is what caught it** — a single
  ABSENT reading, believed, sends you to debug a migration that applied fine.
  See [[agri-saas-test-db-reader-writer-split]].
- **A fixture wrote through `new PrismaClient(...)` and asserted its own
  plaintext.** That client carries no `$extends` encryption layer, so nothing
  was encrypted and the failure read as a broken MANIFEST rather than a broken
  fixture. An at-rest assertion needs two clients: the extended one writes, a
  bare one reads the column back.

### #2782 — the publish prompt, and why "once" is a column

Owner ruling 2026-12-20: every new farm is asked ONCE to publish its public
profile — a skippable last step in the `/start` wizard and a dismissible card
on the dashboard. Members-only stays the default (OD3); the prompt never
publishes on its own.

**"Once" is `TenantOnboarding.publicProfilePromptDismissedAt`, written by BOTH
declines.** Skipping the wizard step writes it, so the dashboard does not ask a
farm that just said no. It is per FARM and server-side (`PUT
/farm-brand/prompt`), never localStorage: an owner on a second device must not
be asked again. The card also disappears once `FarmBrand.published` is true.

**There is no second publish path.** The wizard step calls the editor's four
`farm-brand` writes in the editor's order (`src/lib/public-profile/publish-client.ts`)
— content, handle, consent, publication — because consent is a legal artefact
recorded against `CONSENT_TEXT_VERSION`, which now lives in
`src/lib/public-profile/consent.ts` so both surfaces record the same version.
The dashboard card links to `/admin/public-profile` rather than publishing.

`shouldPromptPublicProfile` answers `false` (not a refusal) for a non-admin,
because every publish write is `assertCanAdmin`, and for a flag that is off,
because a prompt toward a dark surface advertises it. Funnel counters:
`profile_prompt_shown`, `profile_published` — no ids.

### The public-profile logo — and no photographs, by one constant

The editor at `/admin/public-profile` uploads a LOGO (`PublicProfileLogoField`)
and nothing else. **OD53** (2026-12-21, `docs/adr/0002`) ruled that farm images
ship with consent v3. Asked afterwards whether that text should name the logo
and photographs, the owner answered on 2026-12-22: **"Only the logo, no photos
for now".** The
upload is the existing `POST /farm-brand/media` (scanned, EXIF/GPS stripped,
raster only), then `PUT /farm-brand` with `logoMediaHash` alone. Removal goes
through the undo toast. Logo writes run one at a time, and the removal's
commit re-reads the current logo when it runs, so a logo saved during the
window survives its predecessor's removal. A new logo whose save FAILS does
not cancel that removal, because the old logo is still public.

**The upload refuses what it could not publish safely**, before anything is
written: multi-page/animated images (`IMAGE_ANIMATED_NOT_ALLOWED` — the
stripper passes those through unstripped), `INFECTED` (`UPLOAD_INFECTED`), an
unservable verdict (`UPLOAD_SCANNER_UNAVAILABLE`) and `SKIPPED`, which means
nothing scanned the bytes (`UPLOAD_UNSCANNED_ON_PUBLIC_SURFACE`, the rule
`scanOrRefuse` applies to a public surface). Production runs
`AV_SCAN_MODE=strict` with ClamAV. Both readers select only servable scan
statuses. The logo is published as its 440px thumbnail.

**`images.unoptimized` is load-bearing.** With the optimiser on,
`/_next/image?url=/api/public/media/{hash}` cached a copy for up to a year
that outlived the logo's withdrawal. Both media routes answer `no-cache` with
the hash ETag, and the 304 comes only after the authorising read.
`next-image-optimizer-disabled` holds the setting.

**Photographs are off by ONE constant, `FIRST_CONSENT_VERSION_NAMING_PHOTOS`
(`null`) in `src/lib/public-profile/consent.ts`.** While it is `null`:
- `projectionPayload` publishes `photoMediaHashes: []` under EVERY consent
  version, so `/api/public/media` serves no photograph;
- `PUT /farm-brand` REFUSES a non-empty `photoMediaHashes` with
  `FARM_BRAND_PHOTOS_UNAVAILABLE`. It refuses rather than stores-and-withholds,
  because a 200 would tell a client its photograph is on the page. `[]` is
  accepted and clears stored ones;
- rows that already hold photo hashes keep them, unpublished, and the draft
  reports them with no URL.

Turning photographs on means setting that constant to the version of a NEW
consent text that names them, in the same change that writes the text and bumps
`CONSENT_TEXT_VERSION`. Never set it on its own. The gallery mechanism (thumbnails,
order, the eager first row) is intact and pinned by tests that switch the
constant on locally. `scripts/seed-lighthouse-media.mjs` seeds the logo and
no photographs, the page the product serves; the ceiling comes back with them.

A consent `textVersion` NEWER than `CONSENT_TEXT_VERSION` is refused
(`FARM_BRAND_CONSENT_VERSION_UNKNOWN`): it would pre-approve whatever a future
text names. An OLDER one is still recorded, truthfully, and withholds the logo.

**`CONSENT_TEXT_VERSION` is `v3`, and the logo crosses only under v3 or later.**
v1 and v2 never named it. `projectionPayload` withholds it unless
`consentCoversLogo(consentTextVersion)` holds. The check runs in the one
projection writer, so no client can publish a logo under an older agreement. A
v2 farm stays PUBLISHED with its text and without its logo. Nobody is
unpublished by the bump. The draft reports `logoWithheld`, and the editor offers
the consent panel. Recording consent on a published farm REPROJECTS at once, so
v3 brings the logo back with no publish call. Re-consenting to an older text
takes it down again.

**The editor previews through `GET /farm-brand/media/{hash}`, not the public
route.** `/api/public/media/{hash}` answers only for a hash a PUBLISHED
projection references. Through it, a just-uploaded logo, an unpublished page and
a withheld logo would all show as broken boxes. The owner route authorises by
OWNERSHIP (tenant RLS plus an explicit `tenantId`, `domain: farm-media`,
`STORED`). It is scan-gated and raster-only, and it answers `private, no-cache`.
Another farm's hash and a made-up one get the same 404.

**An image nothing uses is deleted after 30 days (#3806), once switched on.**
`farm-media-retention` (daily 04:45 UTC) dates an unused image in
`FileRecord.unusedSince` and deletes it `FARM_MEDIA_UNUSED_DAYS` later; until
the flag `farms.unused-media-deletion` is on it only dates and counts. A new
column that names a `FileRecord` by id goes in its `FILE_REFERENCES`, and any
new way to put a stored hash on a page must call `assertPublishableMediaHashes`
in the same transaction: that lock is what stops the job deleting the image
being saved. Note: `docs/implementation-notes/2026-12-26-unused-farm-media.md`.

**Rollback:** the code before #3802 publishes both columns whatever the consent
says, so before a revert clear every stored `photoMediaHashes` and the
`logoMediaHash` of every farm whose `consentTextVersion` is below `v3`. The SQL
is in `docs/implementation-notes/2026-12-22-public-profile-logo.md`.

### #2772 — the share kit, and why a listing shares its FARM's page

Owner ruling 2026-12-20: **share kit only**. There is no `/go` resolver; do not
add one on the strength of this section.

**`/f/*` IS claimed in the AASA file**, and this paragraph said the opposite
until 2026-12-21. The claim returned on 2026-11-12 (owner ruling, once
agrent-ios#538 shipped `PublicFarmView` and its `onOpenURL` route), with
`/f/*/opengraph-image` excluded first so crawlers still get the image. The live
document at `https://app.agrent.bg/.well-known/apple-app-site-association`
lists `/f/*/opengraph-image` (exclude) and `/f/*`, matching
`APPLINK_COMPONENTS` in `src/lib/ios/app-site-association.ts`, whose docblock
carries the history. Read that constant, not this sentence, for the current
claim.

**ONE panel, `src/components/share/ShareKitPanel.tsx`, on three surfaces**: the
public page `/f/[handle]`, the profile editor once published, and an exchange
listing's Sheet. Native share (only after mount, only where `navigator.share`
exists), Viber, WhatsApp, copy, a QR of the url, and the A6 card where the
surface has one. Every message comes from `@/lib/public-profile/share-links`
(`shareKit` / `shareKitForMessage`), so a forwarded link and a printed QR cannot
disagree. **`viber://forward` is an anchor and never passes through
`httpsUrl()`** — that helper would correctly refuse a scheme link.

**The panel imports almost nothing, because `/f/[handle]` is checked for it.**
`check-public-chunk-payload.mjs` fails the Lighthouse `public-farm` leg when a
provider-only library reaches that page, so the panel takes its labels as
STRINGS (resolved server-side there), uses `buttonVariants` on plain elements
rather than `<Button>` (which imports `Tooltip`, i.e. Radix), shows "copied" in
its own label rather than a toast, and imports `useCopyToClipboard` from its
FILE rather than the hooks barrel. A `useTranslations` call added to it would
pull the next-intl client runtime onto the anonymous page. Its copy lives in
the `shareKit` namespace in the PUBLIC bundle, which the app surface loads too.

**A listing has no public page, so its link is the SELLER's `/f/{handle}`** — or
no link at all. A `/t/{slug}/exchange?listing=` url carries the SHARER's farm
in its path and opens only for their colleagues. With no published farm the
share is the listing's own text, with no QR and "copy text" in place of "copy
link". **A listing has no A6 card**: paper outlives a listing that expires or is
withdrawn, the reason `buildFarmShareCard` refuses an unpublished farm.

**The target is ASKED for when the panel opens**:
`GET /exchange/listings/{listingId}/share` → `getListingShareTarget`. It
inherits PAST_DUE (`assertNotPastDueRestricted(ctx, 'exchange')` — sharing is
market participation) and reads through `getShareableListing`, whose `where`
carries ACTIVE, unexpired, `suppressedForDeletionAt: null` and
`removedByModerationAt: null`. Unlike `getListing` there is **no owner
exemption**: an owner may open and withdraw a hidden listing, not broadcast it.
Every hidden state answers the same `LISTING_NOT_FOUND`.

**Telemetry is per (subject, channel) and is the CALLER's.** Nine names in
`USAGE_EVENT_NAMES` (`SHARE_EVENT_NAMES` maps a channel to one), never carrying
the handle, the listing or a recipient. The panel records nothing itself: the
public page has no tenant and no session, so a visitor's share is NOT counted
— an event with neither is one the ingest would drop anyway.

### P10.5 — referrals through Viber: TWO invitations, and only one of them grants

Owner rulings OD28 and 2026-12-20. «Покани земеделец» (`/t/{slug}/invite-farmer`,
sidebar, flag `social.referrals`, default OFF) carries two invitations that
must never be confused. Note:
`docs/implementation-notes/2026-12-20-p10-5-viber-referrals.md`.

| | farm-owner invitation | mechanisator invitation |
|---|---|---|
| grants | **nothing** | a МЕХАНИЗАТОР membership of the inviter's farm |
| link | `/r/{code}`, one per PERSON, safe to post in a Viber group | `/invite/{token}`, one per invitee, single-use, 7 days, email-bound |
| mechanism | `ReferralCode` (new) | the EXISTING `TenantInvite` via `POST /admin/members` |
| access key | needed until `auth.open-registration` is on — then the page leads to `/start` (read per request, so a rollback restores the key page) and the call-back form is secondary | not needed: redeeming a MECHANISATOR invite already stamps `accessGrantedAt` (#3463) |
| who may send | anybody with the flag | `admin.members` holders only |

**The farm-owner invitation grants nothing**: no `TenantMembership`, no
`AccessKey`, no `accessGrantedAt`, because a link posted in a group is public.
`/r/{code}` shows the inviter's PUBLISHED `PersonProfile.displayName` (else no
name — never `User.name`; and no name while a deletion is pending or the
account is suspended or erased, #3852) and asks for a name, phone and explicit consent,
which becomes a tenantless `ReferralLead` (global KEK, bypass-only RLS). Staff
are the platform tenant's ACTIVE OWNER/ADMINs: `referral-lead-alert` mails them
a COUNT every 10 minutes and they work the list at `/admin/referral-leads`
(platform tenant only: `admin.manage` + `assertPlatformSupport`). A lead is
never filed under any farm.

**The mechanisator invitation is NOT a new grant path** — it is the staff
invite with role MECHANISATOR, so it stays on `no-auto-join`'s allowlist and
the access-key bypass applies only to redeeming one. Do not build a second
membership mechanism for it. `referrals-grant-nothing` asserts both
directions: no farm-owner file names `/admin/members`, and the mechanisator
panel writes only there, only as MECHANISATOR.

**The inviter sees** opens (a count, from the page's script beacon — Viber's
preview crawler runs none) and the farms registered through the code, by the
farm's PUBLISHED `FarmBrand.displayName` only, else «Стопанство
(непубликувано)». The registered name can be a sole trader's own (OD2), so it
is never shown. Attribution happens in `POST /api/me/farms`, at a person's FIRST
farm, best-effort, never for one's own code, recording `farmTenantId`. The flag
is resolved for the code's OWNER, not the anonymous visitor — a cohort row
answers off for a null user.

**The attribution cookie has TWO writers and one helper** (`setReferralCookie`,
`src/lib/referrals/cookie.ts`): the beacon, and `GET /r/{code}/start` — the
page's «Регистрирайте стопанство» link, which sets the cookie and 303s to
`/start` so a tap before the beacon's script has run still credits the
inviter. The redirect counts NO open (the beacon alone counts «Отворили») and
sets the cookie for any well-formed code, like the beacon; liveness and one's
own code are refused at attribution. Staff-facing copy says «Заявки за
обаждане», not «за достъп»: once registration is open a lead may want a call,
not a key.

### P10.4 — two person blocks on «Табло», and why prices and today's work are NOT among them

«Чакат отговор» and «Активни теми» sit at the top of the existing dashboard,
served by ONE read, `GET /api/t/{slug}/dashboard/home` (`getHomeBlocks`), for
the web and iOS. They are not a nav destination; «Табло» is the screen's name
(«Начало» was only the roadmap's working name). No "followed farms". Note:
`docs/implementation-notes/2026-12-21-p10-4-home-blocks.md`.

**A price block and a «Днес в стопанството» block were built and REMOVED
before merge** (owner ruling 2026-12-22). «Табло» already shows prices in
`MarketTrendsWidget` and today's work in `MyFarmTasksCard` /
`RecentJournalCard`. The copies read from different sources, so a farmer could
see two different wheat prices, or "3 tasks today" under a greeting saying
there are none. They were also taken out of the PAYLOAD, not only the page:
removing a field after iOS decodes it is a breaking change. Extend the
existing card; do not add a second. (`ListingPricesStrip` is not one: it shows
asking prices from the exchange, by the owner's ruling of 2026-12-28.)

**Every block carries a `state`, and a failing block never fails the read.**
`off` (a flag says the block does not exist for this person — render NOTHING),
`unavailable` (could not read; logged) and `ok`. Only an `ok` with an empty
list may render as "nothing here".

**Two contexts.** DMs and channels are person-scoped (`app.user_id`, #1664), so
the route resolves a `UserContext` beside the tenant one; an API key is not a
person and gets both blocks `off` rather than a refused read. The DM block
depends on NO module (P8.4) — only `social.direct-messages`. Top threads gates
on `social.channels` and reads ONLY channels the person has joined (unbanned,
not archived): it never suggests one, which is P9.2's rule.

**Not persisted, `no-store`.** The DM block carries another person's words, so
`/dashboard/home` is not in `PERSISTABLE_PATHS`. The MECHANISATOR persona never
reaches it: `/dashboard/` is outside `isOperatorAllowedPath`, and the usecase
refuses the role too.

### P10.8 — «Предположение на ИИ», and why the photo is never stored

`POST /api/t/{slug}/photo-hint` (multipart `photo`) answers a cautious hint from
ONE crop photo; `GET` answers `{ available }`. Behind `ai.photo-hint` (default
OFF), `knowledge.view`, `PHOTO_HINT_LIMIT` (10/hour per caller) and the farm's AI
budget — `withAiBudget`, whose gate already carries the smaller allowance of an
unverified farm (OD72) and refuses before any scan or model call. Entry point: the
journal list header. Note: `docs/implementation-notes/2026-12-20-p10-8-ai-photo-hint.md`.

**Nothing is stored.** The photo is sniffed, `scanOrRefuse`d (the record-less
shape — there is no `FileRecord` for a download gate to consult), stripped of
metadata and downscaled in memory, sent to the model, and dropped. The hint is
`no-store`. What survives is one `AiUsageEvent` row keyed by a RANDOM correlation
id (a hash of the photo would re-identify a photo nobody kept) and two
content-free counters. Do not add a "save this hint" that writes it into a
journal entry without a ruling: the journal is a compliance register.

**"Never a dose" is two layers.** `ai/photo-hint-reader.ts`'s schema has NO
treatment field, and `usecases/photo-hint.ts` drops every sentence
`classifyAdvisoryIntent` calls `dosage` or `chemical-mixing` — the product's one
definition of a dose — and counts them in `withheld`. An unparseable answer is
`cannot_tell`, never filled in; a `hint` with every cause withheld is downgraded.

**`classify-photo` is RETIRED, and the hint REPLACED it** (owner ruling
2026-12-20). That job ran automatically on every journal photo, unflagged, with
an English disclaimer and no budget gate — #2596's ungated vision call. Nothing
enqueues it, no executor is registered and `PestSuggestionCard` is gone. Rows
it wrote under `LogEntry.attributesJson.pestId` stay (0 in production per #2739,
left alone, no migration, read by nothing). The `ai/vision/` stack it called is
REMOVED too (owner ruling 2026-12-20, a further follow-up), with
`onnxruntime-node` — the repo's only `optionalDependencies` entry, so
`package.json` now declares none — its `VISION_*` env vars, the Dockerfile prune
of its darwin/win32 binaries (#2582; `verify-image-deps.mjs` now asserts the
package is ABSENT from the image), #1392's `optional-deps-do-not-gate-typecheck`
guard and the loader half of `image-build-install-resilience`.
`check-optional-closure.mjs` and the lockfile halves of that guard STAY: with
the platform-restricted entries' `optional` flags stripped, `npm ci` still dies
before any test, on EBADPLATFORM (measured). A
`classify-photo` job still queued in Redis at deploy finds no executor and
fails once, harmlessly — the photo and entry were never touched by it.

### AI consent — two switches, per person, before any AI feature

Owner rulings 2026-12-21 and 2026-12-22 (App Store 5.1.2(i)). `User.aiConsentAt` +
`aiConsentVersion`; `GET`/`POST`/`DELETE /api/account/ai-consent`; the same
state on `/api/auth/me` as `user.aiConsent`. Until the person has agreed under
the CURRENT `AI_CONSENT_VERSION`, every route that sends their data to the
provider answers **403 `AI_CONSENT_REQUIRED`** via `assertAiConsent(ctx.userId)`
from `@/lib/legal/ai-consent`, which fails CLOSED. Bumping the version asks
everybody again. `memory-extract` gates in its queue SQL instead.

**A new AI route is covered the day it exists**:
`tests/guards/ai-routes-require-consent.test.ts` derives the population from
imports reaching `@anthropic-ai/sdk` / `openai` — NOT from
`completeWithRouting`, which three of the five gated routes never call. An
exemption needs a reason saying the route sends no person's data. On the web,
call `ensure()` from `useAiConsentGate()` before EVERY request, not only when a
dialog opens, so the refusal arrives as a question. The page remembers an
agreement, and `parseApiError` (`@/lib/api-client`) is the one place a refusal
clears that memo (#3819): a bare `fetch` reads its errors through it. Platform
jobs over public text are out of scope; the list is in
`docs/implementation-notes/2026-12-21-ai-consent.md`.

**The SECOND switch, «Асистентът да вижда данните на стопанството» (2026-12-22),
is enforced on the server.** `User.aiExtraDataConsentAt` + `…Version`, counted
only while the first is current, toggled by `POST`/`DELETE
/api/account/ai-consent/extra-data` (or `extraData` on the parent `POST`).
`assertAiConsent` returns `{ extraData }` from the same read, and while it is
false the assistant route sends the question alone: every tool marked
`farmData: true` in `ASSISTANT_TOOLS` is neither offered nor run
(`toolDefs(access)` / `runTool(…, access)`; the field is REQUIRED, so a new
tool must answer), and no profile, window or screen context is READ, not merely
dropped. `agrent_services` goes static (no module gate read) and a failing
basic tool reports one fixed sentence, so nothing of the farm's configuration
reaches the model either, and its description then claims no farm
(`basicDef`, #3821). The knowledge answer searches the farm's OWN
articles only with switch 2 (`retrieve`'s `includeOwn`). The FIELD BRIEFING
needs both switches — it is made automatically from the farm's records when
«Табло» opens — and refuses `403 AI_EXTRA_DATA_CONSENT_REQUIRED` (a code of its
own, via `assertAiExtraDataConsent`) when only the first is on; the card
invites the second switch with its own words. `memory-extract` requires both switches in
its queue SQL AND re-reads them just before each conversation is sent. The
`POST` REQUIRES a boolean `extraData` and the web sends `AI_CONSENT_TEXT_VERSION`
— the version of the words in its own bundle, held equal to the server's by
`tests/unit/ai-consent-text-version.test.ts` — so a page left open across a
deploy cannot echo the new version over the old text; it shows «Презаредете
страницата». The 2026-12-21 text said
«Само това, което изпращате», which was false of the assistant — that is why
the version moved and everybody is asked again. An installed iPhone build sends
its OWN wording's version, so it gets `AI_CONSENT_VERSION_MISMATCH` and asks
for an update rather than recording old words as new consent. Both switches
start OFF on the screen; never pre-tick either. Note:
`docs/implementation-notes/2026-12-22-ai-consent-two-switches.md`.

**Both switches change only through `changeConsent` in `ai-consent.ts` (#3794).** It
writes `User` and one `AiConsentEvent` per changed switch in one transaction. A new
way to turn a switch on or off uses it, or the history has a hole nothing reports.
The rows outlive an erasure (Art 7(1)) and are in the export; the voice agreement
has no history. Note: `docs/implementation-notes/2026-12-28-ai-consent-history.md`.

### P11.5 — the Android share target, the icon badge and «Какво ново»

Android users get the PWA; there is no native Android app. All three are behind
`pwa.app-integration` (default OFF), resolved per person on the server — the
tenant layout renders `<PwaIntegration>` only when it is on, and `/share` and
`/t/{slug}/share` render `<ShareUnavailable>` («Тази функция още не е налична»,
a way back, the stash discarded) when it is off — not a 404, because the share
sheet lists Agrent for everybody (owner ruling 2026-12-21). Note:
`docs/implementation-notes/2026-12-21-p11-5-pwa-share-badge-whats-new.md`.

**The share POST is answered by `public/sw.js`, and it is the worker's ONE
non-GET.** The manifest's `share_target` POSTs multipart to `/share-target`;
the worker stashes the photo, or text and links (#3685, in a header of the same
entry), in its own `${CACHE_VERSION}-share` bucket (one
entry, a new share replaces the last) and 303s to `/share`, which picks a farm
and goes on to `/t/{slug}/share`. Signed out, the Edge sends the person to
`/login?next=/share` and the photo is still in the stash afterwards. **The
worker is not an upload path and must not become one**: the landing hands the
`File` to an EXISTING route, so scanning, the flag, the
permission and the budget are that route's. `src/app/share-target/route.ts` is
the no-worker fallback and deliberately does not read the body — reading it
there would be an unscanned upload path. The stash's names are mirrored in
`src/lib/pwa/share-stash.ts`; `tests/unit/pwa/share-target-sw.test.ts` runs the
real worker against the real manifest and reads the result with that module.

**The flag gates where a share LANDS, not the share sheet.** The manifest is
static, so Agrent is listed whatever the flag says. **The person chooses what
the share becomes, and only what they may use is offered** (#3684, #3685): the
AI hint; a NEW DIARY ENTRY, which opens the diary's own treatment form and
attaches the photo to the entry after the person's own save (a share never
records anything); or a CHANNEL POST, never one tap, because a channel is
public: the confirmation names the channel. Text can only become a channel
post. `accept` stays `PHOTO_HINT_MEDIA` and 8 MB: the hint and a channel take
nothing else. A changed worker waits for the person's consent, so the page must
go on reading a stash with no text in it.

**The badge is a SUM of reported sources** (`src/lib/pwa/app-badge.ts`): the
bell reports its unread count, `<AppBadgeSync>` reports the unread rows on the
first page of `/api/social/inbox`. Nothing touches the icon until that island
mounts; zero CLEARS (`clearAppBadge`), and sign-out resets it. A failed inbox
read reports nothing, never zero.

**«Какво ново» is a checked-in file**, `src/lib/pwa/whats-new.json`, newest
first, bg and en per line. An entry's id is an ISO date, NOT the package
version — the release workflow bumps that on every merge. Seen-state is per
user per device in localStorage, and NO record means a first install: the
latest id is recorded silently and nothing is shown. So switching the flag on
shows nobody the CURRENT entry; the next one you add is the first anybody sees.

### A moderator can take a farm page down — and a takedown is an OVERRIDE, not `published: false`

Owner ruling 2026-12-21, pre-launch. A `PROFILE` notice names a public farm page
by its **HANDLE** (the only id `/f/{handle}` carries), filed anonymously from the
page's own «Сигнализирай» link. `captureSnapshot` copies the PUBLISHED projection
through `readPublicFarmProfile` — never `FarmBrand`, whose draft and eye-toggled
fields a notifier never saw. `PROFILE` is in `REMOVABLE_SUBJECT_KINDS`;
`CONTENT_REMOVED` sets `FarmBrand.removedByModerationAt` and withdraws the
projection in the decision's transaction, and every ACTIVE OWNER gets their own
Art 17 statement (`resolveContentRecipients`, plural — the singular is the oldest
owner). Note: `docs/implementation-notes/2026-12-22-profile-takedown.md`.

**The hold is a column BESIDE the owner's switch, never a write to it.** While it
is set `projectFarmBrand` withdraws rather than projects — a content edit of a
published farm reprojects, and must not bring the page back — and
`setFarmBrandPublication(true)` refuses `FARM_BRAND_REMOVED_BY_MODERATION`. A
restore clears it and reprojects ONLY if `published` is still true, so it never
publishes a page the owner withdrew meanwhile. **Any read that gates on
`FarmBrand.published: true` must also require `removedByModerationAt: null`** —
`farm-brand-readers-respect-moderation` holds that, because those reads show a
farm's public name to other farms.

**Automatic withdrawal is `unpublish: true`** (`withdrawFarmPublicationOnTx`, on
the caller's transaction): a farm soft-deleted (`deleteTenantUnderOrg`, which in
the same transaction sets the farm's ACTIVE exchange listings to WITHDRAWN; a
restore brings back neither), and a farm left with no ACTIVE OWNER who is
neither suspended nor leaving. That second
case is `withdrawPagesWithoutAccountableOwnerOnTx`, called by `suspendAccountOnTx`
and, since 2026-12-22, by `requestAccountDeletionOnTx`, so #1655's "stops being
visible straight away" covers the farm page too. A co-owner in good standing
keeps the page up (one rule, `farmsLeftWithoutAccountableOwnerOnTx`, shared
with the erasure: a co-owner who is suspended, leaving or erased does not
count). Each such takedown writes `FARM_PUBLIC_PAGE_WITHDRAWN` to the FARM's
trail with its `reason` and no person, in a savepoint on the caller's
transaction. Lifting a suspension or cancelling a deletion does not republish,
and the cancel route's spec says so. The logo goes with the page in every case,
because `/api/public/media` serves a hash only while a projection references
it. `withdrawFarmPublicationOnTx` takes the `FarmBrand` row lock
`projectFarmBrand` takes before it reads `projectedHandle`, so a publish under
a new address cannot slip past it.

**A notice names a HANDLE; a decision acts on the FARM.** The handle is the
owner's to change and, once freed, another farm's to claim, so capture pins the
`FarmBrand.id` it named (`ReportSnapshot.resolvedSubjectId`) and
`resolveNoticeTarget` hands THAT to removal, restore and the statement
recipients — the `ModerationAction.subjectId` of a PROFILE decision is a
FarmBrand id, never a handle. A notice whose page was not live at capture has no
pin and refuses `MODERATION_SUBJECT_GONE` rather than resolving the handle now.
`claimFarmBrandHandle` also refuses a rename during a hold, so the address
cannot pass to another farm during an appeal. The moderation queue shows the
pinned farm's CURRENT name and address (`QueuedNotice.farm`) and flags
`handleChanged`, so a moderator does not judge whatever now answers at the
reported address. `projectFarmBrand` takes the FarmBrand row `FOR UPDATE`
before reading it: an owner's save overlapping a takedown otherwise re-created
the public page after the takedown committed.

**A `'use client'` module exports COMPONENTS to the server, nothing else.** The
report form's reason list was first imported into `/f/[handle]/page.tsx` from
that form, arrived as a client-reference proxy, and `.map` 500'd every public
farm page — invisible to `tsc` and jest, caught only by the Lighthouse leg.
`server-imports-no-client-values` holds the general rule for `src/app` and
`src/app-layer`; it also found the journal page's `JOURNAL_PAGE_SIZE`.

### A shipped page nobody can FIND — `pages-are-reachable`

`/admin/public-profile` shipped with P6: route resolving, flag on, robots
allowing `/f/`, sitemap rendering, **linked from nowhere**. Measured
2026-11-07: **zero `FarmBrand` rows in production**, so not one farm had ever
started a brand, because the only path was typing a URL nobody had seen
(#2844). #2782 framed P6's problem as adoption; it was construction, in the one
place nothing looked.

**Every P6 check asked whether the surface was REACHABLE, and it was. None
asked whether a person could FIND it.** `tests/guards/pages-are-reachable.test.ts`
now derives that from the filesystem: every `page.tsx` under `(app)` must be
linked by a string literal in some OTHER directory under `src/`, or sit in
`DELIBERATELY_UNLINKED` with a reason. It found four — two real defects
(`/admin/public-profile`, and `/admin/usage`, which the platform operator could
not reach either) and two deliberate bookmark-catching redirects
(`/issues/[issueId]`, `/grain/payroll`).

**Three things count as a mention and are NOT a way in.** The guard was useless
twice before it worked, and each version passed its own tests:

- **`src/lib/assistant/generated/page-routes.ts`** is a generated inventory of
  EVERY route, so a naive scan finds every page linked and the guard can never
  fail. It is also the one path that did work for `/admin/public-profile` —
  asking the assistant to navigate — which is not how a farmer finds a screen.
  `src/lib/assistant/actions/` names every page too, and is left out for the
  same reason.
- **`src/lib/nav/canonical-parents.ts`** maps a page to its BREADCRUMB PARENT.
  It says where you came from, not that anything takes you there.
- **COMMENTS.** `/admin/public-profile` is named in two docblocks, and that was
  enough to keep the guard green with the hub pill deleted. The first version's
  own comment waved this away as "a known looseness… the alternative is
  stripping comments from 2,389 files", and that reasoning WAS the bug. Blank
  with the shared `blankNonCode` (`strings: false` — a link target IS a string
  literal). **Nobody can click a docblock.**

**Blank ONCE into a cache, not inside the per-route loop** — 78 routes × 2,387
files took 53s; cached it is 3.8s. A slow guard is one somebody eventually
moves out of the default population.

**A loosening is INVISIBLE while every page is linked**, so proving a
protection means pairing it with a real defect: remove the hub pill AND the
protection, and watch the suite go green again. That is how all three
exclusions above were shown to be load-bearing rather than decorative — and
two further protections (the own-directory rule, the pattern's terminator) are
recorded as defensive and UNPROVEN, because nothing in the repo depends on them
yet.

**When you add a screen, link it in the same diff.** `nav-vocabulary.md`
governs what a surface is CALLED; this guard governs whether anything offers
it.

### One price for a crop, on every screen

Owner ruling 2026-12-26, replacing #1587's "a typed price always wins":
**ZarnoBorsa's Bulgarian EXW while it is at most 7 days old, then the price
typed on Админ → Цени until it is cleared, then the best feed** (a current one
before an old one, then ZarnoBorsa, МЗХ, EC). The rule is
`src/lib/market/price-choice.ts` and nowhere else on the web: the calculator,
contracts and net worth reach it through `getMarketReferences`, and
«Тенденции», the dashboard card, «Цени днес» above a price channel's feed and
the assistant's `price_trends` through `choosePriceSeries`. Three of those had a rule of their own and quoted the EC
average beside a calculator using МЗХ. `tests/unit/market/price-choice.test.ts`
runs both entry points over the same data and requires one answer. The phone
mirrors it in `Array.lead(asOf:)`; change both in step.

**How long a price stays current is one table too: `CURRENT_FOR_DAYS` in that
file, by source (#3777).** The choice, the contract comparison and the «Цени»
warning all read it, through `isPriceCurrent` / `currentForDays`; each had
numbers of its own before. And **a typed price is served whatever the chosen
range**: entered before it, the price arrives with its one newest point, or the
feed it replaces would be drawn in its place.

**The dashboard card never falls back to asking prices from our own exchange**
(owner ruling 2026-12-28): where Bulgaria has no price it shows the EU's, named
as such. Asking prices have their own strip on «Табло», `ListingPricesStrip`:
the LOWEST open sell offer per crop from `GET /exchange/lowest-prices`, absent
when nothing is on offer. It is named for the exchange because it is not a
market price. Feed codes are put into words in `use-series-words.ts` alone.

### WHO DECIDED is never a value the caller chose

Five platform review paths record an attribution — `reviewedBy` — and that
record is the evidence a human checked something before a farmer acted on it.
A support-scheme review is the only path that makes an AI-extracted ДФЗ date
visible to a tenant; a farm-claim verification decides whether a farm's ЕИК or
УРН is confirmed. **Three of the five recorded a value the caller chose** until #3358.

| route | it used to come from |
|---|---|
| keyed farm-claim verify / dispute | the request BODY, openly |
| support-scheme review | `x-request-id ?? 'platform-admin'` |
| news-derived-event approve / reject | the same header, via a SECOND copy of one interface |
| the session-gated farm-claim twins | `ctx.userId`, unprefixed |

**The header one is the trap, and it is not a repo-specific quirk.**
`src/middleware.ts` reads `req.headers.get('x-request-id') || crypto.randomUUID()`
— a client-supplied value is PRESERVED and one is generated only when absent.
So `x-request-id: approved-by-the-ministry` was a legal attribution, under a
docblock describing the field as "the request id rather than a user", which
reads as server-generated. A correlation id answers *which request*, never
*which person*, so it was the wrong field even when it was genuinely generated.

**All five go through `moderatorRefFor` now** — named for moderation, used for
every platform decision, which `agro-calendar-overrides` had already started
doing. Each call site names the value for its own column
(`const reviewedBy = moderatorRefFor(actor)`). The stored value is
self-describing to a reader who has only the column: `platform-key:<generation>`
where a key authorised it, `user:<id>` where a session did. It still names no
PERSON for a keyed review — one shared key, so the honest record is which
generation of it was used, and **#2735** owns the credential model that would
change that. Honest about its limit rather than wrong about its meaning.

**`platformKeyGate` hands back the ACTOR, not a boolean, and it is now the ONLY
gate.** Every keyed route needs a refusal response and a value to attribute
with, and they had written the first by hand then thrown the second away. The
gate returns `{ ok: true, actor }` or `{ ok: false, response }`, so there is
nothing left to forget to build and no reason to reach for a header.

**All fifteen keyed routes go through it (#3423), and there were THREE local
shapes rather than one** — `NextResponse | null`,
`{ generation } | NextResponse`, and `{ refused } | { generation }`. Only the
last kept the generation in a usable form; the first discarded it outright,
which is how two routes came to read a reviewer's name out of the request
body. `attribution-is-never-caller-supplied` holds the count of hand-rolled
gates at zero now, which is the rule that prevents the next one — the earlier
pair-only rule was right while thirteen of them were harmless duplication, and
is kept beside it because the two fail on different mistakes: a route can use
the gate and still take its attribution from somewhere else.

**"Hand-rolled" had a FOURTH shape the count could not see (P11.9):** a route
calling `verifyPlatformApiKey` inline inside a `try`/`catch` matched none of the
three local-helper patterns, so nine routes still did — including
`moderation/unexplained-decisions`, written after the count reached zero. The
guard now also refuses any direct `verifyPlatformApiKey(` call under
`src/app/api`, so `platformKeyGate` is the one door by construction rather than
by enumeration of the ways around it.

**It lives in `lib/auth/platform-key-gate.ts`, NOT in `platform-admin.ts`**, and
`worker-bundle-imports-resolve` is why: that module is reachable from
`scripts/worker.ts` and imported `NextRequest` as a TYPE only, erased at
compile time. Returning a `NextResponse` needs the VALUE, which made
`next/server` a real runtime dependency of the worker bundle. Keep the
response-shaped half out of any module the worker can reach.

**Two coverage guards had to learn the new name.** `platform-admin-route-coverage`
and `public-routes-self-authenticate` look for `verifyPlatformApiKey` BY NAME,
so migrating a route to the shared gate read as REMOVING its guard — and a
guard that reddens on the safer shape pushes the next author back to the
hand-rolled copy. Widened rather than exempted, which is those files' standing
preference.

**Nothing was reinterpreted.** Measured on `agrent_production` 2026-12-07
before changing anything: ZERO rows carry a `reviewedBy` — SupportScheme 2 rows
/ 0 reviewed, NewsDerivedEvent 23 / 0, one PENDING claim. That is the only
reason prefixing the session routes was free; with rows in the column it would
have split one attribution across two spellings, which the helper's own
docblock forbids.

`tests/guards/attribution-is-never-caller-supplied.test.ts` holds all of it:
no request schema declares an attribution field, no file both reads
`x-request-id` and writes one, and a keyed route that writes one takes it from
the gate. Its detector matches object SHORTHAND as well as `field:` — the
mutation proof used `data: { reviewedBy }` and the colon-only pattern missed
it, which is how a detector reports a clean sweep over a file still doing the
thing.

### «Моите устройства» — the ONE route that can revoke a single session

`GET`/`DELETE /api/account/sessions` (#3271). A person's other way to sign out
stamps `revokedAt` on every live `UserSession` row and increments
`User.sessionVersion`, a single counter per person, so the smallest thing it
can revoke is *all of this person's sessions, in every farm*. **Both halves are
load-bearing**: a phone is checked by its row alone, so a counter bump without
the rows leaves it signed in, and `trigger === 'update'` keeps the version a
cookie was minted with, so re-reading claims cannot renew a revoked one.
`security/sessions/revoke-current` does exactly that **despite its name**, and
it is the route a client developer reaches for to build "sign out this device".
So the remedy for a lost phone also signed somebody out of the phone in their
hand.

**A FARM never moves that counter.** `revoke-user` / `revoke-all` stamp the
`UserSession` rows signed in against the farm that asks, plus every row of a
member who belongs to no other live farm. Anybody can create a farm and invite
a person into it, so a platform-wide revoke would let one farm sign a person
out of another. The cost: a session started in another farm of theirs stays,
and removing the member is what cuts access here.

**This pair is row-level: it stamps `UserSession.revokedAt` and does NOT touch
`sessionVersion`.** That is the whole mechanism — `verifyAndTouchSession` runs
on every JWT pass and already refused a revoked row, so what was missing was
the ability to ASK. A change that bumps the counter here turns the feature back
into "sign out everywhere" while the API answers exactly as it does now;
`tests/integration/account-session-ownership.test.ts` pins the counter for that
reason.

**Person-scoped, across every farm** (owner ruling 2026-12-07) — hence
`/api/account/**` and `getUserCtx`, beside `profile`, `language`, `avatar`,
`export` and `deletion`. The admin sibling
(`/api/t/{slug}/admin/sessions`, behind `admin.members`) filters by `tenantId`,
which is right for an admin looking at colleagues IN a farm and wrong here: a
lost phone is a lost phone whichever farm it signed into, and hiding a session
because it was minted under another membership would leave the one device
somebody needs to kill invisible.

**A session that is not yours answers EXACTLY as one that does not exist.**
`sessionId` is an id the caller did not choose, so separating the two would be
an enumeration oracle over every session on the deployment. The ownership check
is in the `where`, not a comparison after the read — a wrapper around
`revokeSessionById` would do the lookup twice and leave the un-owned path one
forgotten line from revoking a stranger's session. An already-revoked row of
your own is `revoked: false` WITH its id: idempotence, not a refusal.

**`userSessionId` is on the session now, not only the token**, so the list can
mark THIS device. When it is unknown (a pre-Epic-C.3 session, the legacy
cookie) **no row is marked** — a wrong marker on a security screen is worse
than none.

**The screen shipped with the routes.** A capability nothing mounts is
unreachable, which is what #2844 and #3030 each cost; the device list is on
`/account/security` beside the password form. It uses a `ConfirmDialog
tone="danger"` and NOT the Epic 67 undo toast, for the reason its
`/admin/security` sibling already records: a revoked session cannot be
un-revoked.

**Its loader takes NO dependencies, and that is load-bearing.** Holding the
rendered error STRING in state would put `t` in the callback's dependency list,
and a translator whose identity changes per render then re-creates the loader,
which re-fires the effect that calls it — an unbounded refetch loop on a
security screen. State holds a discriminant (`'load' | 'revoke' | null`); the
render holds the copy. Found by the rendered test, where fetch was called three
times before a single click.

**Ending a session stops its push too, on a phone and in a browser.** A
`PushSubscription` names the session that registered it (`userSessionId`), and
both senders go through `withoutEndedSessions` (`ended-sessions.ts`), which
skips and removes a row whose session is revoked or gone. NULL (a row older
than the link) keeps receiving, and so does a PHONE's session merely past its
idle date. A device belongs to one person: registering it removes everybody else's
rows. A phone re-links on every launch; a browser does it through
`<PushSessionSync>` → `POST /api/account/push-device`, which is person-scoped
because a MECHANISATOR cannot reach the farm route, and never creates a row.
**A web session past its date, or ended by `policy:expired` or
`policy:concurrent-limit`, is PAUSED: silent, but not removed**: web sessions last 14 days however much they are used, so
removing the row would switch alerts off every two weeks with nobody told.
The retention job removes a web registration together with its session, 90 days
after it ended.
Sign-out unsubscribes the browser once the server has confirmed it, so a
sign-out that fails leaves the alerts on, and `PushOptIn`
shows the server's answer for this person and farm, never the browser's.

**Still open: `revoke-user`'s `targetUserId` is optional**, so omitting it
revokes the CALLER and reports success — #3419, which is a contract narrowing
to fix and therefore a decision rather than an edit.

### The cadastre overlay is an INDEXED read, and its coverage IS its gate

`GET /api/t/{slug}/cadastre/parcels?bbox=` draws official КККР boundaries under
the farm's own fields. Since #3325 it reads the КАИС OpenData index — the same
`CadastreLookupParcel` table the lookup by identifier (#3307) reads, by a
different key — and no longer proxies anything.

**It answered an empty map for an unknown period, and that is the lesson rather
than the bug.** The route fetched the АГКК ArcGIS layer behind
`CADASTRE_PARCELS_URL` and turned every upstream failure into an empty `200`
FeatureCollection, "so the map degrades cleanly". That layer answers **403
Forbidden** to every query from production — measured 2026-12-03 and again
2026-12-06 — so the overlay drew nothing, `…/parcels/config` went on reporting
`configured: true` from the same dead env var, and nobody reported it, because
an empty map is what an area with nothing in it looks like. **A graceful
degrade with no signal is how a dead dependency survives for weeks.**

**Four things present as zero features and the response says which.** The body
is still a GeoJSON FeatureCollection — with a `cadastre` FOREIGN MEMBER (RFC
7946 §6.1), so the schema name the spec already published is unchanged and a
client that only knows GeoJSON is unaffected. `noCoverage`, `pending`,
`unavailable` and `capped` are booleans BESIDE `features`, not one enum,
because a viewport spanning two settlements can legitimately draw one and
report the other. Only an `absent` settlement — КАИС publishes no such
place — draws nothing while being neither pending nor unavailable: the one case
where an empty map is the truth.

**КАИС publishes per SETTLEMENT, so an extent has to become ЕКАТТЕ codes, and
this repository has no settlement boundaries to do it with.** They come from
the tenant's OWN parcels inside the extent
(`tenantParcelKeysInViewportSql` in `src/lib/db/geo.ts`, the one place `ST_*`
may live), each put through **`fieldSettlement`** — `ekatte`, else the
cadastral number's first five digits, else the parcel's NAME when it starts
with a settlement code.

**That fallback chain is why the overlay draws anything at all (#3422).** The
read asked for `DISTINCT ekatte` when it shipped, and measured on production
the same day: every numbered field on the one farm that has them stores
`ekatte` NULL and `cadastralId` NULL — so the overlay answered «no coverage»
for every viewport, honestly and uselessly. Those fields are NAMED «20688.13»
and «15655-19», which is the settlement and масив they are. The derivation is
SHARED with #3424's per-field имоти list rather than spelled twice, so the two
surfaces cannot disagree about which settlement a field is in. A name that
names no settlement («North block», also real on that farm) still yields
nothing, and that is still `noCoverage` — a name is a farmer's text, and the
outline intersection, not the name, decides what is drawn. **That resolution IS the authorisation**: a caller cannot
name a settlement, so no sequence of viewports makes this deployment walk
arbitrary parts of the portal. It is raw SQL, so Prisma's tenant filtering is
not involved at all — the explicit `"tenantId" = …` predicate is the whole
isolation, and `tests/integration/cadastre-overlay-index.test.ts` denies a
second farm the first one's extent IN THE SAME SETTLEMENT rather than reading
the query. The stated cost: pan away from the farm's fields and there is no
coverage to offer, which is `noCoverage` and not an empty answer.

**The four bbox columns are DERIVED, never a second copy of the outline.**
`CadastreLookupParcel.geometry` is JSONB with no spatial index, and a
settlement is ~1 800 parcels, so the overlay filters on `minLon`/`minLat`/
`maxLon`/`maxLat`, written beside the outline by the index job
(`lib/cadastre/parcel-bbox.ts`) and recomputed on every rebuild. A NULL box ⇔
no usable outline, which is the same row the lookup answers `unavailable` for.
It is a bbox INTERSECT, so a few parcels just outside the window come back —
the right error for a boundary overlay, where a missing boundary reads as a gap
in the cadastre.

**Not cached.** The ArcGIS proxy cached a day in Redis and a day in the browser
because every request was an outbound call; a cached `pending` would keep an
overlay empty for a day after its settlement finished indexing.

**The bounds live in ONE place.** `resolveSettlementIndexes`
(`app-layer/usecases/cadastre-settlement-index.ts`) is shared with the lookup:
three new settlement fetches per request, three in flight across the
deployment, one job per ЕКАТТЕ, a ten-minute negative cache. A second spelling
of that loop is a second set of bounds on a public portal, and the one that
gets relaxed is whichever its author was reading — #1664 is this repo's
instance of that shape. The ownership register (`requestCadastreOwners`) is a
third caller of the same claim, under an `owners:` member, so all КАИС
downloads a request can cause share the three slots.

`tests/guards/cadastre-overlay-never-answers-silently.test.ts` holds both
halves: the route has exactly ONE response site and it requires a status, and
every flag the response schema declares is READ by `MapCanvas` — derived from
the schema, because a flag nothing renders is indistinguishable from the
silence it was added to end (P9.3 shipped that three times).

### The realtime bus has THREE addresses, and the third is disjoint by prefix

`notif:<tenantId>:<userId>` per farm, the global `listings` tick, and — since
#2809 — **`person:<userId>`**. A direct message has no tenant (P8.1's four DM
tables carry none, because two people in a conversation may share no farm), so
there was no channel to publish one on.

**It is a third address, not a nullable tenant.** `channelFor(tenantId,
userId)` has no tenant to be given, and a null through it yields
`notif:null:<userId>` — a real channel silently shared by every tenantless
publisher. Two distinct functions, for #1664's reason: `app.user_id` and
`app.actor_user_id` look alike, are keyed differently, and reading the wrong
one cost a silently unenforced block. `subscribeToPersonEvents` cannot be
confused with `subscribeToNotifications`; `subscribe({ tenantId: null, … })`
could.

**`person:` carries NO `notif:` prefix, deliberately.** The first draft used
`notif:person:<userId>`, which a tenant whose id is literally `person`
collides with — and the only assertion available was "zero or one", vacuously
true and therefore no test. Disjoint prefixes make the impostor receive
NOTHING, which is an assertion that can fail.

**Both pairs go through one `subscribeToChannel` / `publishToChannel`.** A
second copy of the per-channel bookkeeping is how a leak gets fixed on one path
and not the other, and P7.10's "10k connect/abort cycles leave 0 subscribers"
is what that bookkeeping is for.

**The FRAME carries a sentinel `tenantId`, which is the contract and not an
exception.** `stream-frame.ts` requires that field on every kind, because a
phone in several farms filters on it before refetching. `dm` carries
`'person'` — not a farm, not displayable, **not a filter**: a client that
filtered `dm` frames against its memberships would drop every one of them.

**A third `StreamEventKind` was safe BY DESIGN.** `kind` is a FIELD rather than
a named SSE `event:` line precisely so a later kind cannot be silently dropped
by a client that registered no listener — an unknown value reaches the single
`onmessage` handler and is visibly ignored, and iOS decodes it into an enum
with an `unknown` case. That was decided in #2085 for this moment; `dm` is its
first use. **A `dm` frame carries no `id:` line**, so it cannot move
`Last-Event-ID` — which is also why it bypasses the replay buffer like
`listing` does. The first draft called `flush()` in that handler, which would
have drained the buffer early and sent replayed ids out of order.

**The frame's `id` is the CONVERSATION id**, never the message id and never
content: a client with a message id still has to work out where to put it, and
`readConversation` is keyed by conversation. The body is encrypted at rest, and
a channel carrying prose would push it through Redis and APNs.

**Publish AFTER the transaction, directly — `afterCommit` does not work
here.** `sendDirectMessage` uses a bare `prisma.$transaction`, which opens no
`db-context` scope, so `afterCommit` fires `void runEffect(...)` un-awaited.
#1619 verbatim.

**A deduplicated send returns before the publish, from TWO places.** The replay
check before the transaction, and since #4079 the same question under the
conversation's lock: a client that gave up waiting sends again under its key
while the first attempt still fetches a page for its card, and without the
second check the request rule refused a message that had arrived. The line
`if (sent.deduplicated) return sent` is live; it was a dead guard before.

### P8.9 — the block cutoff needs NO new mechanism, and a filter for it would be vacuous

#2801 calls "a block cuts off the blocked person's open stream within 1s" the
only criterion in P8.9 that is genuinely new mechanism, and asks whether a
block should PUBLISH a cut event or the stream should POLL a cheap key.
**Measured: neither.**

`sendDirectMessage` refuses when a block exists in EITHER direction —
`amIBlockedByAnyOf` for visibility, `personBlockExists` for contact — so after
a block no message flows in that conversation and the publisher is never
reached. **The cutoff is 0ms because there is nothing to cut.**

**Do not add a publisher-side block filter.** It could never fire, which is the
thing P8.1 argues against by name: a vacuously-true clause that reads as a
control is worse than no clause. It would read as the mechanism enforcing the
criterion while enforcing nothing.

**That argument depends on a conversation being 1:1, which is pinned.** In a
three-party conversation C's send would publish to B even though A blocked B,
and B — who cannot read it — would still learn something happened, which is a
timing disclosure. Exactly ONE site creates `ConversationParticipant` rows and
it creates TWO; `p8-9-hardening` asserts that, so group conversations would
fail it and land on this paragraph, which is where a publisher-side filter
becomes a control that CAN fire.

**What stops one sender messaging 100 strangers is `DM_OPEN_LIMIT` — 5 per
hour, caller-keyed — and NOT slow mode.** The route declares an explicit
`config` with **no `getBucket`**, and both halves matter: a bucket would
REPLACE the per-caller key to cap a shared resource, which is wrong when the
harm is spread across 100 unrelated people, and it would also put the route
outside slow mode's population. Slow mode does not apply either way — it
narrows only a tier looser than its own 15/min, and `DM_OPEN_LIMIT`'s 5 per
hour is far tighter. Asserted on the SOURCE, because
a response cannot show which key bounded it.

**The property test compares SETS, not counts of leaks.** 40 people × 200
conversations is 8,000 pairs, settled in 40 transactions by comparing each
reader's visible set with what they should see — because "no row they should
not see" is satisfied perfectly by a policy that hides everything. Controls: a
majority of readers must see something, a stranger sees zero, and
`DirectMessage` is asserted SEPARATELY — a conversation hidden while its
messages were readable would pass the criterion as written and leak everything
that matters. Proved against RLS rather than the ORM by dropping
`conversation_select` on the test base, which fails it.

**"Zero plaintext rows" needs its DENOMINATOR beside it.** Over an empty set
that count is zero and the criterion passes vacuously, which is why the
ciphertext check asserts the row count too.

### P9.1 — the channel schema, where a PUBLIC read and a recursive policy pull apart

Five tenantless models in a new domain file `prisma/schema/channels.prisma`
(#2935): `Channel`, `ChannelMembership`, `ChannelPost`, `ChannelPostReaction`,
`ChannelPostMention`. Schema only — P9's rule, like P8's and P5's, ships tables
one release before the code that writes them.

**A CHANNEL IS PUBLIC, which is the one place channels diverge from the DM
family.** `conversation_select` admits participants only; `channel_select` and
`channel_post_select` admit any authenticated caller. P9.2 cannot suggest a
channel nobody can read and nobody joins one they cannot look into first, so
**the gate is on POSTING rather than on reading** — and the integration test
asserts the public read as a POSITIVE, because a non-member reading a channel is
the feature. There is no private channel in this design; adding one means a
visibility column plus a second SELECT arm, not an edit to these policies.

**`channel_membership_select` admits the caller's OWN ROW ONLY, and that is
forced.** "You may read the members if you are a member" needs
`ChannelMembership`'s policy to query `ChannelMembership`, which Postgres
refuses — `infinite recursion detected in policy for relation`. So
**`Channel.memberCount` is DENORMALISED because of the policy, not as an
optimisation**: a member physically cannot count rows they cannot see, and a
member list would have to come from a privileged read rather than from widening
that arm. Posts, reactions and mentions may query `ChannelMembership` freely —
a different table from the one being guarded.

**`ChannelPost.body` is PLAINTEXT, departing from both message models here.**
`DirectMessage.body` and `ExchangeMessage.body` are global-KEK encrypted because
a two-party row under either party's DEK is unreadable by the other; a channel
has no second party to lock out. The deciding reason is **search** — P9.7
requires posts searchable, and an encrypted column cannot be searched without a
second plaintext copy that would become the real store with nothing guarding it.
It carries a `DELIBERATELY_PLAINTEXT` entry keyed `ChannelPost.body`, which is
required rather than courteous: `body` is a manifest field name for other
models, and since #1222 the manifest is per `(model, field)`.

**`channel_post_insert` carries all three of P9.10's access rules** — the author
equals the session (no forged author), a membership row exists (no non-member),
that row is unbanned (no banned member). Slow mode and the five-mention cap are
deliberately NOT there: both compare against other rows of the same table, which
is the shape that recurses. **The ban keeps its membership row** — deleting it
would let the person rejoin and post again, and `@@unique([channelId, userId])`
stops a second row being minted to escape through.

**The policies restrict ROWS; two BEFORE triggers hold the moderation COLUMNS
(P11.9).** `channel_membership_update`/`_delete` let a member touch their own
row and `channel_post_update` lets an author touch their own post, and a policy
cannot compare OLD with NEW — so `channel_membership_moderation_guard` refuses
an `app_user` write to `bannedAt` and an `app_user` DELETE of a banned row, and
`channel_post_moderation_guard` refuses `app_user` writes to
`removedByModerationAt`, `autoHiddenAt`, the card columns and `kind = 'CARD'`.
They key on `current_setting('role')`, the `superuser_bypass` predicate, and are
plain (not `SECURITY DEFINER`) functions. `leaveChannel` refuses a banned
member with `CHANNEL_BANNED_CANNOT_LEAVE` for the same reason: leaving used to
delete the row that carries the ban.

**Mentions are a TABLE and are READ-ONLY to a session.** A cap of five is only
enforceable if mentions are constrained rather than derived from body text, and
there is no `app_user` INSERT arm because a mention is a NOTIFICATION TRIGGER:
a caller able to insert one could reach any person on the platform without
posting anything they would read.

**That clause was a security argument resting on a mechanism nobody had built,
from P9.1 until #2987.** `recordMentions` was the table's only writer and the
GDPR export its only reader, so a mention's sole observable effect was that it
appeared in the mentioned person's Art 15 download, possibly months later. The
same was true of `ChannelMembership.mutedAt`, whose docblock said "no push" for
a push that did not exist — a mute control on the phone would have done nothing
and looked exactly like a working one. Nothing failed: a missing notification is
not a route, no copy was absent because none is composed, and the behavioural
suites asserted that the ROW was written, which was true.

**It is wired now, on BOTH transports, and the link has a destination.**
`queueChannelActivityNotify` publishes on a fourth bus address,
`channel-activity:<userId>`, for every mention and every reply — honouring
`mutedAt` in `reachableTargets`, which is also what makes that column mean
something — and it enqueues `person-push-send`, so a person with the app CLOSED
is told as well. `direct-messages.ts` enqueues the same job; the two are the
only producers.

**A person is named with the «@» picker, or by answering them (#3858).**
`GET /api/social/channels/{id}/mentionable?q=` is a PRIVILEGED read whose
`WHERE` is the whole fence: unbanned members of that channel with a PUBLISHED
name, never the caller, never anybody blocked in either direction, nobody
suspended or leaving; two letters at least, eight people at most, 30 a minute.
It finds a person and must not become a member list. The web writes «@Име» into
the text and sends only the ids whose name still stands in it
(`channel-mentions.tsx`), so deleting the name takes the mention back.

Three sentences that stood here are retired rather than deleted, because each
was true when written and the dates are the point. *"A background push needs a
person-scoped transport that does not exist yet"* — #2987 built it: every other
push transport in this repo is tenant-scoped end to end
(`PushSubscription.tenantId` is NOT NULL, `sendApnsToUser` binds RLS through
`runInTenantContext`, `UserNotificationPreference` is per (user, farm)), and a
channel has no farm, so the job resolves a farm for the RECIPIENT and composes
the link. *"A direct message is in exactly the same position and equally
silent"* — it is not, since the same change. *"`mutedAt` still has no
WRITER"* — #3042's `setChannelMuted` is it, which is what makes honouring the
column above more than a gesture.

**The push link is the five-segment permalink, since #3030.** It carried
`/channels/{channelId}?post={postId}` until then, which resolved on the web to
the top of a channel feed that ignored the parameter — so a farmer tapping a
notification about their own mention arrived at a search. The page landed
BEFORE the link changed, and in that order deliberately:
`person-push-link-resolves` grades every notification destination against the
real `(app)` page routes, so it refused the longer path for as long as nothing
served it.

**This paragraph was stale for two of its three claims, and the PRs that
invalidated them were mine.** #2987 and #3042 each shipped the mechanism whose
absence a sentence here asserted, and neither updated this file — so for two
days the operating manual said a mute control would do nothing and a closed app
would hear nothing, both of which had been built. It is corrected by #3030,
which is one PR too late. The rule at the top of "Implementation notes" is the
rule: a PR that invalidates a claim here updates it in the SAME diff.

**Three removal columns, not one.** `removedByModerationAt` (a human decision,
reversed by #2867's restore route), `autoHiddenAt` (P9.3's threshold, reversed by
a different act) and `deletedAt` (the author's own retraction). Collapsing them
would make a statement of reasons claim a moderator looked when none did.

**The instrument was wrong before the policies were.** All seven refusal cases
failed on the first run reporting `P2010` — Prisma's wrapper for a raw-query
failure — because the helper read `err.meta.code` for the SQLSTATE, which
survives only in the message. `p5-1-trust-safety-rls` already matched on the
message for this reason. When an RLS negative fails, check what the reader is
reading before changing a policy.

### P9.2 — the channel catalogue, and why the KEY PREFIX decides a query

`dist/seed.mjs channels` (#2936) writes **49** channels: 10 `CROP` from
`CANONICAL_COMMODITIES`, 5 `TOPIC` from `INPUT_COMMODITIES`, 28 `OBLAST` from
`src/lib/geo/bulgaria-regions.ts`, and since #3858 the 6 `topic:` channels OD17
decided (`TOPIC_CHANNELS`), which no card rule and no suggestion names. A fifth subcommand on the existing CLI, in
`all` as well, because it is idempotent and needs neither a tenant nor an
embeddings backend.

**«15 crops» in the P9 plan was 10 + 5, and the five are not crops** — diesel,
urea, dap, map, ammonium-nitrate. Owner ruling 2026-11-09: seed all fifteen,
the inputs as channels of their own, on `commodity-vocabulary.ts`'s own
argument that fuel and fertiliser are the two largest cash costs in an arable
budget.

**`CropType` is the obvious source for the crop half and the WRONG one.** It is
tenant-scoped (`tenantId String`, not nullable), so seeding from it would create
a channel per farm per crop. The join that makes suggestion work is
`CropType.commodityCanonical` → `Channel.key`, an equality join with no string
matching.

**THE KEY PREFIX IS LOAD-BEARING.** An input channel is `TOPIC` with an
`input:` key, never `CROP` with `crop:`, because suggestion treats them
differently: a crop channel is suggested to a farm that grows that crop, and an
input channel has no such join because EVERY arable farm buys diesel and
fertiliser — so it goes to everybody or to nobody. The prefix lets one query
separate them without a second column.

**The upsert's `update` touches NAMES ONLY.** `memberCount` is maintained by the
join path, `slowModeSeconds` is an operator throttling a flooded channel, and
`archivedAt` is somebody's decision to retire one. A seed writing the
create-shape every run would reset all three on every deploy, silently undoing
an operator's action. Idempotence itself is the UNIQUE INDEX on `Channel.key`,
not a flag — so a renamed channel keeps its membership.

**The suggestion is `suggested` on `GET /api/social/channels?tenantSlug=`
(#3858).** `channel-suggestions.ts` reads the named farm's crops
(`CropType.commodityCanonical`, or the crop's NAME through the same vocabulary,
because nothing writes that column for a crop added after its backfill; plus the
crops on its parcels) and the oblast its blocks are in, falling back to the
oblast on the diary cover for a farm with nothing drawn. The slug comes from the
client, so `resolveActingFarmId` refuses a farm the caller is not an ACTIVE
member of. The path stays person-scoped; the farm read runs under the farm's own
RLS, before the user transaction opens. The web spells the path once
(`directory-path.ts`), because it is also the shared SWR key.

**NOTHING joins anybody**, which is the clause this phase is actually about:
*"Channels are suggested from the farm's crops and oblast, never joined
automatically."* Suggestion is a READ returning candidates; the join is a WRITE
the person performs. `tests/guards/channels-are-never-auto-joined.test.ts` holds
it, as a SEPARATE file from `no-auto-join` — that guardrail's allowlist entries
answer "gated by what? audit-logged how? email-bound?", which are questions
about tenant privilege, and mixing the two would leave a reader unable to tell
which rule an entry obeys. Its allowlist is empty, so its detector is proved
against crafted sources.

**Two instrument faults worth carrying forward.** A `git ls-files` population
**cannot see an unstaged new file** — the guard's assertion that the seed was in
its own population failed until the seed was `git add`ed, which is the same
family as `git checkout -- <path>` being a no-op on an untracked file. And
`seed-deployment` claimed "all four subcommands" while a fifth went unpinned;
extending it needed the needle ANCHORED ON THE DECLARATION, because
`toMatch(/'channels'/)` passed with the value removed from `SUBCOMMANDS` — the
string also occurs in the dispatch arm and the result name.

### P9.3 — the channel API, and the four ways a post stops being visible

#2937 in four parts: the core read/post/join usecases (3a), threads and
mentions (3b), moderator removal (3c) and the report-threshold auto-hide (3d).

**POSTING RUNS IN USER CONTEXT, and that is what makes the rules the
DATABASE's.** `channel_post_insert`'s WITH CHECK carries all three access
rules — author equals the session, a membership row exists, that row is
unbanned — so a non-member cannot post even through a usecase that forgot to
check. P8.2 had to make DM sending privileged because its request rule reads
`Conversation.lastMessageAt`, which only a privileged write can stamp; a
channel post has no such column, so it keeps the stronger arrangement. The
usecase's own membership read is for the MESSAGE, not the security — a policy
refusal arrives as a Prisma error and would reach the operator as a 500.

**THE MENTION RESOLUTION RUNS OUTSIDE THE TRANSACTION, and inside it returns
nothing.** `channel_membership_select` admits the caller's OWN ROW ONLY (P9.1:
a policy on a table may not query that table), so a membership read inside the
posting transaction sees one row and `mentionsRecorded` comes back **0 with no
error**. Moving it out is also what keeps `queueStatementForAction` and the
mention resolution off a SECOND pool connection while the first is held —
#1191's P0.8 deadlock.

**THREE columns say a post is not visible, and each is reversed by a different
act.** `deletedAt` (the author retracted it), `removedByModerationAt` (a human
decided; #2867's restore route clears it) and `autoHiddenAt` (the threshold
fired; a moderator review clears it). The feed collapses all three into
`deleted: true` with an empty body — so a reply above a hidden post still has
its parent — and that collapse is the only place they look alike. Do not merge
the columns: a statement of reasons would then claim a moderator looked when
none did.

**The author's own delete is `DELETE /api/social/channel-posts/{postId}`
(#3853)** — `deletedAt` had readers and no writer until then. It overwrites the
body, clears the attachment columns in the same statement and deletes the bytes
after commit. A copy already in `ReportSnapshot` is kept, but that copy is TEXT:
a reported photograph is destroyed with its post (#3758, part 2). Banned
members, archived channels and already-hidden posts are allowed on purpose.

**Slow mode and archiving are set in the moderation console (#3858)** —
`/api/t/{slug}/admin/moderation/channels`, the session door: `admin.manage` plus
`assertModerationConsolePerson`. Until then both columns were enforced and only
a database write could set them. The waits are `SLOW_MODE_STEPS` (0/30/60/300)
and nothing between. A change that changes nothing writes nothing; a real one
appends `CHANNEL_SETTINGS_CHANGED` (from, to, who) to the `moderation` chain
after the commit, best-effort like #1619. Reopening clears `archivedAt` and
touches no post.

`Channel.archivedAt` is a FOURTH state and not a fourth removal: it drops the
channel from the directory and refuses joins, posts and replies, while
everything already written stays readable. Retiring a channel is not a
judgement about anybody's post.

**THE COLLAPSE LIVES IN ONE MAPPER, `toPostView`, and that is a disclosure
rule rather than formatting.** There are TWO read paths since #2961 — the feed
and `readPostReplies` — and a second spelling of "which columns mean hidden" is
how one of them comes to serve the text of a post the other hides. P9.3d's
auto-hide sets `autoHiddenAt` on any post INCLUDING a reply, so a thread read
with its own mapping would hand back content the moderation path had taken
down. Same class as #1664, where two spellings of one rule made the divergence
a disclosure instead of a wrong sentence.

**Since #2989 that mapper also decides ATTRIBUTION, and it is the same
collapse.** A post shows «Иван Петров, ЗК Победа» (owner, 2026-11-12), and
`author` is NULL on a hidden post — the body is already empty, and naming
somebody above content nobody can read attributes an accusation to them. The
name comes from a **published** `PersonProfile.displayName`, never from
`User.name`, which is encrypted BECAUSE it is PII and is published nowhere;
the fallback is the farm alone. The farm comes from `ChannelPost.authorTenantId`
**recorded at write time**, because the only read-time rule available is
"oldest membership, then id" and under it a person who leaves a farm has every
past post silently relabelled.

Two things about that which are easy to get wrong. The farm is **supplied by
the client** as `tenantSlug` and checked against an ACTIVE membership — #2989
assumed a slug in the path, and there is none, because channel routes are
person-scoped; an absent slug records NULL rather than guessing. And
`PersonProfile` has had RLS **since #3007** (`20261113030000_person_profile_rls`):
a published row is readable by any signed-in person, your own row by you, and
only your own row is insertable or updatable; there is no DELETE arm because
erasure runs privileged. Until then RLS was disabled and the
`published: true` clause in `resolveAuthors` was the only thing withholding an
unpublished name. That clause stays — the test still asserts an unpublished
profile is not rendered — but the database is the backstop again.

**«Полезно» is the one reaction (#3858), and it tells nobody.** `PUT` /
`DELETE /api/social/channel-posts/{postId}/helpful` write `ChannelPostReaction`
rows with ONE emoji (`HELPFUL_EMOJI`), and the read path is `helpful: { count,
mine }` on every `ChannelPostView`, through `toPostView`, so a hidden post
answers zero. Never WHO: no route lists the people, and adding one is a
disclosure decision. No event, push or «За Вас» line either; an alert per press
would be a way to reach a person without writing anything they would read. Not
on your own post. Giving one needs membership (and no ban, no closed channel);
taking your own back always works. A second emoji needs a decision, because
every read counts this one.

**The entry point is part of the feature, not a nicety.** Production held
**zero** `PersonProfile` rows because nothing ever wrote one, so without a way
in every post shows the farm alone for ever — #2844 a third time. `PUT
/api/social/profile` is that way in, prompted from the composer, and **setting
a name PUBLISHES it**: `published` defaults false, so a writer that set the
name and left the flag alone would change nothing visible. Giving the name is
the opt-in, and the copy says so. It gates on `social.channels` rather than a
flag of its own, so the entry point cannot be dark while the feature needing it
is live.

**A write with no reader is the shape this phase shipped three times (#2961).**
`replyToPost` wrote replies that no read path returned — the feed filters
`parentPostId: null`, correctly, and nothing else looked — so a reply went into
silence unless the author ticked «Също изпрати в канала», which writes a second
top-level row. `setQuestionResolved` wrote `resolvedAt` and `ChannelPostView`
had no such field, so a resolved «Въпрос» was byte-identical to an open one.
And `postToChannel` took no `kind`, so **nothing could create a question at
all** — P9.3b's own suite reaches for a raw `prisma.channelPost.update` to make
one, which is the tell that the API had no way in.

All three were green because the tests asserted the half that existed:
*"a reply … stays OUT of the top-level feed"* is true, and is a statement about
where a reply is NOT. **When you add a write, name the read path that makes its
effect observable** — and if the answer is "a test queries the column
directly", that is the finding, not the coverage.

`CARD` is deliberately NOT accepted on the post request (`z.enum(['POST',
'QUESTION'])`, never `nativeEnum`): a card is machine-written by P9.4's queue,
so taking one from a caller would let a member forge a post that renders as the
platform's own data.

**`CONTENT_AUTO_HIDDEN` is its own action kind for that reason.** Recorded as
`CONTENT_REMOVED`, the restore path clears `removedByModerationAt`, finds it
already null, and reports `restored: false` — "already visible" — while the
post sits hidden. It is additionally NOT sendable on a notice decision
(`NOT_A_NOTICE_DECISION`): a moderator sending it would record a decision they
DID make as one nobody made.

**AUTO-HIDE IS BUILT, DORMANT, AND VISIBLY SO** (owner ruling 2026-11-09).
Production holds one `FarmIdentityClaim`, status PENDING — **zero verified
farms** — so three distinct verified reporters is arithmetically unreachable
and the job hides nothing. It was built rather than deferred, and that was
chosen over lowering the bar to any reporter, because «verified» is precisely
what stops three throwaway accounts hiding a competitor's post. So
`channel_auto_hide.reading` carries `verifiedReporters` and a `dormant` flag
every run: `hidden: 0` is otherwise ambiguous between "the rule works and
nothing warranted hiding" and "the threshold cannot be reached".

**That reading is a STRUCTURED LOG, and a job may not use the `[tag]` console
convention.** `denominator-summary.cjs` collects tagged lines out of a JEST
run, so a scheduled job's tagged line is collected by nothing — while
breaching the no-`console`-in-server-code rule that `observability-foundation`,
`logging-import-hygiene` and `observability-guards` each enforce. A denominator
still belongs in a job; it belongs in the log FIELDS, where it is also
queryable.
**Its integration test proves the MECHANISM, not the reach**, and says so in
its own docblock, because a green suite there is exactly the evidence somebody
would later cite as "auto-hide works".

**A NEW `ModerationActionKind` NEEDS COPY, AND NOTHING USED TO SAY SO.**
`composeStatementBody` looks up `statementOfReasons.action.<KIND>` and
`translateFor` is a plain interpolator that **returns the key** when it is
missing — so P9.3d queued Art 17 statements whose action line read
`statementOfReasons.action.CONTENT_AUTO_HIDDEN`, delivered, as the artefact a
regulator reads. Three things were individually fine: key parity compares the
two catalogues to EACH OTHER, so a key missing from both is balanced;
`moderation-action-kinds-mirror` asserted the copy for one hardcoded kind; and
the counts matched — six values, six keys, one of them `CONTENT_DEMOTED`, dead
since #2868, while the new one was absent.

That guard now derives from the enum, both directions, **per locale** — and the
per-locale half is the strong one, measured: `translateFor` falls back across
locales, so a line missing from `bg` alone composes the notice in English and
the behavioural test still passes. `bg` is the fallback for a recipient whose
preference never loaded, so that is the common case. **So the three axes that
guard already named — what a caller may SEND, what the enum can HOLD, what the
platform can DO — have a fourth: whether the outcome can be EXPLAINED.**
**#2958** carries the general case: `translateFor` returns a key with no throw,
no log and no metric, and the other five enum-keyed lookups have no derived
check (all five are covered today, measured). Before adding a catalogue key
built from a runtime value, read that issue.

**A removal arm owes `resolveContentRecipient` an arm in the same diff.**
`REMOVABLE_SUBJECT_KINDS` gained `CHANNEL_POST` in 3c, and without the matching
arm in `statement-queue.ts` the Art 17 statement was **silently never queued** —
`queueStatementForAction` returns null and `actOnNotice` says nothing. #2955
tracks the guard that would pair them; until it lands, the pairing is a thing
to remember.

### P9.5 — «Канали», and the first nav item gated on a FLAG

Owner rulings 2026-11-10 (#2939): the noun is **«Канали»**, and it is a
**sidebar item in the «Пазар» section** — not a bottom tab, because the cap is
five and those path strings are shared vocabulary with iOS, so a new tab
displaces something AND needs a coordinated agrent-ios change (#2942).

**THE NAV ITEM IS GATED ON A FEATURE FLAG, AND ITS POLARITY IS INVERTED
AGAINST EVERY NEIGHBOUR.** Each other `visible:` in `useNavSections()` reads
`tenant.availableModules` and degrades to "available" when absent;
`channelsEnabled` degrades to HIDDEN. `social.channels` is default-OFF — the
COLUMN default is false — and a nav item leading to a 404 is worse than an
absent one, which is what the inverted polarity buys.

**The production ROW is a different fact, and it is ON.** Measured on
`agrent_production` 2026-11-14: `enabled = t`, zero cohorts, since 2026-11-13,
so channels are live for everyone. 43 channels were seeded that day; the
catalogue holds 49 since #3858. This paragraph
read "default-OFF, so for most tenants the surface answers 404" until then, and
the second half had been false since the owner flipped the row — a sentence
whose two halves are different claims, one about a schema default and one about
runtime configuration, joined by a "so" that stopped holding.

It misled this session into telling the agrent-ios session to check the flag
before suspecting the contract, which would have sent them looking in exactly
the wrong place; they held a contradicting fact and said so, which is the only
thing that could have caught it. **No test can catch prose about runtime
state.** So when you cite a flag's VALUE rather than its default, read the row:

```
SELECT key, enabled, cardinality(cohorts) FROM "FeatureFlag" WHERE key = '…';
```

The default and the row are independent, and only the default is in the
repository. Flags are server-only by design — there is no client-side
flags hook, and adding one would be a second source of truth for a kill switch
(P5.3) — so the layout resolves it with `isFeatureEnabled` inside its existing
`Promise.all` and carries it on `TenantProvider`, exactly as
`googleIntegrationEnabled` does (#2019).

**Do NOT AND it with the EXCHANGE module**, even though it renders in the
«Пазар» section. P8.4 is the instance: a farm that switched the marketplace off
would lose a surface unrelated to it, and because a module gate REDIRECTS the
symptom is "my channels vanished" rather than an error.

**The feed is newest-first and the timeline is oldest-first**, so the adapter
reverses ONCE. Reversing in the usecase, or asking the API for ascending order,
changes what `before` means and breaks the keyset.

**`TimelineMessage.deleted` exists because a channel post has no deletion
TIMESTAMP.** The primitives take `deletedAt` and read it as pure truthiness, so
passing `deletedAt: post.createdAt` renders correctly today — and writes a
false fact into a field named for a time, which the next renderer displays with
nothing failing. The three removal columns are collapsed into one boolean
precisely so a reader cannot tell a moderator's act from the author's.

**The composer's return value is load-bearing**: it clears on anything that is
not `false`, so a handler that swallows a failure loses the operator's words. A
channel post fails for reasons they can act on — slow mode, a ban, a refused
mention.

**The directory groups by the KEY PREFIX, not by `kind`** (P9.2 made the prefix
load-bearing), and an unrecognised prefix falls into a final group rather than
vanishing — a channel the directory omits is one nobody can join.

**LEAVING a channel is NOT lossless, so it goes through the undo toast.** The
`ChannelMembership` row carries `lastReadAt` and `mutedAt`, and rejoining
writes a FRESH row (`@@unique([channelId, userId])`) — so a misclicked Leave
loses the read cursor and any mute. The exemption nearly written here —
"reversible from the same button, so ceremony around it is ceremony around an
undoable action", which is `BlockPersonButton`'s almost verbatim — was false
for exactly that reason. **Join stays immediate**: additive, and an undo window
would delay what was asked for.

This paragraph said `joinedAt` was "the one field nothing reads, which is what
made 'lossless' sound plausible". It has a reader since #2990: a channel the
caller has never read counts unread posts from `joinedAt` rather than from the
beginning of time, because reading NULL as "-infinity" hands a brand-new member
of a 2,000-post channel a badge of 2,000. So all three of the row's columns are
now load-bearing, and leaving costs the read cursor, any mute, AND the boundary
the first unread count is measured from — which makes the undo toast MORE
justified than when it was argued for, not less. The badge is also the first
thing that makes the loss visible to a person, since a rejoined channel reads
as entirely unread.

### P9.4's four card kinds, and what a ZERO in the reading means

`channel-cards` writes NEWS, LISTING, SCHEME and EVENT (#2938, #3063). Each
returns its own `ChannelCardKindReading`, and the log line flattens all four
so every number is queryable on its own.

**`created: 0` is ambiguous without `dormant` beside it, which is why both are
reported.** `created: 0, dormant: false` means the rule ran and found nothing
to say — the expected state for LISTING, with 1 ACTIVE listing in production
against 28 eligible oblast channels. `created: 0, dormant: true` means the kind
CANNOT fire, which is EVENT whenever no upcoming `AgriEvent` exists. One
number cannot separate those, and reading the first as the second is how a
working rule gets "fixed".

**EVENT computes `dormant` differently from its three siblings, deliberately.**
For NEWS, LISTING and SCHEME the source exists and may be quiet, so dormancy is
about the CHANNELS. EVENT's source is a hand-entered catalogue that is often
simply empty, so dormancy is about the SOURCE. The docblock says so; do not
"unify" them.

**EVENT's producer is the owner console, and NOTHING else writes it (#3078).**
Owner ruling 2026-12-20: fairs, exhibitions and field days are entered BY HAND
by the owner or the moderation deputy — never seeded, scraped or AI-extracted,
and never written as example data into production or into a fixture that could
render as the platform's own (tests use obviously synthetic `TEST-ONLY`
titles). The keyed `/api/admin/agri-events` routes had existed since #15 and
production held ZERO rows, because nothing OFFERED them to a person — #2844's
shape. The console is `/t/{platform}/admin/agri-events`, linked from the
sidebar and the admin hub on the platform tenant only, over a SESSION door at
`/api/t/{slug}/admin/agri-events` gated on `admin.manage` PLUS
`assertPlatformSupport` — the farm-claims pattern, because `AgriEvent` is
tenantless and every farm's admin holds `admin.manage`. Attribution is
`moderatorRefFor` on the session actor, in the usecase's log line; neither door
reads one from the body. Times are typed and shown as Europe/Sofia wall-clock
(`farmWallClockToInstant` / `farmWallClockOf`), never through the browser's
zone, which would be right on the owner's laptop and wrong on the deputy's.
So a `dormant: true` EVENT reading in production now means "nobody has entered
an upcoming event", which is an owner action rather than a defect;
`tests/integration/agri-events-console-cards.test.ts` holds that one event
entered through the console's usecase is enough to wake it.

**Which channels take which kind is a product decision, not a property of the
data.** LISTING is the ONLY route to the 28 oblast channels — the news
vocabulary carries no regional tag — and keys on `ExchangeListing.regionCode`,
whose value is the `oblast:` key's suffix verbatim (measured, not assumed).
SCHEME goes to the 15 `crop:` and `input:` channels and NEVER the oblast ones (owner
ruling 2026-11-15), following the precedent NEWS set when it declined to show
one national item in every regional channel; `SupportScheme.measureCode` is
NULL on both production rows, so there is nothing to narrow a national scheme
by.

**A LISTING card excludes THREE separate hidden states, in the `where`.**
`suppressedForDeletionAt` (#1655's deletion freeze, whose notice promises the
seller stops being visible to other farms straight away), `removedByModerationAt`
and `expiresAt`, besides `status: ACTIVE`. Reproducing any of them would
resurface in a channel what another part of the product deliberately took
down — the freeze most seriously, because nobody would look there.

**`ChannelPost` refuses an empty post.** `channel_post_says_something` is a
CHECK constraint, so a card always needs a `body` — which is the plain-text
FALLBACK for a client that does not render cards, while `composeCardText`
builds the real sentence from `cardPayloadJson` in the reader's language. For
NEWS, SCHEME and EVENT that fallback is the source's own title. A LISTING's
fallback is composed from the CLIENT's own `channels.card.*` keys at
`RECIPIENT_FALLBACK_LOCALE` (`@/lib/channels/listing-card-body`) — the decision
this product already makes for every outbound email whose reader is unknown.
One set of keys, so the two surfaces cannot word a listing differently.

**A LISTING card resolves at READ time, and its stored body is never served**
(owner ruling 2026-12-21). A card is written once and nothing updates it, and
until then its `body` was the seller's DESCRIPTION — so a listing later
withdrawn, expired, removed or frozen for deletion stayed advertised in its
oblast channel and findable by its seller's words in channel search. Now every
read path re-reads the live listings of a page's LISTING cards in ONE
privileged `in:` query after the transaction closes
(`channel-listing-card-state`, beside the farm-handle read for the same two
reasons), against the SAME four conditions the generator writes with. A live
listing's card carries its CURRENT facts and a composed body; any other reads
`card.unavailable: true`, every fact NULL (same payload keys, `listingId`
included) and «Обявата вече не е налична». The generator no longer copies the
description, and channel search excludes LISTING cards from its body match —
the live state cannot be joined in a user-context `where`, and pre-ruling rows
still hold descriptions. Do not reintroduce the stored body or the description:
the read path is what covers the rows written before the ruling.

**`CardCopy` carries two RESOLVERS** — `commodityName` and `dayLabel` — because
a LISTING payload holds `commodity: "wheat"` and a SCHEME payload a day key:
correct as facts, unreadable as text, and resolving them needs a translator
`card-text.ts` deliberately does not have.

### P9.7 — the digest's clock is a WINDOW, and the schedule is deliberately dumb

The opt-in 07:15 recap of channel activity (#2941). `channel-digest` runs
**every 15 minutes** and the JOB decides whether to act; it is not a daily
cron.

**That inverts P9.4's choice on purpose.** `channel-cards` takes a UTC cron
because its hour only needs to be "before anybody looks", and an hour of
seasonal drift changes nothing a reader could notice. Here the time is a
PROMISE to the recipient, and `Europe/Sofia` is UTC+2 or UTC+3 by season — so a
fixed UTC hour ships a digest at 06:15 half the year, which #2941 names as the
failure. The schedule is therefore dumb and `digestDueAt` holds the clock, the
same shape `statement-dispatch` uses where the queue is a column.

**The gate is a WINDOW — `[07:15, 08:15)` local — and «has 07:15 passed» is the
bug.** An open-ended gate is true at 22:00, so somebody whose first activity
arrived late (nothing to report at 07:15, therefore never stamped) would be
sent a MORNING digest at night. Four runs fall inside the window, so a worker
down for one beat still delivers; after it the day is missed, which is the
right outcome for a promise about the morning. `DIGEST_DELIVERY_WINDOW_MINUTES`
is asserted as a CONSTANT in the suite, so widening it in the source moves the
assertion rather than contradicting it.

**Delivered by PUSH, and the issue asked for email.**
`NotificationOutbox.tenantId` is NOT NULL and `EnqueueEmailInput.tenantId` is
required, while a channel has no tenant — #3020's wall, with P5.4a's reason
that resolving one invents a tenant for a person-scoped obligation. Owner
ruling 2026-11-15. The cost is real: somebody who does not open the app gets a
banner rather than a mail.

**It is ADDITIVE, and the two controls must not be collapsed.** Opting in ADDS
a recap and suppresses nothing. Batching INSTEAD is
`UserNotificationPreference.delivery = DAILY_DIGEST` — a different model, per
(user, farm) where this is per user. The job deliberately covers that
population too, because `resolvePersonDelivery` returns `digest-only` for it
while the FARM digest counts `Notification` rows, which a channel event never
writes: those people would otherwise get no channel push AND no channel digest.

**`User` HAS NO `deletedAt`.** The first draft's `where` used one, typechecked
clean, and failed at runtime — an extended-client `where` key is invisible to
`tsc`, the same class as the five wrong `select` keys P5.6a shipped. The four
lifecycle columns are `suspendedAt`, `deletionRequestedAt`, `terminatedAt`,
`pseudonymisedAt`. **An erased account is excluded by `pseudonymisedAt`, and
`suspendedAt` does not cover it** — a self-service erasure never sets
`suspendedAt`, and P5.6b keeps the `User` row alive on purpose, so "the row
exists" cannot be read as "there is somebody to notify".

**The opt-in route has no GET, and the switch is the feature.** `PUT
/api/account/channel-digest`; the value rides `/api/auth/me`, which is the
`bottom-tabs` convention. `channelDigestOptIn` defaults to FALSE, so without
`ChannelDigestCard` on `/account/profile` the job would run every 15 minutes
over an empty population for ever — green, silent and indistinguishable from
working. That is #2844 and P9.3's entry-point rule. The card gates on
`social.channels` rather than a flag of its own, so the control cannot be dark
while the feature needing it is live — and since P11.9 the `PUT` route gates on
the same flag (404 when off), where it used to write the column with the card
hidden.

**Its schema is NOT strict, and that was a correction.** The docblock credited
`.strict()` with refusing a misspelled `optin`; a mutation removing it left
every case green, because zod strips unknown keys and the refusal always came
from the REQUIRED key. The claim was true and its mechanism was not. Not being
strict also buys forward compatibility — a newer client sending an extra field
keeps working, the posture `bottom-tabs` takes toward tab ids it has never
heard of.

### P11.2: the social SLOs, and a worker that never reported to Sentry

`SOCIAL_SLO` in `src/lib/slo/social-slo.ts` is the ONLY place the social
thresholds live. Three things read it:
- `/api/readyz` `capabilities.socialSlo`, which is watched and never gated;
- `docs/slos.md` SLO 8, which `social-slo-single-source` derives from the
  constant;
- P11.8's launch rollback, through `evaluateSocialSlo`.

Change the constant first. Never restate a number at a call site.

**Until P11.2 the worker and scheduler never called `initSentry`.**
`captureError` returns early in an uninitialised process. So every `runJob`
capture in the worker went nowhere, while the web tier reported, and the
executors not wrapped in `runJob` had no capture at all. Now:
- both processes initialise Sentry, tagged `component: worker|scheduler`;
- every queue's `failed` handler reports the FINAL attempt through
  `reportFinalFailure` (a derived population, so a new queue is covered);
- the worker flushes Sentry on shutdown.

**Delivery is timed from commit (`createdAt`) on two paths, judged
separately:**
- `realtime`: the bus message reaches a process holding a live stream. It is
  timed at the RECEIVER, once per message, only when somebody is subscribed.
- `push`: `person-push-send` delivered something. Held (quiet-hours) pushes are
  never sampled.

**The `push` path had NO samples until it was found on 2026-12-22.** The
`person-push-send` executor copied its payload field by field and the copy
lacked `occurredAt`, so `runPersonPushSend` never recorded one, and readyz
reported `push` as `insufficient` from P11.2 onward. The executor now passes the
payload WHOLE, and `tests/unit/jobs/person-push-send-executor.test.ts` holds the
payload and input types to the same keys at compile time. **Read real push
timings before trusting the limit**: a push crosses Apple's and the browser
vendors' services, and the 2 s p95 was set without one push sample, so check
the measured distribution before a national rollback can trip on it.

The bus payload gains `at` for `person:` and `channel-activity:` channels
ONLY. A farm `notif:` payload stays exactly `{ id }`, and subscribers still
receive `{ id }`. A new social publisher passes the row's `createdAt` as the
third argument, or it is simply not measured.

**`insufficient` is never `ok`.** A signal under its minimum sample cannot pass
or breach. A rollback that tripped on 1 error in 10 requests would close a
national launch on noise.

**The two alerts are JSON-path uptime checks that ACCEPT 5xx**
(`infra/alerts/social-slo.yml`). Readyz returns the same body on a 503, so a
database outage pages once, not three times. They cover the moderation queue
and Redis memory only. Delivery and the error rate are acted on by the P11.8
rollback, which emails.

### P11.8 — the national launch, and the guard that returns it to cohort

`POST /api/admin/launch {mode}` opens registration nationally (OD29);
`launch-rollback-guard` returns it to cohort every minute it sees a breach.
Runbooks: `docs/runbooks/launch.md`, `docs/runbooks/launch-rollback.md`.

**The launch widens exactly TWO flags**, `LAUNCH_KEYS` in
`src/app-layer/usecases/launch.ts`: `auth.open-registration` and
`social.referrals` (owner ruling 2026-12-21). The social flags that were
already on for everyone are deliberately NOT launch keys, because a rollback
must never take a feature from people who had it.
`tests/guards/launch-rollback-shape.test.ts` holds that list.

**Open registration STAMPS `accessGrantedAt`** (`isAccessPending`, owner
ruling). A rollback therefore closes the door to NEW arrivals and re-locks
nobody who joined while it was open. The flag is read with a NULL user, so a
cohort on that row answers OFF for everybody.

**The pre-launch snapshot is in the `launch` chain of `PlatformAuditLog`**:
`LAUNCH_OPENED` carries it and is appended BEFORE any flag moves;
`LAUNCH_ROLLED_BACK` records the restore. The newest entry in that chain IS
the launch state.

**Every flag write goes through `upsertFeatureFlag`.** That path audits and
invalidates the 30s flag cache; a direct row write would leave a rolled-back
flag ON for up to 30s with no record.

**Nothing here touches `FEATURE_FLAGS_FORCE_OFF`.** The guard narrows two rows.
It trips on the second consecutive breached reading of `evaluateSocialSlo`
(once if Redis is unreadable), never on `unknown`/`insufficient`, and never
re-opens. Dry run is the `launch.rollback-dry-run` FLAG, not an env var,
because an env var needs a container recreate; its absence means enforce.
Re-opening is a human call to the same `POST`.

**The notice queue ALONE mails rather than rolling back (OD41, owner ruling
2026-12-21, amending OD29).** Its input is
`POST /api/public/notices`, which needs no credential, so a national rollback
on that signal was reachable by one anonymous notice and a quiet day; and a
stale queue is fixed by a moderator, not by closing registration. A queue-only
breach is mailed once per streak as `moderation_backlog`, and the signal stays
on readyz and its uptime alert. With delivery or the error rate breached too,
the guard rolls back as before. The two count on SEPARATE streaks
(`BACKLOG_STREAK_KEY`): on a shared one a standing backlog pre-armed the guard,
so one bad delivery reading closed the launch without the second.

**Transitions are serialised (P11.9).** `openLaunch` and `rollbackLaunch` take
a transaction-scoped advisory lock (`LAUNCH_LOCK_KEY`, deliberately NOT the
appender's `platform:launch`) and re-read the chain under it. Unlocked, two
concurrent opens could each append `LAUNCH_OPENED`, and the second could
snapshot flags the first had already widened, so a rollback restored the
widened state. A `LAUNCH_OPENED` whose snapshot cannot be parsed now closes
every launch key on rollback (`snapshotUnreadable: true` in the chain) instead
of restoring nothing while reporting `rolledBack`.

### Which «Известия» rows also reach the phone (#2929)

Owner decisions 2026-12-28: exactly four more, a new message in «Борса», a new
interest in an offer there, a rent contract about to expire and a grain delivery
period about to END (not one already over). They join the task, field-alert, machine-area and ЕПОРД pushes.
Every other `Notification` row stays in the list only; sending another one is an
owner decision. All go through `push-send`, which asks `resolveDelivery`.

- **«Борса»** (`exchange-message-push.ts`): one banner per thread through
  `collapseKey`, as a direct message has. Fewer people than the row reaches:
  never the writer, never across a person block with the writer or the other
  farm's principal, never a MECHANISATOR or a farm with EXCHANGE off. The sender
  waits at most 2 s for it (`within`): with Redis down `queue.add` never settles.
- **An interest («Заяви интерес»)** goes through the same function
  (`kind: 'interest'`) and the same rules, one banner per listing. Told: the
  farm's OWNER/ADMINs and whoever listed the offer (not a MECHANISATOR), who
  also gets the «Известия» row; the email stays with OWNER/ADMIN. One alert per
  press: the press writes no message, and a repeat is refused by the unique
  (listing, buyer's farm) before anybody is told. Its text does not say «отговорете»: the
  iPhone app shows an interest but cannot answer it.
- **The two sweeps** (`sweep-push.ts`): ONE push per person per farm per run,
  because leases of one farm end on the same day. Only the rows THIS run wrote
  count (`rowsWrittenBy`), so overlapping runs do not both push.
- **They open `/notifications`, not `/rent` or `/grain/contracts`**: the iPhone
  app has no screen for either and its `PushLink` answers nil. When it has one,
  that is the link to change. `person-push-link-resolves` grades the WEB routes
  only, so it cannot see this.

### P9.10 — a post's COST does not move with the channel's size

#1200's standing rule — "one publish per post; no per-member DB reads in
loops" — is held by an EXECUTING test since 2026-12-20, not only by D1.
`tests/integration/p9-10-channel-fanout-cost.test.ts` counts the statements
the `pg` driver sends during one `postToChannel` and requires them EQUAL at 6
and 2,000 members, and equal for 1 and 5 mentions. D1 is a rule about source
text; a per-member read one hop away passes it and fails this.

**There is no channel-topic broadcast, so an ordinary post publishes NOTHING.**
Events go to `channel-activity:<userId>` for the people a post is FOR — up to
five mentions and a reply's parent author — so fan-out is bounded by six
whatever the size. Do not add a "new post in #channel" publish to every member:
that is the reachable-by-anyone-who-joined shape P9.3 refused, and the test
fails on it. Recipient languages are ONE `in:` read; a per-recipient lookup is
the N+1 the push half's docblock names, and it fails the test too. Measured:
8 statements for an ordinary post, 14 with five mentions, at either size.

**At most ONE push per person per channel per 30 seconds** (owner ruling
2026-12-21): `claimChannelPushSlot` in `src/lib/channels/push-throttle.ts`
takes a `SET … EX 30 NX` key per (recipient, channel) on the DURABLE Redis
before `person-push-send` is enqueued. The SSE frame is never throttled, and
the claim fails OPEN (no Redis, an error, or >250 ms) — a missed throttle costs
one extra push, a failed push costs the message. Banner replacement
(`collapseKey`) and `CHANNEL_POST_LIMIT` were the only bounds before it.

**A held event is HELD, never dropped.** The first version skipped it, so «A
mentions you at 0 s, B answers your question at 8 s» never told you about B.
A held event is noted in a per-window Redis set, with its reason. Its own
`person-push-send` runs `throttled: true`: at night it writes its
`PersonPushDeferral` row; by day it sends nothing.

ONE `channel-push-trailing` per (person, channel, window) runs after the window
closes. Its id comes from `jobIdFor`, and the id is what dedupes it. The job:
- reads the set without clearing it;
- re-checks mute, ban, block (`blockedAmong`), post visibility and the read
  cursor (`lastReadAt`) — for TOP-LEVEL posts only, since the feed never shows
  replies;
- drops a post that already has a deferral row: it belongs to the 06:00
  summary, so a window straddling 06:00 does not tell the person twice;
- in quiet hours, writes the deferral rows still missing, through
  `holdPersonPushes` (the one writer). This covers a window held before 22:00
  that closes after it;
- otherwise claims the NEXT window under an id derived from the one it
  drains, and sends «Има още за Вас в {channel}» linking to «За Вас».
- **If a fresh event already opened that window, it CARRIES its posts into
  it** — notes them there and schedules that window's trailing job, throwing
  if either fails. That event's push named only ITS post; standing down
  instead lost a reply held between two mentions (0 s / 8 s / 30.2 s), which
  main had pushed.

It clears only the members it READ (SREM, never DEL), and only after acting.
An unreadable set throws and the job retries (3 attempts); the set lives 24
hours, because an expired one reads as "nothing held" and the job would
succeed having told nobody. **A window id is never proof of a send**: a
failed send gives its window back, so a successful send writes a SENT
marker (2 h) for the drained window, and every run checks it before
anything else. Each attempt claims under its own id (`<drained>.t.<hex>`):
an open window that is an earlier attempt without a marker means "nobody was
told, send"; the drained window itself still open means the job ran early,
and it throws. The carry is one SADD and throws if its target window closed
before it was written. Worker-side Redis calls wait 5 s, not 250 ms. A send
that meets quiet hours at the 22:00 instant throws, so the retry writes the
deferral rows. At
night the summary is enqueued even when every row exists (the id dedupes it).
One post can carry two rows (its own throttled send and the trailing job), so
the summary counts DISTINCT posts.

Recipients are handled IN PARALLEL, each in its own try/catch — a sequential
loop made a Redis outage cost every recipient's 5 s command timeout in turn:
- one failure costs nobody else their push;
- a recipient whose push was not enqueued gives its window back;
- a held event whose note or trailing job cannot be written, or whose note
  landed after its window closed, is sent as an ordinary push instead (fail
  open).

`tests/integration/channel-push-throttle.test.ts` executes all of this.

`tests/load/channel-feed.js` refuses a production `BASE_URL` in `setup()`.
Measured p95 262.3ms over 13,935 trips against 2,000 members, on the load-test
workflow's runner. Runbook: `tests/load/README.md`. Note:
`docs/implementation-notes/2026-12-20-p9-10-verification.md`.

### The farm-claim review console, and a SECOND DOOR for a person

#2963. P3.9 shipped the farm-identity review mechanism — usecase, keyed queue,
keyed verify, keyed dispute, all Edge-reachable — and no way in for a human.
Measured 2026-11-10: **one claim, PENDING for 28 days**, because reviewing it
meant holding `PLATFORM_ADMIN_API_KEY` and composing a request by hand. That is
the #2844 shape, not the Edge-severance shape, and the two are worth telling
apart: ask whether the mechanism is REACHABLE and separately whether anything
OFFERS it.

**A claim is filed at TWO doors, and neither stores the number**: creating the
farm, and `POST /admin/farm-profile/eik` for a farm that has none (#3844). Both
refuse through `assertUsableEik` and answer `pending_review` whoever holds the
number. The second works under a per-farm lock and corrects a claim that is still
PENDING, which is refused once staff have decided; the profile's own save never
carries `eik`, and `FarmProfile.eik` is still written only by staff verification.

**A claim is about an ЕИК or a УРН, and either verifies the farm (OD76,
#3862).** `FarmIdentityClaim.kind` says which; the hash column keeps the name
`eikHash` for both, with a `LookupKind` each, and the «one VERIFIED claim per
number» index covers both. The УРН doors are farm creation and `POST
/admin/farm-profile/urn`, where a PENDING number may be corrected. Every reader
of «verified» goes by the claim's STATUS alone, so do not filter one by kind;
text that names the number does need it (`eikVerification` /
`urnVerification`). There is no register of УРН numbers: the farmer emails a
document with the ЕГН covered, and only `documentSeen` (which KIND it was) is
kept. An ЕГН typed as a УРН is refused by `assertNoEgnAsUrn` before anything is
hashed, and one in a reviewer's reason by the review usecases. `FarmProfile.urn`
stays a plain typed field until a claim is verified, so a filled `urn` proves
nothing.

**The registered company name is a HELP and verifies nothing (OD21, #3862).**
`RegisteredCompany` is filled by hand with `dist/company-register.mjs`
(`docs/runbooks/company-register.md`), and is empty until then. **It never holds a
natural person's name**: only legal forms in `NAMEABLE_LEGAL_FORMS`
(`src/lib/company-register/format.ts`) enter, never ЕТ or a partnership, and an
unknown form stays out. A number that was left out answers exactly as one nobody
has; do not add a reason. The name is kept per claim in `FarmClaimRegisterEntry`
because a claim holds only a hash, and the reviewer still types the number. The
register's own files, and the ready-made list used instead of them, name people
and never go to the server.

**A PLATFORM-KEY ROUTE CANNOT BACK A PAGE, and the answer is a second door —
never a key in the browser.** `route-permissions.ts` says it for the flag
console: a browser holds no key, and shipping one inlines a platform credential
into every user's bundle. So a keyed route stays for scripts and a
session-gated sibling serves the page, gated on `requirePermission('admin.manage')`
**plus** `assertPlatformSupport(ctx)`. Both halves are load-bearing: permissions
resolve from Role, so every tenant's admin holds `admin.manage`, and these
models are TENANTLESS — for farm claims that means an ADMIN of any farm could
otherwise verify another farm's identity.

**The session door is also where attribution becomes a person.** The keyed
verify route reads `reviewedBy` from the BODY, so whoever holds the key can
type any name into the audit trail; the session routes take `ctx.userId` and
their schemas have no such field. When you add a second door, check what the
first one accepts from the caller — #2735 is the general fix.

**A write whose evidence is SUPPLIED cannot have a one-click control.**
`verifyFarmClaim` takes "the ЕИК the reviewer found in the register. Never read
from the row" (or the УРН they read on a document) — the claim stores a blind
index, so the reviewer looks the farm up independently and types what they
find. An «Одобри» button would let somebody promote a claim without doing the
lookup, which is the single thing that input shape prevents. Before building a console for a usecase, read its
INPUT: the shape says whether a one-click action is even coherent.

**And the refusal path must be no harder than the approval path.**
`disputeFarmClaim` deliberately takes no number for exactly that reason. A console
wiring only `verify` makes approving a field and a button while refusing needs a
terminal, and that asymmetry nudges a reviewer toward approval. It still
requires a REASON, because a reviewer's verdict and the automatic
`DISPUTED_COLLISION` both leave `status = DISPUTED` and the row cannot
otherwise say which happened. DISPUTED is not the end: `reopenFarmClaim` puts
the claim back to PENDING, with a reason too, at both doors. On a VERIFIED УРН the
same act WITHDRAWS it and clears `FarmProfile.urn`; a VERIFIED ЕИК is not
withdrawn there. Each decision and a withdrawal tell the farm's OWNERS
(`farm-claim-notices.ts`); a reopen does not.

**`FarmIdentityClaimStatus.REJECTED` is RESERVED and unimplemented** (#2974,
owner ruling): nothing writes or reads it, `ClaimStatus` narrows to the three
reachable members, and `farm-identity-rejected-is-unreachable.test.ts` holds
that premise — because `listFarmClaims` CASTS (`r.status as ClaimStatus`), and
a cast removes the target a later mistake would fail against. A docblock
claiming "nothing writes X" is a safety argument that expires silently; make it
a test.

## Failing tests

A failing test on a branch is a failing test, full stop. "Pre-existing on
main" is a diagnosis, not a license to bypass it. The rule:

- **Run the affected test suites before claiming a task is done.** Don't
  rely on "my changes only touch X" — Jest projects, structural ratchets,
  and import graphs catch surprising regressions.

- **When a test fails, find the root cause first.** Check whether your
  change broke it; if not, check whether it's failing on `main` too. The
  goal is to know what the failure means, not to assign blame.

- **Pre-existing failures must be fixed, not bypassed.** If a suite is
  red on `main`, that's a bug — open a focused fix PR, link it from the
  current PR, and either (a) include the fix in the current PR if it's
  small and on-scope, or (b) explicitly call out the blocker in the PR
  description. Never silently admin-merge through a red test.

- **Never use `gh pr merge --admin` to push past failing CI** without
  the user's explicit authorisation for that specific PR. Required
  checks exist for a reason; the cost of pausing is low, the cost of
  shipping a regression to main is high.

- **Apply the same standard to dependency PRs.** A dependabot bump that
  breaks a test on `main` still needs the underlying breakage fixed,
  even though the bump itself is mechanical.

The exception: if the user has explicitly said "merge despite the
failures, I know what they are" for a specific PR, that authorisation
stands for that PR only — not as a precedent.

## A merged PR body is not a tracker

Scope you deliberately leave out is tracked only if it exists as an **open
issue**. A carve-out explained in a PR description is invisible the moment that
PR merges — nobody greps merged PR bodies. **File the remainder as its own
issue BEFORE you merge**, and reference that issue from the PR.

The mechanical half is a trap worth knowing by name. This repo's
`squash_merge_commit_message` is **`COMMIT_MESSAGES`**, so GitHub builds the
squash commit from the BRANCH COMMITS, not from the PR body. A `Closes #N` in
a commit message therefore closes #N on merge, and editing the PR body to say
"Part of #N" does **not** stop it. That is #641/#626 verbatim: the body opened
with *"Part of #626 — deliberately does NOT close it"*, the branch commit said
`Closes #626.`, and the merge closed the issue anyway. The failure is silent
and inverted — the PR page displays the careful "Part of", while the issue
quietly reads CLOSED.

**The PR BODY closes too, independently.** The paragraph above explains that a
commit's keyword closes an issue even when the body says "Part of", which reads
as though the body were inert. It is not: a closing keyword in the PR
DESCRIPTION closes the linked issue on merge whatever the commits say. #2202
shipped a body opening `Closes #2199 (Fix A only — Fix B is a rendering change
and stays open there)` over a commit that correctly said `Refs #2199`, and
#2199 closed. Both channels close; neither cancels the other, and a
parenthetical in the same sentence cancels nothing.

So when a PR only partly addresses an issue, the closing keyword must not
appear in ANY branch commit NOR in the PR body: write `Part of #N` / `Refs #N`
in both. If you
notice late, amend the COMMIT — amending the body changes nothing, and
`gh issue reopen` plus a comment stating what shipped and what remains is the
recovery.

**And the keyword closes even inside a DENIAL.** GitHub's parser matches
`close #N` as a substring; it does not understand negation. So the sentence

> This does NOT close #748.

**closes #748.** Measured 2026-09-04: two issues (#748, #796) were closed by
commits whose text said, in terms, that they must not be. Both were written
deliberately to prevent exactly that outcome, which is what makes the trap
worth a rule rather than a caution — the more carefully you disclaim, the more
likely you are to trip it.

Never write the words `close` / `closes` / `closed` / `fix` / `fixes` /
`resolve` / `resolves` anywhere in the same SENTENCE as a `#N` you intend to
leave open, even negated. Say what remains instead:

> Ships one measured cause; the swallowed `networkidle` waits are a separate
> PR. Refs #748.

**"Adjacent" was too narrow, and the two channels do not agree. Measured
2026-11-02 on a matched pair.** Both of these have the identical shape —
keyword, four intervening words, number — and they went opposite ways:

| channel carrying it | text | outcome |
|---|---|---|
| **PR body** (#2716) | `Closes the wiring half of #2691` | **CLOSED #2691** |
| **commit message** (#2701) | `Closes the RSS half of #2698` | **left #2698 open** |

In the second case the PR body said only `Refs #2698`, so the commit was the
only channel carrying a keyword — and nothing closed. In the first, BOTH
carried that line, so the timeline's attribution to the squash commit cannot
tell them apart; the negative result above is what identifies the PR BODY as
the cause. **So the body's parser spans intervening words and the commit's
appears not to.**

That asymmetry is the actionable part, and it is the opposite of the
intuition: the body is the LENIENT channel, while the paragraphs above are
all about commits. Do not rely on the commit parser's narrowness — one
measurement is not a specification, GitHub documents neither, and the
adjacent form in a commit closes for certain (#626, #748 above).

**The rule, therefore, covers both channels and both directions.** Narrowing
a claim ("closes the wiring half of") and negating it ("does NOT close") are
the SAME mistake, and the careful phrasing is what produces it. If a PR
closes one issue and references another, write `Closes #A.` as its own
sentence and `Refs #B` in a different one — in the body AND in every commit.

A worked consequence: that commit's failure to close was not a lucky escape,
it was a LOSS. 2698 has real remaining scope, the commit asserted it was
handled, and the only reason the issue is still open for anyone to find is
that the parser did not read the sentence the author wrote. Say `Refs` and
mean it, rather than writing a close you are relying on GitHub to ignore.

### The same parser eats a QUOTED CI-skip marker — 2026-10-30

The section above is about one substring GitHub matches without understanding
context. There is a second, and it is worse, because it fails SILENTLY in the
direction of nothing happening at all.

A commit message that **quotes** a skip-CI marker still skips CI. #2478's body
described the defect it was fixing by naming the offending commit verbatim:

    ... the commit-back landed as `3debc28c chore(release): 12.80.2 [skip ci]`
    — then hung for nine more minutes ...

Backticks, an indented block and a surrounding sentence are all invisible to
the parser. The result was **zero workflow runs** on the pull request: no
check-runs on the head sha, `mergeStateStatus: BLOCKED`, and `gh pr checks`
reporting "no checks reported on the branch" — which reads exactly like CI not
having started yet. Closing and reopening the PR did not help, because the head
commit's message is what is read. Three recent PRs had 28 check-runs each, which
is what made it clear the cause was the PR and not the repository.

**It compounds at the merge.** `squash_merge_commit_message` is
`COMMIT_MESSAGES`, so the marker rides the squashed commit onto `main` — where
it suppresses `main`'s own CI *and* the Release workflow, whose job-level `if:`
reads that exact token (`release.yml`, the `!contains(...)` guard). A PR fixing
the release pipeline would therefore never have been released.

**How to apply.** Never write a skip marker — `[skip ci]`, `[ci skip]`,
`[skip actions]`, `[no ci]`, `***NO_CI***` — into a commit message or a squash
body, even inside a quotation, a diff excerpt, a log paste or a table. Refer to
it instead: "carrying a skip-ci marker", "the commit-back commit (whose subject
suppresses CI)". If you have already pushed one, the branch is not broken —
push a further commit whose own message is clean, and supply an explicit
`--body` at squash time so the marker does not reach `main`. Pasting a job log
or a `git log` excerpt into a commit message is the likeliest way to do this by
accident. Same family as [[github-squash-closing-keyword-trap]]: the lesson is
not "be careful", it is that **a commit message is executable input**, so
quoting one inside another is a code-injection shape with no escaping
mechanism.

## Key Conventions

- **Zod schemas** for all API input validation live in `src/app-layer/schemas/` (backend) and `src/lib/schemas/` (shared).
- **A conflict in a committed generated artifact: run `npm run merge:main`, do
  not resolve it by hand (#1608).** `src/generated/openapi.json`,
  `src/generated/route-inventory.json`, `src/generated/assistant-actions.json`,
  `tests/contracts/__snapshots__/*.snap`
  and `package-lock.json` conflict on most concurrent PRs — `openapi.json` is
  one ~1 MB document, so two PRs touching *different* endpoints still edit the
  same file. `scripts/merge-main-regenerating.sh` (that alias) merges first and
  regenerates afterwards, which is the ordering that makes it correct, and it
  handles `package-lock.json` by re-applying only the declared-dependency delta
  rather than reinstalling — a full `npm install` on a glibc host silently drops
  all 34 `libc` platform entries.
  **Do not reach for a `.gitattributes` merge driver.** It was proposed,
  built and measured on #1401 and is worse than doing nothing: a driver runs
  DURING the merge, before git has written the merged sources, so it
  regenerates from pre-merge inputs and silently drops the other branch's
  change where plain git's text merge produced the right file.
  `tests/guards/generated-artifacts-have-no-merge-driver.test.ts` holds that,
  and #1608 was filed proposing the driver again precisely because none of this
  was findable from the conflict.
- **A breaking API change is measured against the PR's BASE, and regenerating
  the spec no longer silences it (#1228).** `tests/contracts/openapi-breaking-change.test.ts`
  compared the committed `src/generated/openapi.json` against a spec generated
  from the SAME tree — and step 1 of the documented contract procedure
  (`npm run openapi:generate`, enforced for schema dirs by
  `scripts/check-openapi-sync.sh`) makes those two sides equal, so the gate
  held a tree against itself and reported no breakage whatever the API did.
  The baseline now comes from the PR's base commit: CI materialises it into
  `OPENAPI_BASE_SPEC` (the `test` job checks out at depth 1 and its base fetch
  is `--filter=blob:none`, which supplies trees but not blobs), with
  `RATCHET_BASE_SHA` as the fallback and `RATCHET_DELTA_REQUIRE_BASE=1` so a
  base it cannot read is a hard failure rather than a silent skip. **So if you
  remove a property, narrow an enum or make a field required, the gate goes red
  and is supposed to** — regenerate the spec, and if the change is intended,
  say so in the PR for a reviewer rather than looking for a way to quiet it.
  The base-resolution logic is shared with the coverage ratchet in
  `tests/helpers/ratchet-base.ts`; do not fork it. Its one subtlety is that
  `git ls-tree` finding no file at the base means EITHER a genuinely new spec
  OR a commit this clone never fetched, so `commitPresent` is asked first —
  only the former is a pass.
- **Money is integer CENTS and rates are BASIS POINTS — never a float, and
  never computed on the client.** `src/lib/insurance` is the worked example:
  `quotePremium` does round-half-up in integer arithmetic
  (`floor((cents * bp + 5_000) / 10_000)`), so nothing is a float at any point,
  and `MAX_SUM_INSURED_CENTS` is capped at 1e11 precisely so `cents * bp` stays
  inside `Number.MAX_SAFE_INTEGER`. Instalments are split so the parts sum back
  to the total EXACTLY, with the leftover cents on the FIRST one.
  Render with `formatCents(cents, symbol, locale)`, never `useExactMoneyFormatter` —
  that goes through `formatDecimal`, which sets `maximumFractionDigits` only and
  renders "€10,000" and "€3,333.3", and a premium schedule must show its cents.
  The client may PREVIEW a price but never states one: the request body carries
  only the inputs, the server recomputes, and the stored snapshot is what the
  operator is shown. `tests/unit/insurance/client-server-agreement.test.ts` pins
  that the two sides agree.
- **A number on a screen is written in the VIEWER's language (#3854).** The
  comma is the decimal sign in Bulgarian, so an en-US «12,500 t» reads as twelve
  and a half. A client component takes `formatDecimal` / `formatFixed` /
  `formatTonnes` from `useNumberFormat()` (`@/lib/i18n/use-number-format`), as
  dates come from `useDateFormat()`; anything else passes the locale, which
  `@/lib/number-format` REQUIRES. An input's value, an export and an API body
  stay machine-readable and never go through these.
- **A URL field in a payload schema uses `httpsUrl()`** from
  `@/lib/schemas/url`, never a bare `z.string().url()`. Under the installed zod
  (4.4.3) the loose form accepts `http://`, `ftp://`, `file://`, `data:`,
  `urn:` and `javascript:` — all measured. This is contract-narrowing, not XSS
  remediation (React 19 rewrites `javascript:` hrefs and the CSP carries no
  `unsafe-inline` in `script-src`); what survives those is the plain `http://`
  downgrade and a field contract far wider than the field's purpose.
  `tests/guards/payload-url-scheme.test.ts` scans
  `src/app-layer/schemas/` + `src/lib/schemas/` from the FILESYSTEM, so a new
  schema file is covered the moment it exists. A field that must stay open goes
  in `OPEN_BY_DESIGN` keyed `file:field` **with a written reason** — the two
  entries there today are output-DTO fields holding server-minted RELATIVE
  paths, which `httpsUrl()` would reject. A "no stale entries" test removes the
  exemption's cover as soon as the field is pinned or deleted.
  **A scheme pin is not an SSRF guard.** `https://169.254.169.254/` passes it.
  For a URL the SERVER will fetch, the host policy lives in
  `@/lib/security/webhook-safety` and is **two layers, both required**:
  `checkWebhookUrl` (structural — scheme + literal host) and
  `assertPublicAddress` (resolves DNS with `{ all: true }`, refuses if ANY
  address is private, bounded at 2s, fails CLOSED on a resolve error, per-host
  cached). Web Push additionally uses `checkPushEndpoint`, an ALLOWLIST of the
  known push services (FCM, Mozilla, WNS, Apple), at subscribe AND at send.
  **`isPrivateAddress` returns false for anything that is not an IP literal**,
  and that is deliberate: it used to match `startsWith('fc')` on a raw
  hostname, so it classified `fcm.googleapis.com` — every Chrome/Android push
  endpoint — as a private address (#696). A NAME is not an ADDRESS; names are
  the blocklist's job and DNS's job.
  **A URL the server will `fetch` needs the policy at every HOP, not once.**
  `fetch` follows redirects by default — measured: a `302` to
  `http://127.0.0.1:9/` is followed, so a check before the call validates the
  URL the caller chose while the responder chooses where the request lands.
  Use `fetchPublicUrl` from `@/lib/security/safe-fetch`, which takes the
  redirect loop back (`redirect: 'manual'`) and re-runs both layers per hop.
  Web Push goes through it too: `web-push` only BUILDS the request, because its
  own sender has no total deadline and buffers the response without a cap.
  **`maxRedirects: 0` for any request whose BODY carries a credential**: the
  OIDC token exchange POSTs `client_secret`, and following a redirect would
  re-send it to a host the responder named (#708).
- **An invite rule lives in `src/lib/invites/`, once.** There are TWO invite
  kinds — `TenantInvite` and `OrgInvite` — with two usecases, two members
  screens, two public acceptance pages and two catalogue subtrees
  (`admin.members`, `org.members`). Three rules are therefore shared rather
  than spelled per kind, and each was a PAIR before #3490 converged it:
  `invitedDomainOf` (the invited DOMAIN and never the address — owner ruling
  2026-12-11, because both pages are public and a token gets forwarded; it had
  THREE spellings, two of them in audit rows), `inviteDeliveryToken`
  (#1769's provider event type → this API's token, mapped server-side so a
  Resend change is not a client change) and `inviteStatusBadge` (the priority
  order: REFUSED is terminal and beats a delivery failure, and both can be true
  at once). A third invite kind adds a call site, never a copy — a disclosure
  rule with two spellings is #1664's shape, where the divergence is a
  disclosure instead of a wrong sentence. **Both lists use an explicit
  `select`**: `token` is a bearer credential, a bare `include` returns it, and
  the org list served it into a page's RSC payload for as long as #1450's fix
  covered only the farm one.
- **Audit trail**: Call `logEvent()` from `src/app-layer/events/audit.ts` after mutating state. Entries are hash-chained — never write directly to the `AuditLog` table. `logEvent(db, …)` writes on the transaction it is given; a caller with NONE uses `logEventStandalone(ctx, …)`, never the global client (`log-event-takes-a-transaction`). Do not tell the two apart by `'$transaction' in db`: Prisma 7.10 leaves it on a transaction client. The three chain writers pass a payload through `toStoredJson` BEFORE redacting and hashing, so the hash covers the JSON the row stores; hashing a raw Date or Decimal writes a row that fails verification for ever. A row is plaintext and outlives an erasure, so it names a changed encrypted field and never holds its value: both writers redact by KEY from the encryption manifests (`redactProtectedValues`), and a value put into a `details` sentence is the call site's to avoid — `docs/epic-b-encryption.md`. A counterparty, a supplier, a file name and an evidence title are kept out the same way (`FREE_TEXT_NAMES`): write `contractRef` / `fileRef` / `evidenceRef` from `@/lib/audit/subject-refs` in `details`, and `resolveAuditSubjects` shows the record's current name when the log is read (#3812). Rows older than 2026-12-22 are cleaned once, in the columns outside the hash only, by `dist/redact-audit-log.mjs` (`docs/runbooks/audit-log-cleanup.md`); the append-only trigger has no exception and must not get one.
- **Audit verbs: domain verbs are the deliberate majority, not a wart.**
  `AuditEventPayload.action` is a bare `string` with no enum, no registry
  and no guard, so the convention is the only thing holding it. Measured
  over every `logEvent` call site in `src/app-layer` carrying a literal
  action: **193 sites — 65 canonical (34%: `UPDATE` 26, `CREATE` 22,
  `SOFT_DELETE` 9, `DELETE` 8) and 128 bespoke (66%) across 106 distinct
  domain verbs.** `docs/app-layer.md` teaches the domain form
  (`action: 'WIDGET_CREATED'`) as the canonical example. The rule:
    - **Canonical verb** (`CREATE` / `UPDATE` / `SOFT_DELETE` / `DELETE`)
      when the operation genuinely *is* a create/update/delete of the row
      and `changedFields` already says what moved. The lot-move audit
      (`inventory.ts`, #391) is the reference: changing `locationId` IS a
      field update.
    - **Domain verb** (`LOTS_BLENDED`, `STOCK_RECEIVED`,
      `HARVEST_LOT_CREATED`, …) when the row-level shape understates a
      distinct business event. `detailsJson.operation` is `'created'` for
      an ordinary lot creation, a harvest lot AND a blend, so the verb is
      the only field a SIEM filter can separate them on. Stay consistent
      *within* an `entityType`: five of `InventoryLot`'s six audit writes
      use domain verbs, so canonicalising the sixth would make it the odd
      one out, not the tidy one.
  Do not "clean up" a domain verb to a canonical one on consistency
  grounds alone — measure the family first (issue #393 item 4 proposed
  exactly that, on a premise the measurement contradicted).
- **Error classes**: Use typed errors from `src/lib/errors/` rather than throwing raw `Error`.
- **Uploaded bytes always reach a scanner.** Two shapes, both in
  `@/lib/upload/ingest`, and which one you need is decided by whether the
  bytes get a `FileRecord`:
    - **Record-backed** (evidence, journal, invoices, importers) →
      `ingestUploadedFile(tenantId, file, opts)`. Allowlist → MIME-reconcile
      → scan → write, then the caller mints its `FileRecord` inside
      the same transaction as the entity write and passes the returned
      `scanStatus` to `FileRepository.markStored`. INFECTED is refused for
      every caller, and a file the scanner could not check under `strict` is
      refused unless the caller passes `storeUnverified: true`, which returns
      NO `buffer`: such a file is kept, never parsed or sent to a model
      (`refused-upload-never-reaches-a-reader.test.ts`). A file stored earlier
      goes through `assertStoredFileMayOpen` / `assertStagedFileMayOpen`
      before anything opens it. Keeping an unchecked file is
      safe *here* because the download route asks `isDownloadAllowed` on the
      way back out — a claim that was false for four of five byte-serving
      routes until `tests/guards/download-route-gate-reachability.test.ts`
      was added as the EGRESS half of this convention (three ungated routes
      deleted as uncalled, one gated). Never restore a default on that `scanStatus` argument —
      `isDownloadAllowed('SKIPPED')` is true in every `AV_SCAN_MODE`, so a
      default meaning "unscanned" also means "downloadable".
    - **Record-less** (a fixed key streamed straight back by an image route:
      `avatars/<userId>.webp`, `promotions/<id>.webp`) → `scanOrRefuse(buf,
      opts)` **before** the write. There is no download gate to defer to, so
      the gate runs at ingest and the write does not happen unless it passes.
      Its policy is derived from `isDownloadAllowed`, not restated beside it.
  Enforcement is two guards, deliberately derived from two different roots
  because each is blind to the other's class:
  `tests/guards/upload-scan-explicitness.test.ts` (from `markStored` call
  sites — record-backed) and
  `tests/guards/upload-route-scan-reachability.test.ts` (from API routes that
  read `formData()` and handle a `File` — every class, including record-less).
- **A stored file is counted, budgeted and cleaned up.** Every `FileRecord` is
  minted through `FileRepository.createPending`, which refuses
  `413 STORAGE_QUOTA_EXCEEDED` past the farm's ceiling
  (`TENANT_STORAGE_LIMIT_BYTES`, default 5 GiB, both billing modes) under a
  per-farm lock. Check what the request names BEFORE writing bytes, wrap the
  recording transaction in `recordingStoredObjects(tenantId, [pathKey], …)` so a
  refused or rolled-back write leaves no object, and give the route
  `UPLOAD_LIMIT` (120/hour) with its own scope. PDFs and KML are parsed in a
  bounded child process (`src/lib/isolation/run-isolated.ts`) and image decodes
  take a slot from `withHeavyDecodeSlot`, never inside a transaction: one slot per
  person, and a request that waits 25 s is answered `503 SERVER_BUSY` with
  `Retry-After` (a job waits on). Take it outside a `catch` that means
  "unreadable file". Photos and recordings in messages and channels have no
  `FileRecord`: `person-media-quota.ts` holds each PERSON to 1 GiB of them.
  `tests/guards/uploads-are-bounded.test.ts` derives all four populations.
- **A file linked to a lot is kept at least three years** (owner decision,
  2026-12-31), from the day of the link (`src/lib/documents/lot-hold.ts`).
  Linking moves `FarmDocument.expiresOn`, which is all the nightly deletion
  reads, and a person's deletion is refused 409 `DOCUMENT_HELD_BY_LOT`. A new
  way to delete a library file takes `lockFarmDocument` and asks
  `document-lot-holds.ts` first, whose refusal names the lots; erasing a farm is
  the one exception. It is a hold, not a lock: whoever may delete the file can
  take it off its lots first, both acts audited. A trace says when files are
  deleted, cut or withheld (`documentsStatements`), never «none» for those.
- **i18n**: UI strings go through `next-intl`. Message files are in
  `messages/`. Server components use `getTranslations()`, client components
  use `useTranslations()`. **Every user-facing string is added to BOTH
  `en.json` AND `bg.json` in the same PR** — with a real Bulgarian
  translation, not the English value pasted in. Three guards enforce this so
  Bulgarian can't silently fall behind:
    - **No-new-hardcoded-string ratchet**
      (`tests/guards/no-hardcoded-ui-strings.test.ts`) — an AST scan of
      `src/app` + `src/components` caps hard-coded JSX text + user-facing
      string attributes at `CURRENT_BASELINE`; a new raw string fails CI.
      Every extraction PR lowers the baseline in the same diff. Error
      boundaries (`error`/`global-error`/`not-found.tsx`) are allowlisted.
    - **Key parity** (`tests/guardrails/i18n-completeness.test.ts` +
      `node scripts/i18n-diff.mjs --check`) — MISSING / ORPHAN /
      PLACEHOLDER-DRIFT between locales.
    - **Untranslated-copy** (same two files) — a `bg` value byte-identical
      to `en` that reads like prose is flagged; legitimately-identical values
      (brand, unit, deliberately bilingual) go in `UNTRANSLATED_ALLOWLIST`
      with a reason.
  `i18n-diff.mjs --check` runs in CI (the `Lint` job) and `.husky/pre-commit`.
- **The product's own nouns live in `docs/nav-vocabulary.md`, and a guard
  PARSES that file.** Key parity and the untranslated check are blind to a
  surface with two names: before P2.6 the exchange was «Борса» in the sidebar
  section header, the breadcrumbs and the map legend, «Пазар» in the sidebar
  item that navigated to it, and `Борса / Exchange` in the page heading — three
  spellings of one destination, every locale consistent, every guard green.
  That doc's table (`Concept | Bulgarian | English | Keys | Never |
  Namespaces`) IS the expectation `tests/guards/nav-vocabulary.test.ts` checks,
  so an owner reversal is one edit there and CI then names every catalogue key
  to follow. Do NOT restate a noun in the guard — and when you add a surface
  whose name people navigate by, add its row. The canonical **eight** today:
  «Борса» (the `/exchange` destination), «Тенденции» (`/trends`), «Пазар» (the
  sidebar SECTION holding them, plus the news category and price copy — the
  `Never` sweep bans a reserved noun as a key's WHOLE value, never the word),
  and five LAND rows from #1966: «Блок» / «Блокове» for a Location (owner
  ruling 2026-10-16 — `Локация`, `Обект`, `Нива` and `землище` all banned as
  whole values) and «Парцел» / «Парцели» for a Parcel («Имот» banned, because
  it is the CADASTRAL unit, and deliberately NOT swept under `ag.cadastre.` —
  the one subtree where a bare «Имот» is the right word). Two traps are
  recorded there rather than here: «нива» stays legal in PROSE, because it is
  what a farmer says for a field, and `assets.location` keeps
  «Местоположение», because where a machine physically sits is not a farm's
  block. A Location needs THREE rows because the table pins one value per row
  and checks both catalogues exactly, and the third is the DESTINATION's name:
  «Карта»/`Map` since 2026-11-19 (owner) for `sidebarNav.location` — which is
  also the bottom-bar tab — the page heading, its breadcrumb and the way back.
  The screen is named for the map; the thing on it is still «блок», so every
  field label keeps «Блок»/«Блокове», and the path stays `/locations` because
  it is the bar order shared with iOS.
  The same file carries the load-bearing spellings that must NOT be renamed
  (the sidebar section `id`, the `/exchange` + `/trends` path strings shared
  with the iOS bottom-tab order, `complianceMailbox`), with the reason each
  one stays — the discipline `no-legacy-brand.test.ts` applies to the previous
  brand.
- **An outbound email is written in the RECIPIENT's language, not the
  sender's.** `getTranslations()` resolves from the request cookie, which at
  send time is the *sender's* — on a task assignment the sender is the assigner
  and the recipient is the assignee. Use `translateFor(locale, key, params)`
  from `@/lib/i18n/server-messages` with an EXPLICIT locale, resolved via
  `resolveRecipientLocale(user.uiLanguage)` from `@/lib/email/recipient-locale`.
  The fallback there is `bg` — deliberately NOT `DEFAULT_LOCALE`, which is `en`
  for *unauthenticated* surfaces; an email recipient is a known user whose
  column default is `bg`.
  `EnqueueEmailInput.locale` is **required**, not defaulted: `NotificationOutbox`
  stores RENDERED text, so a forgotten locale is indistinguishable from a chosen
  one and would silently ship the wrong language. A producer with only an email
  must write `RECIPIENT_FALLBACK_LOCALE` so the decision shows in the diff.
  **A MISSING STRING IS REPORTED, since #2958 — it used to be silent.**
  `translateFor`'s chain is `[requested, DEFAULT_LOCALE]` and then `return
  key`: no throw, no log, no metric, so two different failures came out looking
  like success. A `bg` miss serves ENGLISH, which looks like a successful
  translation; a miss in both returns the KEY, which a recipient reads as a
  dotted path where a sentence belongs. The second shipped in P9.3d — the first
  Art 17 statements carried `statementOfReasons.action.CONTENT_AUTO_HIDDEN` as
  their action line. Now `i18n.locale_fallback` logs at **warn** and
  `i18n.key_missing` at **error**, deduped per `(locale, key)` per process.
  Behaviour is unchanged; only the silence is. **Do not read a green i18n gate
  as coverage of this**: key parity compares the two catalogues to EACH OTHER,
  so a key absent from both is perfectly balanced, and when P9.3d hit it the
  COUNTS matched too — six enum values, six catalogue keys, one of them dead.
  Inside an HTML template, **resolve each translated string to a local `const`
  before interpolating it** — `${escapeHtml(t)}`, never
  `${escapeHtml(await t('k', { n }))}`. Until #717 the escaping guard's
  extractor excluded braces, so the inline form was invisible to it; the
  extractor is brace-balanced now, and the local-const form keeps each
  interpolation readable at the point it is escaped.
  **A value shown to a recipient must not be a pre-rendered sentence.**
  `DueItem.reason` was English prose built in the monitor jobs; a monitor
  produces each item ONCE and the digest routes it to SEVERAL recipients whose
  languages differ, so the language is not knowable where the item is built.
  It is a descriptor now — `{ key, params }` resolved under
  `notificationEmail.digest.reason.*` at render time. Any future
  recipient-facing string produced far from its reader wants the same shape.
  **The invite email is the one exception, and it uses the INVITER's language**
  (#722). An invitee has no `User` row, so there is no recipient locale to read
  and any answer picks a proxy. The product call was the inviter's, via
  `inviterLocale(ctx.userId)` from `@/lib/email/inviter-locale` — right for the
  common case (a Bulgarian farm inviting Bulgarian staff) and no worse than
  English for a foreign invitee. **English is NOT the neutral fallback it looks
  like**: measured, four of five users carry `uiLanguage: 'bg'`. The resolver
  fails SOFT — an invite in the fallback language is recoverable, one that never
  sends because a lookup threw is not, and the invite row is already committed
  by then. `tests/guards/invite-email-locale-wiring.test.ts` derives the call
  sites from the filesystem, so a fourth invite route is covered the moment it
  exists.
  Every outbound email is now localised.
- **A CSV is rows, sent with `csvResponse(rows, locale, fileName)`** (`@/lib/http/csv-response`, over `writeCsv` in
  `@/lib/reports/csv`), never joined by hand (`csv-has-one-writer`). Excel in Bulgaria splits on `;` and writes decimals
  with a comma, so the reader's language decides both; a file with Bulgarian headings is always `'bg'`. Pass a number as a
  number, a date as `csvDay(day)`, a number inside a sentence through `csvNumber`. Everything else is text, and text
  that a spreadsheet would turn into a number or a date (a lot code, an ЕИК, a cadastral number) is written `="0012"`,
  which `readGrid` reads back. No `sep=` line: Excel then stops reading the file as UTF-8.
- **Path alias**: `@/` maps to `src/`. Always use this alias — never relative paths crossing layer boundaries.
- **`@/lib/storage`, never `@/lib/storage/index`.** `src/lib/storage.ts`
  AND `src/lib/storage/index.ts` both exist; the bare specifier resolves to
  the FILE, so the two name different modules that read as one. Production
  behaviour is identical (the shim re-exports the abstraction) — but
  `jest.mock` is keyed on the resolved path, so mocking one leaves the other
  REAL. That shipped a test which got the real `LocalStorageProvider`, whose
  `createReadStream` on a fixture path emitted an unhandled async `error`
  and killed the worker PROCESS: CI showed a flaky shard with no jest
  summary while the tests themselves passed. Guarded by
  `tests/guards/storage-module-specifier.test.ts`. More generally: **when
  you mock a module, assert the mock was CALLED** — "the mock did not apply"
  is silent whenever the real thing returns a lazily-failing handle.
- **Two `DATABASE_URL` vars**: `DATABASE_URL` points to PgBouncer (transaction-mode, used at runtime). `DIRECT_DATABASE_URL` points directly to Postgres (used for Prisma migrations).
- **A side effect that ANNOUNCES a write goes through `afterCommit`, never inline.**
  `afterCommit(name, fn)` from `@/lib/db/after-commit` queues `fn` until the
  OUTERMOST transaction commits; a rollback discards the queue unrun. Both
  transaction helpers in `src/lib/db-context.ts` own a scope, placed OUTSIDE
  `$transaction`, so a usecase may queue from inside its callback and the drain
  happens after COMMIT. Reach for it for a `Notification` row, an SSE publish,
  an outbox enqueue, a webhook — anything whose only job is to tell somebody
  that a write happened.
  **Why a collector and not "move the call after the closure":** a usecase
  cannot know whether it is the outermost transaction. `runInTenantContext` IS a
  `$transaction` and usecases call usecases, so a helper that moved its own
  notify one level out would still be inside somebody else's. The queue is
  addressed through `AsyncLocalStorage`, because the top of a shared stack
  under concurrent requests is whichever request pushed last. This used to read
  "NOT the module-level stack `audit-context.ts` uses" — that contrast is gone:
  the same reasoning turned out to apply to `audit-context.ts` itself (#1259,
  7 of 8 concurrent writes encrypted under the WRONG tenant's DEK), and it is
  AsyncLocalStorage now too.
  The defect it was built for: `notifyOtherParty` (exchange-messaging) wrote the
  bell rows, published the SSE events and enqueued the mail from inside the
  sender's still-open transaction, under a comment claiming the opposite. Those
  writes land in an INDEPENDENT transaction (Prisma does not nest), so they
  committed early — and a sender transaction that then rolled back left the
  other party notified about a message that does not exist. Measured by
  restoring the old line: 2 `Notification` rows where there must be 0
  (`tests/integration/exchange-notify-after-commit.test.ts`).
  Prisma's non-nesting also decides the conservative case: an inner
  transaction's WRITES survive an outer rollback, its ANNOUNCEMENTS do not.
- **The pg pool `max` is EXPLICIT, and a transaction that needs a second
  connection deadlocks at it.** `PG_POOL_MAX` (`src/lib/db/pool-config.ts`) is
  derived — `floor((25 − 1) / 2) = 12` — from pgbouncer's `DEFAULT_POOL_SIZE:
  "25"` in `deploy/docker-compose.vm.yml`, the two containers that connect
  through it (`app` + `worker`), and one slot reserved for an operator session.
  It was `pg`'s default of 10 until #1191's P0.8: a ceiling nobody chose.
  `connection_limit` in the URL is NOT the lever — with `@prisma/adapter-pg` the
  pool is `pg`'s and that parameter is read by nobody.
  `tests/guards/pg-pool-size-fits-pgbouncer.test.ts` re-derives it from the
  compose file rather than trusting the comment.
  **A transaction that holds one slot and then wants a second cannot make
  progress once every slot is held that way** — nobody can acquire, so nobody
  can release, and `pg` has no `connectionTimeoutMillis` so the wait is
  unbounded. The caller sees Prisma's 5s interactive timeout (`P2028`) or its 2s
  `maxWait`; neither error names a pool, which is why this reads as a Prisma
  bug. Measured 2026-10-01 (#1191's P0.8) with a `pg_stat_activity` sample
  showing 12 backends all `idle in transaction`. Two things did it; **one is
  fixed and one is not, and they fail in opposite directions.**
    - **The DEK read is FIXED (#1223).** `withEncryptionExtension`'s
      `resolveTenantDekPair` awaits `getTenantDek(tenantId)` on every model read
      and write, and `tenant-key-manager` reads the `Tenant` row through the
      GLOBAL client rather than the caller's `tx` — so the first model operation
      of a COLD tenant's transaction wanted slot 13. Both helpers in
      `src/lib/db-context.ts` now call `prewarmTenantKeys(tenantId)` BEFORE
      `$transaction`, so the lookup runs with nothing held and the in-transaction
      call is a cache hit. Costs nothing in steady state (a `Map` hit), and is
      skipped when the caller injects a client — a different pool cannot
      deadlock this one, so the lookup would be waste. It IS unconditional
      otherwise, so a cold tenant whose transaction body touches no model
      (raw SQL only, or `GLOBAL_KEK_MODELS` only) now pays a lookup it used to
      skip — once per tenant per process, outside any transaction, and the
      alternative is predicting from outside the callback what the callback
      will touch. It never throws:
      `resolveTenantDekPair` owns the global-KEK fallback and must stay the
      authority on a failed lookup, so a propagating prewarm would make
      `withTenantDb` for a nonexistent tenant fail where it used to proceed.
      `tests/integration/tenant-tx-single-connection.test.ts` asserts the
      PROPERTY at `max` concurrency, cold, barrier-synchronised so every
      transaction is provably open — and carries a positive control that takes a
      second connection BY HAND and still deadlocks, because three green
      concurrency tests are also what a harness that never achieved concurrency
      produces. Before the fix: 12/12 stalled barrier-synchronised, 9/12 as an
      unsynchronised burst.
    - **`appendAuditEntry` no longer reaches for a second connection at all,
      since #1223's before-commit collector.** It used to open its own
      `$transaction` on the global client for every audited write, so each one
      needed a SECOND pool connection; at `max` it could not get one and the
      row was lost while the write committed. Measured at exactly `max`: 12
      writes, 11 audit rows, every one of them `actorType: SYSTEM` — the rows
      the EXTENSION writes, which `logEvent`'s #1271 fix could not reach
      because a `$extends({ query })` handler is given no transaction client.
      `src/lib/db/before-commit.ts` closes it: the extension ENQUEUES into an
      ALS-scoped queue and the `db-context.ts` helpers, which hold `tx`, drain
      it onto that transaction before COMMIT — the mirror of `afterCommit`.
      After: 12 writes, 12 audit rows. **The queue and the drain are ONE
      function on purpose** — splitting them lets a nested helper drain the
      OUTER transaction's rows onto its own `tx`, and `runInTenantContext` IS
      a `$transaction` that usecases nest. Two further consequences, both
      deliberate: audit rows are now ATOMIC with the write they describe (a
      rolled-back write no longer leaves a row asserting it happened, which it
      did before), and the per-tenant advisory lock is taken once per
      transaction instead of once per row. The historical detail below is kept
      because the MEASUREMENTS are what make the shape defensible:
      and past `max` that tier still loses the audit row — no longer silently.** It opens its own `$transaction` on the
      global client for every audited write and is not cached. The failure is
      not the visible one: measured 2026-10-02 at exactly `max`, with every DEK
      warm and disjoint tenants per run — `max - 1` wrote 11 tasks and 11 audit
      rows, `max` wrote **12 tasks and 0 audit rows, with zero rejections**, and
      a repeat run wrote 12 tasks and 4 audit rows. The audit transaction's 2s
      `maxWait` expires inside the caller's 5s budget, the extension's
      best-effort `catch` absorbs it, and the caller’s own write then commits
      fine.
      **The catch now REPORTS the gap**: `auditMiddlewareLogger.error`
      (`audit.write_failed`, carrying tenantId / requestId / model / operation —
      never `diffJson`, which holds the changed row) plus the
      `audit.write.failures` counter, both UNGATED. Until the #1223
      observability change that log sat inside
      `if (env.NODE_ENV === 'development')`, so in PRODUCTION the catch was
      EMPTY: a hole in the hash-chained trail emitted no log, no metric, no
      error and no trace, which is why the measurement above had to count rows
      to find it. Each reporter is individually try-wrapped — a committed write
      must never fail because the telemetry for its missing audit row broke.
      The LOSS is now FIXED for the seventeen compliance-critical entities in
      `src/lib/audit/fail-closed-entities.ts`, and remains open for everything
      else — a deliberate split, not a half-finished one. `logEvent` already
      RECEIVED the caller's transaction on all 222 of its call sites and
      discarded it (the parameter was spelled `_db`), so for those entities the
      chain append now runs ON that transaction: no second connection, and the
      row commits or rolls back with the write it describes. Measured:
      `PG_POOL_MAX` concurrent fail-closed audited writes all commit AND all
      get their row, and reverting the routing fails that same assertion.
      **Why not everywhere.** On the caller's transaction a failed insert
      ABORTS it, and until #1223 there were no SAVEPOINTs in `src/` or
      `prisma/` at all (stated at
      `exchange-messaging.ts`, relied on by `farm-profile.ts`, measured by
      `tests/integration/notify-transaction-abort.test.ts`). A TOLERATED
      failure there would turn the caller's COMMIT into a silent ROLLBACK and
      destroy the business write — strictly worse than losing the audit row,
      and #1102/#1168 verbatim. Best-effort entities therefore keep their own
      transaction by design rather than by omission. One side effect worth
      knowing: a best-effort audit row SURVIVES a write that rolled back, so
      the trail can assert something that did not happen — pre-existing, and
      now fixed for the seventeen.
      Membership rule, so the list is not taste: an entity is fail-closed when
      the audit row IS the compliance artifact rather than a record about one
      — it GRANTS or REVOKES access, mints or burns a CREDENTIAL, moves KEY
      material, or creates or destroys a TENANCY. The agronomic surface is
      deliberately excluded: a field entry must not be blocked by an audit
      subsystem problem.
      **The tier has an operator KILL SWITCH, and `shouldFailClosed` is the one
      place that reads it.** `AUDIT_FAIL_CLOSED_ENABLED=0` degrades every
      fail-closed entity to best-effort; anything else — unset, empty,
      `false`, a typo — leaves it ENFORCING, because an audit control must not
      be disarmed by a misspelling. It is read from `process.env` on every
      call, never hoisted and never routed through `src/env.ts`, both of which
      would need a restart; that is the `AUDIT_STREAM_RETRY_ENABLED`
      convention and the only reason a mid-incident switch is worth having.
      It exists because the tier is designed for a PER-ROW failure while the
      writer can fail WHOLESALE: measured 2026-10-03, the chain append failed
      on 275 of 275 attempts under the E2E runtime and took tenant creation
      and invite creation down with it (production was unaffected — #1287 —
      but the shape is real, and the only other lever was a deploy).
      Degrading is a LOSS, not a fix: each row that would have aborted now
      commits unaudited and is reported by `reportLostAuditRow`, and a WARN
      fires once per process so a switch left on is visible in the log rather
      than only in someone's memory of an incident. `isFailClosedAuditEntity`
      stays PURE and answers the other question — whether the ENTITY is
      compliance-critical, which no env var changes — so tests and
      enumerations keep using it while write paths use `shouldFailClosed`.
      Every caller (the Prisma extension via the queue, `logEvent`, and
      `logEventStandalone`) goes through it, because two spellings of one policy is how a tier ends up
      enforced on one path and not the other. Held by
      `tests/unit/audit-fail-closed-kill-switch.test.ts`, mutation-proved
      against a hoisted read (3 failures), a truthiness check (1) and an inert
      switch (3).
      On observability, "alertable" would overstate what
      shipped: the error log is the signal that reaches a human, because
      agri-saas deploys NO OTel→Prometheus→Alertmanager pipeline (the live
      alerting is one GCP uptime check on `/api/readyz`). The `AuditRowLost`
      threshold is DECLARED in
      `infra/observability/prometheus/rules/alerting-rules.yml` — `> 0` over a
      window rather than a ratio, because one missing entry is a permanent gap
      in a tamper-evident chain — and fires only if that pipeline is ever
      deployed. Pinned by
      `tests/integration/audit-write-failure-is-loud.test.ts` with a negative
      control (a reporter firing unconditionally would satisfy the regression
      test and alert on every healthy write).
      Supportable concurrency for an audited write is now `max` on BOTH tiers.
      It was `max - 1` on the best-effort tier until the collector landed, which is
      why the P0.8 hardening test runs 11 sends and not the
      20 its roadmap asked for — that test's bound is now historical rather
      than required. A best-effort row can still be lost if its insert fails
      for some OTHER reason: the savepoint rolls it back, the write commits,
      and the gap is
      reported by the same `audit.write_failed` log line and
      `audit.write.failures` counter #1269 added, with a `stage` field saying where.
      **The `afterCommit` seam IS reachable from the extension, contrary to what
      this file said for a day, and to what `audit-context.ts`'s docblock
      CLAIMED until #1259.** That docblock's "Prisma's $use middleware runs in a
      detached async context that loses ALS state" is a statement about Prisma
      **5**, and `$use` was removed in Prisma 7 — and `audit-context.ts` is
      AsyncLocalStorage itself since #1259, so that docblock now records the
      claim as corrected history rather than making it.
      Measured 2026-10-02 by
      `tests/integration/prisma-extension-als-reachability.test.ts`: a
      `$extends({ query })` handler calling `afterCommit` has its effect
      DEFERRED to the post-commit drain, not fired inline — so a query extension
      DOES see the ALS store. Whether the audit write SHOULD move there is still
      a design question (an audit row written after COMMIT has a crash window,
      and the alternative of writing it on the caller's `tx` changes the
      documented "best-effort, never breaks the original write" contract and
      holds `pg_advisory_xact_lock(hashtext(tenantId))` for the whole caller
      transaction) — but it is not blocked by ALS. **Do not re-derive "the
      extension cannot see ALS" from that Prisma-5 docblock; run the test.**
  Full sweep in
  `docs/implementation-notes/2026-10-01-p0-8-after-commit-notifications.md`;
  the fix and the remaining half in
  `docs/implementation-notes/2026-10-02-tenant-tx-single-connection.md`.
- **Page-section rhythm** (Roadmap-5 PR-9): the spacing scale
  (`tight` / `compact` / `default` / `section` / `page`) is rich, but
  vertical page rhythm wants only TWO answers most of the time.
    - **`space-y-section`** — between top-level page regions (page
      header, filter toolbar, primary table, footer toast). The
      24-32 px breath that says "this is a different kind of thing".
    - **`space-y-default`** — inside a card, between sibling fields,
      between rows in a panel. The 16 px breath that says "same kind
      of thing, next instance".
  Use `space-y-tight` / `space-y-compact` only inside dense field
  groups where the children are micro-elements (icon + label, status
  pills). The semantic-scale ratchet at
  `tests/guards/spacing-scale-discipline.test.ts` already bans raw
  numerics; this convention guides the choice between `default` and
  `section`.
- **Border tone discipline** (Roadmap-5 PR-10): three semantic
  border tones, each with a clear role.
    - **`border-border-subtle`** — DEFAULT. Structural separators
      (form-field outlines, table-cell separators, quiet panel
      boundaries, sidebar item dividers). If you have to ask
      "default or subtle?", the answer is subtle.
    - **`border-border-default`** — Reserved for surfaces that need
      explicit containment: card outer border, table outer border,
      modal/sheet boundary, popover/tooltip outline. The "this is a
      discrete surface" statement.
    - **`border-border-emphasis`** — Reserved for state: selected
      card, active panel, focused field, hovered click target. Tone
      that says "this is the one you mean".
  Forward enforcement at `tests/guards/border-tone-budget.test.ts`
  (budget ratchet that locks the current count and only ratchets
  down).
- **The button size ladder is a SINGLE RUNG** (#776, 2026-09-01). `xs`, `sm`,
  `md` and `lg` all resolve to the same 28px rung —
  `h-7 px-[0.7rem] text-[0.76rem] gap-tight tracking-[0.005em] font-[560]
  [&_svg]:size-[15px]` — in `button-variants.ts`, in BOTH mirrors in
  `button.tsx`, and in `controlSize`. Adopted from the sibling product,
  reversing four deliberate density passes (R20-PR-A/C/E/F, R22-PR-C,
  R24-PR-C); those guards now assert UNIFORMITY where they used to assert a
  gradation, and each records what it dropped and why.
    - **The `size` prop is kept on purpose.** Call sites still record intent,
      and reversal stays a one-file edit. `r20-pra-foundation.test.ts` pins
      the four keys existing, so a collapse cannot quietly become an
      amputation.
    - **The #765 coarse-pointer floor is untouched** — `pointer-coarse:min-h-11`
      on the base and `min-w-11` on `icon`. On a phone every button is still
      44px; the collapse is desktop-only. `button-touch-target-floor.test.ts`
      passed through the change unmodified.
    - **`<Input>` collapsed too, so the row actually lines up.** The lockstep
      between the button scale and `controlSize` was documented and asserted
      long before it was WIRED: `controlSize` has zero importers, `<Input>`
      declares its own size map, so collapsing it changed nothing on screen
      and a 28px button sat beside a 36px field. `input.tsx`'s map is now the
      same rung. The sibling product still ships that mismatch, for exactly
      this reason — its `controlSize` has no consumers either.
      Do NOT "fix" a future misalignment by re-grading the buttons.
    - **Every field is ≥44px on a phone**, and that floor WIDENED rather than
      carried over: Roadmap-6 P4 put `min-h-[44px]` on `md` alone, so a
      collapsed `sm` would have gone from 32px to 28px on mobile. It is on
      the rung now. The floor stays VIEWPORT-based (`md:` breakpoint) while
      the button's is POINTER-based (`pointer-coarse:min-h-11`) — matching
      heights did not require matching the mechanism, and
      `tests/e2e/mobile/forms.spec.ts` measures the result rather than the
      mechanism.
- **Action button vocabulary** (revised 2026-05-28). The label on a
  primary "create" header button is JUST the entity noun. The `+`
  glyph rides the `icon` slot — never as text. So an entity list page's
  header trigger reads:

  ```tsx
  <Button variant="primary" icon={<Plus />} onClick={…}>Asset</Button>
  ```

  not `+ Asset` (in text) and not `Create Asset` / `New Asset` /
  `Add Asset` (verb-prefixed). The verb is dead weight once the Plus
  glyph is doing the work, and the Button primitive's icon-balance ghost
  optically centres `[+] Asset` as one symmetric unit.

  Caveats — where verbs still belong:
    - **Modal/dialog confirm buttons** keep their verbed form
      (`Create asset`, `Add document`, `Save policy`) — confirmation
      surfaces need to declare the action, not just the subject.
    - **Detail-page "+ child entity" affordances** that attach to an
      open parent (the "Record" trigger on an asset's Maintenance tab —
      `assets/[id]/MaintenanceTab.tsx`, `icon={<Plus />}` + bare noun —
      or a task detail page's evidence / comment forms) follow this same
      icon-slot rule, but if you keep a verb it's `Add {Entity}` (the
      child-attachment register).
    - **Traceability / cross-entity association** uses
      `Link {Entity}` (`Link Asset`) — the verb
      changes the meaning (associating, not creating).

  Forward enforcement:
    - `tests/guards/action-label-vocabulary.test.ts` — bans literal
      `+ Word` text in JSX/source.
    - `tests/guards/action-button-canonical-entity-label.test.ts` —
      asserts the canonical entity-page header buttons render
      `icon={<Plus />}` + bare noun, AND that the header-action
      i18n keys (`assets.addAsset` → "Asset", `evidence.addEvidence`
      → "Record") hold just the noun, not a verb-prefixed string.
      Both halves of that guard are down to those two pages —
      `audits.newAudit` / `findings.newFinding` and the pages that
      rendered them went with GRC teardown phase 2 (#547). A verbed
      `newAudit` still lives under `dashboard`, deliberately: the
      dashboard "Quick Actions" block is a different register and is
      outside the header-action rule.
- **Destructive-action vocabulary** (Roadmap-4 PR-9): every
  `<ConfirmDialog tone="danger">` confirmLabel MUST start with one of
  the canonical verbs below. Pick the one that matches the actual
  effect — the verb is the user's last clue before they commit.
    - **`Delete {Entity}`** — permanent erasure of a top-level entity
      or configuration (`Delete configuration`). The data is gone.
    - **`Remove {Item}`** — detach an item from a parent OR turn off
      an enrollment (`Remove MFA`, `Remove document`). Source row may
      live on.
    - **`Revoke {Credential}`** — invalidate an authority / credential
      (`Revoke API key`, `Revoke SCIM token`, `Revoke session`).
    - **`Discard {Draft}`** — abandon unsaved or draft state.
    - **`Archive {Entity}`** — soft delete with history preserved.
    - **`Unlink {Entity}`** / **`Detach {Entity}`** — break an
      association without deleting either side.
    - **`Reject {Request}`** — refuse an approval request or finding.
  Forward enforcement at `tests/guards/destructive-vocabulary.test.ts`.
- **Search placeholder vocabulary** (PR-9): every `<FilterToolbar
  searchPlaceholder>` value follows `Search {entityPlural}…`. One
  ellipsis (`…`, single character — not `...`). NEVER append a
  parenthetical hint like `(Enter)` / `(Press Enter)` — the
  FilterToolbar search is **live** (typing filters the table on a
  short debounce, no Enter required), so an Enter hint would be
  actively wrong. Forward enforcement at
  `tests/guards/search-placeholder-vocabulary.test.ts`. The same
  format applies to i18n `searchPlaceholder` values in `messages/`.
  Free-text search lives **inside the Filter dropdown**, NOT in a
  separate search bar: passing `searchPlaceholder` turns the Filter
  popover's top input into a live content search (the categories stay
  listed below it). Every standard list page MUST wire `searchId` +
  `searchPlaceholder` (the R14-PR7 kill sweep was reversed 2026-05-30,
  then the search was moved into the filter bar per user directive);
  presence is locked by `tests/guards/r14-no-page-searchbars.test.ts`.

## Implementation notes

**This file is a contract, not a scrapbook: a PR that invalidates a claim in
CLAUDE.md updates that claim in the same diff.** A stale operating manual is
worse than none — it sends the next engineer (or agent) down a path the code no
longer supports. If your change moves a file, renames a symbol, flips a default,
or supersedes a documented mechanism, fix the sentence here too.

Every substantive prompt — architectural decisions, new features, security
or infrastructure changes, anything worth revisiting in six months — lands
a short markdown file in `docs/implementation-notes/<YYYY-MM-DD>-<slug>.md`
alongside the code + tests. Commit messages carry the `what + why`; these
notes carry the `design + decisions + tradeoffs` in a grep-friendly form.

**Default structure** (skip any section that doesn't apply):

```markdown
# YYYY-MM-DD — <feature name>

**Commit:** `<sha> <commit subject>`

## Design
<architectural shape — diagrams or prose, 10-30 lines>

## Files
<table of files changed with one-line role per file>

## Decisions
<bullet list of non-obvious tradeoffs and why they went the way they did>
```

**Do NOT include a "Tests added" section** — the test files themselves
are the durable record. Duplicating counts into docs creates rot when the
test list moves.

**Skip** for small UI tweaks, config bumps, bug fixes that don't shift
architecture. The bar is "would a future engineer need the context?"

Existing examples: `docs/implementation-notes/2026-04-22-*.md`.

## UI Platform — Epics 51–60

The following epics established shared primitives, guardrail tests, and
contributor guides. **Always use the platform primitives** — never
hand-roll a replacement. Each section points to its decision-tree doc.

### Epic 51 — Design Tokens & Theme System

Use semantic token classes (`bg-bg-default`, `text-content-muted`,
`border-border-subtle`) instead of raw Tailwind color scales
(`bg-slate-800`, `text-slate-400`). Use `<Button>`, `<StatusBadge>`,
and `<EmptyState>` components instead of legacy `.btn` / `.badge` CSS
classes. See `docs/token-cheatsheet.md` and `docs/ui-buttons.md`.

**«Слънце» inherits from LIGHT, not from dark, and there is no
`data-theme="sunlight"`.** `attributesFor('sunlight')`
(`src/lib/theme/theme-cookie.ts`) returns `{ theme: 'light', contrast:
'high' }`, so the element carries `data-theme="light"` AND
`data-contrast="high"` together. Both selectors are single attribute
selectors, so specificity ties and SOURCE ORDER decides: `[data-contrast="high"]`
is declared after `[data-theme="light"]` in `tokens.css`, so it wins for the 25
tokens it declares and LIGHT supplies the remaining 105. Writing
`data-theme="sunlight"` selects no palette at all.

Both P2.3 artefacts resolved it against dark instead —
`scripts/generate-tokens.mjs` and
`tests/guards/token-contrast-wcag.test.ts` — and because the generator has no
cascade, that shipped **58 wrong colours** into `AgrentTheme.highContrast`
for iOS (P2.8's consumer): «Слънце» on the web showed the cream light palette
while Swift returned the dark forest greens. P2.9 fixed both; the chain lives
in `CASCADE` in each file, and the guard cross-checks its own chain against
the generator's COMMITTED output rather than against a second copy of the
constant. A fourth theme adds a `CASCADE` entry — do not reintroduce a
`?? dark` default, which is wrong for any theme that is not a sibling of light.

**Rollback of a colour IS a revert of `design/tokens.json`**, and that is
measured rather than asserted: all 178 colour-literal custom-property
declarations under `src/**/*.css` sit in `src/styles/tokens.css` and are
generated from the JSON (`npm run tokens:check`, CI `Lint` job); the 21 in
`globals.css` are `var(--token)` aliases carrying no values, and the only
hand-authored declarations in `tokens.css` are the three
`--duration-*` reduced-motion overrides inside the `@media` block, which the
generator deliberately skips via `themeOfLine()`. A NEW colour declared in
another stylesheet would escape that rollback silently, so
`tests/guards/tokens-generated-in-sync.test.ts` fails on one.

### Epic 52 — DataTable Platform

Every list page must use `<DataTable>` from `@/components/ui/table`.
Never add raw `<table>` elements in app pages. Use the
`useListPagination` adapter for cursor-based APIs. See
`tests/guards/epic52-datatable-ratchet.test.ts`.

**List-page layout (the viewport-clamped scroll pattern):**
Wrap the page in `<ListPageShell>` from `@/components/layout/ListPageShell`
and pass `fillBody` to the primary `<DataTable>`. Result: the table
card fits the viewport, only the table body scrolls — page header,
filter toolbar, and pagination footer stay anchored. On mobile (<md)
the shell is a no-op and natural document scroll resumes.

```tsx
<ListPageShell>
  <ListPageShell.Header>...</ListPageShell.Header>
  <ListPageShell.Filters><FilterToolbar ... /></ListPageShell.Filters>
  <ListPageShell.Body>
    <DataTable fillBody data={...} columns={...} />
  </ListPageShell.Body>
</ListPageShell>
```

A new app page that imports `DataTable` MUST either wrap in
`<ListPageShell>` OR add itself to `EXEMPTIONS` in
`tests/guards/list-page-shell-coverage.test.ts` with a written
reason. Exemptions exist for multi-table / multi-section admin pages
(admin/api-keys, admin/members, admin/notifications,
admin/integrations) and
detail-page sub-tables / wizards where viewport-clamping doesn't fit. See `docs/epic-52-list-page-shell.md` for the
decision tree.

### Entity-page architecture (`EntityListPage` + `EntityDetailLayout`)

Two composition shells live in `src/components/layout/` —
`EntityListPage` (list pages) and `EntityDetailLayout` (detail
pages). Both carry **layout, not business content**. Reach for them
whenever you build a new entity page; never re-introduce the inline
`<ListPageShell> + <FilterToolbar> + <DataTable>` block or the
inline back-link / title / tab-bar / loading-skeleton dance.

```tsx
// List page — reference impl: grain/contracts ContractsClient.tsx
<EntityListPage<Row>
  header={{ title, count, actions }}
  filters={{ defs, searchId, searchPlaceholder, toolbarActions }}
  table={{ data, columns, getRowId, onRowClick, emptyState, … }}
>
  {/* page-level modals/sheets sit as children */}
</EntityListPage>

// Detail page — reference impl: journal/[id]/page.tsx
<EntityDetailLayout
  back={{ href, label }}
  title={…}
  meta={…}
  actions={…}
  loading={…}
  error={…}
  empty={…}
  tabs={…}
  activeTab={…}
  onTabChange={…}
>
  {/* active-tab content owned by the page */}
</EntityDetailLayout>
```

The shells are reusable; the pages stay opinionated. Column defs,
filter defs (including runtime-derived options), data fetching,
mutations, optimistic updates, modals, sheets, permission gates,
and domain-specific tab bodies (e.g. `LinkedTasksPanel`,
`AttachedEvidencePanel` — both mounted by the asset detail page) all
stay in the page. The GRC teardown deleted the two other panels
originally named here: `TraceabilityPanel` (#547) and `TestPlansPanel`
(#501). The docblock at `src/components/layout/EntityDetailLayout.tsx`
still names both — it is stale, not a pointer to live code.

**When NOT to reach for these shells.**

  - Multi-table / multi-section admin pages (already in the Epic 52
    `EXEMPTIONS` list — admin/api-keys, admin/members,
    admin/notifications, admin/integrations).
  - Wizards / multi-step flows where the page isn't a single list or
    detail.
  - Sub-tables nested inside a detail tab — `<DataTable>` directly
    is the right primitive there, not `<EntityListPage>`.

**Adoption ratchet.** Each adoption is locked by a structural test
that asserts the page mounts the shell and doesn't hand-roll the
inline composition. The GRC teardown deleted the two originally named
here (`practices-client-shell-adoption` / `practice-detail-shell-adoption`);
the surviving locks are `{bins,contracts,costs,yield}-list-shell-adoption.test.ts`
(list) and `entity-detail-shell-adoption.test.ts` (detail, pinned to
`journal/[id]`). When you migrate a new entity page, add a sibling
`*-shell-adoption.test.ts` next to those — same shape, same
regression-class lock.

The detail ratchet is the load-bearing one and is easy to delete by
accident, because the guards that *look* like they cover it do not: the
`entity-detail-{shell,layout}-coverage` guards only assert
`<EntityDetailLayout` appears, `detail-page-tabs-slot` is a negative pin,
and `state-coverage` EXEMPTS detail pages precisely because they
"delegate loading to EntityDetailLayout" — a delegation only the detail
ratchet actually verifies.

See `docs/implementation-notes/2026-04-30-entity-page-architecture.md`
for the unified architecture rationale and
`docs/implementation-notes/2026-04-30-entity-detail-layout-extraction.md`
for the detail-shell extraction.

### Epic 53 — Enterprise Filter System

Use `FilterToolbar` from `@/components/filters/FilterToolbar` together
with `FilterProvider` + `useFilterContext` from
`@/components/ui/filter/` for list-page filtering. Never build ad-hoc
`useState` + manual URL sync. See
`src/components/ui/filter/GUIDE.md` and `docs/filters.md`.

**A `multiple: true` facet has a REQUIRED server-side counterpart.**
`filterStateToUrlParams` comma-joins a multi-select facet into ONE
param (`?status=DRAFT,ACTIVE`), so a route that reads it with a bare
`searchParams.get(key)` receives the literal string `"DRAFT,ACTIVE"`.
Passing that to Prisma as an enum equality throws a
`PrismaClientValidationError` — a 500 the list page renders as its
EMPTY state, i.e. a confident claim of zero matching rows in response
to a crash. Parse such params with `parseCsvEnumParam` from
`@/lib/validation/query-params` (validates each member against
`z.nativeEnum(...)`, 400 on any invalid one), type the usecase's
filter field as an ENUM ARRAY — never `string` plus a cast — and query
with `{ field: { in: [...] } }` guarded on `.length` so a cleared
facet omits the filter instead of emitting `{ in: [] }` (which matches
nothing). Reference: `grain/contracts` route + `listContracts`.

**A failed list read must never fall through to the empty state.**
`<DataTable>` / `EntityListPage` accept `error` — wire it. Gate it on
having nothing to show (`isError && rows.length === 0`) so a failed
BACKGROUND refetch keeps stale rows on screen: `error` renders
*instead of* the table, so raising it unconditionally blanks good
data. See `docs/implementation-notes/2026-07-25-grain-contract-defect-fixes.md`.

### Epic 54 — Modal & Sheet Strategy

Use `<Modal>` for quick create/edit/confirm flows and `<Sheet>` for
inspect-and-edit without losing list context. Never hand-roll a
`fixed inset-0 bg-black/…` overlay. See `docs/modal-sheet-strategy.md`.

### Epic 55 — Combobox & Form Primitives

Use `<Combobox>` for selection lists, `<UserCombobox>` for people
pickers, `<RadioGroup>` for 2–5 visible choices, and wrap every
field with `<FormField>`. Never use raw `<select>` or
`<input className="input">` in app pages. See
`docs/combobox-form-strategy.md`.

### Epic 56 — Tooltip & Copy Primitives

Use `<Tooltip>` for hover/focus hints, `<InfoTooltip>` for help icons,
`<CopyButton>` / `<CopyText>` / `useCopyToClipboard` for clipboard.
Never use raw `navigator.clipboard` or add new `title=` attributes.
See `docs/tooltip-and-copy-strategy.md`.

**Tooltips carry TWO open gestures and exactly ONE behaviour.** Since
#449 the primitive drives `open` itself on a coarse pointer — tap
toggles, dismissing on the next outside tap, on scroll, or after
`TOUCH_AUTO_DISMISS_MS` — because Radix gives touch users nothing and a
desktop-only tooltip is decoration on a mobile-first product. Content,
surface, side/align/offset are identical for both; only the gesture
differs. That second path lives **inside `src/components/ui/tooltip.tsx`
and nowhere else**: never re-implement it at a call site
(`matchMedia('(pointer: coarse)')`, `'ontouchstart' in window`,
`onTouchStart` on a trigger), never add a prop that forks or disables it
(`disabled` is the sanctioned escape hatch and short-circuits for
everyone), and never drop one of the four dismissal paths (outside tap,
scroll, Escape, timeout).

**The tap handler must never call `preventDefault()`.** #449 shipped it on
the trigger's `onPointerDown` + `onClick` to make Radix's
`composeEventHandlers` skip its composed close-handlers; it also cancelled
the default action of whatever the tooltip wrapped, so on touch a
`<Tooltip>` around a `<Link>` (Next's app-dir Link returns early on
`e.defaultPrevented`) or an `<a href download>` did nothing but show its
own tooltip — ~17 inline call sites plus every collapsed-sidebar nav item.
Radix's close requests are declined in `handleTouchOpenChange` instead:
because the coarse path already passes `open` + `onOpenChange`, every
close arrives as a call we own rather than a DOM event we have to
suppress. Declining a close is invisible to the wrapped element;
preventing an event is not. Escape became ours for the same reason —
Radix's DismissableLayer dismissal is declined along with every other
close — and is wired through the Content's `onEscapeKeyDown`, which runs
before that dismissal and rides Radix's own document-level listener, so
Epic 57's ban on raw `keydown` listeners still holds.

`tests/guards/tooltip-touch-uniformity.test.ts` enforces the shape and
`tests/rendered/tooltip-touch.test.tsx` the behaviour — the latter
installs a coarse-pointer `matchMedia` per test, because the project-wide
jsdom stub answers `matches: false` and left the whole branch unexecuted.
See `docs/implementation-notes/2026-07-29-tooltip-touch-uniformity.md`.

### Epic 57 — Keyboard Shortcuts & Command Palette

Register shortcuts via `useKeyboardShortcut` — never
`document.addEventListener('keydown', …)`. Always supply a
`description`. See `docs/keyboard-shortcuts.md`.

### Epic 58 — Date Pickers

Use `<DatePicker>` for single dates and `<DateRangePicker>` for
ranges. Use `formatDate` / `formatDateTime` from `@/lib/format-date`
for display. Never use `<input type="date">` or raw
`toLocaleDateString`. See `docs/date-picker.md`.

### Epic 59 — Dashboard Charts

When adding or modifying charts/visuals on any dashboard page,
always use the shared chart platform. See `docs/charts.md` for the
decision tree. Never use raw `<svg>`, `<polyline>`, or inline
`style={{ width: \`\${pct}%\` }}` progress bars.

### Epic 60 — Shared Hooks & Polish Primitives

Import shared hooks from `@/components/ui/hooks` (barrel): `useLocalStorage`,
`useOptimisticUpdate`, `useEnterSubmit`, `useInputFocused`, `useScroll`,
`useScrollProgress`, `useInViewport`, `useLongPress`, etc. Use the polish primitives
`<Accordion>`, `<TabSelect>`, `<ToggleGroup>`, `<Slider>`,
`<NumberStepper>` for dense interaction areas. Never hand-roll a tab
bar, segmented filter row, `localStorage` cache, Enter-submit handler,
or `<input type="number">` stepper — reach for the shared primitive. See
`docs/epic-60-shared-hooks-and-polish.md` and the ratchet
`tests/guards/epic60-ratchet.test.ts`.

### Epic 60 — Automation Events & Dispatch (backend) — RETIRED (#3470)

**There is no automation bus, no rule engine and no `@/app-layer/automation`.**
Owner ruling 2026-12-08: retire «Процеси» whole, backend included. Phase 1 took
the page, phase 2 the server — the bus, the action executor, the filter DSL, the
event catalogue, both repositories, seven usecases, 18 API routes and five jobs
(`automation-event-dispatch`, `sla-monitor`, `rule-chain-dispatch`,
`subflow-dispatch`, `schedule-trigger-sweep`). `emitAutomationEvent` had 14 live
call sites and none remain. Do not reintroduce an emit; there is nothing to
receive it.

Measured on `agrent_production` before any of it was deleted: **0
AutomationRule, 0 AutomationExecution, 0 ProcessMap, 0 ProcessNode, 0
ProcessEdge**. The engine ran for every farm and fired for none, because no farm
ever authored a rule.

Two things survive deliberately, and the first reads like the engine:

  - **`src/lib/security/webhook-safety.ts`** — MOVED out of the automation
    module rather than deleted. The rule engine's webhook action was one caller;
    integration webhooks and Web Push are the others, and they are live.
  - **`ModuleKey.AUTOMATION` / `.PROCESSES`**, their plan tiers in
    `MODULE_MIN_PLAN` and their `MODULE_LABELS` entries, which stay until
    `automation.prisma` is dropped (that enum is Prisma's, and the labels map is
    typed `Record<ModuleKey, string>`). They gate nothing today.

**What the episode is worth keeping for.** The nine dead events
(`TEST_PLAN_*` / `TEST_RUN_*` / `TEST_EVIDENCE_*`) outlived the models they
described, the rule builder went on OFFERING them as triggers and the
suggestions rail went on RECOMMENDING one at 0.82 confidence — so a tenant could
build a rule that could never fire. Nothing caught it because the template test
validated templates against the CATALOGUE, and the catalogue was the thing that
was wrong. **A trigger / filter-field catalogue is a claim about the schema: when
a model dies, grep the catalogues for it BY MODEL NAME.** That rule is general
and outlives the subsystem that taught it.

`docs/automation-events.md` and the `docs/implementation-notes/` files for Epic
60 and the VR epics describe code that no longer exists; they are kept as
history and carry a banner saying so. The models themselves are dropped in phase
3, in their own migration with an inverse script per
`deploy/rollback/README.md`.

### Epic 67 — Destructive-action undo-toast convention

Every delete / unlink / remove flow in the product MUST use
`useToastWithUndo()` from `@/components/ui/hooks`. The hook returns
a stable `trigger` function that schedules the destructive commit
to fire 5 seconds after the click; during that window a custom
toast renders with an Undo button + animated countdown bar. Click
Undo and the timer is cancelled — the destructive write never
happens. The pending state lives at module scope (NOT in component
state) so commits survive client-side navigation, mirroring Gmail's
"undo send" UX.

**39 files call `useToastWithUndo()`; the ratchet grades 11 of them** (measured
2026-12-31). The guard iterates a
hand-written `SITE_CONTRACTS` and never derives its population, so it answers
"are these still wired" rather than "is every destructive flow wired" — its
own docblock says as much. The eleven under contract are farm-task link removal
(task detail), exchange-listing withdraw (My Listings), lease removal (Rent),
asset delete (asset detail), cost-entry delete, the journal row
swipe-to-withdraw (#2175), the events console's delete (#3078), the
public-profile logo removal (#3802), one's own channel post (#3853) and direct
message (#3857), and a file taken off an inventory lot. The rest are wired and UNGRADED.

**#2193 proposes deriving that population.** Until it lands this list is
MEASURED (2026-10-23) rather than complete by construction, so the COUNT is
what to re-check, not the names — and adding a new site still means appending
it to `SITE_CONTRACTS`, which is the step that will go on being forgotten for
as long as nothing derives it.

One trap if you do append: `extractHandlerBody` matched only a handler whose
`=>` sits on the declaration line until #2192, so a `useCallback`-wrapped
handler extracted as `''`. It is loud rather than silent — `expect(body).not
.toBe('')` refuses an empty extraction — but a guard that regexes over nothing
is the failure mode to watch for in anything built here.

Never write a `confirm()` blocking dialog or a fire-and-forget
direct DELETE for a routine destructive action — those are the
anti-patterns Epic 67 replaces. Top-level entity deletion (tenant,
organization) is the documented exception: cascading
consequences mean the 5-second window is too short, so use a
typed-confirmation modal there instead.

See `docs/destructive-actions.md` for the canonical wiring (snapshot
+ optimistic remove + trigger), the four invariants every site must
satisfy, message-tone rules, when NOT to use the pattern, and the
test layout (hook hardening at
`src/components/ui/hooks/__tests__/use-toast-with-undo.test.ts`,
baseline + UI tests under `tests/rendered/`, structural ratchet
under `tests/guards/`).

### Epic 68 — List virtualization

Two platform files import `react-window` v2's `List`, and feature code
imports neither. `src/components/ui/virtualized-list.tsx`
(`<VirtualizedList>`) is the general primitive, and it has TWO consumers
now: `<Combobox>`'s `virtualized-options.tsx` and, since P8.3,
`src/components/chat/message-timeline.tsx` — which is the first to use the
`dynamicRowHeight` mode, because a chat bubble's height has to be measured
rather than declared.
`src/components/ui/table/virtual-table-body.tsx` (`<VirtualTable>`) is a
sibling implementation that `<DataTable>` routes to directly,
deliberately NOT built on the primitive: it renders `display: grid` divs
because bolting a windowed renderer into a real `<tbody>` needs
`display: block` on table elements plus a rewrite of the column-width
inference, and the risk to the existing 80+ tables was judged too high
(see that file's docblock). So a windowing-engine swap is a two-file
change, not one. Don't add a third seam — new surfaces use
`<VirtualizedList>`. `react-virtualized-auto-sizer` is no longer
involved and is no longer a dependency: v2's `List` self-measures its
parent via a ResizeObserver.

Two production rollouts:

- **`<DataTable>` rows** — auto-virtualizes when `data.length > 1000`.
  Threshold raised from 100 → 1000 in a follow-up to scope auto-
  virtualization to genuinely large unpaginated tables (the lower
  threshold caused click-intercept regressions on medium-sized
  tables in Playwright). `virtualize={false}` forces it off where the
  non-virtualized `<table>` layout is intentionally preserved (today two
  detail-page sub-tables: `grain/bins/[binId]/BinDetailClient.tsx` and
  `planning/[cropPlanId]/PlantingBoard.tsx`).
  `virtualize={{ threshold: N }}` customises.
  Pages that legitimately need virtualization on smaller datasets
  should opt in explicitly. Falls back to the standard `<Table>`
  automatically when pagination, column resizing, column pinning,
  or empty/error/loading chrome is requested.
- **`<Combobox>` / `<UserCombobox>` dropdowns** — auto-virtualize
  when visible options exceed `COMBOBOX_VIRTUALIZE_THRESHOLD = 50`.
  cmdk's nav (which assumes items live in the DOM) is bypassed in
  the virtualized branch via a bespoke capture-phase keyboard layer
  bound to the search input — ArrowDown / ArrowUp / Home / End /
  Enter all flow through there with `aria-activedescendant` tracking.
  `<UserCombobox>` is a thin wrapper over `<Combobox>` so it gets
  virtualization for free.

Performance contract: any list above the threshold renders ≤30 row /
option nodes regardless of dataset size. The benchmark test in
`tests/rendered/combobox-virtualize.test.tsx` locks both the
DOM-count invariant AND a wall-clock budget (1000 options + open in
<2s on CI) so accidental regressions are caught.

See `docs/list-virtualization.md` for the rollout decision tree
(when to use the primitive directly vs reach for `<DataTable>` /
`<Combobox>`), the six `VirtualizedList` contract rules — rule 6 is
`dynamicRowHeight` for rows that must be MEASURED (P8.3) — the
DataTable + Combobox preserved/dropped feature lists, and the test
layout.
