# Service Level Objectives (SLOs)

> inflect-compliance — Production Operational Standards
>
> Epic 19: Observability & Operational Readiness

---

## Overview

This document defines measurable Service Level Objectives (SLOs) for the inflect-compliance platform. Each SLO specifies:

- **Exact objective** — the target value
- **Measurement formula** — how the SLO is computed
- **Scope** — what traffic/operations count
- **Exclusions** — what is intentionally excluded
- **Time window** — rolling evaluation period
- **Telemetry source** — which metric(s) power the measurement
- **Alert threshold** — when human attention is needed

These SLOs are designed to be immediately measurable using the OTel metrics
emitted by `src/lib/observability/metrics.ts` through `withApiErrorHandling`.

---

## Telemetry Inventory

The following OTel metrics are emitted at every API request completion:

| Metric Name | Type | Labels | Source |
|---|---|---|---|
| `api_request_count` | Counter | `http_method`, `http_route`, `http_status_code` | `metrics.ts` → `withApiErrorHandling` |
| `api_request_duration` | Histogram (ms) | `http_method`, `http_route`, `http_status_code` | `metrics.ts` → `withApiErrorHandling` |
| `api_request_errors` | Counter | `http_method`, `http_route`, `error_code` | `metrics.ts` → `withApiErrorHandling` |

> **Note**: OTel metric names use dots (`api.request.count`) but Prometheus
> convention converts these to underscores (`api_request_count`). All PromQL
> in this document uses the Prometheus-convention names.

### Health probes (separate from API SLO traffic):

| Endpoint | Purpose | Metric Coverage |
|---|---|---|
| `GET /api/livez` | Process liveness | HTTP status only (no OTel metrics) |
| `GET /api/readyz` | Dependency readiness | HTTP status + structured JSON checks |
| `GET /api/health` | Deprecated alias | Same as readyz |

---

## SLO 1: API Availability

### Objective

**≥ 99.9% of API requests return a non-5xx response** (rolling 30-day window).

### Measurement Formula

```
availability = 1 - (
  sum(api_request_count{http_status_code=~"5.."}) /
  sum(api_request_count)
)
```

### Scope

All HTTP requests that pass through `withApiErrorHandling` — this covers:

- All tenant-scoped API routes (`/api/t/[tenantSlug]/*`)
- All legacy API routes (`/api/controls`, `/api/risks`, etc.)
- Admin API routes (`/api/admin/*`)
- Auth API routes (`/api/auth/*`)
- SSO callback routes
- Webhook receivers (`/api/stripe/webhook`)

### Exclusions

| Excluded | Reason |
|---|---|
| `/api/livez` | Infrastructure probe — not user-facing |
| `/api/readyz` | Infrastructure probe — not user-facing |
| `/api/health` | Deprecated infrastructure probe |
| `/api/staging/seed` | Dev/staging-only endpoint |
| Client-side errors (4xx) | Expected application behavior |

### Time Window

**30-day rolling window**, evaluated continuously.

### Telemetry Source

- **Primary**: `api_request_count` counter with `http_status_code` label
- **Exporter**: OTel Collector → Prometheus remote-write
- **Dashboard**: "API Availability" panel in Grafana

### Alert Thresholds

| Severity | Condition | Window | Action |
|---|---|---|---|
| **Warning** | Availability < 99.9% (error rate > 0.1%) | 15 min | Investigate — check error logs |
| **Critical** | Availability < 99.5% (error rate > 0.5%) | 5 min | Page on-call — active incident |

### Error Budget

At 99.9% over 30 days:
- **Allowed downtime**: ~43 minutes/month
- **Allowed error count**: 1 in 1,000 requests

---

## SLO 2: API Latency — Reads (P95)

### Objective

**95th percentile of GET requests < 500ms** (rolling 30-day window).

### Why split read vs write

Reads and writes have fundamentally different cost profiles:
- Reads hit caches, denormalised columns, and read replicas. P95 < 500ms is achievable for the vast majority of read endpoints.
- Writes go through transaction commits, fan out to denormalised columns, sometimes trigger audit log writes + outbound webhook batches. A 500ms write target would be perpetually breached without delivering proportional user-experienced improvement.

OI-3 spec defines the two targets separately for exactly this reason. The previous single P95 SLO is split into SLOs 2a (reads) and 2b (writes); both are evaluated against `api_request_duration` filtered by HTTP method.

### Measurement Formula

```promql
p95_read_latency = histogram_quantile(
  0.95,
  sum by (le) (rate(api_request_duration_bucket{http_method=~"GET|HEAD"}[5m]))
)
```

### Scope

GET + HEAD requests through `withApiErrorHandling`. Per-route exclusions identical to the write SLO below.

### Exclusions

| Excluded | Reason |
|---|---|
| `/api/livez`, `/api/readyz`, `/api/health` | Infrastructure probes — trivially fast (would dominate the histogram and skew P95 down) |
| Report generation endpoints (`/api/t/*/reports/export`) | Expected to be slow (PDF generation on demand) |
| File upload endpoints (`/api/t/*/files`) | POST-only, but if a HEAD lands here it's bound by upload size |

### Telemetry Source

- **Primary**: `api_request_duration` histogram, filtered by `http_method=~"GET|HEAD"`
- **Dashboard**: `inflect-app-overview` (panel 5: "Latency percentiles")
- **Alert**: `ApiP95LatencyWarning` (>500ms 10m), `ApiP95LatencyCritical` (>2000ms 5m). Both currently match on full traffic; future PR splits the alert by method to avoid write-induced false positives on the read SLO.

---

## SLO 2b: API Latency — Writes (P95)

### Objective

**95th percentile of state-mutating requests < 1000ms** (rolling 30-day window).

### Measurement Formula

```promql
p95_write_latency = histogram_quantile(
  0.95,
  sum by (le) (rate(api_request_duration_bucket{http_method=~"POST|PUT|PATCH|DELETE"}[5m]))
)
```

### Scope

All POST/PUT/PATCH/DELETE through `withApiErrorHandling`.

### Exclusions

Same as SLO 2 (reads), plus:

| Excluded | Reason |
|---|---|
| `/api/auth/*` | NextAuth flows — bound by external IdP redirect, not server latency |
| `/api/stripe/webhook`, `/api/storage/av-webhook` | Inbound webhook receivers — bound by sender retry, not server latency |

### Telemetry Source

- **Primary**: `api_request_duration` histogram, filtered by `http_method=~"POST|PUT|PATCH|DELETE"`
- **Dashboard**: `inflect-app-overview` (panel 5: "Latency percentiles") — split by method via the panel's `legendFormat`
- **Alert**: same thresholds as SLO 2 today; per-method split is a follow-up

---

## SLO 3: API Error Rate

### Objective

**< 1% of API requests result in a 5xx error** (rolling 30-day window).

### Measurement Formula

```
error_rate = (
  sum(rate(api_request_count{http_status_code=~"5.."}[5m])) /
  sum(rate(api_request_count[5m]))
) * 100
```

### Scope

Same as SLO 1.

### Exclusions

Same as SLO 1.

### Time Window

**30-day rolling window**, evaluated over 5-minute rate windows.

### Telemetry Source

- **Primary**: `api_request_count` counter, partitioned by `http_status_code`
- **Secondary**: `api_request_errors` counter for error-code breakdown
- **Dashboard**: "Error Rate" panel in Grafana

### Alert Thresholds

| Severity | Condition | Window | Action |
|---|---|---|---|
| **Warning** | Error rate > 1% | 10 min sustained | Investigate error logs |
| **Critical** | Error rate > 5% | 5 min sustained | Page on-call — significant breakage |

---

## SLO 4: Health Check Availability

### Objective

**Readiness probe (`/api/readyz`) returns 200 at least 99.95% of the time** (rolling 7-day window).

### Measurement Formula

```
readyz_availability = (
  sum(probe_success{instance="inflect-compliance", job="readyz"}) /
  count(probe_success{instance="inflect-compliance", job="readyz"})
)
```

If using synthetic monitoring (e.g., Grafana Synthetic Monitoring, Blackbox Exporter):

```
readyz_availability = avg_over_time(probe_success{job="readyz"}[7d])
```

### Scope

- `GET /api/readyz` — checks PostgreSQL and Redis (when configured)
- `GET /api/livez` — checks process responsiveness

### Exclusions

None — if the probe fails, the service is unhealthy.

### Time Window

**7-day rolling window** — tighter window because probe failures indicate infrastructure problems, not traffic-dependent issues.

### Telemetry Source

- **Primary**: External synthetic monitoring (Blackbox Exporter or platform probe)
- **Secondary**: Container orchestrator health check results (K8s, Docker, Fly.io)
- **Dashboard**: "Health Check Status" panel in Grafana

### Alert Thresholds

| Severity | Condition | Window | Action |
|---|---|---|---|
| **Warning** | 2 consecutive readyz failures | 30s interval | Check DB/Redis connectivity |
| **Critical** | 3+ consecutive readyz failures | 45s | Page on-call — service degraded |
| **Critical** | Any livez failure | Immediate | Container should be restarted |

---

## SLO 5: Repository latency (Epic OI-3)

### Objective

**Repository-method P95 < 100ms** for all OI-3-instrumented methods (rolling 7-day window).

### Why

Repository methods are the dominant cost in API latency. A repo P95 over 100ms typically explains a corresponding API P95 spike. Tracking the repo SLO independently lets us catch DB-side regressions (slow query, missing index, lock contention) before they break the API SLO.

### Measurement Formula

```promql
repo_p95 = histogram_quantile(
  0.95,
  sum by (le, repo_method) (rate(repo_method_duration_bucket[5m]))
)
```

### Scope

All methods wrapped with `traceRepository(...)` from `src/lib/observability/repository-tracing.ts`. Today: 12 methods across `RiskRepository`, `ControlRepository`, `EvidenceRepository`. Future PRs extend coverage.

### Telemetry Source

- **Metric**: `repo_method_duration` histogram (Epic OI-3 part 2)
- **Dashboard**: `inflect-database` (panel 5: "Repo duration percentiles", panel 7: "Top slow repo methods (P95)")
- **Alert**: indirect — `DatabaseConnectionPoolExhausted` fires on Prisma error rate, which correlates with sustained slow queries

---

## SLO 6: RPO — Recovery Point Objective (Epic OI-3)

### Objective

**Maximum 5 minutes of data loss** in a worst-case recovery scenario, while the
WAL archive is healthy. pgBackRest pushes every WAL segment to
`gs://agrent-wal-hazel` with `archive_timeout = 300`, so a committed
transaction is in the archive within about five minutes. A point-in-time
restore replays the newest base backup plus every archived segment.

**Achieved, not only designed, since 2026-12-21 (P11.3, #1202).** Both
conditions this page set for the change were met that day:

1. Archiving is live on the VM. `pg_stat_archiver.failed_count` has stayed
   flat since the CA fix (#3695), and `last_archived_time` is under 10 minutes
   old.
2. The PITR leg of the restore drill (`infra/scripts/restore-test-pitr.sh`)
   passed against the live bucket. Run 50862604352 started at 17:52:02 UTC. It
   restored base backup `20261221-135116F_20261221-135856D` and replayed WAL
   through segment `00000001000000000000009D`. The newest transaction it
   recovered was committed at 17:50:37 UTC, 85 seconds before the run began.

**The fallback is still 24 hours.** If the archive is broken, only the nightly
`pg_dump` to `gs://agrent-db-backups-hazel` (01:15 UTC, 30-day lifecycle)
remains, and its recovery point is up to 24 hours. Two things make the archive
broken:
- `archive-push-queue-max=4GiB` drops WAL rather than fill a disk it shares
  with playerz;
- the key is gone.

A dropped segment ends point-in-time recovery at the gap, so a run of archive
failures moves the effective RPO back toward the dump's. That is why the
monthly drill fails unless recovery reaches the archive's newest segment.

This objective was **restated from 1 hour to 24 hours on 2026-09-10 (#842)**,
by decision of the product owner, and **tightened to 5 minutes on 2026-12-21**
once the mechanism existed and had been drilled. Each change recorded what the
deployment delivered on its date. Neither set a number for something to catch
up to.

### Why 5 minutes, and what the 24 hours before it cost

5 minutes is `archive_timeout`. Postgres closes a WAL segment at least that
often even when it is not full, and pgBackRest pushes a closed segment straight
away. A tighter number would need synchronous replication to a second
database, which this single-VM deployment does not have.

From 2026-08-01 to 2026-12-21 the deployment delivered 24 hours: first a daily
disk snapshot, then a nightly `pg_dump` alone. In that period a failure at 01:59
UTC lost nearly a full day of farm records and audit logs. OD16 accepted that
for the beta; OD30 made archiving a launch prerequisite.

### The 1-hour target, and why it is retired rather than met

The history is kept visible on purpose. A target that quietly changes number is
indistinguishable from a target that was quietly missed.

| Date | Stated target | Achieved | What was actually true |
|---|---|---|---|
| 2026-04-27 | 1 hour | *never measured* | Written against an intended AWS RDS deployment with continuous transaction-log shipping, and justified as *"the AWS RDS automated-snapshot frequency floor + transaction-log shipping cadence; achievable within the existing OI-1 module without architectural changes."* **There was no RDS and no OI-1 module** — the Terraform layer was deleted in #808 and never ran. |
| 2026-08-01 | 1 hour | **unbounded — no backup existed** | Production was found to have no automated backup of any kind: no cron, no timer, no snapshot schedule, zero snapshots. The daily GCE snapshot schedule below was created that day, which took the achieved RPO from unbounded to 24 hours. The 1-hour target was left standing and marked NOT MET. |
| 2026-09-10 (#842) | **24 hours** | 24 hours | Target restated to what a daily snapshot delivers. **Nothing about the deployment changed on this date** — only the number on this page. The exposure below is exactly what it was on 2026-08-02. |
| 2026-12-21 (P11.3) | **5 minutes** | 5 minutes, drilled | WAL archiving to `gs://agrent-wal-hazel` went live, and the PITR drill passed against the live bucket. Its newest recovered transaction was 85 s older than the run's start (run 50862604352). This time the deployment changed **first** and the number followed. |

**Closing the gap from 24 h was an architectural change, not a settings
change,** and the 2026-09-10 text said so. The way to close it was continuous
WAL archiving to object storage: `archive_command`, a base-backup schedule, and
`recovery_target_time` on restore. P11.3 built exactly that, and the target
moved only after the drill had passed.

> **This page used to carry two RPO numbers on purpose — a 1-hour target and a
> 24-hour achieved figure — and it no longer does.** `docs/backup-restore.md`,
> `docs/runbooks/production-vm.md` and `CLAUDE.md` all state 5 minutes with the
> archive and 24 hours from the dump alone. A 1-hour RPO *target* surviving
> elsewhere in the live docs is stale and belongs to the 2026-04-27 row above; the dated files under
> `docs/implementation-notes/` are records of what was believed on their date
> and are deliberately not rewritten.

### How it's met (as deployed, 2026-08-01)

| Layer | Mechanism | Recoverable to |
|---|---|---|
| Postgres (GCE VM `agrent`) | Nightly `pg_dump` to `gs://agrent-db-backups-hazel` (~01:15 UTC, 30-day lifecycle) **+ WAL archive** to `gs://agrent-wal-hazel` via pgBackRest (P11.3). No disk snapshot exists (deleted 2026-10-12; owner ruling 2026-12-21: none) | Any moment in the 7-14 day point-in-time window: **about 5 minutes of loss** (drilled 2026-12-21). From the dump alone, **up to 24h** |
| Encrypted column data | Same dump / WAL (ciphertext is in the database). The KEY is not in either — #2357 | Same, given the key |
| Uploaded files | **Not backed up.** The `agrent-uploads` volume was covered only by the deleted disk snapshot | Not recoverable after a disk loss |
| `DATA_ENCRYPTION_KEY` | **Not in the snapshot** — it lives in `/opt/agrent/.env`, which IS on the same disk. A snapshot restore recovers both together; an operator restoring elsewhere must carry the key separately or the restored ciphertext is unreadable. |

The snapshot is **crash-consistent**, not application-consistent: it
captures the volume mid-transaction and Postgres replays WAL on start.
That is a supported recovery mode, and the restore drill exercises it
on purpose — it boots a real Postgres over the restored directory
rather than merely checking the snapshot exists.

### Measurement / Verification

- **Where it runs.** Both legs run in our project, as a Cloud Build in
  `europe-west1`, which `.github/workflows/restore-test.yml` submits and
  waits for (owner ruling 2026-12-22). The workflow passes only on a
  `SUCCESS` build AND a result object naming that build with both legs
  passed, so "the drill ran" is proved rather than inferred. See
  `docs/backup-restore.md`, "Where the drill runs".
- **`infra/scripts/restore-test-dump.sh`** runs **monthly** (and on
  demand) via `.github/workflows/restore-test.yml`. It restores the
  newest `*.dump` from `gs://agrent-db-backups-hazel` — requiring its
  `*.globals.sql` sibling, because `pg_dump` omits the roles its GRANTs
  need — into a Postgres built from `deploy/postgres/Dockerfile`, and
  asserts: migrations
  applied, `Tenant`/`User` readable, `tenant_isolation` RLS policies
  present, `app_user` role present, recent `AuditLog` rows.
- **`infra/scripts/restore-test-pitr.sh`**, in the same run, restores the
  newest pgBackRest base backup from `gs://agrent-wal-hazel`, replays every
  archived WAL segment, and fails unless recovery reached the archive's
  newest segment. It prints the newest replayed transaction time. That
  number against the run's start time is the measured RPO, and it was 85
  seconds on 2026-12-21.
- The snapshot-schedule assertion this list used to carry went with the
  snapshots (2026-10-12). Backup EXISTENCE is the daily `Backup exists`
  probe's job.
- A failed drill fails the workflow. **An unconfigured drill also
  fails it**, loudly, rather than skipping: a restore test that did
  not run is indistinguishable from one that passed.

### Risk

Single disk, single zone. Both buckets are `eu` multi-region, so a zone loss is
survivable, but there is no replica. Since 2026-12-21 the archive bounds loss
at about five minutes, and two things can silently widen that. First,
`archive-push-queue-max` drops WAL rather than fill the disk. Second, a lost or
revoked key stops every push. Either leaves the dump's 24 hours as the real
floor until it is noticed.

**Compounding risk: detection is instrumented, notification is not.** A
5-minute RPO still assumes somebody starts a restore. Since 2026-09-17 a GCP uptime check
probes `/api/readyz` every 60s from six regions and an alert policy fires on
sustained multi-region failure (#854) — so the DATABASE dying at 02:01 UTC is
now detected within about two minutes, because `readyz` reports its
dependencies. An email channel is attached and proved to deliver, so the alarm now rings
somewhere — but there is no rota, so whether anyone hears it at 03:00 is still
a matter of luck rather than of design. A snapshot schedule that silently detaches is still
caught DAILY since 2026-10-25, by the `Backup exists` workflow — which
exists because the opposite was true and cost 13 days: the snapshot
schedules were deleted on 2026-10-12, the monthly drill had last run on
the 3rd, and nothing said anything until it was found by hand (#2329).
A correct check on a monthly cadence cannot see something that vanishes
inside the month. The monthly drill now answers only "does restoring
work".

---

## SLO 7: RTO — Recovery Time Objective (Epic OI-3)

### Objective

**Service restored within 4 hours** of a critical incident.

### Why 4 hours

Aligns with customers' standard SLAs (most enterprise SaaS contracts allow 4-hour MTTR for critical incidents). It also matches the realistic floor for the multi-step recovery this deployment actually requires: notice + triage (15-30 min) + the chosen lever below + smoke testing.

> **Corrected 2026-09-10 (#842).** The original text sized this against
> "RDS restore is 30-60 min", and the scenario table below listed
> Kubernetes pod restarts, multi-AZ failover and Secrets Manager. None
> of that is deployed. The scenarios are rewritten for the single GCE VM
> that is; the 4-hour target is unchanged and remains reachable, but by
> different means and with a different worst case.

### Recovery scenarios mapped to RTO

Procedures for every row: `docs/runbooks/production-vm.md`.

| Scenario | Mechanism | Estimated RTO |
|---|---|---|
| App or worker container dead / restart-looping | `docker compose restart app worker` on the VM (`restart: always` usually does it unattended) | < 5 minutes |
| Bad deploy, no migration or an additive one | Pin `app` + `worker` to the previous `sha-<short>` image and re-apply with `deploy/apply.sh`. Watchtower runs `--cleanup`, so the pull is from GHCR, not from a local copy | 10-20 minutes |
| Bad deploy carrying a **destructive** migration | Apply `deploy/rollback/<migration>.down.sql` against the direct connection, THEN pin the image back. An image-only rollback fails outright here | 20-45 minutes **if the inverse script exists** |
| Bad structural compose change | Restore the `<file>.bak.<timestamp>` that `deploy/apply.sh` wrote and printed, `up -d` | < 5 minutes |
| Database corrupt / VM will not boot | **No snapshot exists since 2026-10-12.** Restore the newest `*.dump` + its `*.globals.sql` from `gs://agrent-db-backups-hazel` into a fresh stack — globals FIRST, or every GRANT fails. **`DATA_ENCRYPTION_KEY` is not in that backup (#2357)**, so encrypted columns stay unreadable until it is recovered separately | 60-120 minutes. The database half of a point-in-time restore took 5 minutes on this VM (game day, 2026-12-23). **About 5 minutes of data loss** by point-in-time restore from `gs://agrent-wal-hazel` (SLO 6), or **up to 24 h** from the dump alone |
| Zone outage (`europe-west1-b`) | The BUCKET is `eu` multi-region (snapshots no longer exist): stand up a stack in another zone, restore the newest dump, re-point DNS. There is no warm standby and no replica | 2-4 hours |
| `DATA_ENCRYPTION_KEY` loss | **No longer recoverable from the backup — see #2357.** That sentence was true under disk snapshots, which carried the key on the same disk; the nightly `pg_dump` is database-only, so the dump holds ciphertext and nothing holds the key. A pgdata-only copy without the key is unrecoverable | with the disk: as above. Without it: **unrecoverable** |

### Measurement / Verification

- **Detection is instrumented as of 2026-09-17 (#854); ROUTING is not.** A GCP Cloud Monitoring uptime check (`agrent-readyz-oKY0R5q09QU`) probes `https://app.agrent.bg/api/readyz` every 60s from six regions — apac-singapore, eur-belgium, sa-brazil-sao_paulo, usa-iowa, usa-oregon, usa-virginia — requiring a 2xx whose body contains `"status":"ready"`, so a DEPENDENCY outage fails the check and not just a dead process. Alert policy `agrent production is not ready (#854)` fires when more than one region fails for 60s. An email notification channel is attached and was proved to deliver. So detection latency is bounded at roughly 2 minutes and an alert now reaches an inbox — but **there is no rota and no pager**: one address, one person, email. The time from the alert landing to a human acting on it is still unbounded, so keep reading the 4-hour figure as *time-to-restore once someone notices*, and do not write an acknowledge time anywhere. That is why `docs/incident-response.md` § "Severity definitions" now carries no acknowledge budget at all (#981), in place of the 15-minute PagerDuty figure it used to state. `infra/alerts/external-uptime.yml` records what is deployed and why `readyz` rather than `livez`; `infra/dashboards/` remains files nothing runs (#856).
- **Decision tree + runbook**: `docs/runbooks/production-vm.md` § 2 for the rollback levers; `docs/incident-response.md` for the per-symptom playbooks (read its banner first — several still describe undeployed infrastructure).
- **Restore mechanism validation**: the monthly `restore-test-gcp.sh` exercised the snapshot-restore path end-to-end — disk from snapshot, VM, real Postgres, validation battery, teardown.
- The 4-hour SLA covers **triage + recovery only**. Detection adds a bounded ~2 minutes in front of it. The wait between the alert landing and a human reading it is unbounded and is NOT inside the 4 hours — `docs/incident-response.md` § "Severity definitions" states that plainly rather than budgeting it (#981).

### Risk

The RTO assumes operator availability at the time of the incident. **Detection is no longer the gap** (#854, instrumented 2026-09-17): the alert reaches an inbox roughly two minutes after the service stops answering from more than one region. **Acknowledgement is the gap, and as of #981 it is accepted rather than open** — one address, one person, email, no rota and no pager, so nothing escalates and nothing re-notifies. Out of hours, MTTR is therefore bounded by when a human next looks. The 4-hour figure is achievable for every mechanism in the table once triage starts; the interval before triage starts is unbounded and deliberately carries no budget anywhere, because a budget nothing enforces reads as a commitment while measuring nothing.

---

## SLO 8: Social surfaces (P11.2, #1202)

Four signals for the social network: direct messages, channels and the DSA
notice queue. **These are measured, unlike SLO 1–3.** Those three read OTel
metrics that no deployment exports (see "Metric Dependencies" below), so in
production they are definitions without a measurement. The social SLOs come
from Redis and Postgres, which the deployment already runs. They are exposed on
`/api/readyz` as `capabilities.socialSlo`, and the P11.8 launch-rollback guard
acts on them.

**One source of truth.** Every number below is `SOCIAL_SLO` in
`src/lib/slo/social-slo.ts`. `tests/guards/social-slo-single-source.test.ts`
fails if this section, the alert file, or the readyz schema states a different
value. Change the constant first, then this text.

| Signal | Objective | Window | Minimum sample | Source |
|---|---|---|---|---|
| DM + channel delivery p95 | ≤ **2000 ms**, per path | rolling **5 min** | **20** deliveries per path | Redis sorted set `slo:social:delivery:v1` |
| Oldest unhandled DSA notice | ≤ **1440 min** (24h, OD10) | point in time | none (one notice is enough) | `ContentReport` with status `RECEIVED`/`TRIAGED`, oldest `createdAt` |
| `/api/social/**` error rate | ≤ **1%** 5xx | rolling **5 min** | **50** responses | Redis minute hashes `slo:social:api:v1:<YYYY-MM-DDTHH:MM>` |
| Redis memory | < **80%** of `maxmemory` | point in time | n/a | `INFO memory` |

### Measurement

- **Delivery** is timed from the write's COMMIT (`createdAt`) until the
  message leaves for the recipient. It is measured on two paths, and each is
  judged separately:
  - `realtime`: the bus message reaches a process that holds a live stream for
    that person. The sample is taken in `notification-bus.ts`, once per
    message, and only when a subscriber exists. With no subscriber, nothing was
    delivered.
  - `push`: `person-push-send` finishes with at least one transport delivered.
    A push held by quiet hours is never sampled, because a deliberate delay is
    not latency.

  The slower path decides. A slow push is a slow delivery to everyone with the
  app closed, however many fast realtime deliveries outnumber it. That makes the
  formula p95 per path, breaching when either path has enough samples AND is
  above 2000 ms.
- **Error rate** is `errors / total` across the last five minute-buckets.
  `total` counts every response a social route handler produced; `errors`
  counts those with status ≥ 500. **4xx are not errors**: a 403 for a
  suspended account and a 404 for a block are the product working. Edge 401s
  never reach a handler, so they are not counted.
- **Notice age** is minutes since the oldest notice that is still `RECEIVED`
  or `TRIAGED` arrived. An empty queue is `empty`, not zero minutes.
- **Redis memory** is `used_memory / maxmemory`. Redis runs `noeviction`, so
  at 100% every write fails: BullMQ, rate limits, these counters. A
  `maxmemory` of 0 reports `unbounded`.

### Exclusions and the denominator

A signal below its minimum sample reports `insufficient`, which is **never
`ok`**. Ten requests with one 500 is a 10% rate and means nothing, and a
rollback that tripped on it would close a national launch on noise. A signal
that could not be read reports `unknown`, which is never `empty` and never
zero.

### Alerting

Two GCP uptime checks read `capabilities.socialSlo` by JSON path. They are
recorded in `infra/alerts/social-slo.yml`:

- moderation-queue state must be `ok` / `empty` / `unknown`, so it fails on
  `breached`;
- Redis memory state must be `ok` / `unbounded` / `unknown`, so it fails on
  `high`.

Both accept 2xx **and 5xx**. Readyz returns the same body with a 503, so a
database outage pages through the readiness alert and not three times. Delivery
and error rate are not alerted separately: the P11.8 rollback guard acts on
them and emails when it does. The posture is the same as SLO 7: one inbox, no
rota.

### What this does not measure

- Delivery to a phone. APNs accepting a push is not the phone showing it.
- Delivery to a browser tab beyond the receiving process. The SSE write
  itself is not timed.
- Anything for a person with neither a live stream nor a push subscription.

---

## SLO Summary Table

| SLO | Target | Window | Primary Metric / Mechanism |
|---|---|---|---|
| API Availability | ≥ 99.9% | 30 days | `api_request_count` |
| API Latency — Reads (P95) | < 500ms | 30 days | `api_request_duration` (GET/HEAD) |
| API Latency — Writes (P95) | < 1000ms | 30 days | `api_request_duration` (POST/PUT/PATCH/DELETE) |
| API Error Rate | < 1% | 30 days | `api_request_count` |
| Health Check Availability | ≥ 99.95% | 7 days | Synthetic probe of `/api/livez` |
| Repository Latency (P95) | < 100ms | 7 days | `repo_method_duration` (OI-3 part 2) |
| RPO (Recovery Point) | ≤ **5 minutes** with the WAL archive, drilled 2026-12-21. **24 hours** from the dump alone *(a 1-hour target was retired 2026-09-10, #842 — see SLO 6)* | continuous | WAL archive to `gs://agrent-wal-hazel` (pgBackRest, `archive_timeout = 300`) + nightly `pg_dump` to `gs://agrent-db-backups-hazel` + daily `Backup exists` probe + monthly `restore-test-pitr.sh` / `restore-test-dump.sh`. The GCE snapshot schedule this row used to name was deleted 2026-10-12 |
| Social delivery p95 (SLO 8) | ≤ 2000 ms per path | 5 min rolling | `capabilities.socialSlo.delivery` — Redis sorted set |
| Oldest DSA notice (SLO 8) | ≤ 24 h | point in time | `capabilities.socialSlo.moderationQueue` — `ContentReport` |
| `/api/social/**` 5xx rate (SLO 8) | ≤ 1% | 5 min rolling | `capabilities.socialSlo.apiErrors` — Redis minute buckets |
| Redis memory (SLO 8) | < 80% of maxmemory | point in time | `capabilities.socialSlo.redisMemory` — `INFO memory` |
| RTO (Recovery Time) | ≤ 4 hours *(time-to-restore, clocked from when a human starts; acknowledgement carries no budget — see SLO 7)* | per incident | Image pin + `deploy/apply.sh` / `deploy/rollback/*.down.sql` / restore-the-dump — `docs/runbooks/production-vm.md`. Not disk-from-snapshot: there are no snapshots |

---

## Load-Test Validation of SLOs

The four SLOs above are **production targets** measured against live OTel
telemetry. The k6 scenarios in `tests/load/` are **synthetic validators**
that exercise the same code paths under controlled load to surface
regressions *before* they reach production. Together they form the
performance-governance loop:

```
production OTel  ──→  SLOs (this doc)  ──→  k6 thresholds  ──→  CI smoke
       ↑                                                              ↓
       └──────────── monthly full-baseline runs ←────────────────────┘
```

### Critical user journeys → k6 scenarios → SLOs

| Critical journey                   | k6 scenario             | Validates SLO        |
|------------------------------------|-------------------------|----------------------|
| Cold credentials login             | `tests/load/auth.js`    | SLO 1, 2, 3          |
| Authenticated controls/risks/evidence list reads | `tests/load/lists.js`   | SLO 1, 2, 3          |
| Control creation + evidence upload | `tests/load/mutations.js` | SLO 1, 2, 3        |

`/api/livez` and `/api/readyz` (SLO 4) are not k6-tested — they're the
job of synthetic probes (Blackbox Exporter or platform health checks).

### Per-scenario metric → SLO mapping

| k6 scenario      | k6 metric (tagged)                                    | Maps to        | What it tells you                        |
|------------------|-------------------------------------------------------|----------------|------------------------------------------|
| auth.js          | `http_req_duration{step:csrf}`                        | SLO 2          | CSRF endpoint p95.                       |
| auth.js          | `http_req_duration{step:login}`                       | SLO 2 (write)  | bcrypt-bound login latency.              |
| auth.js          | `http_req_duration{step:session}`                     | SLO 2          | Session-verify latency.                  |
| auth.js          | `auth_full_login_ms` (custom Trend)                   | SLO 2 (E2E)    | End-to-end login transaction.            |
| auth.js          | `http_req_failed{step:*}`                             | SLO 1, 3       | Per-step error rate.                     |
| lists.js         | `http_req_duration{endpoint:controls\|risks\|evidence}` | SLO 2 (read) | Per-endpoint read p95.                   |
| lists.js         | `http_req_failed{type:list}`                          | SLO 1, 3       | Aggregate read error rate.               |
| lists.js         | `list_success_rate` (custom Rate)                     | SLO 1          | Aggregate availability across reads.     |
| mutations.js     | `http_req_duration{op:create_control}`                | SLO 2 (write)  | Control INSERT + audit p95.              |
| mutations.js     | `http_req_duration{op:upload_evidence}`               | SLO 2 (write)  | File-write + 2 INSERTs + audit p95.      |
| mutations.js     | `http_req_failed{op:*}`                               | SLO 1, 3       | Per-op error rate.                       |
| mutations.js     | `mutation_loop_ms` (custom Trend)                     | SLO 2 (E2E)    | Full create + upload transaction.        |

### Why k6 thresholds are not identical to production SLOs

The production p95 SLO is **< 500ms across ALL API requests**. The k6
thresholds are intentionally **looser**:

| Reason                                                                                    | Effect                                            |
|-------------------------------------------------------------------------------------------|---------------------------------------------------|
| k6 runs against a single CI runner (4 vCPU, 16 GB RAM); production runs multi-replica.    | ~2× absolute latency floor.                       |
| k6 hits a freshly seeded DB with cold caches; production has warm caches + connection pools. | First-iteration latency dominated by cold paths. |
| Mutations write to RLS + audit log + encryption — all serialized at the row level.        | Mutation budget naturally wider than read budget. |
| The smoke profile (10 VUs × 30s) yields ~200 samples per op; production p95 is computed over millions. | A single retry can move a k6 rate noticeably.    |

The k6 budgets are calibrated as **regression detectors**, not as the
SLO itself: a breach implies a 2–3× regression that will *also* breach
the production SLO once the change ships and the cache warms up. They
are deliberately not a substitute for the production SLO measurement.

### CI smoke vs full-baseline thresholds

There are two performance gates with different jobs:

#### CI smoke — runs on every PR

`Load Smoke (k6)` job in `.github/workflows/ci.yml`. **10 VUs × 30s**.
Runs `tests/load/mutations.js` only — that's where regressions are most
likely (RLS + audit + encryption + storage all interact on the write
path). Auth and read-path baselines stay in the on-demand workflow.

| Metric                                       | CI smoke gate    | Behavior on breach |
|----------------------------------------------|------------------|--------------------|
| `http_req_failed{op:create_control}`         | rate < 2%        | **PR CI fails**    |
| `http_req_failed{op:upload_evidence}`        | rate < 2%        | **PR CI fails**    |
| `http_req_duration{op:create_control}`       | p95 < 1500ms     | **PR CI fails**    |
| `http_req_duration{op:create_control}`       | p99 < 3000ms     | **PR CI fails**    |
| `http_req_duration{op:upload_evidence}`      | p95 < 2000ms     | **PR CI fails**    |
| `http_req_duration{op:upload_evidence}`      | p99 < 4000ms     | **PR CI fails**    |
| `mutation_loop_ms`                           | p95 < 3000ms     | **PR CI fails**    |
| `checks{check:control_created}`              | rate > 98%       | **PR CI fails**    |
| `checks{check:evidence_uploaded}`            | rate > 98%       | **PR CI fails**    |

Sized for signal-per-dollar: ~5 minutes added to PR CI; ~200 samples
per op (enough for p95 to be meaningful without flaking).

#### Full baselines — manual `workflow_dispatch` + nightly main smoke

`Load Test (k6)` workflow at `.github/workflows/load-test.yml`. Runs
all three scenarios. The script-level thresholds in each scenario apply;
they are tighter than the CI smoke because the sample size is larger.

| Scenario     | Profile          | Tightest threshold                              | Closest production SLO                |
|--------------|------------------|-------------------------------------------------|---------------------------------------|
| auth.js      | 50 / 100 / 200 VUs × 2m | `http_req_duration{regime:latency,step:login}` p95 < 1500ms | SLO 2 (write — bcrypt is the floor)   |
| auth.js      | "                | `auth_full_login_ms{regime:latency}` p95 < 2000ms | SLO 2 (E2E)                          |
| auth.js      | "                | `http_req_failed{step:*}` rate < 1%              | SLO 1 + 3                             |
| auth.js      | "                | `auth_success_count{regime:saturation}` count floor | capacity collapse detector — see below |
| lists.js     | 50 / 100 / 200 VUs × 2m | `http_req_duration{regime:latency,endpoint:*}` p95 < 800ms | SLO 2 (read — looser than 500ms ceiling because of cold-cache + tenant RLS overhead in test env) |
| lists.js     | "                | `http_req_failed{type:list}` rate < 1%          | SLO 1 + 3                             |
| lists.js     | "                | `list_iterations{regime:saturation}` count floor | capacity collapse detector — see below |
| mutations.js | 50 / 100 / 200 VUs × 2m | `http_req_duration{op:create_control}` p95 < 1500ms | SLO 2 (write)                  |
| mutations.js | "                | `http_req_duration{op:upload_evidence}` p95 < 2000ms | SLO 2 (write — multipart + storage) |
| mutations.js | "                | `http_req_failed{op:*}` rate < 2%                | SLO 1 + 3                             |

### Calibrating the auth budgets — why latency is gated at ONE VU

Note the `regime:latency` tag on every latency threshold above. It is
load-bearing, and it is the reason the nightly load test spent 40
consecutive runs red while every functional check passed.

`auth.js` and `lists.js` each run **two scenarios, sequentially**:

| Regime       | Profile                    | What it can measure            | What it gates |
|--------------|----------------------------|--------------------------------|---------------|
| `latency`    | 1 VU, no think-time        | service time — nothing queues  | the p95/p99 budgets |
| `saturation` | ramping VUs + think-time   | capacity + behaviour under overload | error rate, check rate, a throughput floor |

The split exists because **a latency threshold on a saturated system
measures the arrival rate you chose, not the code.** A login is
bcrypt-bound, and `bcryptjs` is pure JavaScript on the Node main
thread, so one process serves one compare at a time and extra cores do
not help:

| Measurement                                   | Value        |
|-----------------------------------------------|--------------|
| serial `bcrypt.compare`, `BCRYPT_COST=12`     | ~405 ms      |
| single-process login capacity                 | ~2.4 logins/s |
| offered load at the nightly's 25 VUs          | ~25 logins/s |

At ~10x capacity, Little's Law puts p95 at ≈ VUs / capacity ≈ 10s
regardless of how fast the login path is — and the old single-scenario
file asserted p95 < 1500ms against exactly that queue. Measured on CI:
**p95 8.62s, 1554/1554 checks passing, zero HTTP failures.** The gate
was ~7x outside the implementation's physical capacity and could never
have gone green.

Uncontended, the same login measures **p95 ~794ms on a dev box** —
comfortably inside the published budget. Same code, same build; the
only difference is whether anything was queued in front of it. (CI is
faster still: ~355ms mean p95 across 11 nightlies — see "Re-validated
against CI" below. The 794 figure is kept here because it is the
number the 8.62s contended measurement was taken against, and the
contrast is the point.)

**Capacity floors are collapse detectors, not precision gates.**
Throughput on a shared runner is not a precise instrument: two
back-to-back runs on one dev box returned 176 then 113 completed
logins purely because the host's load average climbed. A 2x throughput
drop from a noisy neighbour is indistinguishable from a 2x code
regression, so the floors sit at ~30% of the observed line and fire
only on an unambiguous collapse. Precision belongs to the trend — the
per-run figures land in the summary artifact.

**When you add a latency threshold to a load scenario, tag it
`regime:latency`.** An untagged latency threshold silently spans both
regimes and re-creates this bug.

**Re-validated against CI, 2026-08-20.** The budgets above were set
from dev-box samples, and `tests/load/auth.js` carried a note asking
for them to be re-checked against real nightlies. Eleven consecutive
nightly runs (2026-08-10 → 08-20) have now been read out of the
summary artifacts:

| metric | CI p95 range | mean | budget | headroom |
|---|---|---|---|---|
| csrf | 3.0 – 4.7 ms | 3.9 ms | 500 ms | 106× |
| session | 5.6 – 8.6 ms | 7.3 ms | 500 ms | 58× |
| login p95 | 295.0 – 403.6 ms | 355.0 ms | 1500 ms | 3.7× |
| login p99 | 300.7 – 432.2 ms | 385.2 ms | 2500 ms | 5.8× |
| E2E p95 | 303.0 – 413.0 ms | 365.1 ms | 2000 ms | 4.8× |

Worst single login sample across the set: 763 ms.

**Correction (same day).** The first version of this table said *"all 143
auth threshold results reported `ok`"*. That is true and it was
misleading: **33 of those 143 carried no data at all.** The three
`checks{check:...}` thresholds in `auth.js` — and one in `lists.js` — were
keyed on `check`, a tag k6 sets *itself* to the individual check's name,
so the tag passed to `check()` never bound. Every one of those
sub-metrics recorded **zero samples in all eleven runs**, and k6 passes a
threshold that has no samples. They had never once been evaluated
against data.

The 110 thresholds that did carry data all reported `ok`, and the latency
figures above are unaffected — they come from `http_req_duration`, which
was always populated.

The check gates are fixed. The first fix was not: it put `count>0` on the
`checks{…}` thresholds, and `checks` is a **Rate**, which k6 permits only
`rate` on — so the Load Smoke job became a parse error and stopped running
across three merges to `main`. The floor now sits on a `check_runs`
**Counter** submetric, which fails at 0 when a tag stops binding, verified
locally against k6 v1.4.0. See `tests/load/README.md`.

**No number moved, and the reason is a choice worth stating.** These
are **SLO-conformance gates, not regression detectors** — 1500 ms is
the login budget this document publishes, so the gate sits on the
stated SLO rather than being fitted to whichever machine last ran it.
Fitting to CI would produce a tighter number that flakes on a dev box
(the same build measured 794 / 1150 / 1170 ms there purely on host
load) while catching nothing extra in CI.

The accepted cost: a `BCRYPT_COST` 12 → 14 bump (~4×) still trips
1500 ms; a 12 → 13 (~2×) would not. If we ever want that sensitivity,
the instrument is a **run-over-run delta check on the summary
artifact**, not a lower absolute budget. That is a different gate and
belongs in its own issue — lowering these numbers would quietly trade
a stable conformance gate for an unstable regression one.

Run cadence:
- **PR**: CI smoke (mutations only, 10 VUs × 30s) — automatic.
- **Nightly main**: 25 VUs × 1m smoke across both auth + lists for trend tracking — automatic via cron in `load-test.yml`. Failures don't block deploys but populate the trend graph.
- **On-demand**: 50/100/200 VU baselines via manual `workflow_dispatch`. Run before a release, after a major hot-path change, or when investigating a production p95 drift.

### How to read a k6 result

A k6 run produces three things you care about:

1. **Pass/fail status** — exit code 0 if every threshold held; non-zero if any breached. CI keys off this. The console output ends with either nothing (pass) or `error msg="thresholds on metrics '...' have been crossed"`.

2. **Per-metric stats** — for each metric the run prints `avg / min / med / max / p(90) / p(95) / p(99)`. Read **p(95)** for SLO comparison; p(99) is your tail-latency regression detector. Don't trust avg — it's pulled around by outliers in either direction.

3. **req/s and VUs** — `http_reqs / iterations` rate at the end shows sustained throughput. Compare against the previous baseline run for the same VU count: a drop of >15% req/s under the same VU is a throughput regression even if latency thresholds pass.

| Number you see       | What it means                                                  | Compare to                              |
|----------------------|----------------------------------------------------------------|-----------------------------------------|
| `p(95)` per metric   | 95th-percentile latency under the test load                    | The threshold for that metric.          |
| `http_req_failed`    | Fraction of requests that returned ≥ 4xx OR network-failed     | The error-rate threshold (1% or 2%).    |
| `checks` rate        | Fraction of correctness assertions that passed                 | Should be ~100%; <98% means broken.     |
| `http_reqs/s`        | Sustained throughput over the steady-state window              | Previous baseline run at same VU count. |
| `iterations/s`       | VU-loop completion rate                                        | Same.                                   |

The `tests/load/results/*-summary.json` files written by `handleSummary`
carry the full structured output for diff-against-baseline tooling.

### Operating procedure

#### When CI smoke fails on a PR

The Load Smoke job exited non-zero. Open the artifact at
`load-smoke-results-<run_id>` and the GitHub Actions log:

1. Identify the breached threshold from the trailing `error msg=...` line.
2. Pull `mutations-summary.json` from the artifact; the metric structure
   gives you avg/p95/p99 directly.
3. Compare against the most recent successful main-branch run's artifact
   (retention is 14 days). Look for the same metric.
4. Decide:
   - **Real regression** — the PR introduced a slower path. Fix or revert. Latency-cliff regressions usually trace to: a new sync DB call inside a loop, a missing index, a serialised audit-log write, or unintended encryption of a hot field.
   - **Flake** — single attempt only, no other CI signal. Re-run the job. Two failures in a row = treat as real.
   - **Infra noise** — the runner was on a slow shared VM. Check the same job's runtime: if `Wait for /api/health` took >30s, the runner was congested. Re-run.

If you must merge a PR with the smoke job failing (e.g. the regression is upstream of your change), document the reason in the PR description and open an issue tagged `slo:investigate`.

#### When the full baseline misses an SLO

The 50/100/200 VU `workflow_dispatch` run breached a threshold tighter than the CI smoke:

1. Re-run the same scenario against staging or another runner to rule out CI variance.
2. Pull production OTel data (`api_request_duration` histogram for the same `http_route`) for the prior week. If production p95 is also drifting → real regression in the running deploy. If production is healthy → CI-environment-only issue.
3. Open an SLO-watch ticket. Decide: tighten the k6 threshold (and fix the cause), refactor the hot path, or escalate the SLO target if user-facing expectations have shifted.

#### Updating thresholds

**Loosening a k6 threshold is a regression signal.** Don't do it to make a red CI green. The flow:

1. If the threshold is unrealistic for the workload, change the *production SLO* in this doc first. The k6 threshold then follows.
2. If the threshold is realistic but the code regressed, fix the code.
3. If neither — investigate before relaxing. A loosened threshold without an SLO update silently hides regressions from future PRs.

The k6 thresholds are calibrated as a >2× margin against the production
SLO. Tightening them as the codebase improves (and the absolute latency
floor drops) is the long-term direction; loosening them is a last resort.

### Cross-references

- **k6 runbook**: [`tests/load/README.md`](../tests/load/README.md) — install, env, run commands, threshold tables.
- **Workflows**:
  - PR smoke: `Load Smoke (k6)` job in `.github/workflows/ci.yml`.
  - Manual + nightly: `.github/workflows/load-test.yml`.
- **Production telemetry**: see SLO 1–3 above for the OTel metric names and PromQL.

---

## Metric Dependencies

### Available Today (Phase 1)

| Metric | Status | Source |
|---|---|---|
| `api_request_count` | ✅ Emitted | `metrics.ts` via `withApiErrorHandling` |
| `api_request_duration` | ✅ Emitted | `metrics.ts` via `withApiErrorHandling` |
| `api_request_errors` | ✅ Emitted | `metrics.ts` via `withApiErrorHandling` |
| Structured JSON logs | ✅ Emitted | Pino logger → stdout |

### Required Infrastructure

| Component | Purpose | Status |
|---|---|---|
| OTel Collector | Receives OTLP metrics/traces from the app | ⏳ Deploy alongside app |
| Prometheus | Stores metrics from OTel Collector | ⏳ Deploy alongside app |
| Grafana | Dashboard visualization and alerting | ⏳ Deploy alongside app |
| Blackbox Exporter | Synthetic health probe monitoring | ⏳ Optional |

### Pipeline

```
App (metrics.ts)
  → OTLP HTTP (:4318)
    → OTel Collector
      → Prometheus remote-write
        → Grafana (dashboards + alerts)
```

---

## Revision History

| Date | Change |
|---|---|
| 2026-04-18 | Initial SLO definitions (Epic 19 Phase 2) |
| 2026-04-27 | Epic OI-3: split SLO 2 into reads (<500ms) and writes (<1000ms); add SLO 5 (repository P95 from `repo_method_*` metrics); add SLO 6 (RPO 1h, claimed met by RDS point-in-time recovery + a monthly `restore-test.sh`); add SLO 7 (RTO 4h, claimed met by Helm-release-rollback / AWS RDS snapshot-restore paths documented in `docs/incident-response.md`). **None of that infrastructure was ever provisioned** — see the 2026-08-01 and 2026-09-10 rows. |
| 2026-09-10 | **#842** — rewrote SLO 7's recovery scenarios for the single GCE VM (image pin, `deploy/rollback/*.down.sql`, disk-from-snapshot) and removed the Helm/AWS commands that `tests/guards/oi-3-runbook-and-slos.test.ts` had been REQUIRING by exact match; recorded that SLO 7's detection budget is uninstrumented and tracked as #854 (closed). **SLO 6's objective was restated from 1 hour to 24 hours** — the unfunded 1-hour target is retired, its history kept in SLO 6's table, and the deployment is unchanged. New companion: `docs/runbooks/production-vm.md`. |
| 2026-12-21 | **P11.2 (#1202)** — added SLO 8: social delivery p95, oldest DSA notice, `/api/social/**` error rate and Redis memory. These are measured from Redis and Postgres, and exposed as readyz `capabilities.socialSlo`. They are alerted through two JSON-path uptime checks (`infra/alerts/social-slo.yml`). |
| 2026-04-28 | Added Load-Test Validation section: k6 scenario → SLO mapping, CI smoke vs full-baseline thresholds, operating procedure (GAP-11 closure). |
| 2026-12-21 | **P11.3 (#1202)** — SLO 6 tightened from 24 hours to 5 minutes, after WAL archiving to `gs://agrent-wal-hazel` went live and the PITR leg of the restore drill passed against the live bucket (run 50862604352: newest recovered transaction 85 s before the run started). 24 hours stays documented as the dump-only fallback. |
