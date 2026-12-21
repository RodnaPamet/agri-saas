# 2026-12-21 — Minimum age 18, by declaration (OD33)

**Commit:** see the PR (Refs #1202, Refs #3675)

Owner ruling OD33 (2026-12-21): the minimum age is 18, superseding OD20 (16+).
The mechanism was stated by the coordinator session that relayed the ruling:
a clause in the Terms, a required declaration at sign-up, a timestamp, and a
once-only ask for existing accounts behind a runtime flag. No date of birth.

## Design

```
NEW account ─┬─ register/start  ── ageConfirmed !== true → 400 age_not_confirmed
             │                     else User.ageConfirmedAt = now()
             └─ provider sign-in (Google/Apple/Entra): PrismaAdapter row, no consent
                  → terms gate holds at /accept-terms (unchanged)
                  → accept-terms ── ageConfirmed !== true → 400 age_not_confirmed
                                    else stamps acceptedTermsAt AND ageConfirmedAt

EXISTING account (ageConfirmedAt NULL)
  sign-in / buildSessionClaims → isAgeConfirmationPending(userId, ageConfirmedAt)
       = ageConfirmedAt == null && isFeatureEnabled('auth.age-confirmation', userId)
  → token.agePending → middleware §4d (after terms)
       page → /confirm-age?next=…     API → 403 AGE_CONFIRMATION_REQUIRED
  → POST /api/auth/confirm-age { ageConfirmed: true } → stamps → jwt re-read clears
```

`GET /api/auth/me` carries `ageConfirmedAt` and a LIVE `agePending` (column +
the same resolved `featureFlags` map), and the three native sign-in responses
(Apple, MFA, passkey) carry `agePending` beside `termsPending`/`accessPending`.

## Files

| File | Role |
|---|---|
| `prisma/schema/auth.prisma`, `prisma/migrations/20261221150000_user_age_confirmed_at` | `User.ageConfirmedAt DateTime?`, additive, no backfill |
| `src/lib/legal/age.ts` | `MINIMUM_AGE`, `AGE_CONFIRMATION_FLAG`, `isAgeConfirmationPending` |
| `src/lib/legal/terms.ts` | `TERMS_VERSION` → `2026-12-21-draft` |
| `src/app/terms/page.tsx`, `messages/*/app.json` (`terms.age*`) | the clause, with its own «awaiting legal review» notice |
| `src/components/auth/AgeDeclarationCheckbox.tsx` | the ONE renderer of `common.ageDeclarationLabel` |
| `src/app/start/FarmWizard.tsx`, `src/app/accept-terms/AcceptTermsForm.tsx` | the declaration at sign-up |
| `src/app/confirm-age/*`, `src/app/api/auth/confirm-age/route.ts` | the existing-account hold and its way out |
| `src/auth.ts`, `src/middleware.ts`, `src/lib/auth/guard.ts` | `agePending` claim, Edge gate §4d, `isAgeConfirmationAllowedPath` |
| `src/app/api/auth/{register/start,accept-terms,me,native/*}` | wire contract |
| `src/lib/feature-flag-keys.ts` | `auth.age-confirmation` registered |

## Decisions

- **A declaration, not a birth date.** The ruling asks for one; a birth date
  is personal data held for the life of the account to answer the same
  question.
- **New accounts are never flag-gated.** The flag decides only whether to hold
  accounts that predate the declaration. A provider sign-in already lands on
  `/accept-terms`, so the declaration rides that page rather than adding a
  second hold for the same person on the same visit.
- **Separate checkbox from the terms consent.** Agreeing to a document and
  stating a fact about oneself are two acts; folding the declaration into the
  consent sentence would record both from one tick.
- **The flag lookup fails OPEN; a ROW read error still holds.** The held
  population has already consented and been let in, so a Redis/flag-table
  blip at sign-in must not strand all of it. A missed ask is asked at the
  next sign-in. A failed row read holds all three gates as before.
- **The claim clears only on the column.** Turning the flag off mid-session
  does not release an already-minted `agePending` before the next sign-in or
  refresh — a hold a flag flip could clear would not be the record of anything.
  `/api/auth/me`'s live `agePending` is what a client reads after a flip.
- **Allowlist derived, not restated.** `isAgeConfirmationAllowedPath` = the
  terms allowlist + `/confirm-age` + `/access-key`; `guard.ts` has had the
  two-list bug four times.
- **`TERMS_VERSION` bumped** — a new condition of use is a meaning change. The
  bump re-holds nobody (nothing compares the stored version); existing
  accounts meet the new clause through the age hold.
- **Backward compatibility.** `ageConfirmed` is optional in every published
  schema and REQUIRED at runtime on `register/start` and `accept-terms`, so a
  native build from before this is refused `age_not_confirmed` until it
  renders the control — the coordinated iOS change ships the control.
- **No seed backfill.** `seed-gates-are-satisfied` covers gates that refuse
  every route by default; this one is off by default, and stamping seeds would
  fabricate declarations.
