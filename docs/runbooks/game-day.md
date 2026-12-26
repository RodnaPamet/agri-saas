# Runbook — production game day (P11.7, #1202)

A scripted exercise of about **two hours**, run on **production** at a quiet
hour, with the owner and the operator watching. It proves the recovery paths
real users depend on before the national launch (P11.8). It is a SCRIPT:
every step names the command, the signal that should appear, what aborts it
and what to write down. Anything that is not here is not part of the exercise.

> **This file is a plan, not a record.** Nothing in it has been run yet. The
> results go into the [results table](#results-table) of a COPY of this file
> under `docs/implementation-notes/<date>-game-day-results.md`, not into this
> file.

Read first, in this order: CLAUDE.md "Production VM",
[`production-vm.md`](production-vm.md), [`../backup-restore.md`](../backup-restore.md)
("WAL archiving (PITR)"), [`launch.md`](launch.md),
[`launch-rollback.md`](launch-rollback.md), and the alert contracts in
`infra/alerts/` (`external-uptime.yml`, `social-slo.yml`, `disk.yml`).

---

## Ground rules

### The host is shared, and playerz is never touched

`agrent` is an `e2-highmem-2`, **2 vCPU / 16 GiB**, running three stacks:
agrent, **playerz** production and playerz-staging. playerz is a separate,
live product and is not this repository's to touch. Every scenario below is
written so it cannot reach it:

- **Every command names an `agrent-` container explicitly.** Never
  `docker compose down`, never `docker restart $(docker ps -q)`, never a
  `docker system prune`, never a bare `docker stop` with a pattern.
- **Compose is only ever run with `-f /opt/agrent/docker-compose.vm.yml`**
  and a named service. That file declares no playerz service.
- **Never stop processes by host user.** The postgres and redis images run as
  uid 999, so `ps` on the host shows `agrent-db`, `playerz-db` and every Redis
  under whatever host user owns uid 999 (`infra/alerts/disk.yml`, "UID 999
  TRAP").
- **The PITR side container carries its own CPU and memory ceiling**, because
  2 vCPU are shared and a restore is the one CPU-heavy step.
- **The playerz container list is recorded before and after every scenario**
  ([pre-flight](#pre-flight-checklist), step 6). A changed restart count or
  `StartedAt` on any non-agrent container is an immediate abort.

### Secrets

`/opt/agrent/.env`, the Redis `--requirepass` value and the WAL bucket key are
real secrets. **Never print them.** In particular:

- Redis needs no password on the command line: both Redis containers carry
  `REDISCLI_AUTH`, so `sudo docker exec agrent-redis redis-cli …` authenticates
  by itself.
- The platform console key goes through the `api` helper from
  [`launch.md`](launch.md#calling-the-console), which reads it into a shell
  variable and feeds it to curl on stdin. Never `echo "$KEY"`.
- Probe env vars by NAME only, the CLAUDE.md way:
  `sudo docker exec agrent-app printenv | sed -n 's/^\(NAME\)=.*/\1 PRESENT/p'`.

### Access

All VM commands run as the operator account over IAP:

```bash
gcloud compute ssh claude-ops@agrent --zone europe-west1-b --tunnel-through-iap
```

Run the external probes (`curl https://app.agrent.bg/...`) from OUTSIDE the
VM, in a second terminal, so what you see is what a user sees through Caddy.

### Step markings

| mark | meaning |
|---|---|
| **[READ]** | reads state only |
| **[DESTRUCTIVE]** | stops, freezes or restarts a production container, or writes production data |
| **[OWNER GO]** | the owner says "go" out loud, at the time, for THIS step. A go earlier in the session does not carry over |
| **[TABLETOP]** | talked through, not executed |
| **[GCP]** | creates or deletes a Cloud Monitoring resource |

### Global abort criteria

Stop the current scenario, run its rollback, and decide together whether to
continue, if ANY of these happens:

1. any non-agrent container's restart count or `StartedAt` changes;
2. root disk above **80%** (the alert fires at 85%; a restore needs headroom);
3. `/api/readyz` not `ready` for longer than the scenario's own budget;
4. a real user reports a problem, or a real alert arrives that the scenario
   did not predict;
5. the owner says stop.

### When to run it

A weekday evening, about **19:00–21:00 Europe/Sofia** (17:00–19:00 UTC in
winter), after checking the app's own traffic that day. Keep clear of the
scheduled work this exercise would collide with or misread:

| UTC | job |
|---|---|
| ~01:15 | `agrent-db-backup.timer` — nightly `pg_dump` |
| 02:45 | `agrent-pgbackrest-backup.timer` — base backup |
| 04:15 | `account-erasure-sweep` |
| 04:45 | `farm-media-retention` |
| 04:50 | `farm-erasure-sweep` |
| 05:15–06:15 (winter) | the channel digest window (07:15–08:15 Sofia) |

**The launch must be CLOSED** for the whole session (`api GET /api/admin/launch`
→ `closed`), and the national launch must not be planned for the 26 hours
after it if the [overnight leg](#overnight-leg--scenario-5b--6-the-real-alert-and-the-guards-backlog-mail)
runs.

---

## Pre-flight checklist

Do all of it, and write every value into the results file, before Scenario 1.

1. **People.** The owner is present and has agreed the hour. The operator
   (coordinator session) has VM access. Somebody has the **alert inbox open**
   (the `agrent on-call` email channel) and somebody has the **DSA contact
   mailbox open** (the `DSA_CONTACT_EMAIL` recipient). Note the clock offset
   between the people's devices; record everything in UTC.
2. **Production is what you think it is.** [READ]

   ```bash
   curl -s https://app.agrent.bg/api/readyz | jq '{service, status, version, failed,
     worker: .capabilities.worker, slo: .capabilities.socialSlo}'
   ```

   `service: "agri-saas"`, `status: "ready"`, `worker.state: "beating"`,
   `socialSlo.moderationQueue.state` `empty` or `ok`. Record `version`.
3. **The backups are fresh.** [READ] On the VM:

   ```bash
   systemctl list-timers 'agrent-*' --no-pager
   sudo journalctl -u agrent-db-backup.service -n 5 --no-pager
   sudo docker exec -u postgres agrent-db pgbackrest --stanza=agrent info
   sudo docker exec agrent-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc \
     "select archived_count, last_archived_wal, last_archived_time, failed_count, last_failed_time from pg_stat_archiver"'
   ```

   Last night's dump succeeded; `pgbackrest info` shows `status: ok` and a
   full or diff backup from the last 24 h; `last_archived_time` is within the
   last 5 minutes and newer than `last_failed_time`. **Stop if any is false**:
   the exercise restarts the database, and a game day is not the time to
   discover the safety net is missing.
4. **Disk headroom.** [READ]

   ```bash
   df -h /
   sudo du -sh /var/lib/docker/volumes/agrent-pgdata/_data
   sudo docker system df
   ```

   Record use% and the cluster size. Scenario 4 needs roughly one cluster's
   worth plus its WAL; **do not start Scenario 4 above 70%**.
5. **Our containers.** [READ]

   ```bash
   sudo docker ps -a --filter name=agrent- --format '{{.Names}}\t{{.Status}}'
   sudo docker inspect -f '{{.Name}} restarts={{.RestartCount}} health={{if .State.Health}}{{.State.Health.Status}}{{end}}' \
     agrent-app agrent-worker agrent-db agrent-pgbouncer agrent-redis agrent-redis-cache
   ```

   All healthy. Record each restart count; the scenarios change them on purpose.
6. **playerz, recorded so it can be compared.** [READ]

   ```bash
   sudo docker ps -a --format '{{.Names}}' | grep -v '^agrent-' | sort > ~/gameday-others.before
   wc -l < ~/gameday-others.before
   xargs -a ~/gameday-others.before sudo docker inspect \
     -f '{{.Name}} {{.RestartCount}} {{.State.StartedAt}} {{.State.Status}}' > ~/gameday-others.state.before
   ```

   Record the count. After each scenario, re-run the `inspect` line into
   `~/gameday-others.state.after` and `diff` the two files: **any difference
   is a global abort.** (CLAUDE.md counts 14 playerz containers on
   2026-10-24; the number on the day is the one that counts.)
7. **The launch is closed and the guard enforces.** [READ]
   `api GET /api/admin/launch` → `launch.state: "closed"`, `guard.mode`
   recorded.
8. **The moderation queue holds no real notice.** [READ]
   `api GET /api/admin/moderation/notices`. If a real one is waiting, triage
   it first; the exercise must not leave a real notifier waiting, and a real
   notice would confuse Scenario 5's signal.
9. **Nothing is already alerting.** The alert inbox has no open incident from
   the last 30 minutes, and the GCP alerting page shows no open incident on
   any agrent policy.
10. **Start a watcher** from outside the VM, left running for the whole
    session and saved to a file:

    ```bash
    while :; do
      printf '%s %s\n' "$(date -u +%T)" \
        "$(curl -s -o /tmp/rz.json -w '%{http_code}' --max-time 5 https://app.agrent.bg/api/readyz) \
         $(jq -c '[.status, .failed, .capabilities.worker.state, .capabilities.socialSlo.moderationQueue.state, .capabilities.socialSlo.redisMemory.usedRatio]' /tmp/rz.json 2>/dev/null)"
      sleep 5
    done | tee gameday-readyz.log
    ```

---

## Session timeline (about 2 h)

| clock | what | why it sits here |
|---|---|---|
| 0:00–0:15 | Pre-flight | |
| 0:15–0:25 | Scenario 5a — file the test notice; create the throwaway alert checks | the notice has to age, and the throwaway alerts take ~10 min to fire |
| 0:25–0:50 | Scenario 1 — worker killed, then wedged | |
| 0:50–1:05 | Scenario 2 — cache Redis down; durable Redis memory | |
| 1:05–1:20 | Scenario 3 — database restart | |
| 1:20–1:50 | Scenario 4 — point-in-time restore to a side volume | needs the notice to be ≥ 10 min old so its WAL is archived |
| 1:50–2:05 | Scenario 7 — bad deploy, tabletop plus one pull | |
| 2:05–2:15 | Wrap-up: notice decision (overnight or reject), clean-up check, playerz diff | |

Scenario 6 has no in-session slot; see the
[overnight leg](#overnight-leg--scenario-5b--6-the-real-alert-and-the-guards-backlog-mail).

---

## Scenario 1 — the worker crashed, then wedged

**Hypotheses.**

- *Crashed:* `restart: always` brings `agrent-worker` back by itself, the
  scheduler re-registers its repeatables before the worker starts, and the
  heartbeat (`capabilities.worker`) keeps beating without a human.
- *Wedged:* a worker process that is alive but makes no progress keeps its
  container `running` and the web tier green (#2825). After the heartbeat key
  expires (`WORKER_HEARTBEAT_TTL_SECONDS` = 8 min) `readyz` reports
  `capabilities.worker.state: "stale"`, and three failed 60 s healthchecks
  later Docker reports `health=unhealthy`. **Docker does NOT restart an
  unhealthy container** — there is no autoheal in the compose file — so
  recovery is a human `docker restart`. **An email arrives only after
  `stale` has held about 15 minutes from more than one region** — about
  23–28 minutes after the wedge — through the worker-heartbeat uptime check
  added on 2026-12-21 (`infra/alerts/worker-heartbeat.yml`; before that,
  nothing emailed, #2825). Recovering sooner than that is correct, and no
  email is then the expected result, not a missing one.

**Blast radius.** Background jobs only: outbound mail, push, the
notice-triage alert, the launch guard (the launch is closed), card and feed
jobs. They wait in Redis and resume. The app, the database and playerz are
untouched. Up to ~15 minutes of delayed background work.

### 1a. Crashed — [DESTRUCTIVE] [OWNER GO]

Kill the process from the HOST, by its PID. **Not `docker kill`**: Docker
counts that as a manual stop, so the restart policy does not apply and the
worker stays `exited` until somebody starts it (measured 2026-12-22).

```bash
date -u +%T                                   # record T_kill
sudo kill -9 "$(sudo docker inspect -f '{{.State.Pid}}' agrent-worker)"
watch -n 5 "sudo docker inspect -f 'restarts={{.RestartCount}} status={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{end}}' agrent-worker"
```

**Expected.** `RestartCount` +1 within seconds; status `running`;
`health=starting`, then `healthy` once a job completes. `health-check` runs
every 2 minutes, so the first beat is within ~2 min of the scheduler
finishing. In the watcher, `worker` stays `beating` throughout, because the
key's TTL outlives the gap.

**If it does not come back** within 2 minutes:

```bash
cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml up -d --no-deps worker
```

`--no-deps`, so compose does not restart `redis` too. Record that the restart
policy did NOT cover a crash; that is a finding.

**Record.** T_kill, T_running, T_healthy, restart count before/after, the
first `Session done` / job-completion line in `sudo docker logs --since 5m agrent-worker`.

### 1b. Wedged — [DESTRUCTIVE] [OWNER GO]

Freeze the worker's node process without killing it, from the HOST. Node is
PID 1 in the container, and a SIGSTOP sent to PID 1 from inside its own
container is ignored, so `docker exec … kill -STOP` does nothing (measured
2026-12-22):

```bash
P=$(sudo docker inspect -f '{{.State.Pid}}' agrent-worker)
sudo cat /proc/$P/cmdline | tr '\0' ' '; echo   # must read: node dist/worker.mjs
sudo kill -STOP $P
date -u +%T                                   # record T_wedge
```

Do NOT use `docker pause`: it freezes the healthcheck's view too and tests
Docker, not the worker.

Then wait and watch both signals:

```bash
watch -n 30 "sudo docker inspect -f 'health={{.State.Health.Status}} failing={{.State.Health.FailingStreak}}' agrent-worker"
```

**Expected.**

| after T_wedge | signal |
|---|---|
| 0–8 min | everything green; container `running`; app `ready` — this is the #2825 blind spot |
| ≤ 8 min | readyz `capabilities.worker.state: "stale"` (exact moment depends on the last completed job) |
| ≤ ~11 min | `health=unhealthy` (FailingStreak 3) |
| ~23–28 min | an email from `agrent background worker stopped completing jobs (#2825)`, but only if the worker is still wedged by then. Recovering earlier means no email, which is correct |

**Recover** — the operator's real move for a wedged worker:

```bash
date -u +%T                                   # record T_restart
sudo docker restart -t 30 agrent-worker
```

The stopped node process cannot handle SIGTERM, so expect Docker to wait the
full 30 s grace and then SIGKILL. That is the realistic cost of a wedged
process.

**Expected after.** `running`, then `healthy`; readyz `worker: "beating"`
within ~2–4 min; queued mail and push drain (watch `sudo docker logs -f agrent-worker`).

**Abort / rollback.** At **15 minutes** after T_wedge, or on any global abort:
`sudo kill -CONT $P` (the same PID, from the host), then
the restart above.

**Record.** T_wedge, T_stale (from the watcher log), T_unhealthy, T_restart,
T_beating, and whether ANY notification arrived (expected: none). The
detection gap — T_unhealthy minus T_wedge, with no human told — is the number
the post-exercise follow-up is about.

---

## Scenario 2 — the cache Redis down; the durable Redis memory alert

### 2a. Cache Redis stopped — [DESTRUCTIVE] [OWNER GO]

**Hypothesis.** `agrent-redis-cache` holds only TTL read-through caches
(ortho / soil / cadastre tiles, AI cache, geocoder, trends, parcel risk,
index tiles, field briefing). With it down, `getCacheRedis()` fails each
command at once (`enableOfflineQueue: false`, `commandTimeout: 1000`) and
every caller treats that as a **miss**. It does NOT fall back to the durable
Redis: that fallback applies only when `REDIS_CACHE_URL` is UNSET, which it
is not in production. So users see no errors, only slower first loads, and
`readyz` stays `ready` because `checks.redis` is the durable instance.

**Blast radius.** Slower tile and trend loads for ~5 minutes; a brief burst
of upstream fetches afterwards because the restarted cache is empty (it has
no persistence by design). The durable Redis, BullMQ and playerz are not
involved.

```bash
date -u +%T                                   # T_cache_down
sudo docker stop agrent-redis-cache           # stays stopped: restart:always ignores a manual stop
```

While it is down (5 minutes):

- **Owner, in a browser:** open the map on a farm with fields, toggle the
  satellite layer and Soil view, open «Тенденции». Expected: everything
  renders, maybe slower. Note any error toast.
- **Operator:**

  ```bash
  sudo docker logs --since 5m agrent-app 2>&1 | grep -c 'Cache Redis connection error'
  sudo docker logs --since 5m agrent-app 2>&1 | grep -ci 'error'
  ```

  Expected: the warn line appears (proves the client is actually failing,
  not silently connected somewhere else); the count of other error lines
  does not rise above its baseline (take that baseline over the 5 minutes
  right before stopping). Caddy writes no access log here (`deploy/Caddyfile`
  has no `log` directive), so the app's own log and the owner's browser are
  the user-facing evidence.
- **Watcher:** `ready` throughout.

**Restore:**

```bash
sudo docker start agrent-redis-cache
sudo docker inspect -f 'health={{.State.Health.Status}}' agrent-redis-cache   # → healthy
sudo docker exec agrent-redis-cache redis-cli dbsize                         # starts at 0, grows as pages load
```

**Expected.** The app's client reconnects by itself (`retryStrategy`, capped
at 5 s) with no app restart; `dbsize` grows as the owner reloads the map.

**Abort.** Any 5xx a user sees, or readyz leaving `ready`: start the cache at
once.

**Record.** T_cache_down, T_cache_up, the warn-line count, the 5xx count
before and during, the owner's observation, `dbsize` 2 minutes after restore.

### 2b. Durable Redis memory — [READ], plus a throwaway alert [GCP]

**Do NOT provoke this one on production.** The durable Redis is `noeviction`
at `maxmemory 512mb`: filling it, or lowering `maxmemory` so the ratio
crosses 0.8, leaves BullMQ, rate limits and the heartbeat one burst away
from refused writes. The alert's whole purpose is to prevent that state, so
manufacturing it is the risk it guards against.

**Hypothesis.** The live alert would fire if `usedRatio` reached
`SOCIAL_SLO.redisMemoryHighRatio` (0.8). Proved in two halves without
touching Redis:

1. **The reading is right.** [READ]

   ```bash
   sudo docker exec agrent-redis redis-cli info memory | grep -E '^(used_memory|maxmemory|maxmemory_policy):'
   curl -s https://app.agrent.bg/api/readyz | jq .capabilities.socialSlo.redisMemory
   grep -n redisMemoryHighRatio src/lib/slo/social-slo.ts     # in the repo, not on the VM
   ```

   `used_memory / maxmemory`, rounded to 3 places, must equal `usedRatio`
   (±0.005; memory moves between the two reads). `maxmemory` must be
   536870912 and the policy `noeviction`. Record the ratio and the headroom:
   `0.8 × maxmemory − used_memory` bytes.
2. **The alert path works.** [GCP] Create a THROWAWAY copy that is
   guaranteed to fail, following the #854 precedent (a throwaway check proved
   delivery end to end on 2026-09-17, then was deleted). Do this at 0:15 so
   it fires during the session:
   - in Cloud Monitoring, create an uptime check
     `gameday-redis-memory-<date>` on `https://app.agrent.bg/api/readyz`, GET,
     60 s, accepting 2xx and 5xx, JSON-path matcher
     `$.capabilities.socialSlo.redisMemory.state`, regex `^gameday-never$`
     (no real state matches, so every probe fails);
   - copy the live policy and point the copy at the throwaway check:

     ```bash
     gcloud alpha monitoring policies describe 6172445923217049524 \
       --project hazel-design-419410 --format=json > gameday-policy.json
     # edit: displayName → "GAME DAY TEST <date> — ignore", the check_id in
     # the condition filter → the throwaway check's id, remove "name"
     gcloud alpha monitoring policies create --project hazel-design-419410 \
       --policy-from-file=gameday-policy.json
     ```

   - **control:** before reading "no email" as anything, confirm the check is
     actually failing — `check_passed` false from several regions in the
     uptime-check view. Without that, "no email" and "the test never fired"
     are the same observation.

   **Expected.** An alert email titled with the GAME DAY display name,
   ~6–8 minutes after creation (300 s sustained plus probe spacing).

   **Clean up:** delete the policy, then the check, and confirm both are gone.
   **Record** both resource ids, T_created, T_failing_confirmed, T_email.

---

## Scenario 3 — the database container restarted

**Hypothesis.**

- `/api/readyz` answers **503** with `failed: ["database"]` for the restart
  window, then `ready` again **with no restart of `agrent-pgbouncer`,
  `agrent-app` or `agrent-worker`** — pgbouncer re-establishes its server
  connections by itself.
- The uptime alert does NOT page. The policy is
  `COUNT_FALSE > 1 over a 300s window, for 60s` on a 60 s probe from six
  regions (`infra/alerts/external-uptime.yml`). A restart of well under a
  minute should leave at most one probe per region failing. **This is the
  measurement, not an assumption:** if it pages, that contradicts the
  "a restart cannot trip this alert" claim in CLAUDE.md, and the claim gets
  corrected.
- WAL archiving resumes: `pg_stat_archiver.failed_count` is unchanged.

**Blast radius.** Every agrent request that touches the database fails for
the window (a few seconds to ~30 s); in-flight jobs fail and retry. playerz
runs its own Postgres (`playerz-db`) and its own pgbouncer; `agrent-db` is a
separate container on agrent's `internal` network. **Do not** run anything
with the word `postgres` or `pgbouncer` in a pattern.

### Steps — [DESTRUCTIVE] [OWNER GO]

Take the archiver baseline first (pre-flight step 3's query), then:

```bash
date -u +%T                                   # T_db_restart
sudo docker restart -t 60 agrent-db           # 60 s lets postgres finish a clean shutdown checkpoint
```

Watch the external watcher for the 503s, and:

```bash
sudo docker inspect -f 'health={{.State.Health.Status}}' agrent-db agrent-pgbouncer
sudo docker inspect -f '{{.Name}} restarts={{.RestartCount}} started={{.State.StartedAt}}' \
  agrent-pgbouncer agrent-app agrent-worker   # must be UNCHANGED
```

Then keep watching for **10 minutes** after `ready` returns, for an alert
email (expected: none), and re-run the archiver query (expected:
`archived_count` rising, `failed_count` unchanged).

**Abort / rollback.** If readyz is not back within **3 minutes**:

1. `sudo docker logs --tail 100 agrent-db` — a crash loop or recovery
   message says which;
2. if `agrent-db` is up and healthy but readyz still fails, restart the
   POOLER only: `sudo docker restart agrent-pgbouncer`;
3. if `agrent-db` will not start, this is a real incident: follow
   [`production-vm.md`](production-vm.md) and
   [`../incident-response.md`](../incident-response.md). The exercise is
   over.

**Record.** T_db_restart, first 503, last 503, T_ready (from the watcher
log), the outage length, whether any other agrent container restarted,
whether an email arrived (and if so its time — that is the most important
line in the results), the archiver counts before/after, and any Sentry
events from the worker during the window (P11.2 reports final failures).

---

## Scenario 4 — point-in-time restore to a SIDE volume

**Hypothesis.** Following
[`../backup-restore.md`](../backup-restore.md) "Recovering to a point in
time", a restore on the VM itself, into a NEW volume, recovers a transaction
written minutes earlier, and we learn the real **RTO** of the database half
of a recovery on this hardware. The drill (run 50862604352) proved the RPO
in a GitHub runner; this measures the TIME on the machine a real recovery
would use.

**Never over the live volume.** The live volume is `agrent-pgdata`. The side
volume gets a deliberately different name, so no tab completion or typo can
land on the live one:

```bash
SIDE=gameday-pitr-$(date -u +%Y%m%d)          # NOT agrent-pgdata, NOT agrent-pgdata-pitr
```

The side container runs on Docker's default bridge (it needs GCS for
`archive-get`) and NOT on agrent's `internal` network, publishes no port,
and is not part of the compose project. Nothing in the stack can reach it,
and it cannot reach the live database.

**Blast radius.** CPU and disk on the shared host while it restores. The
container is capped at **0.5 CPU / 1 GiB** and 20 MB/s of disk each way, and
the run is abandoned past 80% disk or a load above 3. **The disk limit matters
most:** without it, on 2026-12-23, replaying the WAL took the host's load to 15
and the site did not answer for about 30 s. The limits below have not been
tried since, so watch the first minutes. It reads the WAL bucket and writes NOTHING to it: archiving is off
three ways (the restore's `--archive-mode=off`, `-c archive_mode=off` on the
postmaster, and no `archive_command`), which is the drill's own arrangement.
The live database, the app and playerz are untouched.

### The target

Use the Scenario 5 notice as the marker: its `createdAt` is a production
write at a known moment. **Wait until it is at least 10 minutes old**, so
`archive_timeout = 300` has closed and pushed its segment. Then, [READ] on
the VM:

```bash
sudo docker exec agrent-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc \
  "select id, \"createdAt\" from \"ContentReport\" where id = '"'"'<notice id>'"'"'"'
```

Pick `TARGET` = that `createdAt` plus one minute, in UTC, e.g.
`2026-12-22 17:21:00+00`.

### Steps — [DESTRUCTIVE: creates a volume and a container on the host] [OWNER GO]

```bash
df -h /                                       # must be ≤ 70% to start
date -u +%T                                   # T_restore_start
sudo docker volume create "$SIDE"
sudo docker run --rm -u postgres --cpus 0.5 --memory 1g \
  --device-read-bps /dev/sda:20mb --device-write-bps /dev/sda:20mb \
  -v /opt/agrent/deploy/postgres/pgbackrest.conf:/etc/pgbackrest/pgbackrest.conf:ro \
  -v /etc/agrent-wal/gcs-key.json:/etc/pgbackrest/gcs-key.json:ro \
  -v "$SIDE":/var/lib/postgresql/data \
  --entrypoint pgbackrest agrent-db:local --stanza=agrent \
  --type=time "--target=$TARGET" --target-action=promote \
  --archive-mode=off restore
date -u +%T                                   # T_restore_done (files laid down)

sudo docker run -d --name "$SIDE" --cpus 0.5 --memory 1g \
  --device-read-bps /dev/sda:20mb --device-write-bps /dev/sda:20mb \
  -v /opt/agrent/deploy/postgres/pgbackrest.conf:/etc/pgbackrest/pgbackrest.conf:ro \
  -v /etc/agrent-wal/gcs-key.json:/etc/pgbackrest/gcs-key.json:ro \
  -v "$SIDE":/var/lib/postgresql/data \
  agrent-db:local postgres -c archive_mode=off
```

Poll recovery (the superuser and database names are read from the LIVE
container's environment by name, never printed):

```bash
PGU=$(sudo docker exec agrent-db printenv POSTGRES_USER)
PGD=$(sudo docker exec agrent-db printenv POSTGRES_DB)
until [ "$(sudo docker exec -u postgres "$SIDE" psql -U "$PGU" -d "$PGD" -Atc 'select pg_is_in_recovery()' 2>/dev/null)" = f ]; do
  sleep 5; df -h / | tail -1; cut -d' ' -f1 /proc/loadavg
  if awk '{exit !($1 > 3)}' /proc/loadavg; then sudo docker rm -f "$SIDE"; echo "ABORTED: load"; break; fi
done; date -u +%T                             # T_promoted, unless ABORTED
```

Then check the data:

```bash
sudo docker exec -u postgres "$SIDE" psql -U "$PGU" -d "$PGD" -Atc \
  "select count(*) from \"ContentReport\" where id = '<notice id>'"   # expect 1
sudo docker exec -u postgres "$SIDE" psql -U "$PGU" -d "$PGD" -Atc \
  "select max(\"occurredAt\") from \"PlatformAuditLog\""             # ≤ TARGET
sudo docker logs "$SIDE" 2>&1 | grep -E 'restored log file|recovery stopping|selected new timeline' | tail -5
```

**Expected.** The notice row is present (1). Nothing newer than `TARGET`
exists. The log shows WAL segments fetched from the archive and
`recovery stopping before commit … time <TARGET>` or similar.

**A NEGATIVE CONTROL, if time allows:** repeat with `TARGET` one minute
BEFORE the notice's `createdAt` into a second side volume; the count must be
0. A restore that always finds the row proves less than one that can also
not find it.

### Clean up (always, even after an abort)

```bash
sudo docker rm -f "$SIDE"
sudo docker volume rm "$SIDE"
sudo docker volume ls --format '{{.Name}}' | grep -E 'gameday|pitr'   # expect nothing
sudo docker volume inspect agrent-pgdata >/dev/null && echo "live volume intact"
df -h /
```

Re-check the live archiver afterwards (pre-flight step 3): the side
container must not have changed `archived_count`'s trend or the bucket.

**Abort.** Disk above 80%, the restore running longer than 30 minutes, or
the host's load visibly hurting playerz (`uptime` load above 3 on 2 vCPU, or
the playerz diff changing): `sudo docker rm -f "$SIDE"` and the clean-up.

**Record.** Cluster size, disk % before / peak / after, T_restore_start,
T_restore_done, T_promoted, the **RTO = T_promoted − T_restore_start**, the
recovered row count, the newest timestamp recovered (the effective RPO
against `TARGET`), and the number of WAL segments fetched. Add the
estimate for the rest of a real recovery — stop `app`/`worker`, point the
`db` service at the restored volume, start db alone, check, start app — and
say it is an estimate.

---

## Scenario 5 — the moderation-queue alert, end to end

### Why it cannot be done in two hours

The live check (`infra/alerts/social-slo.yml`) fails only when the OLDEST
unhandled notice is older than `SOCIAL_SLO.noticeMaxAgeMinutes` (24 h). It
probes every 300 s and its policy needs 600 s sustained from more than one
region. So a notice filed now produces that email at about **24 h + 10–20
min**. The session therefore splits it:

- **5a, in session:** everything up to the 24 h mark that has its own signal —
  the notice is accepted, the triage email reaches the DSA contact,
  `readyz` counts its age, and an alert of the same SHAPE delivers;
- **5b, overnight:** the real alert, paired with Scenario 6. Optional, and
  the owner decides at wrap-up.

### 5a. File the test notice — [DESTRUCTIVE: writes production data] [OWNER GO]

From outside the VM, through the public form's API, exactly as a stranger
would:

```bash
curl -sS -X POST https://app.agrent.bg/api/public/notices \
  -H 'content-type: application/json' \
  --data '{"subjectKind":"LISTING","subjectId":"gameday-p11-7-<date>","reasonCode":"OTHER",
           "detail":"GAME DAY TEST (P11.7, #1202). Filed by the operator to exercise the moderation-queue alert. Not a real notice. Do not triage; it will be rejected as a test."}'
date -u +%T                                   # T_notice
```

**Expected.** `{"id":"…","status":"RECEIVED"}` and nothing else — the
response must not say the listing does not exist (`SUBJECT_NOT_FOUND` is
recorded for the moderator only). Record the id: Scenario 4 and the
clean-up need it.

Then, without touching the notice:

| when | signal |
|---|---|
| ≤ 10 min | `notice-triage-alert` mails the DSA contact: ONE message with a count, and **no notice text** (it never carries `detail`) |
| next readyz | `socialSlo.moderationQueue`: `state: "ok"`, `oldestAgeMinutes` counting up from 0 |
| any time | `api GET /api/admin/moderation/notices` shows it, with `anonymous: true` and no reporter id |

**Faithful alternative for the alert itself** [GCP]: a throwaway check of
the same shape as Scenario 2b's, on JSON path
`$.capabilities.socialSlo.moderationQueue.state` with regex `^gameday-never$`,
and a copy of policy `6767129805750133164` (600 s sustained). It proves the
path, the 300 s probe, the condition and delivery; it does not prove the
24 h threshold, which `tests/guards/social-slo-single-source.test.ts` and
the unit tests of `evaluateSocialSlo` hold. Expected email ~11–16 minutes
after creation. Same control (confirm it is failing) and the same clean-up.
**Skip this throwaway if the overnight leg will run** — the real alert is
strictly better evidence.

**Record.** The notice id (it is a random id and discloses nothing),
T_notice, T_triage_email, T_throwaway_email if run, and the
`oldestAgeMinutes` reading at wrap-up.

### Wrap-up decision on the notice — [OWNER GO]

Either keep it for the overnight leg, or reject it now:

```bash
api POST /api/admin/moderation/notices '{"reportId":"<notice id>","actionKind":"NONE",
  "rationale":"Game-day test notice (P11.7, #1202), filed by the operator to exercise the moderation-queue alert. Not a real notice; rejected as a test."}'
```

`NONE` records a decision (→ `REJECTED`), which is the honest outcome: we
looked and nothing was wrong. The notice is anonymous, so no Art 17
statement has a recipient. **It must not be left RECEIVED and forgotten** —
four probe notices from #1745 sat for two months that way and had to be
cleared before the queue alert could even be created.

---

## Overnight leg — Scenario 5b + 6: the real alert, and the guard's backlog mail

**Optional; the owner decides at wrap-up.** Run it only if ALL hold:

- the national launch is NOT planned in the next 26 hours (the rehearsal
  occupies the launch state, so `POST {"mode":"launch"}` would answer `409
  LAUNCH_ALREADY_OPEN` — a safe interlock, but a surprise on launch day);
- somebody can act at **T_notice + 24 h 30 min** (the next day, same hour);
- no real notice is waiting in the queue.

### What Scenario 6 tests since P11.9

Until #3730 an aged notice under an open launch rolled the launch back, and
this leg was planned to see that happen. **It no longer does (OD41).** The notice form
is public and anonymous, so the queue on its own now only mails staff
(`moderation_backlog`) and the launch stays open. This leg therefore proves:

- the guard, running on its own schedule in production, sees the breach, counts
  two consecutive readings and mails staff **once**;
- the launch is **not** closed by it, which is the P11.9 fix observed live.

A rehearsal launch switches only `launch.rehearsal`, a flag that gates nothing,
so no user can see any of this.

**The automatic rollback itself is not exercised, and nothing on this game day
exercises it.** It now needs delivery p95 or the social 5xx rate to breach, and
neither can be made to breach for real without degrading real users. What holds
it instead: `tests/unit/launch/launch-rollback-guard.test.ts` runs the guard's
decision, `tests/integration/launch-transition-lock.test.ts` runs the rollback
against Postgres, and the P11.8 manual rehearsal ran the same `rollbackLaunch`
and the staff mail in production.

One candidate exists for a later exercise: under a REHEARSAL launch only, write
synthetic slow samples into the delivery window in Redis. It is **not** a step
here. It has never been tried, it puts false figures into the readyz delivery
reading for five minutes, and with a real launch open it would close
registration. It needs its own rehearsed procedure and an owner go first.

### Steps

At wrap-up — [DESTRUCTIVE: changes the launch state] [OWNER GO]:

```bash
api GET /api/admin/launch                       # closed; guard.mode recorded
api GET /api/admin/feature-flags                # launch.rollback-dry-run: enabled false or absent (enforce) — so "not rolled back" is the rule, not the dry run
api POST /api/admin/launch '{"mode":"rehearsal"}'
```

Check the response: `launch.mode: "rehearsal"` and a snapshot of exactly
**one** row, `launch.rehearsal`. If it holds anything else, roll back by hand
at once (`api POST /api/admin/launch/rollback '{"reason":"game day: unexpected snapshot"}'`)
and skip the leg.

Expected the next day, with no human action:

| around | signal |
|---|---|
| T_notice + 24 h + 1 min | `moderationQueue.state: "breached"` in readyz; guard reading 1 → `launch-guard.breach_pending` (`sudo docker logs agrent-worker \| grep launch-guard`) |
| + 2 min | reading 2 → `launch-guard.moderation_backlog` in the same log, reason `moderationQueue`; platform owners and admins mailed "a notice has been waiting for more than 24 hours", with the count and a link to «Сигнали» |
| after that | **no second mail** while the breach lasts, and **no** `LAUNCH_ROLLED_BACK` in the `launch` chain |
| + 5–20 min | the live alert **`agrent DSA notice waiting over 24h (OD10, #1202)`** emails the alert inbox |

Then — [OWNER GO]:

1. `api GET /api/admin/launch` → still `open`, mode `rehearsal`. If it reads
   `closed`, the guard rolled back: read the reason in the chain. `delivery` or
   `apiErrors` in it is a genuine platform breach to investigate; the queue
   alone is a regression of #3730, and the launch must wait.
2. **Close the rehearsal by hand. Nothing closes it for you any more**, and
   while it is open the real launch answers `409 LAUNCH_ALREADY_OPEN`:
   `api POST /api/admin/launch/rollback '{"reason":"game day overnight leg finished"}'`
   → `result.rolledBack: true`. Then `api GET /api/admin/launch` → `closed`, and
   `api GET /api/admin/feature-flags` → `launch.rehearsal` `enabled: false`;
   `auth.open-registration` untouched.
3. The chain query from [`launch-rollback.md`](launch-rollback.md) step 7
   shows the pair: `LAUNCH_OPENED` (rehearsal) and your own
   `LAUNCH_ROLLED_BACK`, with nothing from the guard between them.
4. Reject the notice (the call above). The queue state returns to `empty`
   and the GCP incident auto-closes.

**Abort.** At any time — a real notice arrives, the launch
date moves, nobody can be there tomorrow — reject the test notice and close
the rehearsal by hand:
`api POST /api/admin/launch/rollback '{"reason":"game day overnight leg aborted"}'`.

**Record.** T_breached (first readyz `breached`), T_pending, T_backlog_email
(guard latency from the crossing), the number of backlog mails (expect one per
recipient), T_alert_email (end-to-end alert latency from the crossing),
T_closed_by_hand, T_rejected, T_alert_closed.

---

## Scenario 7 — a bad deploy: pin back, and the inverse-script decision

**[TABLETOP]**, with one read-only step executed. Pinning production for
real means two structural PRs and two `deploy/apply.sh` runs; the
mechanism is documented in [`production-vm.md`](production-vm.md) §2 and is
not worth a deliberate outage to watch.

### Executed — [READ]

1. Which commit is live, and is its immutable tag pullable?

   ```bash
   V=$(curl -s https://app.agrent.bg/api/readyz | jq -r .version); echo "${V:0:7}"
   sudo docker buildx imagetools inspect "ghcr.io/rodnapamet/agri-saas:sha-${V:0:7}" --format '{{println .Manifest.Digest}}'
   sudo docker inspect -f '{{index .RepoDigests 0}}' "$(sudo docker inspect -f '{{.Image}}' agrent-app)"
   ```

   Expected: the `sha-` tag exists, and its digest matches what `agrent-app`
   runs. Time the `imagetools inspect`. A pin is only as good as this tag:
   Watchtower's `--cleanup` means the previous image is never on the box,
   so a rollback is always a registry pull (~3 GB of disk while it lands).
2. Which migrations did the running image apply, and which have inverses?

   ```bash
   sudo docker exec -i agrent-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc \
     "SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY finished_at DESC LIMIT 10;"'
   ls deploy/rollback/                           # in the repo
   ```

### Talked through — [TABLETOP]

Use the real list from step 2. Walk the owner through
[`production-vm.md`](production-vm.md) §2's table with "the last deploy
broke the field journal" as the prompt:

1. **Did it ship a migration?** If no, or additive only → **2a, pin back**:
   pin app + worker to the last good `sha-` in `deploy/docker-compose.vm.yml`,
   `deploy/apply.sh`, `pull`, `up -d --no-build app worker`, verify
   `readyz.version`, open an issue to un-pin. Estimate the time aloud.
2. **Is its name in `deploy/rollback/`?** Then it renamed or dropped
   something the previous image still uses, and a pin alone puts old code in
   front of a schema it cannot query → **2b**: stop app + worker, run the
   `.down.sql` inside `agrent-db` with `-v ON_ERROR_STOP=1`, THEN pin back.
   Starting the new image instead re-applies the migration.
   Point at a live example: on 2026-12-21 the newest migrations
   (`20261221200000_land_property`, `20261221220000_rent_by_owner`) each
   carry an inverse, so a bad deploy of either would be 2b.
3. **Destructive and no inverse, or data already damaged?** → **2c**, a
   point-in-time restore just before the deploy. Scenario 4's measured RTO is
   the number to quote, and the cost is every farm write since the target.
   Note: `production-vm.md` §2c still describes the retired disk-snapshot
   backup — read `../backup-restore.md` "Recovering to a point in time"
   instead (a follow-up below).
4. **Who decides, and how long has it been broken?** Nothing pages on a bad
   deploy that keeps `readyz` green; check `gh run list --workflow "Publish
   image to GHCR" --limit 10` before assuming the newest build is guilty.

**Record.** Whether the `sha-` tag resolved and its digest matched, the
migration list, the branch of the decision tree each recent migration would
take, the owner's estimate of how long 2a and 2b would take them, and every
point where the runbook was unclear.

---

## Results table

Copy into the results note and fill in. Times in UTC.

| # | scenario | hypothesis held? | key times | measured | signal seen (email / readyz / guard) | surprises | follow-up issue |
|---|---|---|---|---|---|---|---|
| 0 | pre-flight | | | disk %, cluster size, playerz count | | | |
| 1a | worker crashed | | T_kill → T_healthy | auto-restart: y/n | | | |
| 1b | worker wedged | | T_wedge → T_stale → T_unhealthy → T_beating | detection gap, emails: 0? | | | |
| 2a | cache Redis down | | T_down → T_up | error lines before/during, warn count | | | |
| 2b | durable Redis memory | | T_created → T_email | usedRatio, headroom bytes | | | |
| 3 | database restart | | first 503 → T_ready | outage s, paged: y/n | | | |
| 4 | PITR to side volume | | T_start → T_promoted | **RTO**, effective RPO, peak disk % | | | |
| 5a | notice → triage mail | | T_notice → T_triage_email | | | | |
| 5b/6 | overnight real alert + guard backlog mail | | T_breached → T_backlog_email → T_alert_email → T_closed_by_hand | mail latency, alert latency, rolled back: n | | | |
| 7 | bad deploy | | | tag resolved, digest match | | | |
| — | playerz untouched | | | `diff` empty after every scenario: y/n | | | |
| — | clean-up | | | side volume gone, throwaway checks gone, notice rejected, launch closed | | | |

---

## Post-exercise

### Immediately, before anybody leaves

- [ ] `diff ~/gameday-others.state.before ~/gameday-others.state.after` — empty.
- [ ] `sudo docker volume ls | grep -E 'gameday|pitr'` — empty.
- [ ] No throwaway uptime check or `GAME DAY` alert policy left in the project.
- [ ] All agrent containers `healthy`; readyz `ready`, `worker: "beating"`.
- [ ] The test notice is REJECTED, or the overnight leg is running with a
      named person and a time to finish it.
- [ ] The launch is `closed`, or open in REHEARSAL only for the overnight leg,
      with a named person who will close it by hand.
- [ ] `pg_stat_archiver.failed_count` unchanged since pre-flight.
- [ ] `rm ~/gameday-others.*` on the VM.

### Within a week

1. **Write the results note** (`docs/implementation-notes/<date>-game-day-results.md`)
   with the filled table and the measured RTO, and link it from #1202 with
   `Refs #1202`.
2. **Correct every document a measurement contradicted, in the same PR as the
   results** — CLAUDE.md's "a restart cannot trip this alert" if Scenario 3
   paged, the RTO/RPO in `docs/slos.md` if Scenario 4 disagrees.
3. **`production-vm.md` §2c is stale**: it still describes the daily disk
   snapshot retired on 2026-10-12 and says "There is no transaction-log
   archive". Point it at `docs/backup-restore.md` "Recovering to a point in
   time" (known before the exercise; fix regardless of results).
4. **The wedged-worker gap (#2825) — DECIDED 2026-12-21.** The owner chose
   the uptime check this item proposed: `capabilities.worker.state`, with the
   same JSON-path pattern as `social-slo.yml`, passing `beating` and
   `unknown`, emailing after 15 minutes failing from more than one region
   (`infra/alerts/worker-heartbeat.yml`). Docker still does not restart an
   unhealthy worker. Whether to add an autoheal is a separate decision; record
   it if Scenario 1b argues for one.
5. **File an issue for every surprise**, each with the scenario number, the
   measurement and the runbook line that was wrong or missing.
6. **Schedule the next game day** after any change to the compose structure,
   the backup mechanism or the alerting, and at least once a quarter.
