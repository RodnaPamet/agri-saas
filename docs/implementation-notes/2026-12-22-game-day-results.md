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
| 2a | cache Redis down | | |
| 2b | durable Redis memory alert | yes | throwaway check created 16:58:11, alert opened 17:06:42 (8 min 31 s), email received |
| 3 | database restart | | |
| 4 | restore to a side volume | | |
| 5a | notice → triage mail | yes | filed 16:58:08, mail sent 17:00:01 (113 s), received |
| 5b/6 | 24 h alert + guard's backlog mail | | |
| 7 | bad deploy | | |
| — | playerz untouched | yes, first evening | |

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
