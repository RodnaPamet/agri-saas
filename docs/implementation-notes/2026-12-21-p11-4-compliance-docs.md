# 2026-12-21 — P11.4 launch compliance documentation

**Commit:** see the squash commit for this PR (Refs #1202)

## Design

Docs only. A folder, `docs/compliance/`, holding the DPIA, the Art 30 records,
the DSA size determination, a bilingual transparency-report template, a
read-only counts query, and a gap list. Every document opens with the same
DRAFT banner (OD10: a lawyer reviews), and every fact the repository cannot
prove is marked TO CONFIRM rather than guessed.

The one executable artefact is `dsa-transparency-counts.sql`. It runs in a
`BEGIN READ ONLY … ROLLBACK` block, selects counts only, and starts with a
positive control (`rls_bypassed`) because `ModerationAction` and
`StatementOfReasons` deny `app_user` — through the application role every
count would read zero with no error.

## Files

| File | Role |
|---|---|
| `docs/compliance/README.md` | index and ground rules |
| `docs/compliance/dpia-social-features.md` | Art 35 DPIA: DMs, channels, profiles, photo hint, referrals, moderation |
| `docs/compliance/records-of-processing.md` | Art 30 records, processors table, one entry per purpose |
| `docs/compliance/dsa-size-determination.md` | micro/small status, thresholds, owner blanks, exempted obligations |
| `docs/compliance/dsa-transparency-report-template.md` | public template, bg + en, placeholders keyed to the SQL |
| `docs/compliance/dsa-transparency-counts.sql` | read-only counts |
| `docs/compliance/gaps.md` | gaps, each with an issue |

## Decisions

- **Gaps filed, not fixed.** Every gap was a privacy-notice text change, a
  policy decision or a product change; the task forbids the first and the
  owner owns the other two. Issues #3673–#3678; #3653 already covered referral
  leads.
- **Production configuration is TO CONFIRM, not inferred.** `gcloud compute
  ssh` was unavailable from the session that wrote this, and
  `deploy/env.prod.example` lists what MAY be set, not what is. Two facts were
  verifiable from the compose file and are stated as fact:
  `STORAGE_PROVIDER: local` and `RATE_LIMIT_MODE: redis`.
- **The SQL was executed**, against a throwaway Postgres 16 built from the
  eight real trust-and-safety migrations plus synthetic rows, before it was
  committed. A docs-only PR has no CI path that would run it.
- **2.2 (notice vs own initiative) and 2.3 (human vs automated) overlap.** An
  automated hide links the latest of its notices, so it is both `on_notice` and
  `automated`. The template says so rather than presenting the two cuts as one
  partition.
- **The registry is restated, not replaced.** `personal-data-registry.ts` stays
  the guard-enforced authority; the records cite it so a reviewer can check the
  restatement.

## Follow-up — the owner's facts (same day)

The owner answered the pack's blanks (ADR 0002, OD35–OD39). The pack keeps its
structure; the answers went into the cells that asked for them.

- **Controller: «Агрент ООД»**, not yet registered. Every document names it
  with the same two placeholder spellings, and `after-registration.md` is the
  one list of what to fill. The live `/privacy` env vars are deliberately left
  on the previous entity: a notice naming an unregistered company names no
  legal person. The national launch waits on the switch (step 0 of
  `docs/runbooks/launch.md`), because that is the moment the population reading
  the notice stops being a cohort.
- **Micro enterprise.** Recorded as the owner's declaration, with the
  linked-enterprise question left for the lawyer: a new company does not escape
  aggregation by being new.
- **The DSA text was not re-read.** EUR-Lex and the Commission's pages were
  unreachable from this session's network, so the size determination says the
  article readings are the pack's summary, not a fresh quote.
- **MAU has a method and no number.** `UsageEvent` lives 90 days, so a
  six-month average must be recorded monthly. That needs a table, so it was
  filed (#3703) rather than built in a docs PR.
- **Anthropic retention is cited by reference.** The DPA and policy carry the
  period; restating a number here would go stale silently, and the period could
  not be read from this session.
