# 2026-12-22 — Game day results (P11.7)

Run in two evenings, 2026-12-22 and 2026-12-23, from
[`docs/runbooks/game-day.md`](../runbooks/game-day.md). Times in UTC. Every
destructive step had the owner's go at the time.

## Results

| # | scenario | held? | measured |
|---|---|---|---|
| 0 | pre-flight | yes | ready, launch closed, queue empty; nightly dump 01:16, differential 02:49; disk 73%, 56% after removing five old images |
| 1a | worker crashed | yes | killed by host PID 17:14:07.3, running 17:14:07.8, healthy 17:14:15, jobs processed within 30 s |
| 1a | `docker kill` instead | **no** | counted as a manual stop: stayed `exited`, started by hand 17:13:16 |
| 1b | worker wedged | yes | frozen 17:15:01, `stale` on readyz 17:22:01 (7 min), `unhealthy` 17:24:20 (9 min 19 s), restarted by hand in 31 s, healthy 17:25:16; 5 stalled jobs retried. No email, as expected before ~23 min |
| 2a | cache Redis down | yes | down 17:17:17 to 17:22:17. `readyz` stayed `ready`; 31 requests, median 338 ms, p95 1.2 s, slowest 1.4 s; no failed request caused by it. Prices and the farm map opened. Satellite and soil tiles were not seen in the log, so they are not confirmed |
| 2b | durable Redis memory alert | yes | throwaway check created 16:58:11, alert opened 17:06:42 (8 min 31 s), email received |
| 3 | database restart | yes | restarted 18:34:20, database healthy 18:34:27, 503 from 18:34:22 to 18:34:36, `ready` 18:34:37: about 15 s. No other container restarted, no error lines, `failed_count` unchanged, no alert in the 10 minutes after |
| 4 | restore to a side volume | **data yes, blast radius no** | 18:51:37 to 18:56:35: **RTO of the database half 4 min 58 s** (3 min copying 282 MB, 2 min replaying 164 WAL segments). Target 16:59:08 the day before; recovered through 16:58:08.078, the test notice, and nothing after. Disk 54% to 55%. The host's load reached 15 and the site did not answer for about 30 s, see below |
| 5a | notice → triage mail | yes | filed 16:58:08, mail sent 17:00:01 (113 s), received |
| 5b/6 | 24 h alert + guard's backlog mail | yes | breached on `readyz` 16:59:10, `breach_pending` 17:00:00, backlog mail 17:01:00, one per recipient and not repeated in 92 minutes; received. Google alert opened 17:11:35 (12 min after the breach). The guard rolled nothing back. Closed by hand 18:33:36, notice rejected in the same second, alert closed 18:38:22 |
| 7 | bad deploy | yes, read-only part | the live commit's `sha-` tag resolved in 2.8 s and its digest is the running one. The last ten migrations are additive, so each would be a plain pin back (`production-vm.md` §2a) |
| — | playerz untouched | containers yes | no restart or state change on either evening. Its response time was not measured during scenario 4 |

Unplanned on the first evening: #3818 deployed itself at 17:53. The site was
unavailable for about 30 s, five migrations applied, no errors.

## What the exercise changed

- `docker kill` does not test the restart policy. The runbook now kills the
  process from the host, by PID.
- Node is PID 1 in the worker container, so it cannot be frozen from inside.
  The runbook freezes it from the host.
- Nothing restarts a wedged worker by itself. Whether to add that is an open
  owner decision.
- Watchtower's `--cleanup` left three untagged old images behind, which is
  where the 17% of disk was.

## The restore slowed the shared host

While the side container replayed WAL, the one-minute load went from 0.6 to 15
on 2 vCPU. The outside probe timed out three times in a row (18:55:31 to
18:56:05) and the slowest request took 22 s. playerz's health checks all
passed and its log shows no error, but it shares the disk.

- `--cpus 0.5 --memory 1g` does not limit disk I/O, and replaying 164 segments
  is mostly disk I/O. The runbook now adds a read and a write limit. **Those
  limits have not been tried yet.**
- The runbook's own abort line was a load above 3. The operator's loop watched
  only the disk, so nobody aborted. The poll loop now checks the load and stops
  the container by itself.
- A real recovery is not affected: there the app and the live database are
  stopped first.
- The monthly drill already runs outside this machine (Cloud Build), so
  repeating this scenario here is only needed to measure the time again.

## Decision

A new version that breaks one screen while `readyz` stays green alerts nobody,
and one operator does the rollback once somebody reports it. The owner accepted
that for the launch (2026-12-23). No second person and no extra alert.
