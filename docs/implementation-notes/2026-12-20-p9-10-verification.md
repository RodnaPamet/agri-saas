# 2026-12-20 — P9.10 re-verified against main, and the one criterion nobody had measured

Refs #1200. #2944 (P9.10) closed on 2026-11-16 with four criteria built. This
pass checked each against main as it stands and built only what was missing.
One thing was: **the fan-out cost of a post had a standing rule in #1200 and no
executing check.**

## Design

### What each criterion stood on, measured

| criterion | where it lives | state found |
|---|---|---|
| non-member / banned / forged author cannot post; outsider reads | `p9-10-access-property.test.ts` (biconditional, 240 pairs, four controls) + `p9-1-channels-rls.test.ts` (per-rule cases with positives) | present, runs under `INTEGRATION_REQUIRE_DB=1` in the `test` job |
| one publish per post; no per-member reads; batched mention push | `query-shape-guardrails` D1 only — **a source-text rule** | **missing as a cost property** — added |
| 2,000-member channel at p95 ≤2s | `tests/load/channel-feed.js`, `load-test.yml` `scenario: channels` | built; **measured** in run 43849674970 and never recorded; no production refusal in the script |
| card-health red on an empty population | `scripts/ci/check-card-health.mjs`, `card-health.yml` | present; drilled below |
| every removal and auto-hide explained | `p9-10-every-removal-explains.test.ts` (per `REMOVABLE_SUBJECT_KINDS`), `p9-3d-channel-auto-hide.test.ts` (statement queued, action line is prose) | present |

### The fan-out test counts STATEMENTS, not source

D1 asks whether a Prisma read sits lexically inside a loop. #1200's rule is
about cost — a post to a 2,000-member channel must not cost more than a post to
a 5-member one — and a per-member read one hop away (a helper called in a
`for`, a `Promise.all(members.map(…))`) passes D1 and breaks the property.

`p9-10-channel-fanout-cost.test.ts` spies `pg.Client.prototype.query` — where
both `Pool.query` and a checked-out client land — around ONE usecase call, and
compares across channel size and mention count. Measured on the first run:

| call | 6 members | 2,000 members |
|---|---|---|
| ordinary post | 8 statements, 0 publishes, 0 jobs | 8, 0, 0 |
| post mentioning 5 | 14 statements, 5 publishes, 5 jobs | 14, 5, 5 |
| feed read | 9 statements | 9 |

and 1 mention vs 5 at 2,000 members: 14 vs 14 statements, 1 vs 5 jobs.

**"One publish per post" is ZERO for an ordinary post in this design**, and
that is better than the rule asks rather than a deviation from it. There is no
channel-topic broadcast: `queueChannelActivityNotify` publishes on
`channel-activity:<userId>` for the people a post is FOR — up to five mentions
and a reply's parent author — so a post's fan-out is bounded by 6 whatever the
channel's size. The test asserts exactly that, and spies the tenant and person
bus addresses too, so a broadcast moved to another address cannot read as "no
fan-out".

### The card-health drill

`check-card-health.mjs` run against a local stub serving each state, then
against production's public `readyz` (the scheduled probe's own target, a
read-only GET):

| served | verdict | exit |
|---|---|---|
| `ok` with `kindsConsidered: 0` — **the empty population** | UNAUDITED | 1 |
| `never_recorded` | UNAUDITED | 1 |
| no `capabilities.cardHealth` | UNAUDITED | 1 |
| `service: inflect-compliance` | UNAUDITED | 1 |
| `stale` | UNAUDITED | 1 |
| non-JSON 503 | UNAUDITED | 1 |
| unreachable host | UNAUDITED | 1 |
| `cards_missing` | MISSING | 1 |
| `ok`, 4 kinds | clean | 0 |
| **production, 2026-12-20** | **clean — 4 kinds considered, 1 dormant** | 0 |

The workflow runs the script as a plain step with no `continue-on-error`, so a
non-zero exit fails the job, and `Card Health` is on `ci-failure-issue.yml`'s
watched list, so a red run files an issue. The ten most recent scheduled runs
(2026-12-11 → 12-20) are green. The capability reports a dormant COUNT and
does not name the kind; EVENT is the one with no producer until #3078, so it is
the expected candidate, but the reading does not prove it.

## Files

| file | role |
|---|---|
| `tests/integration/p9-10-channel-fanout-cost.test.ts` | statements / publishes / jobs per post, 6 vs 2,000 members, 1 vs 5 mentions; instrument control |
| `tests/load/channel-feed.js` | `setup()` refuses a production `BASE_URL` before the login |
| `tests/guards/load-channel-feed-refuses-production.test.ts` | EXECUTES that refusal over real URLs, both directions |
| `tests/load/README.md` | the channels scenario: measured result, where it may run, the three commands |
| `docs/implementation-notes/2026-11-16-p9-10-hardening.md` | its "not claimed" k6 line struck, pointing here |

## Decisions

- **Counted at the driver, not with Prisma's `$on('query')`.** That event
  needs `log: ['query']` at client construction, and the app's client is built
  once in `@/lib/prisma`; counting there would mean a test-only branch in
  production code. The driver spy sees the same statements and needs none.

- **The instrument is proved before it is trusted.** A spy that counts
  nothing reports every comparison equal, `0 === 0`. So the first case asserts
  a real call is non-zero and a deliberate loop of 7 reads moves the count by
  ≥7. Without it "flat" and "blind" are the same reading.

- **Equality, not a budget.** The assertions are `large === small` and
  `five === one`, never `≤ 20`. A budget absorbs a regression until it is
  large; equality fails on the first extra statement, and the printed numbers
  (`[p9-10-fanout]` lines, collected into the step summary) are the record.

- **Mutation-proved against the usecase, three ways**, each restored after:
  a per-recipient `findUnique` for `uiLanguage` (the N+1 the push half's
  docblock names) fails the batching case; a per-member read loop in
  `reachableTargets` fails three cases; making every member a target — the
  broadcast — fails three cases on publishes and jobs.

- **The k6 refusal is a hostname check, and the seeder's deliberately is
  not.** The seeder's database cannot be told from production by its
  connection string (the throwaway VM is restored from a production dump), so
  it takes a typed phrase. The k6 TARGET can: production is reached by exactly
  the names in the live Caddy block, and a throwaway VM by its own. The pattern
  is anchored on a label boundary, so `notagrent.bg` and
  `agrent.bg.example.test` are allowed — the guard asserts both.

## What is NOT claimed

- The k6 number against a 2,000-member channel on a VM of production's class.
  262.3ms is from a GitHub runner, where Postgres is a service container on
  the same machine. That run satisfies the criterion as written; it is not a
  capacity statement about the `agrent` host, which shares two vCPUs with
  another product and must not be loaded to find out.
- Anything about the EVENT card. #3078 is being built separately; today
  card-health reports one kind dormant of the four it considered, which is the
  reading EVENT would give with no producer — the record carries a count, not
  the kind's name.
