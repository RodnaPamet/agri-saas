/**
 * Every API route on disk is described, exempt, or on a shrinking baseline.
 *
 * ## Why this file exists
 *
 * Two source files asserted, by name, that it already did:
 *
 *   src/lib/openapi/paths/helpers.ts:20
 *     "a guard (`tests/guards/openapi-paths-complete.test.ts`) that compares
 *      the registered paths against the route files on disk, so a route
 *      without a spec fails CI rather than going quietly undocumented"
 *
 *   src/lib/openapi/paths/index.ts:7
 *     "the completeness guard ... fails for any route file on disk that no
 *      module documents, so a new route cannot go quietly undescribed"
 *
 * It did not exist. Measured 2026-09-17: adding a brand-new route file with two
 * handler methods and no spec entry left all 153 openapi tests green, and the
 * four other route-walking guardrails green too (169 of 169). The prose was the
 * only thing standing between a new route and going undescribed, and prose does
 * not fail a build.
 *
 * That is the same defect the spec itself had — `paths?:` typed optional, so a
 * document describing ZERO endpoints satisfied every check — one level up. A
 * claim about enforcement is not enforcement.
 *
 * ## What it checks
 *
 * The route list is DERIVED from the filesystem, never hardcoded, so a new
 * route is covered the moment it exists rather than when someone remembers to
 * register it here.
 *
 *   1. positive controls — the walk found routes, the spec parsed, and every
 *      REGISTERED path maps back to a real file. Without the third, a mapper
 *      that produced garbage would report every route as undocumented and the
 *      baseline would absorb it silently.
 *   2. every route file is registered, exempt, or baselined — a new one that is
 *      none of those fails.
 *   3. no stale baseline entries — one that is now registered, or whose file is
 *      gone, fails with instructions to delete it.
 *   4. a REGISTERED path documents every method its file exports. This is
 *      strict from day one because it already holds: 0 of 26 registered paths
 *      omit a method today, so there is no debt to grandfather.
 *   5. the baseline only shrinks.
 *
 * ## The mapping
 *
 * `src/app/api/t/[tenantSlug]/journal/[id]/route.ts`
 *   -> `/api/t/{tenantSlug}/journal/{id}`
 *
 * Strip `src/app`, strip `/route.ts`, turn `[x]` into `{x}`. Verified in the
 * reverse direction by control 1: all 26 registered paths resolve to a file
 * that exists.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    API_REL,
    NON_SURFACE_ROUTE_FILES,
    NOT_AN_API_OPERATION,
    ROOT,
    routeFiles,
    toOpenApiPath,
    toRouteFile,
} from '../../scripts/lib/api-routes';

/**
 * TWO exemptions, unioned HERE and nowhere else.
 *
 * `NON_SURFACE_ROUTE_FILES` is shared with the inventory generator, which
 * needs the same exclusion. `NOT_AN_API_OPERATION` is this guard's alone: the
 * routes in it DO exist and must stay in the append-only ledger, so adding
 * them to the shared set would make the inventory report them as `vanished`
 * and demand a `retired` status that would be false. Each set carries its own
 * written reason at the declaration; see `scripts/lib/api-routes.ts`.
 */
const EXEMPT_ROUTE_FILES: ReadonlySet<string> = new Set([
    ...NON_SURFACE_ROUTE_FILES,
    ...NOT_AN_API_OPERATION,
]);

const SPEC_PATH = path.join(ROOT, 'src/generated/openapi.json');
const BASELINE_PATH = path.join(__dirname, 'openapi-undocumented-baseline.json');

/**
 * Not describable by this mapping, as opposed to merely undescribed.
 *
 * NextAuth's catch-all serves a whole family of endpoints (`/signin`,
 * `/callback/:provider`, `/csrf`, …) from one file, so it has no single path
 * template. Baselining it would imply someone should eventually write one entry
 * for it; exempting it says the mapping does not reach it.
 *
 * Imported as `NON_SURFACE_ROUTE_FILES` from `scripts/lib/api-routes`, which
 * holds the route derivation once — the inventory generator needs the same
 * exclusion, and two copies of it is how the two answers drift.
 */

/** The HTTP verbs Next.js treats as route handlers. */
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** Lowered in the same diff that removes entries. See the baseline's _README. */
// 313 -> 309: the four dashboard/briefing routes are described now
// (`dashboard.paths.ts`), so they leave the baseline in the same diff that
// documents them — which is what this guard's sibling assertion demands.
// 239 -> 241: the two platform flag-console routes (P0.4). Baselined rather
// than described, matching every other `/api/admin/*` platform-key route — the
// consumer is an operator holding `PLATFORM_ADMIN_API_KEY`, not a client that
// reads the spec. All twelve non-tenant /api/admin paths are baselined, these
// two included, so describing only these would make the spec's coverage of that
// surface harder to reason about, not easier.
// Raising this is the visible line the guard's own error message asks for.
// 241 -> 242: the platform master-KEK rotation sweep. Baselined like every
// other non-tenant /api/admin path — the consumer is an operator mid-rotation
// with curl, not a client reading the spec.
// 242 -> 243: the misplaced-v2 repair. Baselined like every other non-tenant
// /api/admin path — an operator mid-migration with curl, not a spec reader.
// 244 -> 243: `/api/account/avatar/{userId}` is DESCRIBED now
// (`account.paths.ts`, #1299), so it leaves the baseline in the same diff that
// documents it — the direction this guard's sibling assertion demands. It was
// the one path on this list a native client was already calling: iOS was
// reading its shape out of route code (agrent-ios#149).
// 243 → 246 (P3.9): the three `/api/admin/farm-claims` routes — the staff
// verification queue and its verify/dispute actions.
//
// Baselined rather than described, consistent with all 51 other
// `/api/admin/*` paths already here, and for a reason worth stating rather
// than inheriting: `src/generated/openapi.json` is the CLIENT-facing contract,
// and enumerating the platform-admin surface in it would advertise every
// operator endpoint to every consumer of the spec. These are documented where
// an operator will actually look — their own docblocks and
// `farm-identity-review.ts`.
//
// The contrast is #1341's `/api/public/eik-check`, which got a real OpenAPI
// module: that one is unauthenticated and third parties may call it, so
// leaving it undescribed would have been the wrong trade in the other
// direction. "Baseline or describe" is a question about the AUDIENCE, not a
// uniform rule.
// 218 → 219 (#1753): `/api/webhooks/resend`, the Resend delivery-event
// receiver. Baselined rather than described, by this file's own rule two
// paragraphs up — "baseline or describe is a question about the AUDIENCE" —
// and the audience here is the narrowest on the list. Exactly one caller
// posts to it (Resend), and it learns the contract from its own dashboard
// configuration, not from our spec; no client calls it at all. All three
// sibling webhooks (`/api/stripe/webhook`, `/api/storage/av-webhook`,
// `/api/integrations/webhooks/{provider}`) are baselined for the same
// reason, so describing only this one would make the spec's coverage of the
// webhook surface harder to reason about rather than easier.
//
// The operator-facing contract — 200 on a verified event, 400 on unparseable,
// 401 on a bad signature, 503 when RESEND_WEBHOOK_SECRET is unset — is written
// where an operator will look: the route's docblock and both prod env
// examples.
// 219 → 220 (#1595): `/api/admin/moderation/metrics`. Baselined, consistent
// with all 54 other non-tenant `/api/admin/*` paths here and for the audience
// reason this file states: `src/generated/openapi.json` is the CLIENT-facing
// contract, and the consumer of this one is an operator holding
// PLATFORM_ADMIN_API_KEY — or a regulator being shown a figure — not a client
// reading the spec. Its three sibling moderation paths are baselined too, so
// describing only this one would make the spec's coverage of that surface
// harder to reason about rather than easier.
// 220 → 215 (#1739): the five `access-reviews` paths are DESCRIBED now
// (`access-review.paths.ts`), so they leave the baseline in the same diff that
// documents them — the direction this guard's sibling assertion demands, and
// the first reduction here since `/api/account/avatar/{userId}`.
//
// Worth noting why these were worth describing when 54 `/api/admin/*` paths
// are not: the audience test. These are TENANT routes a web client already
// calls, and their twelve refusal codes decide what a reviewer is told — not
// an operator surface reachable only with a platform key.
// 215 -> 214 (#1861). `/api/account/avatar` is documented now — `POST` and
// `DELETE` both, where the spec previously described only the `GET` that
// SERVES the bytes this endpoint writes.
//
// The ceiling must EQUAL the baseline length, not merely bound it, and this
// guard says why a line above: slack lets entries be added silently up to
// the gap, which is how an upward ratchet quietly becomes a denylist. I
// shortened the baseline and left the ceiling, which is exactly the drift
// the `toBe` is there to refuse.
// MEASURED from the merged baseline, not carried from either side. This line
// conflicted, and the interesting part is that the VALUE did not: main had
// independently lowered 217 → 216 for a different route while this branch
// lowered 217 → 216 for `/api/t/{tenantSlug}/ai/copilot` (#2578). Git
// resolved the comment and left one number standing over a baseline that had
// lost TWO rows — an off-by-one that would have left exactly the slack the
// `toBe` below exists to refuse.
//
// So it is re-derived: 215 entries in the merged
// `openapi-undocumented-baseline.json`. Anyone editing this again after a
// merge should count the file rather than subtract from memory.
// 215 → 216: `/api/t/{tenantSlug}/assistant/stream` is a new LIVE
// path and no `/ai/`-family route is in the spec at all, so it joins the
// baseline rather than being documented alone — documenting one SSE route
// while its four siblings stay undocumented would describe the surface
// less honestly than the baseline does. Re-derived from the file, not
// incremented: two branches each lowering this by one is how it ended up
// one too high before (#2578).
// 216 → 215 (#2725): `/api/t/{tenantSlug}/offers/leads` is documented now,
// so its baseline entry went with it. It shipped with #12, before the rule
// that a new path is described, and it is documented now because the native
// client generates from this spec and could not see the route's request body
// or its refusal codes at all — `PROMOTION_LEAD_ALREADY_SENT`,
// `WRITE_FORBIDDEN_FOR_ROLE`, and the two 404s #2725 separates.
//
// Its new sibling `GET /api/t/{tenantSlug}/offers` never joined the baseline:
// it is described from birth, so the list route costs this ceiling nothing.
//
// COUNTED from the file, not subtracted from the line above — the comment
// block's own instruction after #2578 left this one too high.
// 215 → 210 (#2727): the five promotions-console families are documented now —
// `admin/promotions` (list + create), `admin/promotions/{id}` (edit, publish,
// delete), `admin/promotions/{id}/image` (upload + remove), `admin/companies`
// and `admin/companies/{id}`. Ten operations. They predate the describe-new-paths
// rule; the phone's admin screen (agrent-ios #529) is what made the gap bite,
// because it generates from this spec and could see none of them.
//
// COUNTED from the file, not subtracted — the instruction this block gives after
// #2578, and the reason the previous value was once one too high.
// Lowered 210 -> 209 by #3063: `POST /api/t/{tenantSlug}/tasks/bulk/delete` is
// described now. It had been live since #2187 and undocumented throughout,
// which is how the iOS client came to miss it and propose building a second
// bulk-delete route — the third time this spec's silence has cost that client
// (after `beforeId` and `channel-search`). Documenting a path is the only
// direction this number moves on its own.
// Lowered 209 -> 200 by #3080: NINE client-facing auth and account paths are
// described now — `/api/auth/token`, `logout`, `change-password`,
// `forgot-password`, `reset-password`, `verify-email`, `verify-email/resend`,
// and `/api/account/{profile,language}`.
//
// `/api/auth/token` is the one that mattered: the spec had described
// `/api/auth/token/refresh` all along, so it said how to RENEW a native
// credential and not how to OBTAIN one — and that mint is the primitive the
// whole system-browser handoff is built on.
//
// Chosen by MEASUREMENT rather than by the prefix count #3080 opens with.
// That issue puts 132 of the 209 under `/api/t/**` and reads them as "the
// surface a client is most likely to reach"; measured per family, every
// family a phone actually calls is already fully described — journal 0 of 13,
// locations 0 of 26, parcels 0 of 21, agro 0 of 20, social 0 of 26, exchange
// 0 of 14. The tenant backlog is `evidence`, `assets`, `tasks`, `admin`,
// `knowledge`, `automation`, `processes` and `security`: the web console and
// the GRC-era inheritance. The client-facing gap was in `/api/auth/**` and
// `/api/account/**`, which the prefix count buries at 11 and 2.
//
// The four SSO redirect paths stay baselined deliberately: a browser-redirect
// start/callback pair is not something a client codes against.
//
// COUNTED from the file, not subtracted — the instruction this block gives
// after #2578, and the reason the previous value was once one too high.
// 192 → 189 (#3270, on main): the three session-revocation paths.
// 189 → 178 (#3080, this branch): the eleven asset-register paths are
// documented now (`assets.paths.ts`), so they leave the baseline in the same
// diff that describes them — eighteen operations, the whole domain rather than
// a slice, because `GET /assets` serves three different bodies and documenting
// one branch would have been less honest than the baseline entry it replaces.
//
// THIS IS THE MERGE THE BLOCK ABOVE WARNS ABOUT, and it happened exactly as
// written: both branches lowered this constant from 192 — main to 189, this
// one to 181 — and git offered one number over a baseline that had lost BOTH
// sets of rows. Neither side's value was right, which is the off-by-N the
// `toBe` below exists to refuse.
//
// So: COUNTED from the merged `openapi-undocumented-baseline.json`, which
// holds 178 entries. Not subtracted from either side.
// 178 → 168 (#3080): the evidence REGISTER — the seven tenant-scoped paths
// plus the three unprefixed legacy ones that mirror them, which belong in the
// same diff because the only honest way to describe them is beside the route
// they should be used instead of.
//
// Retention (restore, purge, the per-record retention write, and the four
// `retention/*` paths) and the byte-handling routes (uploads, imports,
// imports/{jobId}, files/{fileId}/download) stay baselined. That is a scope
// decision, not an oversight: each is its own family with its own hazards —
// scanning and egress gating for the bytes, a sweep that writes NEEDS_REVIEW
// for retention — and half-covering them from this module would describe them
// less honestly than the baseline does.
//
// COUNTED from the file.
// 168 → 161 (#3080): evidence RETENTION — the sweep, the three expiry reads,
// the per-record retention write, and the restore/purge pair. Its own module
// rather than part of the register's: the register answers "what do we hold"
// and this answers "for how long, and what happens when that runs out", and
// `purge` is the only operation in this API that destroys stored BYTES.
//
// COUNTED from the file.
// 161 → 157 (#3288, on main): the evidence BYTE routes — the multipart
// upload, the ZIP import and its poll, and the download. That completed the
// evidence domain at 21 of 21 paths.
//
// 157 → 149 (this branch): the knowledge base's ARTICLE surface — browse,
// author, version, publish, archive/unarchive and the worker read-receipt.
// Separate from `knowledge.paths.ts`, which documents «Почва»: a static
// published guide with no lifecycle and nothing to author, where this is the
// CMS. `ask` and `satellite-guide` stay baselined — `ask` is an LLM
// cost-and-abuse surface with its own permission gate, its own rate limit and
// a grounded no-sources answer returned as a 200, and it earns its own
// treatment rather than an appendix here.
//
// BOTH blocks kept and the value COUNTED from the merged baseline (149
// entries), not carried from either side. I had written 153 on this branch,
// which was 161 − 8 against a baseline that had since lost the four byte
// routes — the same off-by-N the `toBe` below refuses, and the second time
// this merge has produced it.
// 149 → 147 (#3080): `ask` and the satellite guide, which COMPLETES the
// knowledge domain — 12 of 12 paths, verified by zero `/knowledge` entries
// left in the baseline rather than by adding up the chunks.
//
// They went into `knowledge.paths.ts` beside «Почва» rather than a third
// knowledge module: the two guides are published reference content with no
// lifecycle, and `ask` answers a question rather than returning a row, so
// none of the three belongs with the article CMS.
//
// COUNTED from the file.
// 147 → 139 (#3080): process maps — the canvas, its version history and
// the two exports. The GRC surface that survived the teardown: its models
// moved to `automation.prisma` rather than being deleted, so these routes are
// live.
//
// Documented AFTER #3291 fixed the gate they would otherwise have had to
// describe as broken, which is the cheaper order when a defect and its
// documentation land together.
//
// COUNTED from the file.
const UNDOCUMENTED_CEILING = 12;
// Lowered 200 -> 197 by #3080: the three `tasks/bulk/{assign,due,status}` routes
// are described now, beside the `bulk/delete` sibling that was documented first.
// 197 -> 196 by #3264: `tasks/{taskId}/activity`, which was held back from that
// first batch on purpose — its payload carried the actor's email and the whole
// audit row, and documenting that shape would have blessed it. Narrowed first,
// then described.
// 196 -> 192 by #3080's third chunk: `tasks/metrics`, the two
// `tasks/{taskId}/evidence` operations and `tasks/{taskId}/links/{linkId}`,
// which completes the `tasks` family — every path under it is described now.
// 192 -> 189 by #3080's fourth chunk: the three session-revocation routes. They
// were worth doing before the bigger families because all three bump a
// PLATFORM-WIDE `sessionVersion` and none of their names says so.
// COUNTED from the file as the block above instructs, not subtracted.
// Lowered 246 -> 245 by #1376: `/api/auth/register` was retired, so its
// baseline entry went with it. The ceiling tracks the baseline exactly —
// leaving slack is how a shrink-only ratchet quietly becomes a denylist with
// room for one more.

interface Baseline {
    _README: string[];
    undocumented: string[];
}

const spec = JSON.parse(fs.readFileSync(SPEC_PATH, 'utf8')) as {
    paths?: Record<string, Record<string, unknown>>;
};
const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) as Baseline;




/**
 * The verbs a route file exports.
 *
 * Text-matched rather than parsed, and control 1b is what makes that safe: if
 * this pattern missed a spelling, some file would report zero methods, and no
 * file legitimately exports none.
 */
function methodsExported(routeFile: string): string[] {
    const src = fs.readFileSync(path.join(ROOT, routeFile), 'utf8');
    return METHODS.filter((m) =>
        new RegExp(String.raw`export\s+(?:async\s+)?(?:const|function)\s+${m}\b`).test(src),
    );
}

const FILES = routeFiles();
const REGISTERED = new Set(Object.keys(spec.paths ?? {}));
const BASELINED = new Set(baseline.undocumented);

/**
 * The DORMANT surfaces, enumerated — and since #3080 finished the tail, the
 * only thing left on the baseline.
 *
 * ## Why this exists now and could not before
 *
 * The baseline's own `_README` records that its dormant count was written as
 * prose and was wrong TWICE for the same reason — "the number is prose and
 * nothing derives it from the array. If it needs changing a third time, derive
 * it instead." It could not be derived while the baseline also held an
 * ordinary undocumented tail: there was no property separating "dormant by
 * ruling" from "not got to yet".
 *
 * The tail is gone. Every addressable path is described, so the baseline now
 * contains EXACTLY the surfaces the owner ruled stay undescribed while their
 * runtime flags are off (2026-11-27): tenant SSO, SCIM, and the entry points
 * that answer 404 for the same reason.
 *
 * ## What the assertion below buys
 *
 * It closes the baseline. A newly added route can no longer be parked here
 * quietly — it must be DOCUMENTED, or it must be a dormant surface added to
 * this list with its reason, which is a visible line in a diff. That is the
 * state `_README` describes as the goal: "New undocumented routes are blocked;
 * the tail is not" — with the tail now at zero.
 *
 * It is an ENUMERATION rather than a pattern on purpose. A regex over `sso`
 * and `scim` would admit any future path containing those letters, and this
 * repo has paid for pattern-matched populations repeatedly. Adding a genuinely
 * new dormant surface costs one line here plus the entry; that cost is the
 * point.
 */
const DORMANT_SURFACES: ReadonlySet<string> = new Set([
    // Tenant SAML/OIDC SSO — `auth.tenant-sso` is off and no flag row exists,
    // so every entry point answers 404.
    '/api/auth/sso/oidc/callback',
    '/api/auth/sso/oidc/start',
    '/api/auth/sso/saml/callback',
    '/api/auth/sso/saml/start',
    '/api/sso',
    '/api/t/{tenantSlug}/sso',
    // SCIM — `auth.scim` is off. `authenticateScimRequest` refuses BEFORE it
    // looks at the token, so a dormant surface does not confirm a token is live.
    '/api/scim/v2/Groups',
    '/api/scim/v2/Groups/{id}',
    '/api/scim/v2/ServiceProviderConfig',
    '/api/scim/v2/Users',
    '/api/scim/v2/Users/{id}',
    // The SCIM TOKEN configuration — a different route family from
    // `/api/scim/v2/**`, gating on `assertScimEnabled`, so the same 404.
    '/api/t/{tenantSlug}/admin/scim',
]);

describe('every API route is described, exempt, or on a shrinking baseline', () => {
    describe('the guard is reading a real tree and a real spec', () => {
        it('the filesystem walk found route files', () => {
            // Without this, a renamed API directory makes every assertion below
            // pass over an empty set — the empty-selection defect this repo
            // keeps finding.
            expect(FILES.length).toBeGreaterThan(300);
        });

        it('the spec parsed and describes endpoints', () => {
            expect(REGISTERED.size).toBeGreaterThan(0);
        });

        it('every route file exports at least one HTTP method', () => {
            // Control on `methodsExported`. A file reporting zero would mean the
            // pattern is wrong, not that the route is empty.
            //
            // Asserted as a POSITIVE TOTAL, not as an absence of zeros. The
            // first version of this was `FILES.filter((f) => methodsExported(f)
            // .length === 0)` and `selector-teeth` killed it: gutting
            // `methodsExported` to `new Set()` leaves `.length` UNDEFINED,
            // `undefined === 0` is false, so nothing was flagged and the
            // control reported every file healthy while the function returned
            // nothing at all. Summing makes the same gut produce NaN, and
            // `NaN > 400` is false — so the hole fails instead of passing.
            const counts = FILES.map((f) => methodsExported(f).length);
            const total = counts.reduce((a, b) => a + b, 0);
            expect(total).toBeGreaterThan(400); // 498 today
            expect(counts.filter((n) => !(n > 0))).toEqual([]);
        });

        it('every REGISTERED path maps back to a route file that exists', () => {
            // Control on the mapper, in the direction the baseline cannot hide.
            // A broken mapping would report all 353 routes undocumented; this
            // fails first and says so.
            const orphaned = [...REGISTERED].filter(
                (p) => !fs.existsSync(path.join(ROOT, toRouteFile(p))),
            );
            expect(orphaned).toEqual([]);
        });
    });

    describe('completeness', () => {
        it('no route file is undocumented without being baselined', () => {
            const unaccounted = FILES.filter(
                (f) => !EXEMPT_ROUTE_FILES.has(f) && !REGISTERED.has(toOpenApiPath(f)) && !BASELINED.has(toOpenApiPath(f)),
            );
            if (unaccounted.length > 0) {
                throw new Error(
                    `${unaccounted.length} API route(s) are neither described in ` +
                        `src/generated/openapi.json nor listed in ` +
                        `tests/guards/openapi-undocumented-baseline.json:\n` +
                        unaccounted.map((f) => `  ${f}  ->  ${toOpenApiPath(f)}`).join('\n') +
                        `\n\nDescribe it in the matching src/lib/openapi/paths/*.paths.ts module, ` +
                        `or add its path to the baseline AND raise UNDOCUMENTED_CEILING in this ` +
                        `file — which is a visible line in your diff, deliberately.`,
                );
            }
            expect(unaccounted).toEqual([]);
        });

        it('a REGISTERED path documents every method its route file exports', () => {
            const gaps: string[] = [];
            for (const p of REGISTERED) {
                const file = toRouteFile(p);
                if (!fs.existsSync(path.join(ROOT, file))) continue; // control 1d owns this
                const documented = new Set(Object.keys(spec.paths?.[p] ?? {}).map((m) => m.toUpperCase()));
                for (const m of methodsExported(file)) {
                    if (!documented.has(m)) gaps.push(`${p} exports ${m}, spec does not describe it`);
                }
            }
            // Strict from day one: 0 of 26 registered paths omit a method today,
            // so there is no existing debt this would have to grandfather.
            expect(gaps).toEqual([]);
        });
    });

    describe('the baseline cannot rot', () => {
        it('no baselined path is already described', () => {
            const stale = baseline.undocumented.filter((p) => REGISTERED.has(p));
            if (stale.length > 0) {
                throw new Error(
                    `${stale.length} baseline entr(ies) are now described in the spec. ` +
                        `Delete them from tests/guards/openapi-undocumented-baseline.json and ` +
                        `lower UNDOCUMENTED_CEILING to ${baseline.undocumented.length - stale.length} ` +
                        `in the same diff:\n` +
                        stale.map((p) => `  ${p}`).join('\n'),
                );
            }
            expect(stale).toEqual([]);
        });

        it('no baselined path points at a route file that no longer exists', () => {
            const orphaned = baseline.undocumented.filter(
                (p) => !fs.existsSync(path.join(ROOT, toRouteFile(p))),
            );
            if (orphaned.length > 0) {
                throw new Error(
                    `${orphaned.length} baseline entr(ies) name a route that was deleted or ` +
                        `moved. Remove them and lower UNDOCUMENTED_CEILING accordingly:\n` +
                        orphaned.map((p) => `  ${p}`).join('\n'),
                );
            }
            expect(orphaned).toEqual([]);
        });

        it('the baseline only shrinks', () => {
            expect(baseline.undocumented.length).toBeLessThanOrEqual(UNDOCUMENTED_CEILING);
        });

        it('the ceiling tracks the baseline rather than floating above it', () => {
            // Slack here would let entries be added silently up to the gap, which
            // is how an upward ratchet quietly becomes a denylist.
            expect(UNDOCUMENTED_CEILING).toBe(baseline.undocumented.length);
        });

        it('every baselined path is unique', () => {
            expect(new Set(baseline.undocumented).size).toBe(baseline.undocumented.length);
        });
    });

    describe('the baseline is CLOSED to anything but a dormant surface (#3080)', () => {
        it('[openapi-complete] every baselined path is a declared dormant surface', () => {
            console.log(
                `[openapi-complete] baseline holds ${baseline.undocumented.length} path(s); `
                    + `${DORMANT_SURFACES.size} dormant surface(s) declared`,
            );
            // The count the `_README` got wrong twice as prose, DERIVED.
            const notDormant = baseline.undocumented.filter((p) => !DORMANT_SURFACES.has(p)).sort();
            if (notDormant.length > 0) {
                throw new Error(
                    `${notDormant.length} baselined path(s) are not declared dormant surfaces:\n\n`
                        + notDormant.map((p) => `  ${p}`).join('\n')
                        + '\n\n#3080 documented the whole addressable tail, so the baseline is '
                        + 'now CLOSED: a route is described in the spec, exempted in '
                        + '`scripts/lib/api-routes.ts` with its reason, or a dormant surface '
                        + 'listed in `DORMANT_SURFACES` above. Parking a new route here '
                        + 'quietly is the thing this closes — if it genuinely answers 404 '
                        + 'behind a runtime flag, add it to that list WITH the flag named.',
                );
            }
            expect(notDormant).toEqual([]);
        });

        it('every declared dormant surface is actually ON the baseline', () => {
            // The other direction: a dormant entry that has since been
            // DOCUMENTED must leave this list, or the list becomes a place
            // where a described surface is still described as dark. Same
            // no-stale-entries rule the baseline itself carries.
            const stale = [...DORMANT_SURFACES].filter((p) => !BASELINED.has(p)).sort();
            expect({ declaredButNotBaselined: stale }).toEqual({ declaredButNotBaselined: [] });
        });

        it('the two sets are the SAME SIZE, so neither can drift unnoticed', () => {
            // Belt and braces over the two directions above: equal sizes plus
            // mutual inclusion is set equality, and it is the equality that
            // makes `UNDOCUMENTED_CEILING` a derived number rather than a
            // second place to maintain the same fact.
            expect(DORMANT_SURFACES.size).toBe(baseline.undocumented.length);
        });
    });

    describe('the exemption is real', () => {
        it('[openapi-complete] every exempt route file exists', () => {
            // An exemption for a file that is gone is an exemption nobody can
            // evaluate, and it would sit here forever.
            console.log(
                `[openapi-complete] ${EXEMPT_ROUTE_FILES.size} exempt route file(s): `
                    + `${NON_SURFACE_ROUTE_FILES.size} not-our-surface, `
                    + `${NOT_AN_API_OPERATION.size} not-an-API-operation`,
            );
            // A floor, so a set that stopped resolving cannot pass this over
            // nothing — the #865 shape one level down.
            expect(EXEMPT_ROUTE_FILES.size).toBeGreaterThanOrEqual(3);
            for (const f of EXEMPT_ROUTE_FILES) {
                expect({ file: f, exists: fs.existsSync(path.join(ROOT, f)) })
                    .toEqual({ file: f, exists: true });
            }
        });

        it('the two exemption sets are DISJOINT', () => {
            // A file in both would be excluded from the inventory as well,
            // which is the thing `NOT_AN_API_OPERATION` exists to avoid. The
            // overlap would be invisible otherwise: the union behaves
            // identically either way, and only the LEDGER would go wrong.
            const both = [...NOT_AN_API_OPERATION].filter((f) =>
                NON_SURFACE_ROUTE_FILES.has(f),
            );
            expect({ inBothSets: both }).toEqual({ inBothSets: [] });
        });

        it('a NOT_AN_API_OPERATION route is still a route on disk, so the ledger keeps it', () => {
            // The property that makes the split correct rather than merely
            // tidy: these files must remain in the inventory's population.
            // `routeFiles()` filters only `NON_SURFACE_ROUTE_FILES`, so every
            // entry here must still come back from it.
            const onDisk = new Set(routeFiles());
            const missing = [...NOT_AN_API_OPERATION].filter((f) => !onDisk.has(f));
            expect({ absentFromTheLedgerPopulation: missing })
                .toEqual({ absentFromTheLedgerPopulation: [] });
        });
    });
});
