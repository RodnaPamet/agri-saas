# API Rate Limiting

Inflect Compliance has **four distinct rate-limit tiers**, each scoped
to a different traffic class, plus the per-route budgets listed under them. None of them share a budget — a runaway
script that exhausts the read tier can still log in, and a credential
spray attack does not consume the read budget for legitimate users.

## Tiers

| Tier | Preset | Budget | Applied at | Key shape |
|------|--------|--------|------------|-----------|
| **SCIM** | `SCIM_LIMIT` 300/min + `SCIM_IP_LIMIT` 600/min | 300/min per bearer, 600/min per source IP | Edge middleware (public-path branch) | `(bearer-fingerprint)` and `(IP)`; with no bearer (signed webhooks) both are per IP |
| **Integration webhook** | `INTEGRATION_WEBHOOK_LIMIT` | 120 per minute | `POST /api/integrations/webhooks/{provider}`, before the body is read | `(IP)` |
| **Auth — password** | `TIER_LIMITS.password` + `LOGIN_LIMIT` | 10/min per client and 100/min per address at the Edge; then 10 per **15 min** per address with a 15 min lockout | `POST /api/auth/callback/credentials` (and any callback not on the passwordless list) | `(IP, ua-hash)`, `(IP)` |
| **Auth — sign-in** | `SIGN_IN_ADDRESS_LIMIT` | 1,000/min per address, no lockout; 10/min for one credential | Edge, and the handlers behind it: provider sign-in and callbacks, sign-out, `/api/auth/token`, passkeys, every `/api/auth/native/` leg | `(IP)`; `(IP, credential-hash)` |
| **Auth — renewal** | `TOKEN_REFRESH_LIMIT` + `TOKEN_REFRESH_ADDRESS_LIMIT` | 10 per 15 min for one refresh token, no lockout; 1,200/min per address | `POST /api/auth/token/refresh` (the Edge adds a flood shield at five times that) | `(token-hash)`, then `(IP)` |
| **Auth — session, other** | `SESSION_ADDRESS_LIMIT`, `AUTH_OTHER_ADDRESS_LIMIT` | 600/min and 3,000/min per address; 30/min and 60/min for one credential | Edge: `/api/auth/session`; `/csrf`, `/providers`, `/me` and the rest | `(IP)`; `(IP, credential-hash)` |
| **Verification mail, again** | `VERIFICATION_RESEND_LIMIT` + `VERIFICATION_RESEND_ADDRESS_LIMIT` | 3 per **hour** per mailbox; 60 per 15 min per address | `POST /api/auth/verify-email/resend` | `(mailbox-hash)`; `(IP)` |
| **Joining** | `JOIN_STEP_ADDRESS_LIMIT` | 300/min per address | Edge: `GET /r/…`, `/api/invites/…`, `/api/org/invite/…`. In the handlers, previewing or accepting is also 10/min per invitation (`INVITE_REDEEM_LIMIT`) | `(IP)`; `(token-hash)` |
| **Public farm pages** | `PUBLIC_READ_LIMIT` | 60/min | Edge: `GET /f/…`, `/api/public/farms` | `(IP)` |
| **Mutation** | `API_MUTATION_LIMIT` | 60 per minute | Node route handlers via `withApiErrorHandling` | `userId`; IP when signed out |
| **Read** | `API_READ_LIMIT` | 120 per minute | Edge middleware | `(userId, tenantSlug)`; IP when signed out |
| **Farm / organization creation** | `FARM_CREATE_LIMIT` | 10 per **hour** | `POST /api/me/farms` and `POST /api/org/{slug}/tenants` (one scope), `POST /api/org` | `userId` |
| **Invite emails** | `TENANT_INVITE_CREATE_LIMIT` | 20 per **hour** | every route that emails an invite, through `enforceInviteLimit` | `userId` |
| **Insurance lead** | `INSURANCE_LEAD_LIMIT` | 20 per **hour** | `POST /t/{slug}/insurance/leads`, scope `insurance-lead` | `userId` |
| **File upload** | `UPLOAD_LIMIT` | 120 per **hour** | every route that stores an uploaded file of the farm's, one scope per route | `userId` |
| **Evidence archive** | `EVIDENCE_IMPORT_LIMIT` | 5 per **hour** | `POST /t/{slug}/evidence/imports`, scope `evidence-import` | `userId` |
| **Conversation / channel media** | `SOCIAL_MEDIA_UPLOAD_LIMIT` | 30 per **hour** | the DM photo and channel media routes | `userId` |
| **Invoice scan** | `INVOICE_SCAN_LIMIT` | 20 per **hour** | `POST /t/{slug}/grain/costs/invoice-scan`, scope `invoice-scan` | `userId` |
| **МЗХ key points** | `MZH_KEY_POINTS_LIMIT` | 30 per **hour** | `POST /t/{slug}/mzh/documents/{id}/key-points`, scope `mzh-key-points` | `userId` |

### One address is thousands of people

A mobile operator puts its subscribers behind a few public addresses, so a
limit keyed on an address is a limit on a crowd. Three rules follow (#3869):

1. **Never lock out an address**, except for password guessing.
2. **Tell people apart by something only they hold.** A signed-in request is
   counted under its user, a renewal or an invitation under a hash of its
   token. The User-Agent does not qualify: every iPhone on one app version
   sends the same one, and so does Chrome on every Android phone.
3. **Size what is left on the address for the crowd**, and write the sum down.

The sum, for one address in the busiest quarter hour of a launch: 2,000 phones
in use and 300 people arriving, with the busiest minute at five times the
average.

| Traffic | Requests in 15 min | Average | Busiest minute | Ceiling a minute |
|---|---|---|---|---|
| Sign-in | 300 × 6 | 120 | 600 | 1,000 |
| Renewal | 2,000 × 1 + 300 × 3 | 193 | 967 | 1,200 |
| Session cookie | 300 × 3 | 60 | 300 | 600 |
| Other `/api/auth/` | 2,000 × 2 (`/me`) + 300 × 8 | 427 | 2,133 | 3,000 |
| Invitation, `/r/` | 300 × 2 | 40 | 200 | 300 |
| Referral link opened | 300 × 1 | 20 | 100 | 120 |

`tests/unit/shared-address-traffic.test.ts` sends that traffic from one address
through the real middleware and handler limits and requires no refusal, and
shows that password guessing from the same address is still stopped at ten.

The trade: a caller who fills a ceiling on purpose can hold up its neighbours,
for the rest of that minute. The lockouts did the same with ten requests, for
fifteen.

**The web's email and password form is still on the strict limit**, so ten
email sign-ins in a quarter hour lock that form, and nothing else, for everybody
on the address. Provider sign-in does not share the count.

### Native handoff legs

Every leg of the native sign-in handoff is unauthenticated by definition, so
`buildRateLimitKey` resolves it to `<scope>:ip:<ip>:anon`. `LOGIN_LIMIT` there
locks a whole carrier address out after ten attempts by one client, so none may
carry it. The POSTs name `SIGN_IN_ADDRESS_LIMIT` with a `scope` of their own
(`native-auth-apple`, …), the same ceiling the Edge applies.

The classification is an ENUMERATION (`NATIVE_HANDOFF_LEGS` in
`src/lib/rate-limit/authRateLimit.ts`), not an `/api/auth/native/` prefix
match, so a new leg is classified by somebody rather than inheriting the
default 'low' tier silently;
`tests/guards/native-auth-legs-are-classified.test.ts` fails until it is
listed, and also refuses any other handler preset. Owner rulings 2026-11-26
(#3155, the three GETs) and 2026-12-07 (#3259, the four POSTs).

### File uploads: a request budget and a byte ceiling

The hourly upload budget bounds how fast one person can add files; it does not
bound how much a farm keeps. That is `src/lib/upload/storage-quota.ts`: the sum
of a farm's `FileRecord` bytes may not pass `TENANT_STORAGE_LIMIT_BYTES`
(default 5 GiB, in both billing modes), and a refusal is `413
STORAGE_QUOTA_EXCEEDED`. `FileRepository.createPending` enforces it under a
per-farm lock. A file whose record is refused or rolled back has its bytes
deleted. Photos and recordings in messages and channels belong to a person and
have no `FileRecord`; `src/lib/upload/person-media-quota.ts` holds them to 1 GiB
per person (`413 CHAT_MEDIA_QUOTA_EXCEEDED`).
`tests/guards/uploads-are-bounded.test.ts` derives the routes and the
record creators, so a new upload surface fails until it is bounded.

To see how much farms hold: `SELECT "tenantId", SUM("sizeBytes") FROM
"FileRecord" WHERE "status" NOT IN ('DELETED','FAILED') GROUP BY 1 ORDER BY 2
DESC`. To raise the ceiling, set the variable and recreate the containers.

### Exchange emails: a budget that refuses nothing

`EXCHANGE_EMAIL_PER_SENDER_LIMIT` is 50 per rolling 24 hours per PERSON,
inquiries and messages together (owner ruling 2026-12-23). It is taken by
`takeExchangeEmail` (`src/app-layer/notifications/exchange-email-limit.ts`)
once per email, after the write has committed, so it never produces a 429: past
it the message and its in-app notification still land and only the email is
left out. An email the outbox skips as a duplicate costs nothing. It uses the
mutation tier's counter and fallback, and `RATE_LIMIT_ENABLED=0` does not switch
it off.

### Why the insurance lead tier is per-hour

Every lead sends the operator an email, and the
`@@unique([parcelId, inquirerTenantId])` that once capped one ask per parcel
was dropped on 2026-09-24 so a farmer could re-ask with a corrected land size.
The endpoint previously borrowed `EXCHANGE_INQUIRY_LIMIT` (10 per **minute**),
which permits up to **600 operator emails an hour** from one account — a
per-minute window is simply the wrong shape once repeat asks are legitimate.

20 per hour still covers the real behaviour: a farmer comparing cover across
several parcels, then re-asking on a few after fixing an area. An idempotent
replay counts against it, deliberately — the limit caps requests reaching the
endpoint, and a client retrying in a loop costs the same work whether or not
the row is deduped.

All numbers are sized for normal interactive use — a real user filling
forms or paginating lists is well below every threshold. Scripts and
tests that need higher throughput should use a dedicated API key with
its own rate plan (future work) rather than share the interactive
budget.

## Where each tier lives

| Tier | Source of truth (preset) | Enforcement module | Storage |
|------|--------------------------|--------------------|---------|
| Auth | `src/lib/rate-limit/authRateLimit.ts` | same file | Upstash + memory fallback |
| Mutation | `src/lib/security/rate-limit.ts` (`API_MUTATION_LIMIT`, `EXCHANGE_*`, …) | `src/lib/security/rate-limit-middleware.ts::withRateLimit` → `src/lib/rate-limit/mutationRateLimit.ts` | **Upstash + memory fallback** (Roadmap-5 PR1) |
| Read | `src/lib/security/rate-limit.ts` (`API_READ_LIMIT`) | `src/lib/rate-limit/apiReadRateLimit.ts` | Upstash + memory fallback |

Roadmap-5 PR1 moved the **mutation** tier off its in-process `Map` onto the
same Upstash-Redis + in-memory-fallback pattern the auth/read tiers already
use, so a multi-instance fleet enforces one global budget instead of
`N × preset`. The counter goes through `mutationRateLimit.ts`, which uses a
single `Ratelimit.slidingWindow` op (one Redis round-trip on the hot path) and
falls back to the in-process Map when no Upstash env is configured. All Node
limiters share one client factory (`src/lib/rate-limit/upstashClient.ts`).

The **read** tier was added as part of GAP-17 closure. Pre-GAP-17 the
codebase had only auth + mutation tiers; tenant-scoped GETs were
unprotected. The new tier mirrors `authRateLimit.ts`'s edge-runtime
shape so it works inside the Next.js middleware (which runs on the
Edge runtime and can't import the Node-only `withApiErrorHandling`
wrapper).

## Read-tier scope

The read tier matches **only**:

- **GET or HEAD** — via `isThrottledReadMethod`
  (`src/lib/rate-limit/read-methods.ts`), the one definition all three read
  tiers share. Mutations have their own tier: POST/PUT/PATCH/DELETE on the
  same path go through `API_MUTATION_LIMIT` instead.

  HEAD is charged since #3315. Next implements HEAD on a route that exports
  only GET by running the GET handler in full — `methods.HEAD = handlers.GET`
  in `auto-implement-methods.js` — and drops only the response body, so a HEAD
  does the GET's database reads and, on routes that call a third party, its
  outbound requests. Before #3315 all three read tiers tested
  `method !== 'GET'` and the mutation tier covered POST/PUT/PATCH/DELETE, so a
  signed-in member could send any number of HEADs to any GET route with no
  budget at all — and the two PUBLIC tiers were reachable without signing in.

  **OPTIONS is not charged**, deliberately: Next auto-implements it as a
  static 204 carrying an `Allow` header, so it never reaches a handler and
  charging it would throttle CORS preflights against a read budget.
- **Path starts with `/api/t/`** — i.e. tenant-scoped API routes. Auth
  routes (`/api/auth/*`) have their own Upstash limiter; admin / org
  routes are not currently throttled at this layer.

### Tighter limits inside a GET

`withApiErrorHandling`'s `rateLimit` option covers mutations only. A GET that
costs far more than an ordinary read calls `enforceRateLimit` itself, after
authentication:

| Route | Preset | Keyed by |
|---|---|---|
| `/api/account/export` | `EMAIL_DISPATCH_LIMIT` | caller |
| `/api/t/{tenantSlug}/audit-log/verify` | `AUDIT_VERIFY_LIMIT` (6/min) | farm |

### Exclusions

The following paths are **never** read-throttled, even when they would
otherwise match (`GET /api/...`):

| Path | Reason |
|------|--------|
| `/api/health` | Legacy health probe — operators must keep monitoring access during attacks. |
| `/api/livez` | Modern Kubernetes liveness probe (sibling of `/api/health`). |
| `/api/readyz` | Modern Kubernetes readiness probe. |
| `/api/docs` | Per GAP-17 spec — not a current route, but listing it here means a future docs surface ships unthrottled. |

The exclusion check is **prefix-with-slash match** (`path === excluded ||
path.startsWith(excluded + '/')`), so `/api/health` matches but
`/api/healthcheck` does NOT (defensive against accidentally widening
the exclusion to similar-prefixed paths). There's an explicit test for
this in `tests/unit/api-read-rate-limit.test.ts`.

## Bucketing

The read tier keys by **`(userId, tenantSlug)`**. Two consequences:

- **Per-tenant isolation**: the same user accessing tenant A and
  tenant B has two independent budgets. A runaway tab in tenant A
  cannot starve the user's quota in tenant B.
- **Per-user isolation within a tenant**: 10 users in one tenant each
  get their own 120/min budget. A single bad actor cannot deny
  service to coworkers.

The auth tier runs pre-authentication, so there is no `userId`. It counts a
request under a hash of the session or bearer credential it carries, and under
its address; one carrying nothing is counted under the address alone. The
credential is not verified at that point, so a caller can invent one per
request, and the address ceiling is the part that bounds them. Requests the
first key refuses are not charged to the ceiling, so one client in a retry loop
cannot spend its neighbours' share. Password attempts keep `(IP, ua-hash)` and
the ceiling of ten times it. The mutation tier keys by `userId` because it runs
in-handler after the wrapper has resolved the user.

**A signed-in key carries no address.** A phone changes address through the
day, and while the IP was in the key every change was a fresh budget, so a
limit written "per person" was per person per network. The IP is used only for
a signed-out caller. There is no additional per-IP ceiling for signed-in
traffic: a carrier's shared address carries thousands of unrelated
subscribers, so a ceiling that noticed several accounts on one address would
also refuse a busy village.

**In-memory counters are bounded.** Every limiter's fallback Map is written
through `putCounter` (`src/lib/rate-limit/bounded-store.ts`): past 50,000
counters it drops ended windows, then the longest untouched. The Edge has no
other store in production, so this is the live path there.

## 429 response shape

When the read tier is exhausted, the middleware returns a 429 with:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 47
X-RateLimit-Limit: 120
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1714328400000

{
  "error": {
    "code": "RATE_LIMITED",
    "scope": "api-read",
    "message": "Too many read requests. Retry after 47 seconds.",
    "retryAfterSeconds": 47
  }
}
```

The body **never** contains the IP, userId, or tenantSlug — those are
logged on the server side only. Clients get enough information to back
off intelligently and nothing extra. The `error.code` is stable across
all four tiers (`RATE_LIMITED`); `error.scope` distinguishes them
(`api-read` for this tier; `api-mutation` and `auth` for the others).

## Bypass gates (development & test)

Three env vars short-circuit rate limiting **for local dev and CI**:

| Env var | Effect |
|---------|--------|
| `RATE_LIMIT_ENABLED=0` | Operator override — disables ALL tiers. Never set in production. |
| `AUTH_TEST_MODE=1` | Set by Playwright + the e2e webserver. Skips auth + read tiers (mutation tier respects it via the wrapper). |
| `NEXT_TEST_MODE=1` | Belt-and-braces sibling of `AUTH_TEST_MODE` for the Next.js test build. |

Production cannot disable rate limiting without an explicit
`RATE_LIMIT_ENABLED=0`. Combined with [GAP-13](deployment.md) (Redis
required in production), this means a production deploy that boots at
all has rate limiting available.

## Tuning

If you need to adjust a budget:

1. **Find the preset** in `src/lib/security/rate-limit.ts` — this is
   the single source of truth for the auth-tier numbers (in the file)
   and the mutation/read tier numbers (`API_MUTATION_LIMIT`,
   `API_READ_LIMIT`).
2. **Change `maxAttempts` and/or `windowMs`** with a comment justifying
   the new values. Each preset already has a JSDoc threat-model note;
   keep that pattern.
3. **Re-run the tests**:
   - `tests/unit/api-read-rate-limit.test.ts` — read-tier behaviour
   - `tests/guardrails/api-read-rate-limit.test.ts` — structural shape
   - The mutation-tier tests in the same family

The `tests/guardrails/api-read-rate-limit.test.ts` ratchet specifically
asserts that `API_READ_LIMIT` has a 60-second window — anything longer
silently weakens the gate and would need an explicit ratchet update.

## Operational signals

Every blocked request emits a `warn`-level log line via the
edge-logger:

```
{ "level": "warn", "component": "rate-limit", "scope": "api-read",
  "tenantSlug": "acme-corp", "msg": "API read rate limit exceeded" }
```

The log line **does not include the IP or userId** (PII control). The
request-id stamped by middleware on every response ties the log entry
back to the offending caller for ops-side correlation.

For the auth tier, the same shape applies under
`component: 'rate-limit'` from `src/lib/observability/edge-logger.ts`.

For the mutation tier, the in-handler limiter logs at `debug` for
allowed and `warn` for blocked; same `component: 'rate-limit-middleware'`
namespace.

## Adding a new tier

1. Add the preset to `src/lib/security/rate-limit.ts` with a JSDoc
   threat-model note.
2. Re-export from `src/lib/security/rate-limit-middleware.ts` so the
   security barrel stays consistent.
3. **If applied at the Edge** (middleware): create a new module under
   `src/lib/rate-limit/` mirroring `apiReadRateLimit.ts` (Upstash +
   memory fallback). **If applied in route handlers**: use the
   existing `withRateLimit` wrapper.
4. Wire it into `src/middleware.ts` (Edge) or the relevant route
   handler (Node). Place edge checks AFTER auth gates — see the
   ratchet test for ordering rules.
5. Document the new tier here. Add a row to the table at the top.
6. Add a structural ratchet under `tests/guardrails/` mirroring
   `tests/guardrails/api-read-rate-limit.test.ts`.

## Horizontal scale checklist

A multi-instance deployment is only safe if **shared** rate/abuse state lives
in Redis, not in a per-process `Map`. When adding any counter, decide which
column it belongs in — and if it must be global, back it with the shared
Upstash client.

| State | Module | Backend | Multi-instance correct? |
|-------|--------|---------|-------------------------|
| Auth tier (login/session/csrf) | `authRateLimit.ts` | Upstash + memory fallback | ✅ shared |
| Read tier (tenant GET+HEAD) | `apiReadRateLimit.ts` | Upstash + memory fallback | ✅ shared |
| Mutation tier (`API_MUTATION_LIMIT`, `EXCHANGE_*`, MFA verify, invites, …) | `mutationRateLimit.ts` | Upstash + memory fallback | ✅ shared (Roadmap-5 PR1) |
| Credentials backoff | `credential-rate-limit.ts` | Upstash + memory fallback | ✅ shared |
| **Progressive login lockout** (Epic A.3) | `rate-limit.ts` | Upstash blob + memory fallback | ✅ shared (Roadmap-5 PR1) |
| AI generation quota | `aiRateLimit.ts` | Upstash + memory fallback | ✅ shared |
| Audit-stream per-tenant buffers | `audit-stream.ts` | in-process, **per-process BY DESIGN** | ⚠️ intentionally local |

**Why the audit-stream buffers stay local.** Each instance batches the audit
rows *it* committed and flushes them to the tenant SIEM independently. The
buffer is a delivery accelerator, not shared authority — the audit row is
already committed to Postgres before it enters the buffer, and every batch
carries a deterministic idempotency key (`X-Inflect-Batch-Id`) so a SIEM
dedupes across instances. Centralising it in Redis would add a network hop and
a new failure mode for zero correctness gain. On shutdown each instance drains
its own buffer (Epic E.3 graceful shutdown). **Do not migrate it.**

**Fallback contract.** With no `UPSTASH_REDIS_REST_*` env (or
`RATE_LIMIT_MODE=memory`), every shared limiter degrades to the in-process Map
— a single-node self-host stays zero-config and correct. The chosen backend is
logged once at boot (`rate-limit.backend`). Multi-instance operators MUST set
the Upstash env, or each instance enforces only its fraction of every budget.

## Cross-references

- **Production prerequisites**: [`docs/deployment.md`](deployment.md) — Redis is required (GAP-13).
- **Auth-tier details**: [`docs/auth.md`](auth.md) — login flow + brute-force protection.
- **Service-level objectives**: [`docs/slos.md`](slos.md) — production targets these limiters defend.


## The SCIM tier (2026-08-19)

`/api/scim/` is a public path at the Edge — a SCIM bearer is an opaque hashed
token and the Edge has no database, so the handler authenticates instead (see
`docs/epic-c-security.md`). Until then these routes had **no** tier at all: the
read tier requires an `/api/t/` prefix, and the mutation tier lives in
`withApiErrorHandling`, which the SCIM handlers do not use.

**Two buckets, and the per-IP one is not about guessing.** The tokens are 256
bits of `randomBytes`, so brute force was never the threat. What the per-IP
ceiling actually buys is bounded cost from an unauthenticated caller:
`authenticateScimRequest` hits the database and emits a `logger.warn` on every
unknown or revoked token, so without a ceiling an anonymous client can generate
unbounded query load and unbounded log volume. Per-bearer alone cannot do that
job, because a caller sending a different value each request lands in a fresh
bucket every time.

600 vs 300 is deliberate: Entra egresses several tenants' syncs from one
Microsoft IP pool, so the ceiling must fit more than one legitimate sync.

The presented bearer is **hashed** into the rate-limit key — a rate-limit key
reaches Redis and logs, and a live provisioning credential must not.

Bypass and mode flags are the shared ones (`RATE_LIMIT_ENABLED=0`,
`RATE_LIMIT_MODE=memory`). Fail-open on backend error, like the read tier: an
Upstash outage must not take provisioning down.
