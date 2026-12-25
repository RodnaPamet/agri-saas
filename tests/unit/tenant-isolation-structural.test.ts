/**
 * Structural guardrails for tenant/scope isolation.
 *
 * These tests scan the codebase and FAIL if:
 * 1. session.tenantId is used outside allowlisted files
 * 2. Protected pages exist outside /t/[tenantSlug]
 * 3. Business API routes exist outside /api/t/[tenantSlug] (auth routes excluded)
 */

import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';

const SRC_ROOT = path.resolve(__dirname, '../../src');

function walkDir(dir: string, ext = '.ts'): string[] {
    if (!fs.existsSync(dir)) return [];
    const results: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...walkDir(fullPath, ext));
        } else if (entry.name.endsWith(ext) || entry.name.endsWith('.tsx')) {
            results.push(fullPath);
        }
    }
    return results;
}

describe('Structural Guard: Tenant Isolation Conventions', () => {
    // ─── 1. Forbid session.tenantId usage ───
    describe('session.tenantId must not be used outside allowlisted files', () => {
        // These files are allowed to use session.tenantId:
        // - context.ts: builds RequestContext from session for legacy routes
        // - audit-log.ts: legacy wrapper (no routes call it, but kept for backward compat)
        const ALLOWLIST = new Set([
            path.join(SRC_ROOT, 'app-layer', 'context.ts'),
            path.join(SRC_ROOT, 'lib', 'audit-log.ts'),
        ]);

        const allTsFiles = walkDir(SRC_ROOT);

        for (const filePath of allTsFiles) {
            if (ALLOWLIST.has(filePath)) continue;
            // Skip test files and declaration files
            if (filePath.includes('__tests__') || filePath.endsWith('.d.ts')) continue;

            const relPath = filePath.replace(SRC_ROOT + path.sep, '');

            it(`${relPath} must NOT use session.tenantId`, () => {
                // #1774 — blanked: a comment naming `getLegacyCtx` must
                // not read as a call to it.
                const content = blankNonCode(fs.readFileSync(filePath, 'utf8'));
                const lines = content.split('\n');
                const violations = lines.filter((line) => {
                    const trimmed = line.trim();
                    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return false;
                    return /session\.tenantId/.test(trimmed);
                });
                expect(violations).toEqual([]);
            });
        }
    });

    // ─── 2. Forbid protected pages outside /t/[tenantSlug] ───
    describe('protected pages must live under /t/[tenantSlug]', () => {
        const appDir = path.join(SRC_ROOT, 'app');

        // These root-level pages are allowed (they're redirectors/public):
        const ALLOWED_ROOT_PAGES = new Set([
            // P3.8 — the landing page for a signed-out visitor, and a
            // redirect to /tenants for a member. It was a pure redirector
            // when this entry was written; it now also renders public
            // marketing copy, which has nothing to isolate.
            'page.tsx',
            'login',             // Public login page
            'register',          // Public register page
            'forgot-password',   // Public password-reset request page (credentials flow)
            'reset-password',    // Public password-reset confirm page (emailed token link)
            'account',           // Identity-level account settings (e.g. /account/security
                                 // change-password). Not tenant-scoped — a user's
                                 // password is one identity, shared across every tenant.
            'dashboard',         // Legacy redirect shim → /t/<slug>/dashboard
            'not-found.tsx',     // 404 page
            'error.tsx',         // Error boundary
            'layout.tsx',        // Root layout
            'global-error.tsx',  // Global error boundary
            'audit',             // Public auditor share view (/audit/shared/[token])
            // Privacy notice. Deliberately public and tenant-LESS: the
            // promotions consent box links to it before a farmer submits a
            // request, and a prospective user must be able to read it without
            // an account. It renders no tenant data — only a description of
            // how the software handles data — so it has nothing to isolate.
            'cookies',
            'privacy',
            // Epic 1, PR 3 — invite preview page (sign-in gated, any tenant).
            // User is not yet a member of the target tenant — cannot go under /t/.
            'invite',
            // Epic 1, PR 3 — landing for authenticated users with no active membership.
            // PR 4 wires middleware to redirect here when JWT has no tenantId.
            'no-tenant',
            // Epic 1, R-1 — tenant picker: user selects which of their memberships to enter.
            // Must be root-level (not under /t/) because the user hasn't chosen a tenant yet.
            'tenants',
            // P11.5 — where Android's share sheet lands. A share arrives with
            // no farm, so this page only CHOOSES one (from the database, like
            // /tenants) and redirects into /t/{slug}/share, where the photo is
            // used under that farm's context. Renders farm names and nothing
            // else. `share-target` is a route, not a page.
            'share',
            // #3861 — where «Пиши» on a farm's public page leads. A
            // conversation is between two people and has no farm, and the
            // public page cannot know which of the visitor's farms to name in
            // a /t/ path. Reads that person's own memberships and a PUBLISHED
            // profile, nothing else.
            'social',
            // Epic O-4 — hub-and-spoke org layer. Pages under /org/[orgSlug]
            // resolve OrgContext (NOT RequestContext) and operate above the
            // tenant scope. Drill-down navigations from the portfolio still
            // route into /t/{tenantSlug}/... where standard tenant
            // isolation applies.
            'org',
            // Epic G-3 — public token-gated vendor questionnaire response
            // page. The external respondent has no session and no tenant
            // membership; the page is reached via the email's
            // ?t=<rawToken> link. Token verification matches against the
            // assessment row's tenantId; the page lives outside /t/ by
            // design. Mirrors the audit/shared shape.
            'vendor-assessment',
            // P3.8 — the farm-registration wizard. It is PRE-TENANT by
            // definition and cannot live under /t/[tenantSlug]: steps 1-2
            // run with no session at all, and the slug that would form the
            // path does not exist until step 6 creates the farm. The page
            // reads no tenant data — it gates on the
            // `social.farm-registration` flag and otherwise only collects
            // what it is about to send to POST /api/me/farms, which does
            // its own authorization.
            'start',
            // P3.1 — the legal surfaces. Both are public, tenant-less pages of
            // prose: the terms of use (linked from the registration consent
            // checkbox, so readable before an account exists) and the Digital
            // Services Act single point of contact (whose readers — a
            // restricted user, an authority, a court — are by definition not
            // signed in). Neither reads a session or renders tenant data, so
            // there is nothing to isolate. Mirrors the 'privacy' entry above.
            'terms',
            'dsa-contact',
            // P3.1 / #1376 — the consent interstitial. Identity-level, not
            // tenant-scoped: accepting terms is an act of the PERSON, and a
            // user may hold several farms, so there is no slug to scope it to.
            // It reads only `session.user.termsPending` and renders no tenant
            // data. The Edge gate redirects here, so it has to be a real URL
            // rather than a modal inside the shell it is gating.
            'accept-terms',
            // #3463 — the access-key hold, the terms page's twin: a new
            // account belongs to no farm yet, so there is no slug to put it
            // under, and the Edge redirects here.
            'access-key',
            // OD33 — the 18+ declaration hold, the same twin: declaring an
            // age is an act of the PERSON, the Edge redirects here, and it
            // renders no tenant data.
            'confirm-age',
            // #1657 — where a suspended account is sent instead of a page.
            // Person-level by NECESSITY, not by preference: it exists because
            // every `/t/{slug}` page now redirects here, so putting it under
            // `/t/{slug}` would make the destination unreachable from the
            // thing that redirects to it. A suspended person may also hold
            // several farms, so there is no slug to scope it to.
            //
            // It reads a session only to decide whether to offer sign-out, and
            // renders no tenant data at all — the sentence and a button.
            'suspended',

            // P6.5 (#1814) — `/f/[handle]`, a farm's PUBLIC page.
            //
            // Outside `/t/{slug}` by necessity rather than preference, and the
            // reasoning is the inverse of every other entry here: this page is
            // not protected at all. It is in `PUBLIC_PATH_PREFIXES`, reads no
            // session, and is reached by strangers holding a shared link or a
            // printed QR code (P6.7) who have no account.
            //
            // It also cannot be scoped to a slug even in principle. The owner
            // ruled on 2026-10-14 that a handle is a SEPARATE public
            // identifier, precisely so a published link does not carry the
            // internal routing key — so `/t/{slug}/f/...` would reintroduce
            // the coupling the ruling exists to prevent.
            //
            // It renders no tenant data: it reads ONLY `PublicFarmProfile`,
            // which has no `tenantId` to join through and no PII columns at
            // all, through `runWithoutRls({ reason: 'public-projection-read' })`.
            // So the invariant this guard protects — a page outside `/t/` must
            // not reach tenant data — holds structurally rather than by
            // review.
            'f',
            // P10.5 — `/r/[code]`, a referral landing page (OD28).
            //
            // Public for the same reason as `f`: it is opened by a farmer who
            // has no account yet, from a link forwarded in Viber, and it is in
            // `PUBLIC_PATH_PREFIXES`. It reads ONLY `ReferralCode` (tenantless)
            // to decide whether the code is live, renders fixed copy, and
            // never names the inviter — so it reaches no tenant data at all.
            'r',
            // «Вдъхновение» — the book library (#2980 PR 3).
            //
            // Owner ruling 2026-11-13, with a mechanism behind it rather than
            // a preference. A book belongs to no farm — `Book` and
            // `BookChapter` carry no `tenantId` at all — and the PATH SHAPE is
            // what carries the surface to every role including a
            // MECHANISATOR: the operator lockdown in `src/middleware.ts` sits
            // inside `if (isTenantPath(pathname))`, so a non-tenant path is
            // excluded before `isOperatorAllowedPath` is consulted, and that
            // allowlist does not name the library.
            //
            // `/t/{slug}/library` was rejected for two further reasons: it
            // would need an entry in the separate hand-written page
            // enumeration, and it would imply a per-farm library that does not
            // exist.
            //
            // The invariant this guard protects — a page outside `/t/` must
            // not reach tenant data — holds structurally, and more cleanly
            // than for `f` above: the pages are SHELLS. They render no data at
            // all. Both fetch `/api/library/books…` from the client, which
            // runs `getUserCtx` and `runInUserContext`, and there is no tenant
            // in the path for either page to resolve even if it wanted one.
            // The reads are of a GLOBAL CATALOGUE whose RLS admits any
            // authenticated session and whose rows have no `tenantId` to join
            // through.
            //
            // They are not unguarded: each gates on `auth()`,
            // `redirectIfSuspended` and `isFeatureEnabled('library.enabled')`,
            // and `/library` is in `isPersonPath` so the Edge applies the MFA
            // gate — which `/api/library/books` itself lacked until this PR.
            'library',
        ]);

        // Get immediate children of app/ that are page directories
        if (fs.existsSync(appDir)) {
            const entries = fs.readdirSync(appDir, { withFileTypes: true });
            for (const entry of entries) {
                // Skip t/ (tenant-scoped), api/ (API routes), and allowed items
                if (entry.name === 't' || entry.name === 'api') continue;
                if (ALLOWED_ROOT_PAGES.has(entry.name)) continue;

                // Skip Next.js template files and parenthesized route groups
                if (entry.name.startsWith('(') || entry.name.startsWith('_')) continue;

                if (entry.isDirectory()) {
                    // Check if this directory contains any page.tsx
                    const pagesInDir = walkDir(path.join(appDir, entry.name))
                        .filter((f) => f.endsWith('page.tsx'));

                    for (const pageFile of pagesInDir) {
                        const relPath = pageFile.replace(SRC_ROOT + path.sep, '');
                        it(`DISALLOWED: ${relPath} — protected page outside /t/[tenantSlug]`, () => {
                            // If this test runs, the page exists outside /t/ and isn't allowlisted
                            throw new Error(`Page file ${relPath} exists outside /t/[tenantSlug]. Move it or add to allowlist.`);
                        });
                    }
                }
            }
        }

        it('all tenant-scoped pages are under /t/[tenantSlug]', () => {
            // Verify /t/ directory exists and has pages
            const tenantPagesDir = path.join(appDir, 't');
            expect(fs.existsSync(tenantPagesDir)).toBe(true);

            const tenantPages = walkDir(tenantPagesDir)
                .filter((f) => f.endsWith('page.tsx'));
            expect(tenantPages.length).toBeGreaterThan(0);
        });
    });

    // ─── 3. Forbid API routes outside /api/t/[tenantSlug] (except auth) ───
    describe('business API routes must live under /api/t/[tenantSlug]', () => {
        const apiDir = path.join(SRC_ROOT, 'app', 'api');

        // Auth routes are allowed at the root level
        const ALLOWED_API_DIRS = new Set([
            'admin', 'auth', 't', 'risk-templates', 'audit', 'staging',
            'health', 'livez', 'readyz', 'stripe', 'security', 'csp-report',
            'storage', 'integrations', 'scim',
            // PWA web-vitals RUM sink — anonymous, public, no tenant scope
            // (mirrors the health/livez probes). See src/app/api/metrics.
            'metrics',
            // SP-4 — external webhook receivers (MS Graph change notifications).
            // Caller is Graph, not a tenant member; the receiver verifies
            // clientState + resolves the tenant itself.
            'webhooks',
            // Epic 1, PR 3 — public invite preview + redemption endpoints.
            // These routes are intentionally outside /api/t/[tenantSlug] because
            // the caller is not yet a tenant member and has no tenantId in scope.
            'invites',
            // P3.7 — pre-registration lookups (currently `eik-check`). The
            // caller is a person filling in the sign-up form: there is no
            // session, no tenant, and nothing to scope a result TO, so the
            // tenant-scoping invariant has no subject here rather than being
            // waived. Every route under this prefix is unauthenticated and
            // therefore enumerable by construction; the controls are a rate
            // limit and a response shape that is identical for every outcome,
            // documented in src/lib/openapi/paths/public-registry.paths.ts.
            // A route that needs a tenant does NOT belong here — it belongs
            // under /api/t/[tenantSlug].
            'public',
            // P3.6 — the signed-in person's own surface, starting with
            // `farms` (create a farm). AUTHENTICATED, unlike `public`, but with
            // no tenant: the caller either has no farm yet or is adding
            // another, so there is no tenantId to scope to. The invariant has
            // no subject here rather than being waived.
            //
            // What stands in for tenant scoping is that the subject is always
            // the SESSION USER and never an id in the body, so one person can
            // never act for another. A route here that took a user or tenant
            // identifier from the request would be the defect this exemption
            // could hide, and it is the thing to check in review.
            //
            // Additionally: `src/app/api/me/**` is classified SOCIAL by
            // `tests/guards/social-routes-are-flag-gated.test.ts`, so every
            // route under this prefix must call the feature gate and 404s
            // while its flag is off.
            //
            // A route that needs a tenant does NOT belong here.
            'me',
            // #3070 — «Лунен календар». PERSON-scoped and farm-free, and here
            // the invariant has no subject in a stronger sense than `me`: the
            // answer contains no farm data at all. It is the sidereal position
            // of the Moon, identical for every caller in the country on a
            // given date, so there is nothing to scope and nothing a wrong
            // scope could leak.
            //
            // It is outside /api/t/[tenantSlug] because the owner's
            // requirement is that the calendar works BEFORE a farmer has a
            // farm, and a tenant route cannot serve somebody with no
            // membership. Authenticated all the same (`getUserCtx`), and
            // behind the `lunar.enabled` flag.
            //
            // What stands in for tenant scoping: the route reads NO tenant
            // table. A future lunar route that wanted a farm's blocks — to
            // suppress sowing advice on a frost day, say (#3077) — does NOT
            // belong here; it belongs under /api/t/[tenantSlug], which is
            // precisely the split that keeps this exemption honest.
            'lunar',
            // «Агрономически календар» — the same reasoning as `lunar`
            // immediately above, and for a second reason of its own: the
            // answer is PUBLISHED agronomy with a citation per window, so it
            // is not merely farm-free, it is public knowledge the farm has no
            // claim over. Authenticated all the same, and behind
            // `agro.calendar`.
            //
            // The region is picked by the CLIENT from the farm's blocks. Doing
            // it here would need the farm, which is what this route does
            // without — and a farm with blocks in both halves of the country
            // has no single region to inherit.
            'agro-calendar',
            // National yields + support rates (agrent-ios#638) and pest and
            // disease thresholds (agrent-ios#636) — the `agro-calendar`
            // reasoning exactly: published МЗХ figures with a page each,
            // identical for every farm, read from a committed dataset and
            // from NO table at all. Authenticated (`getUserCtx`); ungated by
            // owner ruling. A route that compared a farm's own observations
            // against these thresholds would read the farm's data and belongs
            // under /api/t/[tenantSlug] instead.
            'agro-benchmarks',
            'agro-thresholds',
            // #3173 — МЗХ's national harvest and sowing progress for Табло.
            // Unlike the three above it reads a TABLE, but a tenantless one
            // (CampaignProgressSnapshot, like MarketPricePoint): the same
            // national figures for every farm, nothing about any farm.
            'agro-progress',
            // P5.2a (#1593) — the person-scoped SOCIAL surface, starting with
            // `reports` (file a DSA Art 16 notice, read your own back).
            // AUTHENTICATED like `me`, and with no tenant for a stronger
            // reason than `me` has: a notice is about a PERSON's conduct and
            // carries no `tenantId` at all, so there is nothing to scope to
            // rather than nothing yet.
            //
            // A tenant-scoped path would in fact BREAK this surface, not
            // merely misfile it: `content_report_reporter_read` matches on
            // `app.user_id`, which `runInTenantContext` deliberately does not
            // set, so a reader under a tenant context sees ZERO ROWS WITH NO
            // ERROR — indistinguishable from having filed nothing.
            //
            // What stands in for tenant scoping is the same thing as under
            // `me`, plus a database policy: the subject is always the SESSION
            // USER (never an id in the body — `FileReportSchema.strip()` drops
            // a client-supplied `reporterUserId`), and the read is filtered by
            // RLS rather than by a query clause.
            //
            // Unlike `me`, routes here are ALSO operator-blocked
            // (`isOperatorBlockedPersonPath`), which is why a reporting
            // surface belongs under this prefix rather than that one.
            'social',
            // #2980 — «Вдъхновение», the book library. AUTHENTICATED like
            // `me` and `social`, and tenantless for the strongest reason of
            // the three: a book is GLOBAL CATALOGUE data. `Book` and
            // `BookChapter` carry no `tenantId` at all and every farm reads
            // the same copy, exactly as for `Unit`, `AgriEvent` and
            // `SoilSample` — so the invariant has no subject here rather than
            // being waived, and both models are named in
            // `global-catalogue-models` with that reason.
            //
            // A tenant-scoped path would not merely misfile it. The owner
            // ruled the surface non-tenant (2026-11-13) because a MECHANISATOR
            // must reach it: the operator lockdown lives inside
            // `if (isTenantPath(pathname))`, so a non-tenant path is never
            // asked about, while `/api/t/{slug}/library` would be refused by
            // `isOperatorAllowedPath` — an allowlist the library is not on.
            // `tests/unit/library-reaches-the-operator.test.ts` executes that.
            //
            // What stands in for tenant scoping is `publishedAt`, enforced in
            // the query AND in `book_select`, which is the only disclosure
            // boundary these tables have. A route here that took a tenant
            // identifier from the request would be the defect this exemption
            // could hide; there is nothing per-farm to take.
            'library',
            // Epic O-1/O-2 — hub-and-spoke organization layer. Org
            // routes resolve `OrgContext` (NOT `RequestContext`) and
            // operate above the tenant scope. The cross-tenant drill-
            // down inside these routes still goes through
            // `withTenantDb(tid, …)` per-tenant — RLS is preserved.
            // See `src/app-layer/usecases/portfolio.ts` security
            // invariant comment for the full argument.
            'org',
            // GAP-10 — Swagger UI route. HARD 404 in production
            // (`isDocsEnabled()` in src/app/api/docs/route.ts), so it
            // never serves a request in a tenant-data context. The
            // tenant-scoping invariant doesn't apply to dev-only docs.
            'docs',
            // Epic G-3 — public token-gated vendor questionnaire
            // response surface. The external respondent has no
            // session and no tenant-membership; tenant resolution
            // happens through the assessment row's tenantId after
            // the SHA-256 access-token verifier matches. The path
            // is also in PUBLIC_PATH_PREFIXES so middleware skips
            // JWT verification. See
            // src/lib/security/external-assessment-access.ts and
            // src/lib/errors/route-exemptions.ts (anti_enumeration).
            'vendor-assessment',
            // Agro-intel — public token-gated data-stream ingestion
            // (`/api/agro/data-streams/[streamId]/ingest`). The caller is
            // a sensor/device with NO session and no tenant membership;
            // tenant resolution happens through the DataStream row's
            // tenantId after the SHA-256 ingest-token verifier matches.
            // Feature-flagged (AGRO_DATASTREAMS_ENABLED) + anti-enumeration
            // 401. The tenant-scoped data-stream CRUD lives under
            // /api/t/[tenantSlug]/agro/. See data-stream.ts (ingestReadings)
            // and route-exemptions.ts (anti_enumeration).
            'agro',
            // Avatar roadmap P3 — account-level (session-scoped)
            // routes. A user's profile/avatar is theirs across every
            // tenant, so `/api/account/*` resolves the session user,
            // never a `RequestContext` — the same reason `/api/auth/*`
            // sits outside `/api/t/`. The avatar upload/delete acts
            // only on `session.user.id`; the serve route is read-only.
            'account',
            // #930/#932 — the offline drain's identity probe
            // (`/api/offline/whoami`). It answers "who is signed in on this
            // DEVICE", which is a property of the SESSION, not of a tenant: a
            // user may belong to several, the outbox holds queued writes for
            // whichever tenant they were made in, and the SERVICE WORKER —
            // the caller that most needs the answer — has no tenant slug to
            // put in a URL. Scoping it to a tenant would make it answer a
            // different question, and a wrong one on a shared device.
            //
            // Same reasoning as `account` above and `auth` at the top: it
            // resolves the session user via `auth()`, never builds a
            // `RequestContext`, touches no tenant data, and returns nothing
            // but the caller's own id. Authentication is the middleware's,
            // which answers an unauthenticated API route with 401 JSON.
            'offline',
            // #944 — the OpenAPI document (`/api/openapi`). One global
            // contract describing the whole API; there is no per-tenant
            // variant, so a tenant-scoped URL would be a lie in the same way
            // `promotions` below is. It reads no tenant data and touches no
            // RequestContext — it returns a build artefact. It lives under
            // /api/ rather than public/ precisely SO the middleware's session
            // gate reaches it; a file in public/ is served by the static
            // handler before any application code runs.
            'openapi',
            // Promotions #12 — artwork for the GLOBAL promotions catalogue
            // (`/api/promotions/[id]/image`). `Promotion` has no tenantId and
            // the SAME image is rendered in every tenant's offers feed, so a
            // tenant-scoped URL would be a lie — it would break the moment a
            // second tenant rendered the same card, and would imply a
            // per-tenant asset that does not exist. Read-only and
            // session-gated (any authenticated user, never a RequestContext),
            // exactly like the `account` avatar serve route above; anonymous
            // access stays closed. The WRITE path is NOT here: uploads live at
            // /api/t/[tenantSlug]/admin/promotions/[id]/image, behind
            // requirePermission + assertPlatformSupport.
            'promotions',
        ]);

        // Legacy routes are allowed as documented thin wrappers
        // that delegate to getLegacyCtx → usecases (kept for backward compat)
        const ALLOWED_LEGACY_ROUTES = new Set([
            'assets', 'audit-log', 'audits', 'clauses', 'practices',
            'dashboard', 'evidence', 'files', 'findings', 'mapping',
            'notifications', 'policies', 'reports', 'risks', 'sso', 'tasks',
        ]);

        if (fs.existsSync(apiDir)) {
            const entries = fs.readdirSync(apiDir, { withFileTypes: true });

            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                if (ALLOWED_API_DIRS.has(entry.name)) continue;
                if (ALLOWED_LEGACY_ROUTES.has(entry.name)) continue;

                // Any NEW route directory that isn't in the allowlists is a violation
                const routeFiles = walkDir(path.join(apiDir, entry.name))
                    .filter((f) => f.endsWith('route.ts'));

                for (const routeFile of routeFiles) {
                    const relPath = routeFile.replace(SRC_ROOT + path.sep, '');
                    it(`DISALLOWED: ${relPath} — new API route outside /api/t/[tenantSlug]`, () => {
                        throw new Error(`Route ${relPath} exists outside /api/t/. New routes MUST go under /api/t/[tenantSlug]/.`);
                    });
                }
            }
        }

        it('all legacy API routes use getLegacyCtx (not direct prisma)', () => {
            // Verify that each allowed legacy route uses getLegacyCtx
            for (const dir of ALLOWED_LEGACY_ROUTES) {
                const routeFile = path.join(apiDir, dir, 'route.ts');
                if (!fs.existsSync(routeFile)) continue;

                // #1774 — blanked, as above.
                const content = blankNonCode(fs.readFileSync(routeFile, 'utf8'));
                const usesLegacyCtx = content.includes('getLegacyCtx');
                const usesUsecase = /import.*from.*usecases/.test(content);

                // Legacy routes must use getLegacyCtx OR import from usecases
                expect(usesLegacyCtx || usesUsecase).toBe(true);
            }
        });

        it('tenant-scoped API routes exist and outnumber legacy', () => {
            const tenantRouteDir = path.join(apiDir, 't');
            expect(fs.existsSync(tenantRouteDir)).toBe(true);

            const tenantRoutes = walkDir(tenantRouteDir)
                .filter((f) => f.endsWith('route.ts'));

            // We have 32 tenant routes vs 28 legacy — tenant should be >= legacy
            expect(tenantRoutes.length).toBeGreaterThanOrEqual(28);
        });
    });

    // ─── 4. Forbid flat fetch('/api/...') in tenant-scoped pages ───
    describe('tenant-scoped pages must use apiUrl() for all fetch calls', () => {
        const tenantPagesDir = path.join(SRC_ROOT, 'app', 't');

        if (fs.existsSync(tenantPagesDir)) {
            const pageFiles = walkDir(tenantPagesDir)
                .filter((f) => f.endsWith('page.tsx'));

            for (const filePath of pageFiles) {
                const relPath = filePath.replace(SRC_ROOT + path.sep, '');

                it(`${relPath} must NOT use flat fetch('/api/...')`, () => {
                    // #1774 — blanked, as above.
                    const content = blankNonCode(fs.readFileSync(filePath, 'utf8'));
                    const lines = content.split('\n');
                    // Global (non-tenant-scoped) API routes are allowed
                    const GLOBAL_APIS = ['/api/risk-templates', '/api/auth/'];
                    const violations = lines.filter((line) => {
                        const trimmed = line.trim();
                        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return false;
                        // Match fetch('/api/... or fetch(`/api/...
                        if (!/fetch\s*\(\s*[`'"]\/api\//.test(trimmed)) return false;
                        return !GLOBAL_APIS.some(p => trimmed.includes(p));
                    });
                    expect(violations).toEqual([]);
                });
            }
        }
    });
});
