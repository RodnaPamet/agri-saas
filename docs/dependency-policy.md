# Dependency installation policy

> Part of the dependency-governance model — see
> `docs/dependency-governance.md` for the four-pillar overview, the
> contributor lifecycle (adding / upgrading / removing a
> dependency), and the NextAuth stay-on-v4 policy. This document is
> the **install-time** layer: strict peers, `npm ci`, the
> `overrides` table, Node/npm pinning.

## Strict peer-dependency resolution

Installs are **strict**. No install path passes `--legacy-peer-deps`.
npm validates the peer-dependency graph on every `npm install` /
`npm ci`, so an incompatible package combination fails fast instead
of being silently absorbed.

`--legacy-peer-deps` used to be on every install step (`Dockerfile`,
all `.github/workflows/*`). It disabled peer validation wholesale —
which masked real incompatibilities. Removing it surfaced three
genuine conflicts left behind by the Next 14 -> 16 and React 18 ->
19 migrations; all three are now resolved (see below).

The ratchet `tests/guards/no-legacy-peer-deps.test.ts` fails CI if
the flag re-enters any install path.

## What is machine-checked here, and what is NOT

`tests/guards/dependency-policy-claims.test.ts` reads this file and
checks the half of it a machine can settle. It checks **only** that:

- every `` `pkg` → `spec` `` cell in the tables below names a real entry
  in `package.json` `overrides`, with the SAME spec — and, in the other
  direction, that every entry in that block is either documented in a
  table here or listed under "Overrides recorded here but not
  explained". A deleted row and an undocumented override are both drift,
  so both directions fail;
- the **Scope** column (`production` / `dev` / `absent`) agrees with
  `package-lock.json` — `production` means at least one resolved copy is
  not `dev: true`, `absent` means the lockfile resolves no copy at all;
- the version the lockfile resolves satisfies the floor/ceiling this
  document states;
- a security row's floor is **not below the patched version its own
  Advisory cell names**. This is the error that actually shipped: #863
  read a floor-decay hygiene raise as a fix for CVE-2026-33671 while
  4.0.4 was already the patched line;
- every **Checked** date parses as `YYYY-MM-DD`, is not in the future,
  and is younger than 365 days.

**Everything else on this page is UNGUARDED PROSE.** Nothing checks the
*Cause*, *Resolution*, *Defect* or *Why* columns, the narrative sections,
or any claim about *why* an override exists, whether it is still needed,
what a package's API surface does, or what was measured. A row can keep
every phrase it has today and mean the opposite, and this suite will stay
green — that was measured on 2026-09-11 and is the reason the guard's
scope is stated here rather than left to be inferred. **Read the guard's
silence as "no machine-checkable claim was contradicted", never as
endorsement of the reasoning.** Reviewing the prose is a human job.

## Resolved conflicts

| Conflict | `overrides` entry | Cause | Resolution |
|----------|-------------------|-------|------------|
| `@visx/*@3.x` vs React 19 | `@visx/axis` → `{react: $react}`, `@visx/clip-path` → `{react: $react}`, `@visx/event` → `{react: $react}`, `@visx/gradient` → `{react: $react}`, `@visx/group` → `{react: $react}`, `@visx/responsive` → `{react: $react}`, `@visx/shape` → `{react: $react}`, `@visx/text` → `{react: $react}`, `@visx/tooltip` → `{react: $react, react-dom: $react-dom}` | visx 3.x (the latest stable line) peers `react ^16 \|\| ^17 \|\| ^18`; visx 4 — which adds React 19 — is alpha-only. The repo runs `react@19`. | `overrides` block: each `@visx/*` package's `react` / `react-dom` pinned to the root version (`$react` / `$react-dom`). visx 3.x is a set of stateless SVG renderers and runs correctly under React 19 — the override records that verified fact. **Twelve of the original 22 subkeys were inert and always had been**, which the structural guard described under "Structural decay" below measures: among those keys only `@visx/tooltip` declares a `react-dom` peer (`@visx/bounds` declares one too, but has no override key), and `@visx/curve` / `@visx/scale` — d3 wrappers with no JSX — declared no `react` peer either. npm scopes a nested override to the parent's own declared edge, so for those twelve there had never been an edge to rewrite. They were DELETED rather than renewed when their waivers came due, taking `@visx/curve` and `@visx/scale` out entirely (every subkey of each was dead) and leaving eight keys pinning `react` alone. The **live** pinning is `react` on eight packages plus `react` and `react-dom` on `@visx/tooltip`; that is what carries React 19. Deleting them changed no resolved version, which is what the waivers predicted and what the deletion PR measured. |
| `@smithy/core` resolved at two versions at once | `@smithy/core` → `~3.43.2` | `Client` in `@smithy/core/client` is a `declare class` carrying `private handlers?`, which makes it **nominal** in TypeScript: assignability requires the same DECLARATION SITE, not the same shape. `src/lib/storage/s3-provider.ts` passes an `S3Client` to `getSignedUrl`, and `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` each import that class through the same specifier — so whether the call compiles depends on which COPY each side resolves, and not on the content of either AWS package. Measured on `main` before this entry: **six installs at two versions** (five nested at 3.37.0, one hoisted at 3.35.0). #2731's typecheck break was exactly this; #2758 diagnosed it as "a type change inside one of the two packages" and that was measurably wrong — both packages' `dist-types` trees were byte-identical across the two releases. | `overrides` block: `~3.37.0`, which collapses all six installs to ONE. `~` rather than `^` deliberately — every consumer declares `^3.x` and would be satisfied by a wider range, but a wider range is what lets two consumers land on different minors again. 3.37.0 is the version five of the six already resolved, so the only movement is the hoisted copy 3.35.0 → 3.37.0 and nothing else in the tree changes (measured: 5 entries removed, 1 version changed, 0 added). `^3.39.0` was tried first and rejected: 3.39.0 declares `@smithy/types ^4.20.0` against the tree's 4.19.0, so it pulls a second package with it. **Same-version duplication is NOT what this prevents** — three distinct `Client` declarations at one version typechecked green, which is why `tests/guards/nominal-type-packages-resolve-once.test.ts` counts VERSIONS and never paths. When an AWS SDK bump needs `^3.40`, WIDEN this range deliberately rather than casting at the call site; that guard turns the re-split into a named failure instead of an undiagnosed `tsc` error in a dependency PR. **Widened to `~3.41.0` on 2026-11-19** with the aws-sdk 3.1168 bump, whose packages declare `^3.40.0` (`overrides-structural-decay` named the relaxation). 3.41.0 also leaves 3.37.0, which AWS deprecated for a custom-logger redaction bug (aws-sdk-js-v3#8393) — this repo passes no custom logger to its S3 clients, so it was not exposed. Its `@smithy/types ^4.20.0` was already in the tree, so no second package moved. **Widened again to `~3.41.1` on 2026-12-06**, with the aws-sdk group bump whose `@aws-sdk/checksums` declares `^3.41.1` — `~3.41.0` admits 3.41.0, which that requester rejects, so `overrides-structural-decay` named it a RELAXATION (check D). `~3.41.1` is a strict subset of `^3.41.1`, so every version it admits satisfies all nineteen requesters, whose distinct ranges are `^3.33.2`, `^3.38.0`, `^3.39.0` and `^3.41.1`. The lockfile entry was HAND-PATCHED rather than reinstalled — 3.41.1 declares the same two dependencies at the same ranges as 3.41.0 (`tslib ^2.6.2`, `@smithy/types ^4.20.0`, checked against the registry), so only version, `resolved` and `integrity` moved and no second package came with it. `npm install` is not used here because it takes the lockfile's 42 `libc` entries to zero; the count was asserted at 42 either side. **Widened a third time to `~3.42.0` on 2026-12-08**, with the aws-sdk group bump (#3445) whose seventeen `@aws-sdk/*` and `@smithy/*` packages declare `^3.42.0` — `~3.41.1` admits nothing they accept, so `overrides-structural-decay` named it a RELAXATION across all seventeen (check D). The requester set on that branch is exactly `^3.39.0` and `^3.42.0`, both satisfied by `~3.42.0`. The one thing that differs from the two earlier widenings: 3.42.0 moves its own `@smithy/types` floor from `^4.20.0` to `^4.21.0`, which is the condition that made `^3.39.0` unusable back in #2907 — checked before patching, and the tree already carries `@smithy/types` at **4.21.0 in a single install**, so nothing second moved. Lockfile hand-patched again (version, `resolved`, `integrity`, and that one declared range: 4 lines), `libc` asserted at 42 either side, and `@smithy/core` still resolves to exactly ONE entry. |
| `effect` below a security fix, pinned EXACTLY by Prisma | `@prisma/config` → `{effect: ^3.22.1}` | `@prisma/config@7.10.1` — Prisma's latest — declares `effect` as the EXACT version `3.20.0`, and GHSA-7589-6fvf-x4pw (high, published 2026-11-19: ReDoS in `Schema.TemplateLiteral`'s compiled regex) covers `<= 3.22.0`. The exact pin means no range bump in this repo can reach the fix, so `npm audit --omit=dev` failed the `Security` gate on `main` and on every PR from that day. Measured exposure: Prisma uses `effect` to load `prisma.config.ts` at generate/migrate time, not on a request path. | `overrides` block, NESTED under `@prisma/config` rather than top level, because the tree also carries an optional `effect ^4.0.0` peer (a validator adapter); a top-level pin would rewrite that edge too. `^3.22.1` stays inside the major Prisma declared, and resolves 3.22.5, whose dependencies (`fast-check ^3.23.1`, `@standard-schema/spec ^1.0.0`) are identical to 3.20.0's, so nothing else in the tree moved. Delete this entry when a Prisma release declares `effect >= 3.22.1` — `overrides-structural-decay` names it when the override stops changing anything. |
| `mysql2` below a security fix, pinned EXACTLY by Prisma | `prisma` → `{mysql2: ^3.25.0}` | `prisma@7.10.1` — the newest 7.x — declares `mysql2` as the EXACT version `3.24.4`, and GHSA-f763-mv98-7rv9 (high, first seen 2026-12-21: SQL injection under the server's `NO_BACKSLASH_ESCAPES` mode) covers `<= 3.24.6`. No range bump in this repo can reach the fix, so `npm audit --omit=dev` failed the `Security` gate on every PR. Exposure: none measured. Every datasource here is `postgresql`, and nothing under `src/` or `scripts/` imports `mysql2`. | `overrides` block, NESTED under `prisma`, its only requester. 3.24.5 to 3.24.6 are affected and 3.24.7 was never published, so `^3.25.0` is the first fixed line; it resolves 3.27.0, which moves `sql-escaper` to 1.10.5 and drops `named-placeholders`. Delete this entry when the Prisma version in use declares `mysql2 >= 3.25.0`. |
| `eslint-config-next@16` vs `eslint@8` | — (none; `eslint` itself was bumped) | The Next 16 upgrade bumped `eslint-config-next` to 16, which peers `eslint >=9`; `eslint` was left at 8 (now end-of-life). | `eslint` bumped to `^9`. The lint setup already uses flat config (`ESLINT_USE_FLAT_CONFIG=true`), so eslint 9 — where flat config is the default — is a natural fit. |
| `next-auth@4` vs `next@16` / `nodemailer@7` | `next-auth` → `{nodemailer: $nodemailer, next: $next}` | `next-auth@4` peers `next ^12 \|\| ^13 \|\| ^14` and (optionally) `nodemailer ^6`. The repo runs `next@16` and `nodemailer@7`. | `overrides` block: `next-auth`'s `next` and `nodemailer` pinned to the root versions. NextAuth v4 is the supported stable line here; it operates correctly on next 16 / nodemailer 7. |
| `@typescript-eslint/eslint-plugin@8.70` vs `eslint-config-next`'s `typescript-eslint@^8.46.0` | `typescript-eslint` → `$typescript-eslint` | The plugin pins its siblings at `8.70.0` EXACTLY and peers `@typescript-eslint/parser` at `^8.70.0`. `eslint-config-next` pulls the `typescript-eslint` meta-package on a range so loose (`^8.46.0`) that npm will hold whatever the lockfile already had, which strands the parser on an older line and breaks the plugin's peer. | `overrides` block: the `typescript-eslint` META entry, now in `$name` form, **because the meta is a declared devDependency as of #1337**. It was not before, and that was a defect in its own right: the dedicated Dependabot group added in #1155 produced ZERO pull requests in the month after it landed, because its bare-name pattern matched nothing Dependabot could act on — Dependabot does not manage `overrides`. The family therefore could not move as one unit however the group was ordered. Hoisting it makes the old literal floor ILLEGAL rather than merely redundant: measured, `npm error code EOVERRIDE / Override for typescript-eslint@^8.71.1 conflicts with direct dependency`. So the pairing is forced — a direct declaration plus `$name` — and keeping the literal would have broken the first Dependabot bump the hoist exists to enable, since Dependabot would raise the devDependency and leave the override behind. `tests/guards/overrides-no-direct-dep-conflict.test.ts` already required the `$name` form of any override naming a direct dependency, after a literal range aborted an entire Dependabot run on `sharp`; `tests/guards/typescript-eslint-family-is-coherent.test.ts` now pins the declaration it depends on and the family's version coherence. HISTORY WORTH KEEPING: five per-package entries formerly did this work and were DELETED — a bare top-level override rewrites PEER edges too, so they silently re-satisfied the plugin's parser peer with an older line and hid the violation they were added to prevent. With them gone the top level resolves honestly, but that is NOT an install-time alarm, and an earlier version of this row claimed it was. ERESOLVE was reproduced only in the configuration where the meta entry is ALSO absent, which is why an entry is kept at all rather than deleted. `npm run lint` stays the check that exactly one `@typescript-eslint` plugin instance is registered.
| `semantic-release` brings a second npm nobody needs | `semantic-release` → `{@semantic-release/npm: npm:@semantic-release/error@^4.0.0}` | `@semantic-release/npm` bundles a whole copy of npm, and an override cannot reach inside a bundle. 21 of the 24 advisories open on 2026-12-28 sat there (`tar`, `promzard` GHSA-fc4x-77cm-c82f with no patched version, `postcss-selector-parser` GHSA-67xj-gfww-g738). | We publish no package, so the plugin only wrote the version into `package.json`; `release.config.js` does that with the runner's own npm now. semantic-release still declares the plugin but loads it only when no plugins are listed, and ours are, so the edge is replaced by a small package of the same authors that is in the tree anyway. Drop this entry when semantic-release no longer depends on it. |

## The `overrides` block

`package.json` carries an `overrides` block that pins the peers
above to the real installed versions. This is deliberately
**granular** — it names exactly which peer mismatches are accepted,
and why (this document). It is the opposite of the blanket
`--legacy-peer-deps`: every *other* package's peers are still
validated strictly, so a new incompatible dependency is caught at
install time.

When a package in the table ships a release whose peer range
genuinely includes the version we run, drop its `overrides` entry —
the override is a bridge, not a destination.

### Overrides recorded here but not explained

These `package.json` `overrides` entries carry **no rationale in this
document**. They are listed so the doc ↔ manifest check above is exact in
both directions — the list is not an endorsement, and an entry here has
had none of the review the tables get. Moving one into a table (with its
advisory, scope and reasoning) is always an improvement; deleting it from
this list without deleting the override fails the guard.

- `valibot`
- `postcss`
- `@grpc/grpc-js`
- `sharp`
- `fast-uri`

## Security overrides

`overrides` also force a **patched transitive dependency** when an
advisory lands against a version pulled in by a package we don't
control. The CI `Security` job (`npm audit --omit=dev
--audit-level=moderate`) blocks merges on MODERATE+ advisories in
production deps, so an un-fixable transitive CVE would otherwise
wedge the whole pipeline.

**Scope** and **Checked** are machine-checked columns, not prose.
*Scope* is `production` / `dev` / `absent` and must agree with
`package-lock.json`. *Checked* is the date this row's floor was last
reconciled against the patched version stated in its own Advisory cell
and against the resolved lockfile entry; it expires after 365 days.
Every date below is `2026-09-11` because that is when the columns were
introduced and every row reconciled.

| Override | Advisory | Scope | Checked | Why |
|----------|----------|-------|---------|-----|
| `uuid` → `^11.1.1` | GHSA-w5hq-g745-h8pq — missing buffer bounds check in uuid v3/v5/v6 when `buf` is provided (moderate); patched 11.1.1 | production | 2026-09-11 | `next-auth@4` declares `uuid@^8.3.2`; the whole `<11.1.1` line is vulnerable, so the only fix is forcing the patched major. `next-auth` uses the version-stable named `uuid` exports (`v4`, …), which are unchanged v8 → v11. Drop this entry if `next-auth` itself moves to a patched `uuid` range. |
| `hono` → `^4.12.27` | GHSA-hvrm-45r6-mjfj — `hono/jsx` does not isolate context per request, leaking data across requests; affects `>=4.11.8 <4.12.27` (moderate) | absent | 2026-09-11 | Arrives transitively through `@prisma/dev` (#367). `hono` currently resolves to **no** instance at all — prisma 7.9.0 dropped it — so this is a floor for if it returns, not a live rewrite. |
| `tmp` → `^0.2.7` | GHSA-7c78-jf6q-g5cm — path traversal via a type-confusion bypass of `_assertPath`; affects `>=0.2.6 <0.2.7` (high) | dev | 2026-09-11 | Transitive via `fengari` + `patch-package`. #828 pinned `^0.2.6` for the earlier traversal (GHSA-ph9p-34f9-6g65); the follow-up advisory affects 0.2.6 itself. Lockfile already resolves 0.2.7. |
| `protobufjs` → `^8.6.6` | GHSA-j3f2-48v5-ccww — DoS via an infinite loop in `.proto` parsing; affects `>=8.0.0 <=8.6.5` (moderate) | production | 2026-09-11 | Pulled by the OpenTelemetry OTLP exporter, which sits in the production tree. #421 pinned `^8.2.0` for GHSA-jggg-4jg4-v7c6 (fixed 8.2.0); that floor was later superseded. Lockfile resolves 8.7.1. |
| `@eslint/eslintrc` → `{js-yaml: ^4.3.3}`, `cosmiconfig` → `{js-yaml: ^4.3.3}`, `@istanbuljs/load-nyc-config` → `{js-yaml: ^3.15.3}` | GHSA-2883-xcg3-v3hh — `maxTotalMergeKeys` does not limit CPU use for empty merge sources (high). TWO ranges: `>=4.0.0 <4.3.2` (patched 4.3.2) and `>=3.0.0 <3.15.2` (patched 3.15.2). Raised 2027-01-01 for GHSA-2xrw-5p2q-h55j — uncontrolled resource consumption (high): `>=4.0.0 <4.3.3` (patched 4.3.3) and `>=3.0.0 <3.15.3` (patched 3.15.3). | dev | 2026-09-11 | Scoped, not bare: the root devDependency is `js-yaml@^5.4.1` and `@istanbuljs` needs the 3.x line, so a bare `js-yaml` key would force a major break on one of them. The first two floors had DECAYED — `^4.3.1` and `^3.15.1` each sit inside their own advisory's range, so they excluded nothing; `@eslint/eslintrc` and `cosmiconfig` both resolved the vulnerable 4.3.1. `cosmiconfig` had no override at all and is the reason fixing only the named entry would have left half the exposure standing. All three are dev-scope, so the `--omit=dev` gate never saw them — Dependabot did, and could not fix them because they are nested transitives. |
| `picomatch` → `^4.0.7` | CVE-2026-33671 — ReDoS in pattern compilation (high); **patched at 4.0.4** | production | 2026-09-11 | Bare, not scoped: every requester must land on the 4.x line, and the two `^2.x` requesters (`anymatch`, `micromatch`) are glob matchers whose picomatch surface is version-stable across the major. **Read the raise correctly: `^4.0.4` → `^4.0.7` is floor-decay hygiene, NOT a security fix.** This repo's own record fixes the patched version at 4.0.4 — `git show 87af96901^:.trivyignore` reads "picomatch < 4.0.4 RegEx DoS" — so the previous `^4.0.4` was already above the advisory, as is every production requester today (`@parcel/watcher` declares `^4.0.4`). What had decayed is the floor's GRIP: `lint-staged` declares `^4.0.7`, so `^4.0.4` excluded nothing it could reach and additionally ADMITTED versions lint-staged itself rejects — the lockfile resolved 4.0.5 against that `^4.0.7` edge. `npm audit` cannot see this (the resolved version is patched), which is why it sat. Measured, so the entry is not oversold: deleting this override AND every picomatch lock entry, then re-resolving with npm@11, still yields picomatch 4.0.7 `dev: false` — identical to HEAD. This override is a GUARANTEE AGAINST FUTURE DRIFT, not the only thing holding today's line. Keep it, because the exposure is real: picomatch is a PRODUCTION dependency — `npm ls picomatch --omit=dev` reaches it through `@sentry/nextjs` → `@rollup/plugin-commonjs` → `@rollup/pluginutils` / `fdir`, and through `next-intl` → `@parcel/watcher`. The hoisted copy is `dev: false`, survives `npm prune --omit=dev` (Dockerfile:85) and ships in the image Trivy scans (Dockerfile:171), where `@rollup/*` at `^4.0.2` and `fdir` at `^3 \|\| ^4` would admit a pre-patch version if resolution moved. No exemption would mute the finding if it slipped: `.trivyignore` carries nothing for this id, because 87af96901 (#647) deleted all eight entries. The id WAS exempted once, on the argument that the only vulnerable copy lived inside the bundled npm CLI — which `Dockerfile:213` deletes outright — so that entry and that argument are both gone. See `tests/guards/trivyignore-exemptions.test.ts`. |
| `glob@>=10` → `^15.0.20` | GHSA-ph72-6qx5-m2gq — an `ignore` built from an unescaped directory name leaks its children; affects `>=10.4.0 <=15.0.4` (moderate), patched 15.0.5 — and GHSA-w4g8-mp59-hhc3, `>=9.2.0 <15.0.14`, patched 15.0.14. Also above GHSA-qxr8-q827-836c (patched 14.0.6) | production | 2026-12-31 | jest declares `^13.0.6` and `test-exclude` `^10.4.1`. Both use it to list files. The production copy comes with the build plugins of `@sentry/nextjs`, which ask for the 14.x line. |
| `minimatch@>=7` → `^11.0.31` | GHSA-c859-jr93-m5j4 — `escape()` output matches more or less than the literal input; affects `>=7.4.0 <=11.0.7` (moderate); patched 11.0.8 | production | 2026-12-28 | Also above GHSA-g3hv-75wg-m249 (patched 11.0.1). `test-exclude` asks for the 10.x line, and `glob` 15 for `^11.0.31`, which is the floor since 2026-12-31. ESLint stays on 3.x, which neither advisory covers and this key does not match. |
| `openai` → `{undici: ^7.30.1}` | GHSA-xjj6-f33q-929c — DoS via an unhandled error on excessive content-encodings (high); GHSA-4qv8-2p9j-2685 — DoS via unbounded memory in the EventSource parser (medium); GHSA-f72v-6w45-q472 — Subresource Integrity bypass via non-lowercase algorithm tokens (medium). All three affect the 7.x line as `>=7.18.0 <7.30.1` / `>=7.0.0 <7.30.1` / `>=7.15.0 <7.30.1`; all patched **7.30.1**. `npm audit` grades all three `high`, GitHub grades them high/medium/medium | production | 2026-10-24 | Transitive via `openai`, a production dependency, so the `--omit=dev` gate sees it and MAIN WAS RED on it — twice now, and both times every PR in the repo was blocked rather than one. **Scoped, not bare**, for the same reason as the `js-yaml` row above: `@actions/http-client` declares `undici@^6`, and a bare `undici` key would force a major on it to fix a package it has nothing to do with. That dev copy resolves **6.29.0**, which — unlike under the superseded advisory below — IS inside GHSA-xjj6's `>=6.23.0 <6.29.1` range; it stays out of scope because it is dev-only and the gate runs `--omit=dev`, NOT because it is unaffected. Do not restate the old "sits outside the advisory range" claim. Lockfile resolves 7.30.1 for `openai`'s copy and leaves the dev one alone. The raise from `^7.29.1` was hand-patched into the lockfile rather than installed: a full `npm install` on a glibc host takes the 34 `libc` entries to zero (see `scripts/merge-main-regenerating.sh` and `lockfile-libc-preserved`), and a `JSON.stringify(lock, null, 2)` round-trip reflows all 28,389 lines because this lockfile is 4-space indented (#2253). SUPERSEDED: this row previously carried GHSA-3wwx-pv8p-q78v — DoS via an unhandled error in WebSocket `permessage-deflate` decompression, `>=7.28.0 <=7.29.0` (moderate), patched 7.29.1 — whose floor `^7.29.1` no longer binds. Dependabot #1142's `openai` bump may carry a patched undici on its own; drop this entry if that lands and the resolved version stays at or above 7.30.1. |
| `source-map-js` → `^1.3.0` | GHSA-68fv-2mgg-jv7q — event-loop DoS through indexed source-map section offsets (high); affects `>=1.0.0 <1.2.2`; patched **1.2.2** | production | 2026-10-06 | Bare, not scoped: both production requesters want the same 1.x line — `@tailwindcss/postcss` → `@tailwindcss/node`, and `postcss` itself (already overridden to `$postcss`) — so there is no second major to strand, which is what makes a bare key safe here rather than the scoped form the `js-yaml` and `openai` rows needed. This is a FIX, not a floor against drift: the tree resolved the vulnerable 1.2.1 and 1.2.2 is published, so the advisory was cleared by moving rather than by argument — `REAL_EXEMPT` was not touched. Entered the npm feed after main's last green run and reddened the `Security` gate on every open branch at once with no PR having changed a dependency (#1315); `npm audit` is a live registry query, so an unchanged lockfile audits differently on different days. Lockfile resolves 1.2.2. Drop this entry once every requester declares `>=1.2.2` on its own.  **Widened to `^1.2.4` on 2026-12-06**, ahead of the dev-dependencies group bump (#3409) that forces it: postcss 8.5.34 declares `source-map-js@^1.2.4`, so `^1.2.2` admits 1.2.2 — a version that requester rejects — and `overrides-structural-decay` names it a RELAXATION (check D). The ADVISORY floor is unchanged and still satisfied: GHSA-68fv-2mgg-jv7q is patched at 1.2.2 and 1.2.4 is above it, so this is requester hygiene, not a security move. Still a bare caret, so 1.3.0 is admitted if resolution reaches it. Widened HERE rather than inside that bump so dependabot keeps ownership of its own lockfile: with the floor already correct, its next PR is green on this guard without anybody hand-patching eleven entries. The one lockfile entry was hand-patched (`npm install` zeroes the 42 `libc` entries): 1.2.4 has no dependencies, same as 1.2.2, and its `engines` moved `>=0.10.0` → `>=6.0.0`, carried rather than left stale and far below this repo's own `>=22`.  **Widened again to `^1.3.0` on 2026-12-18**, inside the dev-dependencies group bump (#3531) that needs it: postcss 8.5.35 declares `source-map-js@^1.3.0`, and with the floor at `^1.2.4` that PR's lockfile kept 1.2.4 — so the override was holding the tree BELOW what postcss asked for, which `overrides-structural-decay` reported as a RELAXATION (check D) on two test shards. Unlike the previous widening this one lands with the bump rather than ahead of it, because the bump was already open and red. The advisory floor is still satisfied (1.3.0 is above the patched 1.2.2), so again this is requester hygiene, not a security move. The one lockfile entry was hand-patched for the same `libc` reason: 1.3.0 has no dependencies and the same `engines` (`>=6.0.0`) and licence as 1.2.4, so only `version`, `resolved` and `integrity` moved. |
| `qs` → `^6.16.1` | GHSA-6pq8-jhm2-2vcw — `qs.stringify` with `arrayFormat: 'comma'` throws an uncaught TypeError on array elements; affects `>=6.7.0 <=6.16.0` (moderate); patched 6.16.1 | production | 2026-10-29 | Transitive via `@google/earthengine` → `googleapis` → `googleapis-common`, which declares `qs: ^6.7.0` — so the whole band it admits below 6.16.1 is vulnerable and the lockfile had pinned 6.16.0. The override is a FLOOR inside the requester's own range, not a forced version: `^6.7.0` already admits 6.16.1+, so this excludes the vulnerable band rather than restating the requester (the mistake the removed `nanoid` entry made). Fixed rather than exempted because a patch release is cheaper than a reachability argument. Lockfile resolves 6.17.1. |
| `node-forge` → `^1.5.0` | GHSA-4642-5mcj-2rqw, GHSA-6wvx-3r32-xmcg, GHSA-525v-9gp9-w22h, GHSA-7wch-p9px-956x, GHSA-h6cr-wjv9-3cpp, GHSA-4487-j8r4-4g2f, GHSA-5cwg-6vw7-rj6p, GHSA-jc66-7q78-782g, GHSA-8hrf-8g6f-7xwp, GHSA-hqq3-7jhf-c5jx, GHSA-5x38-2vff-x55p (all high) and GHSA-86w9-cpqp-85rv — ASN.1 OID truncation, `forge.http` prototype pollution, a TLS client crash, PEM ReDoS, a `modInverse` infinite loop, CA-store removal in `verifyCertificateChain`, AES-GCM authentication bypass via `tagLength`, PKCS#12 MAC forgery at zero iterations, two TLS record-processing DoS paths, and PKCS#1 v1.5 signature verification accepting nested DigestAlgorithm elements. Every one affects `<=1.4.0`; patched 1.4.1. **FOUR MORE arrived on 2026-11-11** — GHSA-6889-vf6x-f3g5 (Ed25519 verification accepts small-order public keys), GHSA-w4xr-hqv8-ch44 (TLS client crash on an unsupported ServerHello compression method), GHSA-6cv4-p8m7-4r25 (ReDoS in `forge.http` response-header and cookie trimming) and GHSA-j8rw-jp99-435v (TLS client crash on a handshake record received without a session) — all four grading moderate and all four affecting `<=1.4.2`, i.e. every version published up to the previous floor; patched **1.4.3** | production | 2026-12-03 | Transitive via `@google/earthengine` → `googleapis@92` → `google-auth-library@7` → `gtoken` → `google-p12-pem`, and `googleapis@92` is what earthengine pins, so the depth is not ours to flatten. **Bare, not scoped**: `google-p12-pem` is the only requester in the production tree and the bump is within the same major, so there is no second line to strand. It declares `node-forge: ^1.3.1`, so `^1.4.2` is a FLOOR INSIDE the requester's own range — it excludes the vulnerable 1.3.1–1.4.0 band rather than forcing a version nobody asked for, which is what rule C requires of a floor (#2527). Two of the eleven are in `google-p12-pem`'s own call path rather than merely in the package: `asn1.fromDer` reaches the OID-truncation advisory (GHSA-4642-5mcj-2rqw) and `pkcs12.pkcs12FromAsn1` the PKCS#12 MAC-forgery one (GHSA-jc66-7q78-782g). The retired exemption's analysis — four calls, none of them signature verification — would have covered the TLS, cookie, AES-GCM and certificate-chain advisories and NOT those two, which is a sharper reason to fix than "a fix exists". This replaces an EXEMPTION rather than adding to one — `GHSA-86w9-cpqp-85rv` sat in `REAL_EXEMPT` arguing that the range was `*` with `fixAvailable: false`, which was true when written and stopped being true when 1.4.1 shipped. Eleven more advisories then arrived in one window on 2026-10-31 (#2524), blocking every PR, and rule 1 — a new advisory on an already-exempt package still blocks — is what surfaced the stale premise, three days ahead of that entry's own review date. The reachability argument under it was sound and is not the reason it went; "no fix exists" was. Lockfile resolves 1.4.3. **A SECOND window on 2026-11-11 took the floor from `^1.4.2` to `^1.4.3`**, and it is the same shape as the first: four moderate advisories entered the feed AFTER main's last green run (2026-11-10T20:28) on an unchanged lockfile, so `Security` and `tests/unit/audit-exemptions.test.ts` reddened on main and on every open branch at once with no PR having touched a dependency — `npm audit` is a live registry query, which is the `source-map-js` row's point too. Fixed rather than exempted because 1.4.3 was already published when the advisories landed and their range stops at 1.4.2; the gate's own instruction is to fix the vulnerability or write a reachability argument, and never to lower `--audit-level`. Neither of the latter two was needed, so the retired exemption's reachability analysis was not revisited. The lockfile was HAND-PATCHED again rather than installed: `npm install --package-lock-only` was tried first and took the 34 `libc` platform entries to **zero** (measured on this glibc host), exactly as the `openai` row records, so the three fields of the one entry were edited by hand — package count unchanged at 2053, 34 entries intact, and `npm ci --dry-run` exits 0, which is what proves the integrity hash real rather than plausible. **A THIRD window, 2026-12-03, took the floor from `^1.4.3` to `^1.4.4`** — GHSA-w73w-hhm4-q25p, RSA multi-prime private keys read as two-prime keys so a signature leaks a factor of the modulus, `<=1.4.3`, patched **1.4.4**. It grades **low**, so unlike the two windows above it did NOT redden `Security`: the gate is `--audit-level=moderate` and a low advisory sits under it. It is fixed anyway because the floor had decayed to exactly the vulnerable bound — `^1.4.3` admitted the one version the advisory names — and a floor that admits its own advisory's top end is the `picomatch` row's floor-decay case, not a judgement call. Found while clearing the `cross-spawn` and `ws` rows below, which is the only reason anybody looked: nothing reports a sub-threshold advisory. **A FOURTH window, 2026-12-28, took the floor from `^1.4.4` to `^1.5.0`** — GHSA-v27q-xm59-5w47 (a certificate issued for another name when a name has characters above 0xFF, `<=1.4.5`), GHSA-4f24-j528-49r3 (a certificate re-encoded without breaking its signature, `<1.5.0`) and GHSA-8vcw-c7rf-mfwq (name constraints not applied to SmtpUTF8Mailbox, `>=1.4.3 <1.5.0`); `npm audit` reported all three as moderate, so every branch went red on an unchanged lockfile again. All three are about judging or issuing certificates, which `google-p12-pem` never asks of forge; fixed all the same, because 1.5.0 was already published. Drop this entry once `google-p12-pem` declares `>=1.5.0` itself. |
| `cross-spawn` → `^7.1.0` | GHSA-ghv9-86vm-4v8m — command injection on Windows when spawning batch files; affects `>=7.0.0 <7.1.0` on the 7.x line (and `<6.0.7` on 6.x, which this tree does not contain); patched **7.1.0** (**critical**) | production | 2026-12-03 | Transitive via `prisma@7.10.1` → `@prisma/dev@0.24.17` → `foreground-child@3.3.1`, which declares `cross-spawn: ^7.0.6` — so `^7.1.0` is a **FLOOR INSIDE the requester's own range**, excluding the vulnerable band rather than forcing a version nobody asked for, which is what rule C requires. `prisma` is in the PRODUCTION tree, not just dev: `scripts/entrypoint.sh` runs `prisma migrate deploy`, so `npm ls cross-spawn --omit=dev` reaches it and the `--omit=dev` gate sees it. **Bare, not scoped**: every requester in the tree wants the same 7.x line (`foreground-child`, `cross-env`, `dotenv-cli`, and `execa` under two `@semantic-release/*` packages), so there is no second major to strand — the condition the `js-yaml` and `openai` rows are scoped for. The exposure is WINDOWS-ONLY and this product ships a Linux container, so a reachability argument was available and was not taken: a patch release inside the requester's range is cheaper than an argument that has to be re-made every time the advisory list moves, and the gate's own instruction is to fix or argue, never to lower `--audit-level`. Note the floor is **7.1.0, not 7.0.7** — there is no 7.0.7; the published 7.x line goes 7.0.6 → 7.1.0, which is why `npm audit`'s report reads `7.0.0 - 7.0.6` (the highest *published* vulnerable version) while the advisory's range bound is `<7.1.0`. Take the bound from the advisory, not from the audit summary. Lockfile resolves 7.1.2. Entered the feed after main's last green run (2026-11-27) and reddened `Security` plus `tests/unit/audit-exemptions.test.ts` on main and every open branch at once with no PR having touched a dependency — the live-registry-query shape the `source-map-js` and `node-forge` rows both record. **#3313 cleared the advisory by moving the LOCKFILE and added no override**, so this row is the FLOOR rather than the fix: the resolution was already 7.1.2 when this landed, and without a key here nothing stops a later re-resolve from dropping back inside `foreground-child`'s `^7.0.6`, which still admits the whole vulnerable band. That is the distinction this table's own closing line draws — a security override is not a bridge to drop on convenience — and it is why every other advisory here is an override and not a pinned lock entry. Drop this entry once `foreground-child` declares `>=7.1.0` itself. |
| `ws` → `^8.23.4` | GHSA-37g9-w4hg-h9qr — memory-exhaustion DoS via unbounded automatic pong responses: a peer that never reads can be made to queue pongs without limit; affects `>=8.0.0 <8.23.0` on the 8.x line (5.x, 6.x and 7.x have their own ranges and this tree contains none of them); patched **8.23.0** (**high**) | production | 2026-12-03 | Transitive via `openai@7.57.0`, a production dependency, which declares `ws: ^8.21.0` — so `^8.23.0` is a floor inside the requester's own range, the same shape as the `qs` and `node-forge` rows. **Bare, not scoped**, and the reason is measured rather than assumed: the only other requester is `jsdom@26.1.0` (via `jest-environment-jsdom`) at `^8.18.0`, also on the 8.x line, so a bare key strands nothing — unlike the `openai → {undici}` row immediately above, where `@actions/http-client` wants a different major and the scoped form is load-bearing. Both copies dedupe to one entry at 8.23.1. Reachability is real on the production side: `openai` uses `ws` for its Realtime transport, so the vulnerable code is a dependency of a feature rather than dead weight, and the DoS needs no credential. Fixed rather than exempted because 8.23.0 was already published when the advisory landed. **#3313 moved the lockfile to 8.23.1 and added no override**, so — exactly as in the `cross-spawn` row above — this key is the floor and not the fix: `openai`'s `^8.21.0` and `jsdom`'s `^8.18.0` both still admit the vulnerable band, so the resolution is one `npm install` away from regressing with nothing to catch it. **Four more on 2026-12-31**, all memory or CPU exhaustion by a hostile peer and all high: GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr (patched 8.23.2), GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525 (patched 8.23.4). Lockfile resolves 8.23.4. Drop this entry once `openai` declares `>=8.23.4` itself. |

A security override is NOT a bridge to drop on convenience — keep it
until the upstream package legitimately depends on a patched range.

**A floor is only a fix while it still excludes every vulnerable
release.** All three entries above were raised on 2026-07-25 after an
audit against the GitHub Advisory Database found their ranges had
decayed into admitting a version the recorded advisory still affects —
`hono` at `^4.12.25` against a 4.12.27 fix, `tmp` at `^0.2.6` against
an advisory affecting 0.2.6, `protobufjs` at `^8.2.0` against a fix in
8.6.6. In each case the lockfile happened to sit on a patched version,
so `npm audit` was green and nothing in the repo was wrong-looking —
which is exactly why the floor, not just the lockfile, has to be
checked when a follow-up advisory lands on a package already pinned
here.

## Structural decay — what a guard CAN decide offline

The three 2026-07-25 re-floors above were followed six weeks later by
two more (#853), which makes decay a **class**, not an accident. An
entry-by-entry fix resets the clock; it does not stop the next one.

The obvious guard is the one this repo must never build. **"This floor
has decayed" is a statement about the GitHub Advisory Database at time
T, not about the repo** — no function of `package.json` +
`package-lock.json` can decide it, so a guard claiming to compute it is
lying about its own subject. Worse, putting the query on the merge path
reproduces the exact defect `scripts/audit-exemptions.mjs` exists to
prevent: npm's bulk advisory endpoint answers `200 {}` both for "no
advisories" and for "package not recognised", so a network guard fails
**open** on registry degradation. And the advisory endpoint serves
WITHDRAWN advisories — `affects=uuid@11.1.1` returns
GHSA-qmq6-f8pr-cx5x, withdrawn as a duplicate — so a naive checker would
have flagged this table's one runtime security floor as decayed on the
day it shipped. **There is no advisory query on the merge path.**

What IS decidable offline is whether each entry still does the
structural job an override is for.
`tests/guards/overrides-structural-decay.test.ts` (analysis in
`tests/helpers/overrides-analysis.ts`) runs four checks as a pure
function of the two JSON files:

| Check | Rule | Why it is the decay shape |
|-------|------|---------------------------|
| **A — no floor without a target** | Every top-level override key must match at least one lockfile entry, or be listed as a **dormant floor** with a written reason. | `hono` guards a package absent from the lockfile, so it is invisible to `npm audit` AND to Dependabot. That is how it decayed twice with nothing going red. Its sibling `@hono/node-server` was deleted rather than renewed: no advisory was ever recorded for it, and a floor whose target nobody can name is decoration, not protection. |
| **B — no override that cannot act** | For `{parent: {child: range}}`, the parent must declare `child` in one of `dependencies` / `peerDependencies` / `optionalDependencies`, and at least one copy it resolves to must not be `inBundle: true`. | `npm: {undici}` fails on both counts — npm declares no `undici` (it is a transitive of a bundled dep) and the only copy is bundled bytes npm installs as published. Twelve `@visx/*` subkeys fail on the first. |
| **C — no floor that isn't a floor** | For a literal range, fail when every requester's declared range is already a `semver.subset` of it. `$name` entries are EXEMPT. | A floor that excludes nothing anyone could install still reads as protection in review. The `$name` exemption is load-bearing: `tests/guards/overrides-no-direct-dep-conflict.test.ts` requires that form on a direct dependency after a literal range aborted an entire Dependabot run. |
| **D — no silent widening** | Fail when the override's floor sits **below** a requester's floor (RELAXATION), or excludes a version a requester **pinned exactly** (PIN-BREAK). | Both halves have live examples. RELAXATION is what the five `@typescript-eslint/*` entries and `picomatch@^4.0.4` were — floors sitting below `eslint-plugin@8.70.0`'s exact sibling pins and below `lint-staged`'s own `^4.0.7`, i.e. "floors" permitting older than anything in the tree asked for. They were retired and raised in the change recorded in the `@typescript-eslint/eslint-plugin` row of the conflicts table and the `picomatch` row of the security table above, which is why the check no longer reports them. PIN-BREAK is still live on three entries: `postcss` (`next` pins 8.5.23 exactly), `deepmerge-ts` (`@prisma/config` pins 7.1.5) and `mysql2` (`prisma` pins 3.15.3). |

Check D deliberately does **not** flag an override whose floor sits
*above* a requester's caret range — `uuid@^11.1.1` over `next-auth`'s
`^8.3.2` is what a security floor IS. Measured twice on 2026-09-10, the
unrestricted reading ("flag any `!semver.subset(override, requester)`")
fires on 14 of the 39 entries in the tree the guard was written against
and on 9 of the 34 that remain after the `@typescript-eslint` /
`picomatch` change — both times on every legitimate security floor in
this document (`uuid`, `protobufjs`, `valibot`, `picomatch`) plus the
`next-auth` peer bridge. A rule that must waive a quarter to a third of
its own subject on day one teaches people to add waivers.

**Every check was red when the guard was written** — 31 findings over 39
entries. Eleven of those were a single dependency defect wearing eleven
hats — the five `@typescript-eslint` entries, reported by C **and** D
because a floor below every requester both excludes nothing and permits
something older, plus `picomatch` on D — and that fix landed first, so
what ships is **20 findings over 34 entries** (A 2, B 13, C 2, D 3),
with all four checks still red. It therefore ships with an explicit
waiver list (`WAIVERS` and `DORMANT_FLOORS` in the guard), one entry per
remaining finding, each carrying a written reason and a `review` date.
It borrows both sharp rules from `scripts/audit-exemptions.mjs`: a
**stale** waiver fails the build (the finding stopped being produced, so
the waiver is now a blind spot), and an **expired** waiver fails the
build once its own author's review date passes. The list can therefore
only shrink. Sixteen of the 34 keys carry no waiver at all, so a new
finding on any of those fails the build with nothing standing between it
and the reader.

**How the guard proves it still works.** A waiver list is a selection,
and an empty selection passes every assertion over it — so the guard
does not merely assert that its own bookkeeping found nothing. Two
mutation blocks run against the **real** `package.json` +
`package-lock.json` with one defect injected: one shows each of the four
checks going red on this tree, and one feeds each bookkeeping selector
the real findings with a single waiver withdrawn, stranded or
back-dated. The pattern is the one
`tests/guards/dependency-policy-claims.test.ts` uses on the real parsed
document — a checker fed a hand-made fixture proves nothing about the
input the production tree produces — and #866 is the measurement that
forced it. With fixture-only controls, all five selectors survived a gut:
two of them (`stableDormantFloors`, `datedEntries`) took no argument at
all, so a bare `return []` was invisible, and the other three fell to a
one-line gut keyed on the size of the input — the fixture passed one
entry, the live assertion passed twenty.

**What the guard does NOT cover, stated so nobody reads it as more than
it is:** it would not have caught the 2026-07-25 or #853 re-floors
themselves, because those were advisory-relative — the ranges were
structurally sound and merely no longer excluded a version the advisory
still affected. It also does not notice a copy of an overridden package
that no override entry covers (#853's third half, and live today:
`js-yaml@5.4.1` sits at the lockfile root under no override while three
nested entries floor the other three copies). Those remain the
reviewer's job. And this whole section is prose: it is covered by the
"UNGUARDED PROSE" disclaimer above like every other narrative here, so
read it, do not trust it because CI is green.

## Regression ceilings

The two categories above are both **floors** — force a transitive
dependency *upward* to a patched or compatible release. A ceiling is
the opposite and rarer case: upstream shipped a release that is
*broken for us*, so the pin excludes everything from that release on.

A ceiling is a liability the moment it stops being true, because it
also excludes the eventual fix. Each entry therefore records the exact
broken behaviour and what must be re-measured before the ceiling is
raised.

| Override | Scope | Checked | Defect | Why the ceiling, and how to lift it |
|----------|-------|---------|--------|-------------------------------------|
| `nwsapi` → `>=2.2.16 <2.2.25` | dev | 2026-09-11 | Three separate defects in the 2.2.25+ line, all under jsdom. **2.2.25**: `:focus-visible` matches nothing — its emitter requires `localName` ∈ `/input\|select\|textarea/` *and* (`contenteditable` \|\| `keyboardFocus`), and jsdom never sets `keyboardFocus`. **2.2.25**: `:open` compiles to code referencing an undefined `media`, throwing `ReferenceError`, which poisons any selector list containing it. **2.2.26+**: `matchesNative` resolves `_matches \|\| node.matches`, but `_matches` is only assigned inside `install()`, which jsdom never calls — so `node.matches` re-enters jsdom's own `Element.prototype.matches` and closes a loop. `querySelectorAll(':modal')` and `closest(':modal')` hang outright; `matches(':modal')` returns after **~2.4 s per call, with no amortisation**. | `nwsapi` is an unpinned `^2.2.16` transitive of `jsdom`, so it re-resolves on *any* dev-dependency install and rides along unnamed in every lockfile regeneration — which is how it entered #828 and caused #830 while the PR's own lock patch mentioned it zero times. The 2.2.26+ stall is reached from `@floating-ui`'s `isTopLayer()` (`element.matches(':modal')`), called by `@radix-ui/react-popper` on every reposition, so any Radix popover/select/tooltip test pays it: measured 6 of 10 tests in `tests/rendered/dashboard-grid-and-picker.test.tsx` each burning a full 30 s timeout. Nothing in this repo queries `:focus-visible` or `:focus-within` through a selector engine (the 200-odd hits are Tailwind class-name variants, which jsdom never evaluates), so the ceiling costs us nothing today. **To lift it:** confirm upstream restores a non-recursive `matchesNative` under jsdom — re-run the version matrix in #830 with a positive control (`:focus-visible` must differ between 2.2.24 and 2.2.25, or the engine swap did not take) and time `isTopLayer()`; a version is only safe if `querySelectorAll(':modal')` returns and `matches(':modal')` is sub-millisecond. |

## Deterministic installs — `npm ci`

Every install path — the `Dockerfile` and all CI workflows — runs
**`npm ci`**, never `npm install`:

| | `npm install` | `npm ci` |
|---|---|---|
| Lockfile | may be **mutated** (re-resolves semver ranges) | read-only; install fails if it drifts from `package.json` |
| Reproducibility | two runs of one commit can differ | identical tree every run |
| Corrupt lockfile | silently "repaired" | **surfaced** as a hard error |

`npm ci` is therefore both the install command AND the
lockfile-integrity check — there is no separate CI step for it. A
stale or hand-mangled `package-lock.json` fails fast in every job
instead of being papered over.

Enforced by `tests/guards/deterministic-install.test.ts`, which
fails CI if any install path reverts to `npm install`.

### A worked example — the `@next/swc-*` corruption

Adopting `npm ci` immediately surfaced a real defect that
`npm install` had been masking: a stale `optionalDependencies`
block in `package.json` pinned all nine `@next/swc-*` platform
binaries to the **Next 14** version `14.2.35` — a leftover from the
Next 14 → 16 migration, never updated. `@next/swc-*` are `next`'s
own transitive optional dependencies; a consumer project must never
pin them. The stale block conflicted with `next@16.2.6`'s own SWC
deps and corrupted the lockfile — exactly the kind of
incompatibility `npm install` absorbs silently. The fix: delete the
block — `next` resolves its own platform binaries.

`tests/guards/swc-version-coherence.test.ts` now makes the skew
unrepeatable: it fails CI if `package.json` pins any `@next/swc-*`
package directly, or if any `@next/swc-*` entry in the lockfile
carries a version other than the resolved `next` version. Re-add a
pin and the platforms desynchronise from `next` — the guard catches
it before merge.

## Node / npm

Node **22** across every environment, pinned in three places that
`deterministic-install.test.ts` keeps in agreement:

- **`.nvmrc`** (`22`) — `nvm` / `fnm` auto-select it.
- **`engines`** in `package.json` (`node >=22 <23`, `npm >=10`) —
  declares the supported runtime; npm warns on a mismatch.
- **CI / container** — `NODE_VERSION` in `ci.yml`, the literal
  `"22"` in `release.yml` / `deploy.yml` / `load-test.yml`, and the
  `node:22-alpine` base image in the `Dockerfile`.

npm ships with Node 22; no separate npm install step is required.
