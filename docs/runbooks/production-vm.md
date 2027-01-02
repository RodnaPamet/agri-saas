# Runbook — Production VM (`agrent`)

> **This is the production runbook.** Four axes — deploy, rollback,
> scaling, backup/restore — with the commands, not a summary of them.
>
> Production is **one GCE VM running Docker Compose**. There is no
> cluster, no Helm release, no managed database and no autoscaler. If a
> document tells you to run `helm`, `kubectl` or `aws`, it is describing
> a deployment this product has never had — see
> [What this deployment does not have](#what-this-deployment-does-not-have).
>
> **How you found out about this incident.** Probably an email: since
> 2026-09-17 (**#854**) a GCP uptime check probes `/api/readyz` every 60s
> from six regions and alert policy `agrent production is not ready
> (#854)` mails `agrent on-call` when more than one region fails for 60s.
> Detection is bounded at roughly two minutes.
>
> **There is still no pager and no rota**, and #981 accepted that rather
> than closing it. Nothing escalates and nothing re-notifies, so out of
> hours the alert waits in an inbox. Every procedure below starts its
> clock the moment you start; the interval before that is unbounded, and
> `docs/slos.md` SLO 7's 4 hours is time-to-restore, not time-to-recover.
>
> Summary table: `docs/deployment.md` §
> "Kubernetes (Helm) — NOT the production path". Backup/restore detail:
> `docs/backup-restore.md`. Migration rollback detail:
> `deploy/rollback/README.md`.

---

## 0. What production is, and how to confirm it in 60 seconds

| | value |
|---|---|
| GCP project | `hazel-design-419410` |
| Instance | `agrent`, zone `europe-west1-b` |
| Machine type | `e2-highmem-2` — 2 vCPU, 16 GiB RAM (measured 2026-12-21; this row said `e2-standard-4` until P11.1). **Shared with playerz** |
| Boot disk | 80 GB `pd-balanced` — **the database lives on it** |
| Stack dir | `/opt/agrent` (`docker-compose.vm.yml`, `.env`, `Caddyfile`) |
| Public origin | `https://app.agrent.bg`. The old `https://35-187-80-26.sslip.io` answers `/api/readyz` and redirects everything else there (since 2026-12-24) |
| Deletion protection | On since 2026-12-24. Deleting the instance needs `--no-deletion-protection` first |
| Boot disk on delete | KEPT since 2027-01-02 (`autoDelete: false` on `persistent-disk-0`, disk `agrent`). If the instance is ever deleted on purpose, the disk and the database on it stay, and are deleted separately. Check with `gcloud compute instances describe agrent --zone europe-west1-b --format='value(disks[0].autoDelete)'` (expect `False`) |
| Images | `ghcr.io/rodnapamet/agri-saas` — tags `:latest` and `:sha-<short>` |
| Containers | `agrent-app`, `agrent-worker`, `agrent-db`, `agrent-pgbouncer`, `agrent-redis`, `agrent-redis-cache` (P11.1), `agrent-caddy`, `agrent-watchtower`, `agrent-zarnoborsa`, `agrent-clamav-1`. Every one carries a memory and CPU ceiling since P11.1 |

Docker commands on the VM need `sudo`. `/opt/agrent/.env` and the Redis
`--requirepass` value are real secrets — **never echo them**.

**Old copies of `.env` that held other key names are gone (2027-01-02, #4102).**
`deploy/prune-backups.sh` refuses to delete a copy holding a key name the live
file lacks, and two were left for that reason: one from 2026-07-14 with an
older `DATA_ENCRYPTION_KEY`, one from 2026-10-02 whose
`DATA_ENCRYPTION_KEY_PREVIOUS` equalled the live `LOOKUP_HMAC_KEY`. Before the
owner ruled to delete them, all 105 `v1:` values in the database (the three
tenant keys included) were decrypted with the live key alone, with none
failing, so no row needed the older key. Both were removed with `shred -u`.

```bash
# What is actually running, and which commit is it?
curl -s https://app.agrent.bg/api/readyz | jq '{status, version, checks}'
# `version` is the full commit SHA, baked in as BUILD_SHA by the
# `Publish image to GHCR` workflow. `"dev"` means the image was NOT built
# by that workflow (a local `docker compose build`), which is itself a finding.
```

```bash
# Container-level view.
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo docker compose -f /opt/agrent/docker-compose.vm.yml ps"
```

```bash
# Full smoke (livez, readyz, health, /login, auth session).
SMOKE_URL=https://app.agrent.bg node scripts/smoke-prod.mjs
```

---

## 1. Deploy

Two things ship independently, and confusing them is the usual reason a
deploy "did not take".

| what changed | who applies it | how long |
|---|---|---|
| **App / worker CODE** (any merge to `main`) | `Publish image to GHCR` builds and pushes `:latest`; **Watchtower** on the VM polls it and recreates `agrent-app` + `agrent-worker` | publish 7–21 min, then ≤ 5 min for the Watchtower poll |
| **Compose STRUCTURE** (a new service, a resource limit, an env key) | **you**, with `deploy/apply.sh` | ~2 min |

**A deploy restarts the one app container.** Nothing listens for about 45
seconds, and the first answers are slow for about 20 more, because the worker
starts at the same time on the same two cores. Since 2026-12-26 Caddy holds a
request for up to 60 seconds while the app is away (`lb_try_duration` in the
`app.agrent.bg` block), so people wait instead of seeing a 502. Measured on the
deploy of 2026-12-26 16:10 UTC: no 502 for anybody, and the longest wait was 70
seconds. `/api/readyz` can answer one 503 in those first seconds, when its own
2-second checks time out.

Watchtower runs `--label-enable --cleanup --interval 300`. Only `app`
and `worker` carry `com.centurylinklabs.watchtower.enable=true`, so it
never touches `db`, `redis`, `pgbouncer`, `caddy` or itself, and it
never rewrites the compose file.

### 1a. Code deploy (the normal case — nothing to run)

Merge to `main`. Then:

```bash
# Did the image publish? (workflow, then the state question)
gh run list --workflow "Publish image to GHCR" --limit 5
gh run list --workflow "Image tip check" --limit 3
```

`Image tip check` is the one that matters: `Publish image to GHCR` uses
`cancel-in-progress: false` (#877) — it QUEUES, so a burst drops the runs
still pending rather than the one building — and GitHub reports a
superseded run and a timed-out run with the same word, `cancelled`.
`Image tip check` asks the registry whether `main`'s tip has an image at
all. Expect a publish to start up to one build (~23 min) after its merge
when several land together; that wait is the queue, not a fault.

```bash
# Has the VM picked it up yet?
curl -s https://app.agrent.bg/api/readyz | jq -r .version   # → commit SHA
git log -1 --format=%H origin/main                          # → should match
```

```bash
# Watchtower's own account of the last poll.
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo docker logs --tail 50 agrent-watchtower"
```

**Every code deploy runs `prisma migrate deploy`** from
`scripts/entrypoint.sh` before Next.js starts. Shipping an image is what
applies a migration. This is the single most important fact in this
runbook and it is why [Rollback](#2-rollback) is a section and not a row.

**Watchtower will NOT update a container that is not running (#2831).** It
skips non-running containers, so a crash-looping container never receives a
fixed image — the deploy path is disabled by exactly the failure it would
repair. Merging the fix is not enough, and waiting does not help.

Measured during the #2825 worker outage, from Watchtower's own log:

```
09:41:04  Session done  Failed=0  Scanned=2  Updated=0
09:46:01  Session done  Failed=0  Scanned=1  Updated=0      <- worker gone
09:55:42  Found new …:latest image … Stopping /agrent-app
09:55:44  Session done  Failed=0  Scanned=1  Updated=1      <- app only
```

`Scanned` goes 2 → 1 and never returns. `agrent-worker` left the scan set
when it entered `Restarting`, so when the fixed image arrived Watchtower
updated `agrent-app` alone — while the worker kept running the broken bundle
through ~380 crash cycles with the correct image already pulled onto the host.

So when a container is crash-looping, recover it by hand:

```bash
# Confirm the state first — "Restarting" is the tell, and `docker ps` alone
# can catch it mid-cycle looking Up.
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo docker ps -a --filter name=agrent- --format '{{.Names}}\t{{.Status}}'
   sudo docker inspect agrent-worker --format 'restarts={{.RestartCount}} exit={{.State.ExitCode}}'"

# Recreate ONLY that service, from the image Watchtower has already fetched.
gcloud compute ssh agrent --zone europe-west1-b --command \
  "cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml up -d --no-deps worker"
```

`--no-deps` matters: without it compose restarts the service's dependencies
too, which on this host means `redis` and a brief app-visible blip for a
problem confined to one container.

Then verify the fix actually took, rather than that the container started:

```bash
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo docker inspect agrent-worker --format 'health={{.State.Health.Status}} restarts={{.RestartCount}}'"
```

For the worker specifically, `health=healthy` is the strong signal: the
container healthcheck reads a Redis key refreshed from BullMQ's `completed`
event, so a pass means a job was pulled, run and returned — not merely that
the process is alive. Several consecutive passes is the confirmation.

**Nothing alerts on this.** The GCP uptime check probes `/api/readyz` on the
app tier, which stays green while the worker is dead, and a failing container
healthcheck pages nobody — it restarts the container. The outage above ran
13–18 hours before anyone looked. See #2825.

### 1b. Structural deploy

```bash
# 1. Validate locally first — no VM contact.
DRY_RUN=1 deploy/apply.sh

# 2. Apply. Backs up the remote compose to <file>.bak.<timestamp>, scps
#    the repo file up, `docker compose config`-validates ON THE VM
#    (restoring the backup if that fails), `up -d`, then health-verifies
#    /api/readyz + /manifest.webmanifest + /sw.js and prints a
#    ready-to-paste rollback command.
deploy/apply.sh
```

`/manifest.webmanifest` and `/sw.js` are checked because a deploy that
404s the service worker strands offline-installed mobile clients until
their caches expire.

Overridable: `VM_NAME`, `VM_ZONE`, `REMOTE_DIR`, `COMPOSE_BASENAME`,
`HEALTH_ORIGIN` (defaults to `https://app.agrent.bg`; the sslip.io address
redirects the manifest and the service worker, so the check would fail there).

`apply.sh` never edits `/opt/agrent/.env` and never echoes it. Env
changes are made on the VM by hand, backed up first
(`<file>.bak.<timestamp>`); `deploy/env.prod.example` lists the required
keys and `tests/guardrails/deploy-env-parity.test.ts` holds it in parity
with `src/env.ts`.

### 1c. Drift

`apply.sh` synchronises **`docker-compose.vm.yml` only**. `Caddyfile`
and `.env` live on the VM and are not copied by it.

```bash
deploy/check-drift.sh    # 0 = in sync, 1 = drift, 2 = could not reach the VM
```

Exit 2 is **not** a pass — it means the question was not answered. On
exit 1, reconcile the VM's change back INTO the repo file and commit it;
do not hand-edit the VM to match.

**The Caddyfile's site SET is checked; its CONTENT is not.** `apply.sh`
copies only `docker-compose.vm.yml`, and `check-drift.sh` sha256-compares
only that — a hash of the Caddyfile would be permanently red, because
`deploy/Caddyfile` is a deliberate PARTIAL copy of a hand-assembled file
serving a co-tenant product (see `deploy/caddy-foreign-sites.txt`). What
it does compare is the set of site addresses, in both directions: a live
site that is neither ours nor recorded, a recorded site the VM no longer
serves, and a site the repo describes that the VM does not answer. So a
new block cannot appear unnoticed, while a changed *directive* inside an
existing block still can. Diff it by hand whenever you touch either copy:

```bash
gcloud compute ssh agrent --zone europe-west1-b \
  --command "sudo cat /opt/agrent/Caddyfile" | diff - deploy/Caddyfile
```

**A create-time setting needs a RECREATE, and `up -d` is the apply.** Some
compose fields are read when a container is created, not on every start —
`stop_grace_period`, the `x-logging` driver and its rotation caps, a
service's `command`. Editing one and running nothing leaves the file and
the process disagreeing while the sha256 above reports byte-identity. That
is #2189: `watchtower` ran from 2026-07-04 without the `--stop-timeout 30s`
its own declaration named, and both copies of the manifest were identical
throughout.

```bash
# After a structural change to a create-time setting:
gcloud compute ssh agrent --zone europe-west1-b \
  --command "cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml \
             up -d <service>"
```

**`watchtower` is never recreated by watchtower** — it does not carry the
label it acts on — so its own flags only ever change by a manual `up -d
watchtower`. `app` and `worker` pick a create-time change up on the next
image deploy, since Watchtower recreates them then; everything else needs
the command above.

**A changed VOLUME list recreates the container too, and for `db` that is the
production database.** The list above is about settings read at create time;
Docker also recreates a container when its *mounts* change. So a one-line
edit to a `volumes:` entry makes the next `apply.sh` recreate that service.

That is live right now. #2322 changed the db's init-script mount from
`./init-roles.sh` to `./deploy/init-roles.sh` — the repo never had a file at
the first path, and production satisfied it with an untracked copy. The repo
is correct today and the VM has not been applied, so `check-drift.sh` reports
the compose file as drifted **on purpose**:

```
[drift] DRIFT DETECTED
  • the repo changed but wasn't applied → run deploy/apply.sh to push it.
```

Applying it recreates `agrent-db`. The `pgdata` volume persists and the
interruption is short, but recreating the production database container is a
deliberate act, not a side effect of a routine apply — so decide to do it,
rather than discovering it. Nothing degrades while it waits: the init script
only runs on a FRESH volume, which is the rebuild path, not the running one.

**Two things a rebuild needs that nothing else tells you.** Both were found by
actually deploying from a clean clone (#2319), and both fail in ways that name
the wrong thing:

- **`POSTGRES_USER` must be `postgres`.** Migration
  `20260323180000_apply_full_rls_setup` references that role by name, so any
  other value stops the deploy with `42704 ERROR: role "postgres" does not
  exist` — an error about a role, from a variable that chose it.
  `deploy/env.prod.example` pins it with the reason.
- **`app_user` must exist before migrations run.** `deploy/init-roles.sh` is
  mounted into `/docker-entrypoint-initdb.d/`, so initdb creates it on a fresh
  volume. If that mount source is missing, Docker silently creates a
  *directory* there, initdb runs nothing, Postgres comes up **healthy** with no
  role, and the first RLS migration fails on `role "app_user" does not exist` —
  three steps downstream of the cause.
  `tests/guards/compose-paths-resolve-in-a-clone.test.ts` now fails if any
  relative path in the compose file stops resolving in the repo.

`check-drift.sh` reports this axis now (`deploy/compare-running-state.py`),
comparing the running `command`, `stop_grace_period` and `logging` against
what the manifest declares and printing how many settings across how many
services it covered. A count well under the service total means the check
has narrowed, not that the VM is healthy.

One difference is known and intentional as of 2026-09-10: the live ACME
contact defaults to a personal address and `deploy/Caddyfile` records the
role address `admin@agrent.bg` instead. **This repository is public — the
fix is to change the VM, never to copy the live value into the repo.**
Every other directive matches. `deploy/Caddyfile`'s header carries the
full note.

### 1d. Embeddings (TEI)

Retrieval is hybrid since 2026-12-21: the `tei` service runs
`intfloat/multilingual-e5-base` on the internal network, pinned by image
digest and model revision in `deploy/docker-compose.vm.yml`, with the weights
in the `agrent-tei-data` volume. The app and worker carry the seven `AI_EMBED_*`
keys in their `environment:` blocks, not in `.env`.

```bash
# Is it up, and how much memory is it using against its 2 GiB ceiling?
sudo docker inspect --format '{{.State.Health.Status}}' agrent-tei
sudo docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' agrent-tei

# From outside: is it answering, and has any chunk lacked its vector for over
# an hour? (expect state ok, missingVectors none)
curl -s https://app.agrent.bg/api/readyz | jq .capabilities.embeddings

# How many chunks, and how many still have no vector? (expect 0 once embedded)
sudo docker exec agrent-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT count(*), count(*) FILTER (WHERE embedding IS NULL) FROM \"KnowledgeChunk\""'

# Bring the GLOBAL corpus in line with the image: new passages are added,
# corrected ones rewritten and embedded again, withdrawn ones deleted, and any
# missing vector filled. Idempotent. Run it after a release that changes the
# corpus. Farm chunks are filled by the embed-chunks job, and the hourly
# embed-chunks-sweep picks up whatever a failed job left behind.
cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml exec app node dist/seed.mjs corpus
```

If TEI is down or slow, a question is answered from the keyword branch after
at most `QUERY_EMBED_TIMEOUT_MS` (3 s, `src/app-layer/ai/rag/retrieve.ts`),
with one WARN in the app log and one count on `ai.embedding.fallback`.
`capabilities.embeddings.state` reads `unreachable`. Indexing does need it:
while TEI is down the `embed-chunks` job and `seed.mjs corpus` fail, and new or
edited articles have no vector until the hourly `embed-chunks-sweep` catches
up. Docker does NOT restart an unhealthy container, so a hung TEI stays hung
until somebody runs `sudo docker restart agrent-tei`. A long indexing run can
also make it read `unreachable` for a while: it has one CPU, and a question
waits behind the batch in progress.

**Changing the model, its revision or a prefix puts every stored vector in
the wrong space.** The seed and `embed-chunks` fill NULL vectors only, so
clear them, in the same window as the compose change:

1. In `deploy/docker-compose.vm.yml`, change the model or `--revision` on the
   `tei` service AND `AI_EMBED_REVISION` (and `AI_EMBED_MODEL` or the prefix)
   on the app and the worker. `tests/guards/tei-embedding-wiring.test.ts` fails
   if they differ. The revision is part of the query cache's key, so the cache
   needs no clearing.
2. Run `deploy/apply.sh`.
3. `UPDATE "KnowledgeChunk" SET "embedding" = NULL;`
4. Run the seed command above for the GLOBAL chunks. The hourly
   `embed-chunks-sweep` embeds every farm's chunks; a large base takes more
   than one run. Until a chunk has its vector it is found by keyword only, and
   `missingVectors` says so. It leaves out deleted farms, which the sweep skips,
   and still counts a farm whose monthly AI allowance is spent: that farm's
   chunks wait until the allowance renews, and `refused` in the worker's
   `embed_chunks_sweep.reading` line counts such farms.

**Rollback** to keyword-only: turn the runtime flag
`ai.keyword-only-retrieval` on, with no cohorts. It takes effect within 30
seconds and recreates no container.

```bash
# PLATFORM_ADMIN_API_KEY must be in your shell already. Never echo it.
curl -s -X PUT https://app.agrent.bg/api/admin/feature-flags \
  -H "x-platform-admin-key: $PLATFORM_ADMIN_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"key":"ai.keyword-only-retrieval","enabled":true}'
```

The same request with `"enabled":false` brings vector search back.
`FEATURE_FLAGS_FORCE_OFF=1` also selects keyword-only, because it turns vector
search off with everything else. Stored vectors can stay; nothing reads them
without a query embedding.

**Removing vectors for good** is a compose change, not an incident step. In
`deploy/docker-compose.vm.yml` remove the seven `AI_EMBED_*` keys from the app
and the worker. To drop the `tei` service too, also remove the `tei` entry under
`depends_on` on both, or the file is invalid. Then run `deploy/apply.sh`.

**One-off clean-up after the release of 2026-12-24.** Query embeddings are
cached for an hour. Before that release they were kept for 30 days, keyed on a
hash of the question. The old entries are never read again and expire by
themselves; to remove them at once, delete the keys matching
`inflect:cache:v1:ai:emb:*` from `agrent-redis-cache`. Never flush the durable
`agrent-redis`.

**Clearing what was derived from ONE farm's articles.** The articles stay; their
vectors and the farm's cached answers go. Use it when a farm's passages were
embedded wrongly, or an answer must not be served again. Both come back by
themselves: the hourly `embed-chunks-sweep` embeds the passages again (until
then they are found by keyword), and answers are cached for an hour at most.
A withdrawn article needs none of this: its passages go when it is archived.

```bash
FARM=…   # Tenant.id

sudo docker exec -i agrent-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v farm="$1"' _ "$FARM" <<'SQL'
UPDATE "KnowledgeChunk" SET "embedding" = NULL WHERE "tenantId" = :'farm';
SQL

# Its cached answers. The key starts with the farm, so no other farm's go.
sudo docker exec agrent-redis-cache sh -c \
  'redis-cli --scan --pattern "inflect:cache:v1:ai:resp:$1:*" | xargs -r redis-cli del' _ "$FARM"
```

Question vectors carry no farm: a vector depends on the question's text alone,
holds none of a farm's data and expires within the hour.

### 1e. Container privileges and the metadata guard

**What the compose file declares.** `app` and `worker` carry
`no-new-privileges`. `zarnoborsa`, which runs a browser over a third party's
pages, also runs as uid 1000 with every capability dropped, on a network of its
own. All of it is read when a container is CREATED, so it takes effect with
`deploy/apply.sh` and not with a Watchtower update.

The fetch container writes to the `agrent-zarnoborsa` volume, which must belong
to that uid. `deploy/apply.sh` sets the owner before it recreates anything and
only warns if it cannot; `deploy/verify-chain.sh` Q4 reports the result. By
hand:

```bash
sudo docker run --rm --network none --user 0:0 --entrypoint chown \
  -v agrent-zarnoborsa:/handoff agrent-zarnoborsa:local -R 1000:1000 /handoff
```

After the first apply, run one fetch and check that the file is new. Until that
has been done, the unprivileged browser is reviewed and not proved:

```bash
sudo docker exec agrent-zarnoborsa sh -c 'cd /opt/zarnoborsa && node dist/zarnoborsa-fetch.mjs --out /var/lib/agrent/zarnoborsa/latest.json; id -u; ls -l /var/lib/agrent/zarnoborsa'
```

**The metadata guard is installed since 2026-12-23.** The steps below are kept
for a rebuilt VM. The VM's metadata
server hands out the machine's own identity, and no container needs it. The
guard is one host rule (`deploy/metadata-guard/agrent-metadata-guard`) and the
unit that restores it after a boot or a Docker restart. It covers every
container on the host, playerz included, so check these first and stop if any
fails:

1. **playerz does not use the metadata server.** Ask its owner, or look for
   Google client libraries running without a key file. agrent does not: Earth
   Engine and pgBackRest use key files.
2. **Docker filters with iptables:** `sudo iptables -n -L DOCKER-USER` answers.
3. **Names resolve in a container now**, so a later failure is attributable:
   `sudo docker exec agrent-app node -e "require('dns').resolve4('example.com', console.log)"`

Install, then test the rule from inside a container:

```bash
sudo install -m 0755 -o root -g root deploy/metadata-guard/agrent-metadata-guard /usr/local/sbin/
sudo install -m 0644 -o root -g root deploy/metadata-guard/agrent-metadata-guard.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now agrent-metadata-guard

# The first must print "refused"; the second is the control and must print a status.
sudo docker exec agrent-app node -e "fetch('http://169.254.169.254/',{signal:AbortSignal.timeout(5000)}).then(r=>console.log('REACHED',r.status),()=>console.log('refused'))"
sudo docker exec agrent-app node -e "fetch('https://example.com').then(r=>console.log(r.status),e=>console.log('NO EGRESS',e.message))"
# And the host still has it: the ops agent and the backups depend on that.
curl -s -o /dev/null -w '%{http_code}\n' -H 'Metadata-Flavor: Google' http://169.254.169.254/computeMetadata/v1/instance/id
```

Repeat check 3 afterwards and check that playerz answers. The rule leaves port
53 open on purpose: the same address is the VM's DNS resolver. To undo:
`sudo systemctl disable --now agrent-metadata-guard`, which removes the rule.
`deploy/check-drift.sh` prints a notice until it is installed, and reports
drift if it is installed and the rule or a file has changed.

The rule narrows who can ask. Narrowing what the identity may READ is a
separate step: `deploy/backup/README.md`.

**The PDF and KML readers run under these settings (checked 2027-01-02).**
Uploaded PDFs and KML files are read in a child process
(`src/lib/isolation/run-isolated.ts`). On 2027-01-02 the three child programs
(PDF page count, PDF metadata strip, KML import) were run in both `agrent-app`
and `agrent-worker` as the image's user, with the same arguments, an empty
environment and `cwd /`, on a two-page test PDF and a one-polygon test KML. All
three exited 0 with the expected output, and neither container had logged a
reader failure since 2026-12-23. No file was uploaded to any farm. If a reader
fails only in production, look for a container limit the child meets, and fix
it in `deploy/docker-compose.vm.yml`.

---

## 2. Rollback

**Read this before you roll anything back.** Note first that you are
here because a person noticed, not because anything paged (#854) — so
the deploy that caused this may be hours old, not minutes. Check
`gh run list --workflow='Publish image to GHCR' --limit=10` before
assuming the newest build is the guilty one.

A deploy here has two halves that roll back at different speeds:

- **Code** — reverted by pointing the app + worker at the previous
  image. Minutes.
- **Schema** — `prisma migrate deploy` ran from `scripts/entrypoint.sh`
  when the new image started, before Next.js. Pinning the image back
  does **not** un-run it.

So the shape of the incident decides the lever:

| the bad deploy… | rollback |
|---|---|
| shipped no migration, or an **additive** one (new nullable column, new table) | [2a — pin the image back](#2a-pin-the-image-back). The old code ignores the new column. |
| **renamed** a table / column / enum value, **dropped** or narrowed a column, or rewrote persisted data | [2b — apply the down-migration, then pin back](#2b-down-migration-then-pin-back). A pin alone puts the old image in front of a schema it cannot query — it does not degrade, it fails outright. |
| corrupted or destroyed data, and no down-migration exists | [2c — database restore](#2c-database-restore-last-resort). A point-in-time restore from the WAL archive loses everything after the chosen moment; from the dump alone, up to 24 h of farm data. Last resort. |

```bash
# Which migrations did the current image apply, and when?
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo docker exec -i agrent-db sh -c 'psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -tAc \
   \"SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY finished_at DESC LIMIT 10;\"'"
```

Cross-check those names against `ls deploy/rollback/` — a `.down.sql`
whose name matches a migration in that list is a signal the migration
was destructive enough that someone wrote an inverse for it.

### 2a. Pin the image back

The image tag is `sha-<7-char short SHA>` of the commit that built it
(`docker/metadata-action`, `type=sha,prefix=sha-,format=short`). Pick
the last commit you trust:

```bash
git log --oneline -10 origin/main       # → e.g. 25889f6
```

Verify that tag really exists in the registry **before** you pin to it —
from the VM, which holds the GHCR credentials:

```bash
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo docker buildx imagetools inspect ghcr.io/rodnapamet/agri-saas:sha-25889f6 \
     --format '{{println .Manifest.Digest}}'"
```

> **The previous image is not on the box.** Watchtower runs with
> `--cleanup`, which deletes the superseded image after each update.
> `sudo docker images` will show `:latest` and nothing else to fall back
> to. The rollback always goes through a registry pull.

Then pin, in the repo, and apply — the compose file is canonical and a
hand-edit on the VM is drift the next `apply.sh` silently reverts:

```bash
# 1. In deploy/docker-compose.vm.yml, change BOTH the app and worker
#    services from:
#        image: ghcr.io/rodnapamet/agri-saas:latest
#    to:
#        image: ghcr.io/rodnapamet/agri-saas:sha-25889f6
#
# 2. Push it up.
deploy/apply.sh
```

Pinning to an immutable `sha-` tag is also what stops Watchtower rolling
you straight back forward: it re-checks the tag the container was created
from, and that digest never changes. On `:latest` you would be re-rolled
within 5 minutes.

```bash
# 3. Pull explicitly, then recreate WITHOUT building. Both services
#    carry a `build:` block as a manual escape hatch, and an absent
#    image is exactly the condition under which compose would choose to
#    build one — a ~20 minute rebuild, mid-incident, is not the outcome
#    you want.
gcloud compute ssh agrent --zone europe-west1-b --command \
  "cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml pull app worker && \
   sudo docker compose -f docker-compose.vm.yml up -d --no-build app worker"
```

```bash
# 4. Verify you are on the intended commit, then smoke.
curl -s https://app.agrent.bg/api/readyz | jq -r .version
SMOKE_URL=https://app.agrent.bg node scripts/smoke-prod.mjs
```

**Rolling back past #3766 breaks invitations already sent.** Since
`b52b79839` (2026-12-22) an invite row holds a digest of the emailed token.
An older image looks the token up as it is, so every link sent since then
answers "invalid" while that image runs. Rolling forward makes them work
again; if the older image stays, re-send the pending invitations.

**Un-pin deliberately.** A `sha-` pin left in the repo means Watchtower
never ships anything again and nobody is told. Open an issue when you
pin, and revert the compose file to `:latest` in the same PR that fixes
the defect.

### 2b. Down-migration, then pin back

`deploy/rollback/<migration_directory_name>.down.sql` holds hand-written
inverses for the migrations that break the previous image. Read
`deploy/rollback/README.md` before running one — the "Current scripts"
table there records which have actually been **executed** against a
database and which have only been written, and two of them have an
ordering constraint between them.

```bash
# 1. STOP app + worker. DDL under a live app means in-flight queries hit
#    tables mid-rename.
gcloud compute ssh agrent --zone europe-west1-b --command \
  "cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml stop app worker"

# 2. Apply the script against the DIRECT connection, never PgBouncer:
#    this is DDL in one transaction and PgBouncer pools per-transaction.
#    Running it inside the db container IS the direct connection.
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo docker exec -i agrent-db sh -c 'psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" \
     -v ON_ERROR_STOP=1'" < deploy/rollback/<name>.down.sql

# 3. NOW pin the image back — section 2a. Starting the NEW image instead
#    re-applies the forward migration from its entrypoint and puts you
#    exactly where you started.
```

`-v ON_ERROR_STOP=1` is load-bearing: without it `psql` keeps going past
a failed statement, and combined with the script's `BEGIN;`/`COMMIT;`
wrapper you get a rolled-back transaction reported as a successful run.

Each script deletes its own `_prisma_migrations` row on purpose. Leave
that row and a later roll-forward *skips* the migration as
already-applied, putting new code on an old schema — the same outage in
the other direction.

If the migration you need to undo has **no** `.down.sql`, you are in
2c. Writing one under incident pressure, against a production database,
untested, is a worse option than a 24-hour restore.

### 2c. Database restore (last resort)

Full procedure: `docs/backup-restore.md` § "Recovering for real" — start
there, because its step 0 is the encryption key. The WAL leg is
§ "Recovering to a point in time". The short version and its cost:

- There is **no disk snapshot** (owner ruling 2026-12-21; every snapshot and
  both schedules were deleted on 2026-10-12, #2329). This section described a
  daily GCE snapshot until then.
- **Point-in-time restore** from the pgBackRest WAL archive
  (`gs://agrent-wal-hazel`): any moment inside the 7–14 day window, losing
  everything written after the moment you choose. Measured RPO about
  5 minutes (drilled 2026-12-21).
- **Nightly `pg_dump`** (~01:15 UTC, `gs://agrent-db-backups-hazel/agrent/`,
  30-day lifecycle) if the archive is broken: loses up to 24 hours.
- Before restoring, salvage whatever is still readable from the live volume;
  the backup is the floor, not the ceiling.
- **Fetch the encryption key FIRST.** Neither the dump nor the WAL archive
  holds `DATA_ENCRYPTION_KEY`; its durable copy is in Secret Manager, secret
  `agrent-data-encryption-key` (replicated to two EU regions). Read it before
  touching the database, as step 0 of "Recovering for real" shows, and put it
  in the new host's env file. Restored rows without the key have every
  encrypted column unreadable, and `/api/readyz` fails on it.

### 2d. Rolling back a structural compose change

Not a code rollback at all. `deploy/apply.sh` backed the remote file up
first and printed the exact command; it looks like:

```bash
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo cp -a '/opt/agrent/docker-compose.vm.yml.bak.<timestamp>' '/opt/agrent/docker-compose.vm.yml' && \
   cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml up -d"
```

That restores the VM but leaves the repo ahead of it — `check-drift.sh`
will now report drift, correctly. Revert the repo file too.

---

## 3. Scaling

**There is nothing to scale horizontally.** One VM, one app container,
one worker container. No HPA, no autoscaler, no replica count. Capacity
is the machine type: `e2-highmem-2`, 2 vCPU / 16 GiB, shared with playerz.
Every agrent container has a `deploy.resources.limits` ceiling (P11.1); the
ceilings sum to about 10 GiB, under a budget of 11 GiB that
`tests/guards/vm-compose-resource-limits.test.ts` holds, so playerz keeps its
share if every agrent container peaks at once. A container that hits its memory
ceiling is OOM-killed and restarted by `restart: always`, so read
`docker inspect -f '{{.State.OOMKilled}}'` before raising one.

The levers that exist, cheapest first:

```bash
# 1. Is it actually resource-bound? Look before resizing.
gcloud compute ssh agrent --zone europe-west1-b --command \
  "sudo docker stats --no-stream; echo; free -h; df -h /"
```

| pressure | lever |
|---|---|
| **Disk** (80 GB, shared by Postgres, uploads, Redis AOF and images) | `sudo docker image prune -a` first — a stale build cache is the usual culprit. Then grow the disk: `gcloud compute disks resize agrent --zone europe-west1-b --size <GB>` followed by an in-VM filesystem grow. Disks grow only; they never shrink. |
| **CPU / RAM** | Resize the machine type. It requires a **stop → change → start**, i.e. real downtime, and Postgres is on the boot disk so the database goes with it: `gcloud compute instances stop agrent --zone europe-west1-b`, `gcloud compute instances set-machine-type agrent --zone europe-west1-b --machine-type <type>`, `gcloud compute instances start agrent --zone europe-west1-b`. Take a manual disk snapshot first — none is scheduled. |
| **DB connections** | PgBouncer is already in transaction-pooling mode: `DEFAULT_POOL_SIZE: 25`, `MAX_CLIENT_CONN: 200`, `MAX_DB_CONNECTIONS: 50` in `deploy/docker-compose.vm.yml`. Raising them is a structural change → §1b. |
| **Redis memory** | TWO instances since P11.1. `redis` (`--maxmemory 512mb --maxmemory-policy noeviction`) holds BullMQ, rate limits, counters and pub/sub; `noeviction` is a **BullMQ requirement**, so at 100% it *rejects writes* and enqueues fail — raise `--maxmemory` (and the container ceiling with it) in the compose file (§1b) rather than changing the policy. `redis-cache` (`256mb`, `allkeys-lru`, no persistence) holds the bulk read-through caches (map tiles, AI and geocoder results, trends) and simply forgets under pressure. Which keys live where: `tests/guards/cache-redis-boundary.test.ts`. |
| **Queue throughput** | One worker container runs both the scheduler and the worker (`node dist/scheduler.mjs && node dist/worker.mjs`). A second worker replica is not currently a supported shape — the scheduler would run twice. Treat "add workers" as a change that needs design, not a runbook step. |

---

## 4. Backup & restore

**Owner runbook: `docs/backup-restore.md`.** It covers both stacks in
the project, the drill, and the drill's history. What an on-call
engineer needs to hold in their head:

- One disk, one zone, no replica, no managed database. Everything —
  Postgres, uploads, Redis AOF, `.env` — is on the `agrent` boot disk.
- Backup is a **nightly `pg_dump` to GCS**: `agrent-db-backup.timer`,
  01:15 UTC, into `gs://agrent-db-backups-hazel` with a 30-day lifecycle
  and an `eu` multi-region bucket. It survives the loss of the zone and
  of the disk.
- **There are no disk snapshots and no snapshot schedule.** All 33
  snapshots and both resource policies were deleted on 2026-10-12, and
  for 13 days nothing replaced them — the gap that the daily
  `Backup exists` probe now exists to make impossible (#2329). Do not
  go looking for `agrent-daily-snapshot`; it is gone, and so is the
  disk-from-snapshot recovery path this runbook used to describe.
- **RPO is about 5 minutes with the WAL archive, and up to 24 hours from the
  dump alone.** P11.3 put a pgBackRest WAL archive in `gs://agrent-wal-hazel`.
  On 2026-12-21 its point-in-time restore was drilled against the live bucket
  and recovered to 85 seconds before the run. `docs/slos.md` SLO 6 states 5
  minutes as the objective. The 1-hour target it carried before 2026-09-10
  (#842) was retired, not met. If the archive is broken, the dump's 24 hours
  is what is left. Know which of the two you have before an incident, not
  during one: `pgbackrest --stanza=agrent info` in `agrent-db` and
  `pg_stat_archiver` answer it. The procedure is in `docs/backup-restore.md`.
- The dump is **application-consistent**, which the snapshots it
  replaced were not. There is no WAL replay on recovery and no
  crash-consistent window to reason about — that was the main reason
  for the change.

```bash
# Is the timer still live? A disabled or failed timer stops all backups
# with no error anywhere — which is exactly what happened for 13 days.
sudo systemctl status agrent-db-backup.timer --no-pager
sudo systemctl list-timers agrent-db-backup.timer --no-pager

# What backups exist, newest last? Each dump has a .globals.sql sibling
# and a dump WITHOUT one cannot be restored — see docs/backup-restore.md.
gcloud storage ls -l 'gs://agrent-db-backups-hazel/agrent/**' | tail -20

# Why did last night's run fail?
sudo journalctl -u agrent-db-backup.service -n 50 --no-pager
```

The restore path is drilled monthly by
`infra/scripts/restore-test-dump.sh` and `infra/scripts/restore-test-pitr.sh`,
which `.github/workflows/restore-test.yml` runs as a regional Cloud Build in
`europe-west1` (`infra/restore-drill/cloudbuild.yaml`; since 2026-12-22 the
backups no longer reach a GitHub runner — see docs/backup-restore.md, "Where
the drill runs"). Each leg restores into a clean Postgres built from
`deploy/postgres/Dockerfile` and runs a validation battery, rather than
checking that a backup exists. Only agrent is drilled here since 2026-12-04;
the matrix keeps `fail-fast: false` for when a second target returns.

**There is no longer an "exit 75 / NOT TESTED" case.** The old drill needed a
disk and a VM and could fail with `ZONE_RESOURCE_POOL_EXHAUSTED` having said
nothing about the backup; this one needs only containers on a Cloud Build
worker. A red run now means a real answer — either the dump is missing its
`.globals.sql` sibling, which is a BACKUP failure, or the battery failed,
which means the dump restored into something that is not a working database.
The build's log in Cloud Logging names which; the workflow's summary names
the leg, from the build's result object.

Freshness is NOT this drill's question — the daily `Backup exists` probe owns
it, because a monthly cadence is what let a total absence go unreported for
13 days.

---

## What this deployment does not have

Reach for one of these in an incident and you lose the window. Named
here because other documents in this repo still describe them, and
because a runbook that only says what to do leaves the reader to
discover what does not exist at the worst moment.

| not deployed | what to use instead |
|---|---|
| Kubernetes / EKS, Helm releases, `helm rollback`, `kubectl` | [§2 Rollback](#2-rollback) — pin the image, then `deploy/apply.sh` |
| AWS anything — RDS, PITR, ElastiCache, S3, Secrets Manager | one Postgres container on the VM disk; [§4](#4-backup--restore) |
| Point-in-time recovery on a managed service (RDS PITR) | pgBackRest WAL archive in `gs://agrent-wal-hazel` since P11.3, giving about 5 minutes; the nightly dump alone gives up to 24 h. `docs/backup-restore.md` |
| Prometheus, Grafana, Alertmanager, PagerDuty **running anywhere** | `infra/alerts/receivers.yml` and `infra/dashboards/` are files in this repo describing a Kubernetes stack this product does not have (#856). The VM runs seven containers and none is an observability component; `/opt/agrent/.env` carries no OTLP, Sentry or PagerDuty key. **What DOES exist since 2026-09-17 (#854): a GCP Cloud Monitoring uptime check** — `agrent-readyz-oKY0R5q09QU`, probing `https://app.agrent.bg/api/readyz` every 60s from six regions, requiring a 2xx body containing `"status":"ready"` — and alert policy `agrent production is not ready (#854)`, which fires on sustained failure from more than one region. So detection latency is bounded at about two minutes. An email notification channel is attached (`agrent on-call`) and was proved to deliver on 2026-09-17. **There is still no rota and no pager** — one address, one person, email — so an outage at 03:00 waits for someone to read their inbox. Detection is bounded; response is not. `infra/alerts/external-uptime.yml` carries the detail, including why the probe is `readyz` and not `livez`. |
| A staging environment | there is none; `main` goes to production |
| Horizontal scaling of any kind | [§3 Scaling](#3-scaling) |

`docs/incident-response.md` carries seven per-symptom playbooks. Its
**App Down** and **Rollback** playbooks and its correction banner are
current; its other triage sections still describe the EKS/AWS stack and
are being corrected — treat their commands as unverified until that
banner says otherwise.

---

## Revision history

| Date | Change |
|---|---|
| 2027-01-02 | §0: the boot disk is kept if the instance is deleted (#4101). §1e: the PDF and KML readers checked in the running containers (#4100). The two old `.env` copies with extra key names deleted (#4102). |
| 2026-12-24 | §0: one public origin; the sslip.io address redirects. Webhook routes take at most 1 MiB. Deletion protection on. §1e: the metadata guard is installed. |
| 2026-12-21 | §1e: container privileges, and the metadata guard with its pre-checks. Tracked, not installed. |
| 2026-09-10 | Initial VM runbook (#842). Four axes with the actual commands, rollback split into image-only vs schema-affecting vs snapshot, and an explicit inventory of what is not deployed. Values verified against the running VM and the repo, not copied from the EKS runbook this replaces. |
| 2026-12-21 | §2c rewritten: it still described the daily disk snapshot deleted on 2026-10-12. It now points at "Recovering for real", the WAL archive (PITR) and the nightly dump, and says to fetch the encryption key from Secret Manager first. |
