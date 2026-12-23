# 2026-12-22 — one push per person per channel per 30 s

Owner ruling 2026-12-21. PR #3774, after three rounds of screening.

## Design

```
postToChannel → per recipient, IN PARALLEL:
  claimChannelPushSlot  (SET NX EX 30, 250 ms, fails OPEN)
    won  → person-push-send (an ordinary push)
    lost → noteHeldChannelPush into  channel-push-held:<user>:<channel>:<window>
           enqueue channel-push-trailing (jobIdFor, delay = window end + 0.5 s)
           person-push-send { throttled } (night: a deferral row; day: nothing)
           a note or enqueue that fails, or a note after the deadline → ordinary push

channel-push-trailing (worker, 5 s Redis limit, 3 attempts):
  read the held set (unreadable → throw)
  sent marker for this window?           → 'superseded'
  re-check mute / ban / block / visibility / read cursor / existing deferral rows
  quiet hours                            → deferral rows via holdPersonPushes
  claim under <window>.t.<hex>
    won                    → send «Има още»; marker; (failure → release, throw)
    lost to the drained window itself    → throw (ran early)
    lost to an earlier attempt of this job → send (no marker: nobody was told)
    lost to a NEW event's window         → carry (one SADD), deadline check, enqueue
  SREM exactly the members read
```

## Files

| file | role |
|---|---|
| `src/lib/channels/push-throttle.ts` | claim, release, held set, sent marker, attempt ids |
| `src/app-layer/usecases/channels.ts` | the producer: claims, holds, parallel per-recipient enqueue |
| `src/app-layer/jobs/channel-push-trailing.ts` | the end-of-window job |
| `src/app-layer/jobs/person-push-send.ts` | `holdPersonPushes` (the one deferral writer), `quietHoursBegan` |
| `src/app-layer/jobs/person-push-summary.ts` | counts DISTINCT posts |

## Decisions

- **Held, never dropped.** A skipped event was a lost notification; main had
  pushed each one. Everything held is announced by a trailing push, carried to
  the next window, or written as a deferral row.
- **A window id is not proof of a send.** The first designs stood down when
  the open window carried the job's own id. A failed send gives its window
  back, so a retry reopened the same id, and a lost release left it open with
  nobody told. The sent marker is the proof; the attempt id only says whose
  window it is, and is unique so a reopened window never reuses a held set or
  a jobId.
- **Fail open on the request path, fail closed in the worker.** A claim or a
  note that cannot reach Redis within 250 ms sends an ordinary push: one extra
  push beats a lost one, and a post's response must not wait. The worker has
  no such caller, so it waits 5 s and throws on anything it cannot read.
- **The marker is best-effort.** Failing to write it costs at most one repeated
  «Има още» under the same collapse key, which replaces the first on a phone.
- **Rollback.** A revert drops the posts held in the last 30 seconds or so:
  the previous image has no executor for the trailing job, so nobody is told
  about them by push. The unread badge still counts them.
- **Not re-checked at send time:** the summary and the ordinary push trust what
  was true at enqueue — #3793.
