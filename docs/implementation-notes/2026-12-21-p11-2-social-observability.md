# 2026-12-21 — P11.2: social SLOs, their alerts, and Sentry in the worker

Refs #1202.

## Design

```
DM / channel write ──commit──► publishPersonEvent / publishChannelActivityEvent (…, createdAt)
        │                         │  Redis PUBLISH {id, at}
        │                         ▼
        │                  subscriber process ── has a live stream? ── recordDeliveryLatency(realtime)
        └── enqueue person-push-send {…, occurredAt}
                                  └─ delivered > 0 ── recordDeliveryLatency(push)

withApiErrorHandling ─► recordRequestMetrics ─► recordSocialApiOutcome (minute hash, /api/social/** only)

/api/readyz ─► socialSloCapability ─► readSocialSlo (Redis zset + hashes + INFO, ContentReport)
                                      └► evaluateSocialSlo  ◄── also P11.8's rollback guard
GCP uptime check ×2 ─JSON path─► capabilities.socialSlo.{moderationQueue,redisMemory}.state
```

The thresholds live in one place, `SOCIAL_SLO`. Three things consume them: the
readyz capability, `docs/slos.md` SLO 8 (checked by a guard), and the launch
rollback guard.

## Files

| File | Role |
|---|---|
| `src/lib/slo/social-slo.ts` | Thresholds, the two recorders, the readers, and the verdict |
| `src/lib/slo/social-slo-capability.ts` | `capabilities.socialSlo` on readyz |
| `src/lib/notifications/notification-bus.ts` | Carries `at` on person and channel-activity publishes, and times them at the receiver |
| `src/app-layer/jobs/person-push-send.ts`, `types.ts` | `occurredAt` on the payload; samples a delivered push |
| `src/app-layer/usecases/{direct-messages,direct-message-photos,channels}.ts` | Pass the commit time |
| `src/lib/observability/metrics.ts` | Social minute counter beside the hourly route-outcome counter |
| `src/lib/observability/sentry.ts` | `initSentry(component)` tag |
| `src/lib/observability/job-failure-report.ts` | Final-attempt job failures → Sentry |
| `scripts/worker.ts`, `scripts/scheduler.ts` | Init, report and flush |
| `infra/alerts/social-slo.yml` | The two uptime checks and policies to create |
| `docs/slos.md` | SLO 8 |

## Decisions

- **The worker never reported to Sentry.** `captureError` returns early unless
  `initSentry` ran, and only `src/instrumentation.ts` (the web process) ran it.
  So every `runJob` capture in the worker went nowhere, and the 38 executors
  without `runJob` had no capture at all. The worker's `env_file` already
  carries `SENTRY_DSN`, which the Dockerfile note measured as PRESENT on the
  VM. So this goes live on the next image with no env change.
- **Only the final attempt is reported.** A retried attempt is not yet an
  incident. For `runJob` executors the same Error object was already captured,
  and the SDK's dedupe drops the second capture.
- **Delivery is two paths, judged separately.** A fast realtime majority must
  not average away a slow push to people with the app closed.
- **Realtime is timed at the receiving process, once per message, only with a
  subscriber.** With no listener nothing was delivered. The bus payload gains
  `at` for person and channel-activity channels only. Farm payloads stay
  exactly `{ id }`, and subscribers still receive `{ id }`.
- **Held pushes are not sampled.** Quiet hours is a deliberate delay.
- **Minute buckets for the error rate, not the hourly route-outcome hash.** The
  rollback has five minutes to act, and an hour would dilute a bad five
  minutes.
- **`insufficient` is never `ok`.** Minimum samples: 20 deliveries per path and
  50 responses. A rollback must not trip on noise, and a dark measurement must
  not read as health.
- **Redis memory is alerted on but is not a rollback trigger.** Narrowing flags
  frees no memory.
- **Alerts are JSON-path uptime checks that accept 5xx.** Readyz returns the
  same body on a 503. Accepting it means a database outage pages once, through
  readiness, and not three times. `unknown` passes for the same reason.
- **Readyz is anonymous**, so the capability carries verdicts and aggregate
  figures only.
