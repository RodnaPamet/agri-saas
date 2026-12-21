# 2026-12-21 — notice-score kill switch (OD32)

## Design

Owner ruling OD32 (2026-12-21): DSA notice scoring is OFF until a lawyer signs
off a legitimate-interest assessment. `runNoticeScore` now opens with
`isFeatureEnabled('moderation.notice-score', null)`. While it is false the job
returns a zero-item `success: true` result with `details.skippedReason:
'flag_off'` and logs `notice-score.skipped` as structured fields — before the
configuration check, the queue's raw anti-join, the row read, the scorer's
`isPlatformAiSpendAllowed` check, the model call and the `NoticeScore` write.

A missing row is OFF, and production has none, so merging stops scoring.

## Files

| File | Role |
|---|---|
| `src/app-layer/jobs/notice-score.ts` | the gate, first statement after the run id |
| `src/lib/feature-flag-keys.ts` | key added to `REFERENCED_FLAG_KEYS` and `DELIBERATELY_ROWLESS_FLAG_KEYS` |
| `tests/unit/notice-score-flag-gate.test.ts` | executes OFF (nothing reached) and ON (positive control) with the real scorer over a mocked SDK |
| `tests/integration/p5-5b-notice-score.test.ts` | runs with the flag mocked ON — it is about the queue, not the gate |

## Decisions

- **Key is `moderation.notice-score`, not `trust-safety.notice-score`.**
  `FLAG_KEY_PATTERN` (`^[a-z0-9]+(\.[a-z0-9-]+)*$`) allows no hyphen in the
  first segment, so the console would refuse the latter and the gate could
  never be opened. Widening the pattern would touch the console and two guards
  for a naming preference.
- **Resolved with no user.** A scheduled job has none; turning it on is
  `enabled = true` with NO cohorts, since a cohort-gated row answers off for a
  null user (the `auth.tenant-sso` precedent).
- **Listed as deliberately rowless**, so `/api/readyz`'s
  `capabilities.featureFlags` and the scheduled coverage check read the absent
  row as a decision rather than a forgotten launch. The entry goes in the
  change that inserts the row.
- **Turning it on**, only once the LIA exists:
  `PUT /api/admin/feature-flags`, header `x-platform-admin-key`, body
  `{"key":"moderation.notice-score","enabled":true}`. Propagates within the
  flag cache's 30s.
