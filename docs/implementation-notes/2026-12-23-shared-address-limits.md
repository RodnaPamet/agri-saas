# 2026-12-23 — Limits that hold behind a mobile operator's shared address

**Issue:** #3869 (Refs #1202, #3155, #3259)

## Design

Bulgarian mobile operators put thousands of subscribers behind one public
address. Several anonymous steps were limited by address alone, some with a
15-minute lockout, so ten phones renewing a session could stop everybody else
on the address from renewing or signing in.

Replayed against the previous code, 2,000 phones and 300 arrivals in a quarter
hour had 11,216 of 13,200 requests refused. Now none are.

The change separates two questions the old limits answered together:

- **Is this a guess?** Only a password attempt is. `isPasswordAttempt` decides,
  for the Edge and the NextAuth route alike, and keeps every old number,
  lockout included. A provider nobody has listed counts as a password.
- **Is this a flood?** Everything else. It is counted under what the person
  holds (session, refresh token, invitation), then under a ceiling for the
  address that has no lockout.

The numbers and the sum behind them are in `docs/rate-limiting.md`.

## Files

| File | Role |
|---|---|
| `src/lib/security/rate-limit.ts` | the ceilings, and the calculation |
| `src/lib/rate-limit/password-attempt.ts` | which requests carry a password |
| `src/lib/rate-limit/authRateLimit.ts` | the Edge tiers |
| `src/lib/rate-limit/publicReadRateLimit.ts` | the joining steps, on their own count |
| `src/lib/security/shared-address-limit.ts` | secret first, then address |
| `src/lib/invites/redeem-limit.ts` | the same, for the four invitation routes |

## Decisions

- **The secret is counted before the address**, so one phone stuck in a loop is
  refused on its own token and never spends its neighbours' share. At the Edge
  the refresh token is in the body and cannot be seen, so the Edge number for
  renewal is only a flood shield, five times the route's ceiling.
- **The address is looked at before the secret is written.** Counting an
  invented secret for a request that is refused anyway would leave a key per
  request in the durable Redis, which evicts nothing and also holds the job
  queue. The look and the write are two calls, so requests in flight together
  can pass the ceiling by their own number; the charge itself is still atomic.
- **The User-Agent was dropped as a way to tell people apart** outside the
  password tier. Every iPhone on one app version sends the same string.
- **No credential is verified at the Edge.** A caller can invent one per
  request, which is why the address ceiling is charged either way.
- **Accepted:** somebody filling a ceiling on purpose can hold up the address
  for the rest of that minute.
- **Not changed:** the limits on the email and password path (registering with
  a password, its code, reset). They protect a guessable secret or send mail,
  and #3843 removes passwords from the wizard. Until it does, ten people using
  that path behind one address still lock it.
- **Not changed:** `/f/` and the farm directory at 60 a minute, which is
  P6.10's requirement and not on the way to a farm.

## Rollback

Revert the commit. No migration, variable or stored data is involved. It brings
the address-wide lockouts back.
