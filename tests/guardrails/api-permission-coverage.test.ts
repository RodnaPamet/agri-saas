/**
 * Guardrail: Epic C.1 — API permission coverage.
 *
 * Locks in two invariants for every "privileged" API route, so a future
 * PR that adds a sensitive endpoint cannot ship without API-layer
 * permission enforcement:
 *
 *   1. The route file uses `requirePermission(...)` from
 *      `@/lib/security/permission-middleware`.
 *   2. The route's URL pathname matches at least one rule in
 *      `ROUTE_PERMISSIONS` — the declarative source of truth that
 *      `tools/SDK generation/docs read`.
 *
 * "Privileged" is defined deterministically below — currently every
 * route under `src/app/api/t/[tenantSlug]/admin/`. This is intentionally
 * narrow for Epic C.1; widening to other privileged surfaces (billing,
 * security, sso) lands in C.2 once those routes adopt
 * `requirePermission` and gain map entries.
 *
 * The complementary guardrail `admin-route-coverage.test.ts` keeps the
 * legacy role-based guards (`requireAdminCtx` etc.) honest. The two
 * together mean: a privileged route either uses the new permission
 * key model OR the legacy role model — never neither.
 *
 * Failure messages are written to be copy-paste-actionable. A reviewer
 * who sees a CI failure here should know exactly which file to edit
 * and which line to add.
 */

import * as fs from 'fs';
import * as path from 'path';

import {
    ROUTE_PERMISSIONS,
    isRouteCovered,
    type RoutePermissionRule,
} from '@/lib/security/route-permissions';
import { getPermissionsForRole } from '@/lib/permissions';

// ─── Discovery ───────────────────────────────────────────────────────

/**
 * Roots that are scanned for privileged route files. Each entry comes
 * with a short description that surfaces in failure output so a
 * reviewer can see why the directory is in scope.
 */
const PRIVILEGED_ROOTS: ReadonlyArray<{
    /** Filesystem path relative to repo root. */
    relPath: string;
    /** Human-readable rationale, surfaced in failures. */
    why: string;
}> = [
    {
        relPath: 'src/app/api/t/[tenantSlug]/admin',
        why: 'Tenant admin surface — RBAC management, SCIM, integrations, key rotation.',
    },
    // Epic D.3 — billing, SSO, security session-management bulk
    // endpoints, and the MFA-policy PUT all moved off legacy
    // `requireAdminCtx` to `requirePermission(...)`. Their
    // route directories now belong in scope so a future regression
    // here gets caught.
    {
        relPath: 'src/app/api/t/[tenantSlug]/billing',
        why: 'Stripe checkout/portal/events — admin-only commercial actions.',
    },
    // «Документи» (#2495). NOT an admin-only surface — every member of the
    // farm reads the library — so it is in scope for a different reason than
    // its neighbours: the rules in `ROUTE_PERMISSIONS` only mean something if
    // this guard can see the routes they name, and the library is the one
    // surface designed to hold LEASE CONTRACTS, which name third parties.
    // `ParcelLease.lessorName` is in `ENCRYPTED_FIELDS` for exactly that
    // reason, and the persistent-SWR allowlist excludes `/leases` on the same
    // grounds. A silently-unmatched rule here would weaken the coverage
    // signal over that.
    {
        relPath: 'src/app/api/t/[tenantSlug]/documents',
        why: 'Farm document library — reads for every member, writes for writers, and the surface that holds lease contracts naming third parties.',
    },
    {
        relPath: 'src/app/api/t/[tenantSlug]/inventory/lots/[lotId]/documents',
        why: 'Library files linked to a lot, under the library\'s own keys — the one route under inventory/ that has any.',
    },
    // Machine tracking (#2948 stage 3). In scope for `documents`' reason and
    // one step beyond it: the rules in `ROUTE_PERMISSIONS` only mean something
    // if this guard can see the routes they name, and these three routes serve
    // EMPLOYEE LOCATION DATA — `MachinePosition → Asset → TaskAsset →
    // Task.assigneeUserId` names the person who was at those coordinates,
    // minute by minute. The audience is OWNER + ADMIN by owner ruling, which is
    // narrower than any other read on this list, so a silently-unmatched rule
    // would weaken the coverage signal over the most confined surface here.
    {
        relPath: 'src/app/api/t/[tenantSlug]/machines',
        why: 'Machine tracking reads — the fleet, a day\'s track and a day\'s worked parcels. OWNER + ADMIN only, because a position trace is employee location data rather than an asset attribute.',
    },
    // #3026 — the task↔machine writes, and the root is NARROW on purpose.
    //
    // `farm-tasks` wholesale would be wrong: most routes under it are
    // deliberately member-level with no rule in `ROUTE_PERMISSIONS`, and
    // pulling the whole subtree in would demand a rule for each or an
    // exemption list that says nothing. This one directory is in scope for the
    // reason the `machines` entry gives — the rule only means something if this
    // guard can see the route it names, and the orphan check reported my rule
    // as dead precisely because the route sat outside every root.
    //
    // The GET in this directory is deliberately NOT wrapped: it carries
    // configuration and no coordinates, and a MECHANISATOR needs it for their
    // own open task. The file qualifies through its POST, and the per-file
    // check is satisfied by that — which is worth stating, because a reader
    // seeing this root might expect every export here to be gated.
    {
        relPath: 'src/app/api/t/[tenantSlug]/farm-tasks/[taskId]/assets',
        why: 'Attaching a machine to a task and detaching it — `machines.manage`, OWNER + ADMIN. The sibling GET is wider by design, so only the writes carry a rule.',
    },
    {
        relPath: 'src/app/api/t/[tenantSlug]/sso',
        why: 'Tenant SSO configuration — admin-only.',
    },
    {
        relPath: 'src/app/api/t/[tenantSlug]/security',
        why: 'Tenant security surface — MFA policy mutations + admin-driven session revocation.',
    },
    // Global framework catalogue. Both roots were absent, so a denial on
    // either emitted NO AUTHZ_DENIED row and neither was visible to this
    // guardrail — which is how a tenant-scoped route that can deprecate every
    // requirement of a standard, for every tenant, went unnoticed.
    {
        relPath: 'src/app/api/t/[tenantSlug]/schemes',
        why:
            'Scheme authoring writes the GLOBAL Framework table that every ' +
            'tenant reads, and burns a globally-unique key with no delete ' +
            'path. Platform-tenant gated in the usecase.',
    },
    // KB wire-up PR (W3/#91). Deliberately scoped to `knowledge/ask` only —
    // the sibling article CRUD routes (`GET/POST /knowledge`, etc.) stay on
    // the usecase-layer `assertCanRead/Write` gate like every other
    // read-mostly tenant surface; widening the whole `knowledge` root here
    // would force `requirePermission` onto routes that were deliberately
    // left off it. This one route is different: it is a per-request LLM
    // completion over a user-supplied string, so it gets the audited
    // permission gate (on top of its own rate limit) rather than riding
    // the coarse read/write role check alone.
    {
        relPath: 'src/app/api/t/[tenantSlug]/knowledge/ask',
        why: 'RAG Q&A over the knowledge base — an LLM-cost surface that ' +
            'warrants an audited AUTHZ_DENIED trail on top of its rate limit.',
    },
    // The two evidence byte routes, narrowly: the rest of `evidence` stays on
    // the usecase's coarse checks. These carry the flags a custom role can
    // switch off (`evidence.download`, `evidence.upload`).
    {
        relPath: 'src/app/api/t/[tenantSlug]/evidence/files',
        why: 'Serves the bytes of any stored file by id, so `evidence.download` is enforced and a refusal is audited.',
    },
    {
        relPath: 'src/app/api/t/[tenantSlug]/evidence/uploads',
        why: 'Stores a file as evidence, so `evidence.upload` is enforced and a refusal is audited.',
    },
    // «Предположение на ИИ» (P10.8). The same class as `knowledge/ask`: a paid
    // vision call per request, so the same audited gate on top of its limit.
    {
        relPath: 'src/app/api/t/[tenantSlug]/photo-hint',
        why: 'AI photo hint — a paid vision call per POST against the farm ' +
            'budget, so an audited AUTHZ_DENIED trail on top of PHOTO_HINT_LIMIT.',
    },
    // «Обясни» (#3773). Scoped to this directory only: the rest of `locations`
    // stays on the usecase-layer gate.
    {
        relPath: 'src/app/api/t/[tenantSlug]/locations/[id]/warning-explanation',
        why: 'AI explanation of a weather warning — a paid model call per POST, ' +
            'so an audited AUTHZ_DENIED trail on top of its rate limit.',
    },
];

/**
 * Routes intentionally excluded from API permission coverage. Each
 * entry MUST carry a `reason` so the carve-out is reviewable.
 *
 * Format: relative path from `src/app` (the same prefix `Next.js`
 * uses), e.g. `api/t/[tenantSlug]/admin/foo/route.ts`.
 */
const EXCLUDED_ROUTES: ReadonlyArray<{ relPath: string; reason: string }> = [
    // ── The assistant's answer stream (#2578) ───────────────────────
    {
        relPath: 'api/t/[tenantSlug]/assistant/stream/route.ts',
        reason:
            'A single route-level permission would have to be the UNION of '
            + 'every tool the assistant will read through — tasks, Дневник, '
            + 'expenses, prices — which is too WIDE rather than too narrow: it '
            + 'would grant through one gate what four gates refuse separately. '
            + 'The enforcement point is per TOOL, and each tool reads its '
            + 'subject through the usecase that already guards it. Today the '
            + 'route reads NO farm data at all (there is no tool loop yet), so '
            + 'tenant membership via `getTenantCtx` plus the '
            + '`assistant.enabled` flag is the whole gate, and the owner ruled '
            + 'the surface is for every role.\n\n'
            + 'REVISITED in #2578, as this entry required of the first-tool '
            + 'PR. Two things changed. The route now READS farm data, so the '
            + '"reads no farm data today" clause above is history rather than '
            + 'current state. And the per-tool claim is now held rather than '
            + 'asserted: `tests/guards/assistant-tools-go-through-usecases.test.ts` '
            + 'fails if `tools.ts` imports a repository or the Prisma client '
            + 'instead of a usecase. That matters because a repository read is '
            + 'tenantId-scoped and still SKIPS the policy — `listTasks` opens '
            + 'with `assertCanReadTasks(ctx)`, so a role the policy refuses is '
            + 'refused by the same code path an HTTP route would have used. '
            + 'Revisit again only if a tool needs data no usecase exposes.',
    },
    // ── Dictation for the assistant (#3901) ─────────────────────────
    {
        relPath: 'api/t/[tenantSlug]/assistant/transcribe/route.ts',
        reason:
            'Whoever may use the assistant may dictate to it, so this route '
            + 'copies the gates of `assistant/stream` above, which has no single '
            + 'permission. It returns no farm data: only the text of the '
            + 'recording the caller sent. It adds the farm switch and the '
            + "person's own agreement on top.",
    },
    {
        relPath: 'api/t/[tenantSlug]/assistant/speak/route.ts',
        reason:
            'The other half of dictation: whoever may use the assistant may '
            + 'hear its answer, behind the same gates and the farm\'s own switch '
            + 'for the AI voice. It returns no farm data: only the sound of the '
            + 'text the caller sent.',
    },
    // ── A file attached to the conversation (#3898) ─────────────────
    {
        relPath: 'api/t/[tenantSlug]/assistant/file-kind/route.ts',
        reason:
            'Whoever may use the assistant may attach to it, so this route '
            + 'copies the gates of `assistant/stream` above. It reads no farm data '
            + 'and stores nothing: it answers which form the caller\'s own file '
            + 'belongs to, and that form asks for its own right.',
    },
    // ── Catalogue READS (#P1) ───────────────────────────────────────
    // The frameworks + schemes roots are in scope because their WRITES reach
    // the global catalogue. These three are read-only: browsing a standard's
    // practice points is not a privileged act, and every role may do it
    // (`assertCanViewFrameworks` admits any authenticated member). Gating them
    // on `admin.manage` would hide the catalogue from the readers it exists
    // for. Each handler still resolves ctx via `getTenantCtx`, so tenant
    // membership is enforced.
    {
        relPath: 'api/t/[tenantSlug]/schemes/route.ts',
        reason:
            'GET only — lists government support measures (ДФЗ / МЗХ / EC). ' +
            'National open calls are public reference data, not one farm\'s ' +
            'business, so the route is read-open to every role exactly as ' +
            'AgriEvent and the news feed are. `getTenantCtx` still runs, so ' +
            'tenant membership is enforced and the route is not anonymous.',
    },
    {
        relPath: 'api/t/[tenantSlug]/frameworks/route.ts',
        reason:
            'GET only — lists the global catalogue. Read-open to every role ' +
            'via assertCanViewFrameworks; no write reachable here.',
    },
    {
        relPath: 'api/t/[tenantSlug]/frameworks/[frameworkKey]/tree/route.ts',
        reason:
            'GET only — requirement tree for display. Read-open to every ' +
            'role; no write reachable here.',
    },
    {
        relPath: 'api/t/[tenantSlug]/schemes/[schemeKey]/route.ts',
        reason:
            'GET only — one scheme plus this farm\'s progress against it. ' +
            'Catalogue reads are open to every role; the farm-specific half ' +
            'is tenant-scoped inside computeCoverage.',
    },
    {
        relPath: 'api/t/[tenantSlug]/schemes/[schemeKey]/applicability.csv/route.ts',
        reason:
            'GET only — the applicability CSV a farm hands its certifier. ' +
            'Read-open to every role; the export is of the caller\'s OWN ' +
            'tenant data (scoped in the usecase), not the catalogue.',
    },
    // Epic D.3 — self-service security routes that are intentionally
    // NOT admin-gated. Any authenticated tenant member may operate on
    // their own MFA enrolment / challenge / current session. The
    // handlers resolve ctx via `getTenantCtx` and the underlying
    // usecases scope each action to `ctx.userId`. Admin-driven
    // counterparts (`/admin/sessions`, `/security/sessions/revoke-{all,user}`)
    // ARE in scope and gated by `requirePermission`.
    {
        relPath: 'api/t/[tenantSlug]/security/sessions/revoke-current/route.ts',
        reason: 'Self-service: revoke MY sessions (scoped to ctx.userId).',
    },
    {
        relPath: 'api/t/[tenantSlug]/security/mfa/enroll/route.ts',
        reason: 'Self-service: enrol MY MFA factor (scoped to ctx.userId).',
    },
    {
        relPath: 'api/t/[tenantSlug]/security/mfa/enroll/start/route.ts',
        reason: 'Self-service: start MY MFA enrolment.',
    },
    {
        relPath: 'api/t/[tenantSlug]/security/mfa/enroll/verify/route.ts',
        reason: 'Self-service: verify MY MFA enrolment.',
    },
    {
        relPath: 'api/t/[tenantSlug]/security/mfa/challenge/verify/route.ts',
        reason: 'Self-service: complete MY MFA challenge during sign-in.',
    },
    // Epic 1, PR 2 — Platform-admin routes authenticated by PLATFORM_ADMIN_API_KEY
    // (X-Platform-Admin-Key header, constant-time verified). These routes operate
    // outside the tenant-session model — there is no tenantId or userId in scope
    // when the platform key is verified, so requirePermission(...) does not apply.
    // The key is injected by the orchestrator / secret-manager and is never exposed
    // to tenant-level callers.
    {
        relPath: 'api/admin/tenants/route.ts',
        reason: 'Platform-admin-key-gated: POST /api/admin/tenants — tenant-scope does not apply.',
    },
    {
        relPath: 'api/admin/lookup-rehash/route.ts',
        reason:
            'Platform-admin-key-gated: the LOOKUP-hash rehash sweep (#1237). It rewrites ' +
            'emailHash on User and UserIdentityLink, neither of which carries a tenantId — ' +
            'a person exists before and across tenants — so there is no tenant to scope a ' +
            'permission to. Distinct from the KEK sweep beside it: that moves ciphertext, ' +
            'this moves the lookup HMAC.',
    },
    {
        relPath: 'api/admin/key-rotation/repair-v2/route.ts',
        reason:
            'Platform-admin-key-gated: repairs ciphertext encrypted under the wrong KEY on ' +
            'models that must use the global KEK (e.g. ExchangeMessage, read by TWO tenants). ' +
            'It spans tenants by construction, so there is no tenant to scope a permission to.',
    },
    {
        relPath: 'api/admin/key-rotation/route.ts',
        reason:
            'Platform-admin-key-gated: the GLOBAL master-KEK rotation sweep. It re-encrypts ' +
            'every master-KEK column in the deployment, including tenantId-less ones (User, ' +
            'Account), so there is no tenant to scope a permission to and no user session ' +
            'during an operator rotation. The tenant-scoped sibling at ' +
            'api/t/[tenantSlug]/admin/key-rotation keeps requirePermission.',
    },
    {
        relPath: 'api/admin/feature-flags/route.ts',
        reason:
            'Platform-admin-key-gated: the flag console. `FeatureFlag` has no tenantId — a ' +
            'dark-launch rail is flipped for the whole deployment — so a tenant-scoped ' +
            'permission would let an ADMIN of any one tenant launch a feature for every other.',
    },
    {
        relPath: 'api/admin/feature-flags/cohorts/route.ts',
        reason:
            'Platform-admin-key-gated: cohort membership for the flag console. Same scope ' +
            'argument as the parent route — platform, not tenant.',
    },
    {
        relPath: 'api/admin/tenants/[slug]/transfer-ownership/route.ts',
        reason: 'Platform-admin-key-gated: transfer-ownership — tenant-scope does not apply.',
    },
    {
        relPath: 'api/admin/agri-events/route.ts',
        reason:
            'Platform-admin-key-gated: POST /api/admin/agri-events — AgriEvent is a GLOBAL ' +
            'catalogue with no tenantId, so a tenant-scoped permission does not apply.',
    },
    {
        relPath: 'api/admin/agri-events/[id]/route.ts',
        reason:
            'Platform-admin-key-gated: PATCH/DELETE /api/admin/agri-events/[id] — global ' +
            'catalogue, tenant-scope does not apply.',
    },
    // Calendar roadmap PR 3 — the NewsDerivedEvent review surface. Same
    // shape as the agri-events entries above (GLOBAL catalogue, no
    // tenantId, platform-admin-key-gated).
    {
        relPath: 'api/admin/news-derived-events/route.ts',
        reason:
            'Platform-admin-key-gated: GET /api/admin/news-derived-events — global ' +
            'catalogue, tenant-scope does not apply.',
    },
    {
        relPath: 'api/admin/news-derived-events/[id]/approve/route.ts',
        reason:
            'Platform-admin-key-gated: POST .../approve — global catalogue, tenant-scope ' +
            'does not apply.',
    },
    {
        relPath: 'api/admin/news-derived-events/[id]/reject/route.ts',
        reason:
            'Platform-admin-key-gated: POST .../reject — global catalogue, tenant-scope ' +
            'does not apply.',
    },
];

const REPO_ROOT = path.resolve(__dirname, '../..');

function walkRouteFiles(dir: string): string[] {
    const out: string[] = [];
    if (!fs.existsSync(dir)) {
        throw new Error(`scan root does not exist: ${dir} — a renamed root would scan zero files and pass (#875)`);
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...walkRouteFiles(full));
        } else if (entry.name === 'route.ts' || entry.name === 'route.tsx') {
            out.push(full);
        }
    }
    return out;
}

function discoverPrivilegedRoutes(): string[] {
    const seen = new Set<string>();
    for (const root of PRIVILEGED_ROOTS) {
        const abs = path.resolve(REPO_ROOT, root.relPath);
        for (const f of walkRouteFiles(abs)) seen.add(f);
    }
    return Array.from(seen).sort();
}

/**
 * Convert a route file's filesystem path back to its URL pathname.
 *
 *   src/app/api/t/[tenantSlug]/admin/scim/route.ts
 *      → /api/t/acme/admin/scim
 *
 * `[tenantSlug]` becomes a literal segment so the regexes in
 * `ROUTE_PERMISSIONS` (which use `\/[^/]+`) match cleanly. Other
 * dynamic `[id]` segments are similarly stubbed.
 */
function fileToPathname(routeFile: string): string {
    const rel = path.relative(path.join(REPO_ROOT, 'src/app'), routeFile);
    const noFile = rel.replace(/\/route\.tsx?$/, '');
    const segments = noFile.split('/').map((seg) => {
        if (seg === '[tenantSlug]') return 'acme';
        if (seg.startsWith('[') && seg.endsWith(']')) return 'stub-id';
        return seg;
    });
    return '/' + segments.join('/');
}

function readSource(file: string): string {
    return fs.readFileSync(file, 'utf8');
}

function relPathFromRepo(file: string): string {
    return path.relative(REPO_ROOT, file);
}

function lookupExclusion(
    fileFromAppRoot: string,
): { reason: string } | undefined {
    return EXCLUDED_ROUTES.find((e) => e.relPath === fileFromAppRoot);
}

const PRIVILEGED_ROUTES = discoverPrivilegedRoutes();

// ─── Tests ───────────────────────────────────────────────────────────

describe('Epic C.1 — API permission coverage guardrail', () => {
    it('discovers at least one privileged route (sanity check)', () => {
        // Catches a refactor that moves the admin directory and
        // silently empties the entire suite.
        expect(PRIVILEGED_ROUTES.length).toBeGreaterThan(0);
    });

    it('every generated route test is named after the route it checks', () => {
        // `relPathFromRepo` feeds the `%s` in the two `test.each` titles
        // below, and nothing else — so `selector-teeth` reported it as a
        // survivor of every gut it has: an empty title changes no assertion.
        //
        // It is worth a control rather than a baseline entry, because these
        // are 110 generated tests. Blank titles do not weaken what they
        // check, they make the FAILURE unreadable — "%s wraps its handlers"
        // with nothing in front of it names no file to go and fix, which is
        // the same "cancelled reads as noise" problem one layer down.
        const names = PRIVILEGED_ROUTES.map((r) => relPathFromRepo(r));
        expect(names.length).toBeGreaterThan(0);
        for (const n of names) {
            expect(typeof n).toBe('string');
            expect(n.length).toBeGreaterThan(0);
            // Repo-relative, not absolute: an absolute path would still be
            // non-empty while leaking the runner's home directory into the
            // title of every test.
            expect(path.isAbsolute(n)).toBe(false);
        }
    });

    it('exclusions cannot swallow the population this guardrail scans', () => {
        // The route tests below open with `if (lookupExclusion(...)) return;`,
        // so anything that makes that lookup truthy for every route skips
        // every permission check while the suite stays green. And EVERY
        // container type is truthy in JS — `{}`, `[]`, `new Set()`,
        // `new Map()` all are — so a helper that stops finding anything and
        // starts returning an empty container converts this guardrail into
        // 110 passing tests that assert nothing about permission enforcement.
        //
        // Found by `selector-teeth` (#971): `lookupExclusion` survived being
        // gutted to each of those four, because nothing here measured how
        // much of the population the exclusions actually cover.
        //
        // The sanity check above cannot catch it: it counts DISCOVERED
        // routes, and discovery still works fine while every one of them is
        // waved through.
        const excluded = PRIVILEGED_ROUTES.filter((r) =>
            lookupExclusion(path.relative(path.join(REPO_ROOT, 'src/app'), r)),
        );
        const checked = PRIVILEGED_ROUTES.length - excluded.length;

        // Exclusions are the exception, by design: each one carries a written
        // reason in EXCLUDED_ROUTES. If they ever outnumber the routes being
        // enforced, either the guardrail has been hollowed out or the
        // product's permission model changed enough to need re-deciding —
        // both of which should stop a build rather than pass quietly.
        expect(checked).toBeGreaterThan(excluded.length);
        expect(checked).toBeGreaterThan(0);
    });

    test.each(
        PRIVILEGED_ROUTES.map((r) => [relPathFromRepo(r), r] as const),
    )('%s wraps its handlers with requirePermission(...)', (relFromRepo, full) => {
        const fromAppRoot = path.relative(
            path.join(REPO_ROOT, 'src/app'),
            full,
        );
        const exclusion = lookupExclusion(fromAppRoot);
        if (exclusion) {

            console.log(`[exempt] ${relFromRepo} — ${exclusion.reason}`);
            return;
        }

        const src = readSource(full);
        const ok = /requirePermission\s*[<(]/.test(src);

        if (!ok) {
            // High-signal failure message a reviewer can act on without
            // re-reading the test.
            throw new Error(
                [
                    `Privileged route is missing API-layer permission enforcement.`,
                    `  File:  ${relFromRepo}`,
                    `  Fix:   Wrap each exported handler with`,
                    `         requirePermission('admin.<key>', async (req, { params }, ctx) => { ... })`,
                    `         imported from '@/lib/security/permission-middleware'.`,
                    `         Then add the route URL to ROUTE_PERMISSIONS in`,
                    `         src/lib/security/route-permissions.ts.`,
                    `  Or:    If the route is intentionally exempt, append it to`,
                    `         EXCLUDED_ROUTES in this guardrail with a written reason.`,
                ].join('\n'),
            );
        }
    });

    test.each(
        PRIVILEGED_ROUTES.map((r) => [relPathFromRepo(r), r] as const),
    )('%s is registered in ROUTE_PERMISSIONS', (relFromRepo, full) => {
        const fromAppRoot = path.relative(
            path.join(REPO_ROOT, 'src/app'),
            full,
        );
        if (lookupExclusion(fromAppRoot)) return;

        const pathname = fileToPathname(full);

        if (!isRouteCovered(pathname)) {
            throw new Error(
                [
                    `Privileged route is not in the ROUTE_PERMISSIONS map.`,
                    `  File:     ${relFromRepo}`,
                    `  URL:      ${pathname}`,
                    `  Fix:      Add a rule in src/lib/security/route-permissions.ts:`,
                    ``,
                    `              {`,
                    `                  path: new RegExp(\`^\\\\/api\\\\/t\\\\/[^/]+\\\\/admin\\\\/<segment>(\\\\/.*)?$\`),`,
                    `                  permission: 'admin.<key>',`,
                    `                  note: 'Why this route is admin-only.',`,
                    `              }`,
                    ``,
                    `            …and ensure the rule's regex matches the URL above.`,
                ].join('\n'),
            );
        }
    });

    // ── Map sanity ──────────────────────────────────────────────────

    it('every rule in ROUTE_PERMISSIONS carries a non-trivial `note`', () => {
        const offenders = ROUTE_PERMISSIONS.filter(
            (r: RoutePermissionRule) => !r.note || r.note.trim().length < 20,
        ).map((r) => r.path.source);

        if (offenders.length > 0) {
            throw new Error(
                [
                    `ROUTE_PERMISSIONS contains rules with missing or trivial \`note\`:`,
                    ...offenders.map((p) => `  - ${p}`),
                    ``,
                    `Each rule must have a one-sentence rationale (>=20 chars) so a`,
                    `reviewer can validate the policy in code review without`,
                    `chasing the handler.`,
                ].join('\n'),
            );
        }
    });

    it('every rule references a real PermissionSet key', () => {
        // PermissionKey is a TS-only contract; this runtime check
        // prevents `as PermissionKey` casts from ever sneaking in.
        const adminPerms = getPermissionsForRole('ADMIN');
        const offenders: string[] = [];

        for (const rule of ROUTE_PERMISSIONS) {
            const keys = Array.isArray(rule.permission)
                ? rule.permission
                : [rule.permission];
            for (const k of keys) {
                const [domain, action] = k.split('.');
                const bag = (adminPerms as Record<string, Record<string, boolean>>)[
                    domain
                ];
                if (!bag || typeof bag[action] !== 'boolean') {
                    offenders.push(`${rule.path.source}: ${k}`);
                }
            }
        }

        if (offenders.length > 0) {
            throw new Error(
                [
                    `ROUTE_PERMISSIONS references unknown PermissionKey(s):`,
                    ...offenders.map((o) => `  - ${o}`),
                    ``,
                    `Check the spelling against PermissionSet in src/lib/permissions.ts`,
                    `and against the keys returned by getPermissionsForRole('ADMIN').`,
                ].join('\n'),
            );
        }
    });

    it('every rule path-regex matches at least one real route on disk', () => {
        // Catches dead rules left over after a route is moved or
        // deleted. A rule that matches nothing silently weakens the
        // map's coverage signal.
        const orphans: string[] = [];

        for (const rule of ROUTE_PERMISSIONS) {
            const matchesSomething = PRIVILEGED_ROUTES.some((file) =>
                rule.path.test(fileToPathname(file)),
            );
            if (!matchesSomething) {
                orphans.push(rule.path.source);
            }
        }

        if (orphans.length > 0) {
            throw new Error(
                [
                    `ROUTE_PERMISSIONS contains rules that match no route on disk:`,
                    ...orphans.map((p) => `  - ${p}`),
                    ``,
                    `If the route was moved or deleted, remove or update the rule.`,
                    `If the rule covers a future route, add it together with the`,
                    `route file in the same PR.`,
                ].join('\n'),
            );
        }
    });
});
