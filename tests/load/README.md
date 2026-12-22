# Load tests (k6)

Closes GAP-11. The three scenarios in this directory exercise our
highest-traffic authenticated paths against documented SLOs.

> **Read [`docs/slos.md`](../../docs/slos.md) first** — that doc owns
> the performance targets. Each k6 metric here maps to one of the four
> SLOs defined there; the threshold tables below are the *load-test
> regression gates* (looser than the production SLOs by a calibrated
> margin) not the SLOs themselves. The "Load-Test Validation of SLOs"
> section in `docs/slos.md` is the canonical reference for: the
> scenario→SLO mapping, why the k6 thresholds are looser than
> production, and the operating procedure when a smoke or baseline
> fails.

## Scenarios

| File              | What it measures                                                            |
| ----------------- | --------------------------------------------------------------------------- |
| `auth.js`         | Cold-start NextAuth credentials login throughput + p95 latency.             |
| `lists.js`        | Steady-state authenticated list reads (practices / evidence).        |
| `mutations.js`    | Authenticated mutations: practice creation + multipart evidence upload.      |
| `realtime-streams.js` | Concurrent SSE streams held open on `/api/me/stream` + TTFB under load. |
| `realtime-delivery.js` | DM **delivery** p95: write → frame on an already-open stream (#2881). Needs the `xk6-sse` binary, which `load-test.yml` builds. |
| `dashboard-home.js` | The person blocks on «Табло» (P10.4): one read for «Чакат отговор» and «Активни теми», p95 < 500ms, and no block `unavailable` under load. Scenario `home`. |

- `realtime-streams.js` and `realtime-delivery.js` answer DIFFERENT
  questions and neither subsumes the other. The first measures stream
  OPEN TTFB while N streams are held; the second measures the time from a
  write to the frame arriving on a stream already open. P8.9's exit
  criterion is the second, and until #2881 nothing asserted it — which in
  a phase note reads as satisfied once the phase closes. They are kept
  separate because a scenario doing both would make neither figure
  interpretable at its own concurrency: delivery is deliberately 25 pairs
  (a latency), streams is a thousand (a capacity).
  **`realtime-delivery.js` runs only under the `xk6-sse` binary** and
  fails at its `k6/x/sse` import under stock k6, which is the failure mode
  worth having over one that measures something else.
- `auth.js` opens a fresh cookie jar per iteration so every iteration is
  a real cold login (csrf → callback/credentials → session).
- `lists.js` logs in once in `setup()` and shares the session cookie via
  the setup→default data channel, re-attaching it on every request, so
  we measure the list-read path and not the auth path again. **Do not
  "simplify" this to a per-VU login that trusts the jar — k6 resets the
  cookie jar between iterations while module state survives them, which
  is how this file spent its whole life 401-ing on every iteration
  after the first.**

`auth.js` and `lists.js` each run TWO scenarios sequentially — a 1-VU
`latency` regime that gates the p95 budgets, and a ramping `saturation`
regime that gates error rate and a throughput floor. See
[Two regimes](#two-regimes) below.
- `mutations.js` does a single global login in `setup()` and shares the
  session cookie across all VUs via the data channel; bcrypt is paid
  once, the iteration loop is purely write-path work. Every created
  row carries a `[loadtest-<runId>-vu<N>-it<M>]` tag prefix so cleanup
  is straightforward (see [Cleanup after local runs](#cleanup-after-local-runs)).

## Prerequisites

### Install k6

k6 is a Go binary, not an npm package. Pick one:

```bash
# macOS
brew install k6

# Debian / Ubuntu
sudo gpg -k && sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt update && sudo apt install k6

# No-install — static binary
curl -sSL https://github.com/grafana/k6/releases/download/v0.55.0/k6-v0.55.0-linux-amd64.tar.gz | tar xz
./k6-v0.55.0-linux-amd64/k6 version
```

CI installs k6 via `grafana/setup-k6-action` — see
`.github/workflows/load-test.yml`.

### Bring up a target server

The scripts default to `http://localhost:3006` (the port `npm start`
uses with the production build, matching Playwright's E2E config).

```bash
# Reset the DB to known seed state (4 practices, etc.)
npm run db:reset

# Start the server with the load-test escape hatches enabled.
# AUTH_TEST_MODE=1 disables the progressive lockout policy (3/5/10
# fail tiers) so bcrypt can stay the bottleneck.
# RATE_LIMIT_ENABLED=0 disables the API rate-limit middleware so
# endpoint latency reflects the auth + DB path, not the limiter.
AUTH_TEST_MODE=1 RATE_LIMIT_ENABLED=0 PORT=3006 npm start
```

Wait until `curl -fsS http://localhost:3006/api/health` returns 200.

## Running the baselines

The standard 50 / 100 / 200 VU runs:

```bash
# auth scenario
npm run load:auth:50
npm run load:auth:100
npm run load:auth:200

# list scenario
npm run load:lists:50
npm run load:lists:100
npm run load:lists:200

# mutation scenario
npm run load:mutations:50
npm run load:mutations:100
npm run load:mutations:200

# CI smoke profile (10 VUs, 30s — same shape PR CI runs)
npm run load:mutations:smoke

# quick sanity check (5 VUs, 30s, auth + lists)
npm run load:smoke
```

Or directly:

```bash
k6 run -e VUS=100 -e DURATION=2m tests/load/auth.js
k6 run -e VUS=100 -e DURATION=2m tests/load/lists.js
```

Override host or credentials:

```bash
k6 run \
  -e BASE_URL=https://staging.example.com \
  -e LOAD_TEST_EMAIL=loadtest@example.com \
  -e LOAD_TEST_PASSWORD='…' \
  -e LOAD_TEST_TENANT=loadtest-corp \
  -e VUS=200 -e DURATION=2m \
  tests/load/lists.js
```

## Two regimes

`auth.js` and `lists.js` each run two scenarios, **sequentially** — the
saturation one has a `startTime` past the end of the latency one, so
they never overlap:

| Regime       | Profile                  | Measures                       | Gates |
|--------------|--------------------------|--------------------------------|-------|
| `latency`    | 1 VU, no think-time      | service time — nothing queues  | the p95/p99 budgets |
| `saturation` | ramping VUs + think-time | capacity, behaviour under overload | error rate, check rate, throughput floor |

**Why:** a latency threshold on a saturated system measures the arrival
rate the script chose, not the code. `bcryptjs` is pure JS on the Node
main thread, so a login costs ~405ms of single-thread CPU and one
process tops out at ~2.4 logins/s no matter how many cores it has. The
nightly's 25 VUs offer ~25 logins/s — ~10x capacity — so p95 settles at
≈ VUs / capacity ≈ 10s however fast the login path is.

That is not hypothetical. `auth.js` asserted `p95 < 1500ms` across the
whole ramp and failed **40 consecutive nightly runs** with 100% of
checks passing and zero HTTP failures; CI measured p95 8.62s. The gate
was ~7x outside the implementation's physical capacity. Uncontended,
the same login measures p95 ~794ms **on a dev box** (CI: ~355ms mean
p95 across 11 nightlies — see the threshold table below). The 794 is
kept because it is what the 8.62s contended figure was measured
against; the contrast is the point.

Two rules follow:

1. **Tag every latency threshold `regime:latency`.** An untagged one
   spans both scenarios and re-creates the bug.
2. **Never gate latency on `regime:saturation`.** Gate throughput
   (a `count` over the fixed window) and error rate there instead.

Capacity floors are **collapse detectors, not precision gates** — two
back-to-back runs on one dev box returned 176 then 113 completed logins
purely because the host's load average climbed, so a tight floor would
just be a new flaky red. They sit at ~30% of the observed line;
precision lives in the summary artifact.

## What the nightly artifacts actually showed (2026-08-21)

Eleven consecutive nightly runs (2026-08-10 → 08-20) were downloaded and
parsed. Two things came out of that, and neither was visible from the
pass/fail status alone.

### The 2026-08-10 `lists` failure, and its recurrence

Run `31357197165` failed the read-path gate hard: `http_req_failed{type:list}`
**0.670**, `list_success_rate` **0.330** — 2,065 of 6,252 list requests
errored, while `auth` in the same run was completely clean. So it was not a
platform-wide outage; the read path specifically was returning errors.

It was recorded at the time as "has not recurred". **That is not accurate.**
The most recent run in the set, `32330454008` (2026-08-20), shows
`http_req_failed{type:list}` **0.0018** — 11 failures in 5,964 requests. The
nine runs between the two are exactly 0.000. So the read path is not
reliably clean; it is *usually* clean, with a small failure rate that
reappeared below the 1% gate and therefore below notice.

"Not recurred" and "recurred under the threshold" are different claims, and
only the second one is true. Whether 0.18% warrants action is a judgement —
but it should be made against the number, not against a green tick.

### Four correctness gates that had never run

`auth.js` and `lists.js` declared thresholds like
`'checks{check:login_ok}': ['rate>0.99']` and tagged the corresponding
`check()` with `{ check: 'login_ok' }`.

**`check` is a tag k6 sets itself**, to the individual check's *name*. A user
tag with the same key does not survive, so those sub-metrics received no
samples — and k6 **passes a threshold that has no samples**:

| metric | samples per run | threshold |
|---|---|---|
| `checks` (parent, `auth.js`) | 2,340 | — |
| `checks{check:csrf_ok}` | **0** | ok |
| `checks{check:login_ok}` | **0** | ok |
| `checks{check:session_ok}` | **0** | ok |
| `checks` (parent, `lists.js`) | 12,000–22,000 | — |
| `checks{check:evidence_ok}` | **0** | ok |

Zero in all eleven runs, green in all eleven runs. Writing the guard for it
found the same defect in `ag-inventory-pagination.js`, `ag-parcel-list.js`
and `mutations.js` — **all five load scripts**, seven gates in total.

Fixed by renaming the tag key to `check_group`, plus a floor that fails when
a tag stops binding.

**The first attempt at that floor was wrong, and is worth recording.** It put
`count>0` on the `checks{…}` thresholds themselves. `checks` is a **Rate**, and
k6 permits only `rate` on a Rate — so every load script became a hard parse
error, k6 exited at init, and the Load Smoke job stopped running entirely. It
took `main` red across three consecutive merges before anyone noticed, because
the job is `if: github.event_name == 'push'` and structurally cannot run on a
pull request.

The justification for shipping it unverified was that *"k6 is not installable
in this dev loop"*. **That was false and was never tested** — k6 is a single
static binary from GitHub releases; fetching and running it takes under a
minute, needs no root and no package manager.

The floor now lives on a `check_runs` **Counter**, which works for a
structural reason rather than by luck. Measured locally with k6 v1.4.0:

```
checks{check_group:never_tagged}   ✓ 'rate>0.99'  rate=0.00%
check_runs{check_group:unbound}    ✗ 'count>0'    count=0
```

A submetric is created lazily from its threshold, so with no matching samples
there is no sink and k6 skips it — a zero-percent rate passes a >99% gate. A
custom metric is registered at **init**, so its sink always exists with a
defined value, and an unbound tag leaves it at 0 and fails.

`tests/guards/k6-threshold-binding.test.ts` holds all of it, including an
aggregation table measured per (metric type, method) pair rather than recalled.
It **runs on pull requests**, which is the point: Load Smoke cannot.

**This also corrects a claim made earlier the same day.** The budget
re-validation note said "all 143 auth threshold results reported ok". True,
and misleading: 33 of those 143 were these vacuous gates. The 110 that
carried data all reported ok, and the latency figures are unaffected — they
come from `http_req_duration`, which was always populated.

## Thresholds

A run **fails** (non-zero exit) if any of these are crossed.

### `auth.js`

| Metric                                | Budget          | Why                                         |
| ------------------------------------- | --------------- | ------------------------------------------- |
| `http_req_failed{step:csrf}`          | `rate < 1%`     | CSRF is a flat read; should never 5xx.      |
| `http_req_failed{step:login}`         | `rate < 1%`     | Login SLO ceiling.                          |
| `http_req_failed{step:session}`       | `rate < 1%`     | Session check must be reliable.             |
| `http_req_duration{regime:latency,step:csrf}`    | `p95 < 500ms`  | Flat read. CI p95 3.0–4.7ms.     |
| `http_req_duration{regime:latency,step:login}`   | `p95 < 1500ms` | Bcrypt bound. CI p95 295–404ms.  |
| `http_req_duration{regime:latency,step:login}`   | `p99 < 2500ms` | Tail of the uncontended login. CI p99 301–432ms. |
| `http_req_duration{regime:latency,step:session}` | `p95 < 500ms`  | JWT verify only. CI p95 5.6–8.6ms. |
| `auth_full_login_ms{regime:latency}`             | `p95 < 2000ms` | E2E login. CI p95 303–413ms.     |
| `auth_full_login_ms{regime:latency}`             | `p99 < 3000ms` | Tail of the full transaction.    |

The `Measured:` figures here were dev-box numbers until 2026-08-20;
they are now the observed range across 11 consecutive nightly CI runs
(2026-08-10 → 08-20). **These budgets are SLO-conformance gates, not
regression detectors** — they sit on the numbers `docs/slos.md`
publishes, deliberately, rather than being fitted to CI. See
`docs/slos.md` → "Re-validated against CI" for the full table and the
accepted sensitivity limit.
| `auth_success_count{regime:saturation}`          | `count > floor`| Capacity collapse detector.      |
| `checks{check:csrf_ok}`               | `rate > 99%`    |                                             |
| `checks{check:login_ok}`              | `rate > 99%`    |                                             |
| `checks{check:session_ok}`            | `rate > 99%`    |                                             |

Every latency budget carries `regime:latency`. That tag is load-bearing
— see [Two regimes](#two-regimes).

### `mutations.js`

| Metric                                       | Budget          | Why                                  |
| -------------------------------------------- | --------------- | ------------------------------------ |
| `http_req_failed{op:create_practice}`         | `rate < 2%`     | Mutation error budget.               |
| `http_req_failed{op:upload_evidence}`        | `rate < 2%`     |                                      |
| `http_req_duration{op:create_practice}`       | `p95 < 1500ms`  | One INSERT + audit log.              |
| `http_req_duration{op:create_practice}`       | `p99 < 3000ms`  |                                      |
| `http_req_duration{op:upload_evidence}`      | `p95 < 2000ms`  | File write + 2 INSERTs + audit.      |
| `http_req_duration{op:upload_evidence}`      | `p99 < 4000ms`  |                                      |
| `mutation_loop_ms`                           | `p95 < 3000ms`  | Full create+upload+sleep loop.       |
| `checks{check:control_created}`              | `rate > 98%`    |                                      |
| `checks{check:evidence_uploaded}`            | `rate > 98%`    |                                      |

Mutation thresholds are slightly looser than read thresholds because
RLS + audit + encryption add real variance, and the smoke profile
(10 VUs × 30s) yields ~200 samples per op — a single retry can move
the rate noticeably.

### `lists.js`

| Metric                                       | Budget          | Why                                  |
| -------------------------------------------- | --------------- | ------------------------------------ |
| `http_req_failed{type:list}`                 | `rate < 1%`     | Read-path error budget.              |
| `http_req_duration{regime:latency,endpoint:practices}` | `p95 < 800ms`  | Paginated list w/ auth + RLS. Measured: 94.6ms. |
| `http_req_duration{regime:latency,endpoint:practices}` | `p99 < 2000ms` |                             |
| `http_req_duration{regime:latency,endpoint:risks}`    | `p95 < 800ms`  | Measured: 68.3ms.           |
| `http_req_duration{regime:latency,endpoint:risks}`    | `p99 < 2000ms` |                             |
| `http_req_duration{regime:latency,endpoint:evidence}` | `p95 < 800ms`  | Measured: 49.0ms.           |
| `http_req_duration{regime:latency,endpoint:evidence}` | `p99 < 2000ms` |                             |
| `list_iterations{regime:saturation}`         | `count > floor` | Capacity collapse detector.         |
| `list_success_rate`                          | `rate > 99%`    | Aggregate.                           |
| `checks{check:practices_ok}`                  | `rate > 99%`    |                                      |
| `checks{check:risks_ok}`                     | `rate > 99%`    |                                      |
| `checks{check:evidence_ok}`                  | `rate > 99%`    |                                      |
| `http_req_failed{step:login}`                | `rate < 5%`     | Once-per-VU warm-up; 5% is generous. |

These are starting budgets calibrated for the seed dataset (~4 practices,
~4 risks). When running against a heavier seed or a populated tenant
expect the list p95 to drift up — re-baseline before tightening.

> **Dev server vs production build.** The thresholds are calibrated
> for `npm start` against a production build (the same shape CI runs).
> If you point the scripts at `npm run dev` you'll see p95 latency
> 5-10× higher because Next.js compiles each route on its first hit;
> that's a property of dev mode, not a regression. For a sanity-only
> smoke against the dev server, expect threshold breaches on
> `http_req_duration{*}` while every check still passes (200 OK,
> JSON shape valid). The error shape will look like:
> `error msg="thresholds on metrics 'http_req_duration{...}' have
> been crossed"` — that's the SUT, not the script.

## Cleanup after local runs

`mutations.js` writes real rows. Every one is tagged with
`[loadtest-<runId>-...]` in the title/name field so you can identify
and bulk-delete them.

In CI this is a non-issue — the postgres service container is
recreated per workflow run, so tagged rows never accumulate across
runs. For repeated local runs, either:

```bash
# Clean reset (also reseeds — slow but bullet-proof):
npm run db:reset

# Or surgical delete via raw SQL (skip Prisma's soft-delete middleware
# which would only set deletedAt):
psql "$DATABASE_URL" <<'SQL'
DELETE FROM "Evidence"   WHERE title LIKE '[loadtest-%';
DELETE FROM "Practice"   WHERE name  LIKE '[loadtest-%';
DELETE FROM "FileRecord" WHERE "pathKey" LIKE '%loadtest-%';
SQL
```

`/practices/[id]` and `/evidence/[id]` don't expose HTTP DELETE
handlers (and `/purge` requires `deletedAt` first), so HTTP-only
cleanup isn't possible. The SQL above is the supported path.

## Result artifacts

Each run writes a JSON summary to `tests/load/results/`:

- `auth-summary.json`
- `lists-summary.json`
- `mutations-summary.json`

The directory is gitignored; the CI workflow uploads it as an artifact.

## Configuration knobs

| env / flag              | default                  | what it does                                     |
| ----------------------- | ------------------------ | ------------------------------------------------ |
| `BASE_URL`              | `http://localhost:3006`  | Target host.                                     |
| `LOAD_TEST_EMAIL`       | `admin@acme.com`         | Login email.                                     |
| `LOAD_TEST_PASSWORD`    | _(see `prisma/seed.ts`)_ | Login password — matches the seeded demo users.  |
| `LOAD_TEST_TENANT`      | `acme-corp`              | Tenant slug for `/api/t/<slug>/…`.               |
| `VUS`                   | `50`                     | Target concurrency.                              |
| `DURATION`              | `2m`                     | Steady-state duration.                           |
| `RAMP_UP`               | `30s`                    | 0 → VUS ramp.                                    |
| `RAMP_DOWN`             | `15s`                    | VUS → 0 ramp.                                    |
| `RUN_ID`                | `local-<timestamp>`      | Tag prefix on `mutations.js` rows for cleanup.   |
| `STREAM_HOLD`           | `45s`                    | `realtime-streams.js` only: how long a VU holds its stream. |
| `SETUP_TIMEOUT`         | `15m`                    | `realtime-streams.js` / `realtime-delivery.js`: budget for N serial logins. |
| `PAIRS`                 | `25`                     | `realtime-delivery.js` only: conversations measured; needs `--pairs` seeded. |
| `DELIVERY_TIMEOUT_MS`   | `10000`                  | `realtime-delivery.js` only: how long one iteration waits for its frame. |
| `LOAD_SEED_CONFIRM`     | _(none — required)_      | Typed phrase `scripts/seed-load-streams.ts` demands. |

## Adding a new scenario

1. Drop `tests/load/<name>.js`. Reuse `lib/config.js` and `lib/auth.js`.
2. Define a single scenario in `options.scenarios` with `executor:
   'ramping-vus'` and the same stage shape (`rampUp`, `duration`,
   `rampDown`) so the suite stays consistent.
3. Add real thresholds. **No script ships without thresholds** — a
   "load test" with no pass/fail gates is just a benchmark, not a
   regression detector.
4. Add a `load:<name>` script to `package.json` mirroring the existing
   `load:auth` / `load:lists` entries.
5. Add it to the `scenario` choice list in
   `.github/workflows/load-test.yml`. `tests/guards/load-script-routes-exist.test.ts`
   fails if a script is named by no workflow — a script nothing runs cannot
   fail, which is how `lists.js` sat broken. If the scenario's real scale
   cannot run on a CI runner, wire a small profile anyway (see
   `realtime-streams.js`) rather than taking the exemption.

## `realtime-streams.js` — the one that needs 1,000 accounts

P7.10 (#1999) asks for **1,000 streams at p95 ≤ 1s on the throwaway VM**.
Three things about this scenario are different from every other one here,
and all three follow from the route rather than from taste.

**It needs one account per VU.** `/api/me/stream` caps streams at three per
*person* — `acquireStreamSlot` keys on the user with no tenant term, which is
what makes "3 streams per user" true for somebody who belongs to three farms.
So the usual shape (N VUs behind one login) would hold three streams and take
N−3 refusals, and a refusal is a **204**, not an error. The run would have
gone green having measured three streams. 1,000 concurrent streams therefore
needs at least 334 distinct people; this uses 1,000.

**It needs the feature flag on.** `notifications.sse` is default-OFF and a
disabled channel answers 204. With the flag off every sample is a refusal and
`stream_ttfb` has no samples at all — and k6 **skips a threshold whose metric
has no sink**, so the run would report a pass on an empty metric. That is why
`stream_refused_204` is thresholded at `count==0`: it is the assertion that
the run measured anything.

**It does not run on the production VM.** The production host is `e2` class and
shared with the playerz stack, so a number from there measures contention with
another product and the run could affect a live service. `BASE_URL` has no
default and the seeder refuses without a typed confirmation phrase.

### One command at each end

```bash
# 1. On the throwaway VM — 1,000 accounts in their own tenant, flag on.
LOAD_SEED_CONFIRM='yes-this-is-a-throwaway-vm' \
LOAD_TEST_PASSWORD='<pick one>' \
  npx tsx scripts/seed-load-streams.ts --users 1000 --enable-flag

# 2. The run.
BASE_URL=http://<vm>:3006 LOAD_TEST_PASSWORD='<the same one>' \
  k6 run -e VUS=1000 tests/load/realtime-streams.js

# 3. Put the database back — deletes exactly what step 1 recorded and
#    restores notifications.sse to its prior state.
LOAD_SEED_CONFIRM='yes-this-is-a-throwaway-vm' \
  npx tsx scripts/seed-load-streams.ts --teardown
```

Seeding writes `.load-streams-seed.json` (gitignored) so teardown deletes what
it recorded rather than pattern-matching its way through a database, and so the
flag goes back to whatever it was — including *absent*.

### What a pass does and does not claim

`stream_ttfb` is `http_req_waiting` on a stream opened while ~VUS others are
held, so a pass means **a thousand streams can be held and a new one still
opens in under a second**. It does **not** mean event delivery stays under a
second at that population: measuring that needs an SSE client that reads frames
while k6 keeps the VU busy (xk6-sse), a binary this repo does not build.

### The nightly runs it at 25 VUs, which is not the criterion

`load-test.yml` seeds 25 accounts and runs this scenario on the nightly `both`
path. 25 VUs on a 2-vCPU shared runner is not a number worth recording — it is
there because of the failure this directory's route guard was written about:
`lists.js` sat broken for months because nothing executed it. The nightly
proves the script, the seeder and the login flow still work; the criterion's
thousand comes from the VM.

## `channel-feed.js` — the 2,000-member channel

P9.10 (#2944) asks for **a 2,000-member channel at p95 ≤ 2s**. The 2,000 is
the channel's SIZE, not the reader count: `ChannelMembership.userId` has no
relation to `User`, so `scripts/seed-load-channels.ts` writes 2,000 membership
rows and no accounts, and the readers are the VUs logging in as the seeded
default user.

**Measured: p95 262.3ms over 13,935 round trips, 0 refusals** — run
43849674970 (2026-11-16, commit `f4720ef73`), 50 VUs for 2 minutes against a
2,000-member channel with 500 posts, on the workflow's own runner. The trip
count is printed beside the percentile and thresholded (`count>=200`) because
a p95 over four requests looks identical to one over four thousand.

**It never runs against production, and the script refuses to.** `setup()`
throws before logging in when `BASE_URL` names `agrent.bg`, the production
VM's sslip.io name or its address — the same 2-vCPU host carries another live
product, so a read loop there measures contention and costs somebody else's
users. That refusal is executed by
`tests/guards/load-channel-feed-refuses-production.test.ts`. The SEEDER's guard
is a typed phrase rather than a hostname, because the throwaway VM's database
is restored from a production dump and no connection string tells them apart.

### Where it runs

- **The load-test workflow** (the usual way): dispatch `Load Test (k6)` with
  `scenario: channels`. Postgres is a service container on the runner, so the
  whole stack is created and discarded with the job; the seeder enables
  `social.channels`, and teardown deletes the channel by id and restores the
  flag. The nightly `both` path does NOT include `channels`.
- **A throwaway VM** — never the `agrent` instance:

```bash
# 1. On the throwaway VM — a 2,000-member channel, flag on, prior state recorded.
LOAD_SEED_CONFIRM='yes-this-is-a-throwaway-vm' \
  npx tsx scripts/seed-load-channels.ts --members 2000 --posts 500 --enable-flag
#    → prints CHANNEL_ID=ch-load-p910-…

# 2. The run, from anywhere that can reach the VM.
BASE_URL=http://<throwaway-vm>:3006 \
  k6 run -e VUS=50 -e DURATION=2m -e CHANNEL_ID=ch-load-p910-… tests/load/channel-feed.js

# 3. Put the database back — deletes the channel by id, restores the flag.
LOAD_SEED_CONFIRM='yes-this-is-a-throwaway-vm' \
  npx tsx scripts/seed-load-channels.ts --teardown
```

### What a pass does and does not claim

It claims the FEED READ stays under 2s with 2,000 members behind it. It says
nothing about the write side, which is not a latency question but a cost one:
that a post's statement count, publishes and push jobs do not grow with the
member count is `tests/integration/p9-10-channel-fanout-cost.test.ts`, which
runs in every PR's integration tier rather than on dispatch.

## Why these scenarios

GAP-11 called out `auth` and `lists` as the highest-leverage starting
points: every authenticated user hits both on every session. The auth
scenario gates regressions in the credentials path (most common
production load: thundering-herd login at the start of the workday).
The lists scenario gates regressions in the three highest-traffic
read endpoints.

The mutations scenario closes the second half of GAP-11 — practice
creation and multipart evidence upload are the two write paths most
likely to introduce a latency cliff (RLS, audit trail, encryption,
storage). It runs at three scales (50/100/200 VUs) for full baselines
plus the **10 VUs × 30s smoke profile executed by the `Load Smoke (k6)`
job in `.github/workflows/ci.yml`**. That job is `if: github.event_name
== 'push'` — main-push only, and structurally unable to run on a pull
request, as the threshold-binding section above records at length. This
paragraph used to call it "PR CI … on every pull request", which is the
claim that makes a main-only gate read as a merge gate. The smoke
profile is nevertheless sized to a PR budget (~5 min job total) while still producing ~200 samples per op —
enough for p95 to be meaningful and catch obvious regressions before
merge without being flaky.

For the full SLO framing — which production SLO each k6 metric
validates, why the k6 budgets are deliberately looser than the
production p95 < 500ms target, what to do when a CI smoke or full
baseline breaches a threshold — see the **Load-Test Validation of
SLOs** section in [`docs/slos.md`](../../docs/slos.md).
