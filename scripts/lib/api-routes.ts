/**
 * The API route surface, derived from the filesystem. Held ONCE.
 *
 * Two consumers need the same answer and must not drift:
 *
 *   · `tests/guards/openapi-paths-complete.test.ts` — every route on disk is
 *     documented, exempt, or baselined.
 *   · `scripts/generate-route-inventory.ts` — emits the inventory a native
 *     client vendors to check the paths it builds still exist.
 *
 * That guard carried this derivation inline first. It is here now for the same
 * reason `scripts/lib/coverage-groups.mjs` exists: two copies of a selection
 * rule is how the two answers diverge, and the divergence is invisible until
 * something depends on both. Do not fork it.
 *
 * ── Why the collection is spelled out rather than imported ──
 *
 * `tests/helpers/collect-files.ts` has `collectSourceFiles`, which is what the
 * guard used. A script importing from `tests/` has no precedent in this repo
 * (the traffic runs the other way — five tests import from `scripts/`), so the
 * walk is reimplemented here with the two protections that matter kept intact:
 * a missing root THROWS (#875 — a renamed root scans zero files and passes),
 * and a result under the floor THROWS (#865 — an empty selection reads as
 * "every route accounted for", which is the failure direction that matters).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const ROOT = path.resolve(__dirname, '..', '..');

/** Where the App Router keeps HTTP handlers, repo-relative. */
export const API_REL = 'src/app/api';

/**
 * Route files that exist but are not an HTTP surface of ours.
 *
 * `[...nextauth]` is NextAuth's own catch-all: one file serving a dozen
 * provider endpoints whose paths we do not choose. It is excluded here rather
 * than filtered by every caller.
 */
export const NON_SURFACE_ROUTE_FILES: ReadonlySet<string> = new Set([
    'src/app/api/auth/[...nextauth]/route.ts',
]);

/**
 * Routes that ARE ours and serve no API resource, so no schema can describe
 * them — but which DO exist and must stay in the route-inventory ledger.
 *
 * ## Why this is a second set rather than two more entries above
 *
 * `NON_SURFACE_ROUTE_FILES` is consumed by BOTH the inventory generator and
 * `openapi-paths-complete`, and those two guards ask different questions.
 * The inventory asks *does this path exist?* — and for these two the answer is
 * yes: they serve the interactive API docs in local development. The spec
 * guard asks *should a schema describe it?* — and the answer is no.
 *
 * Putting them in the shared set would answer the inventory's question wrongly
 * and the consequence is not cosmetic: the ledger is APPEND-ONLY, so a live
 * entry whose route stops being generated is reported as `vanished` — the
 * #1087 class — and the only way to satisfy that guard would be
 * `status: "retired"` with a reason, which would be FALSE. A path cannot be
 * recorded as retired while it still serves.
 *
 * ## What these two are
 *
 * `/api/docs` renders a Swagger UI HTML page and `/api/docs/assets/{asset}`
 * streams its static files out of `node_modules`. Neither is an API operation:
 * there is no resource, no JSON, and nothing a generated client would call.
 * Both hard-404 unless `NODE_ENV` is development — and staging runs as
 * production, so they are unreachable in every deployed environment.
 *
 * That environment gate is deliberately NOT the reason they are here (owner
 * ruling, 2026-12-04). Dormant surfaces — tenant SSO and SCIM, switched off
 * behind a runtime flag — are kept on `openapi-undocumented-baseline.json`
 * with the dormancy stated, and mixing a *serves-no-API-resource* reason into
 * that block is what made its count drift twice. The honest reason for these
 * two is their CONTENT TYPE, not their availability; `/api/staging/seed` is
 * also production-gated and IS describable, which is the discriminator.
 *
 * Read `/api/openapi` to get the document in a deployed environment — it is
 * session-gated rather than environment-gated, for exactly this reason.
 */
export const NOT_AN_API_OPERATION: ReadonlySet<string> = new Set([
    'src/app/api/docs/route.ts',
    'src/app/api/docs/assets/[asset]/route.ts',
]);

/**
 * 353 route files at the time of writing. The floor sits well under that and
 * far above zero: it is here to catch a walk that stopped resolving, not to
 * track growth.
 */
const ROUTE_FILE_FLOOR = 300;

/**
 * Directories the App Router cannot route through, so the walk may skip them.
 *
 * This was a NAME list — `['node_modules', '.next', '.git', 'dist',
 * 'coverage']` — and that hid a real route. The walk starts at
 * `src/app/api`, where a build artefact cannot legitimately appear, so the
 * list was purely defensive; but `coverage` is also a perfectly good URL
 * segment, and `GET /api/t/{tenantSlug}/ortho/coverage` (#2421) was therefore
 * invisible to BOTH consumers of this module — the inventory ledger and
 * `openapi-paths-complete`, whose whole claim is "every route on disk is
 * accounted for".
 *
 * Measured before changing it: the only directory in the entire API tree
 * matching that list was `ortho/coverage`, so the four other names had never
 * excluded anything, and no route file sits under a dot- or
 * underscore-prefixed directory, so this rule excludes nothing that exists.
 *
 * The rule is now Next's own rather than a guess at artefact names: a
 * directory beginning with `.` or `_` is not a route segment (Next treats
 * `_foo` as private and ignores dotfiles). Everything else IS a segment and
 * must be walked, whatever it happens to be called.
 */
function isNonRoutableDir(name: string): boolean {
    return name.startsWith('.') || name.startsWith('_');
}

function walk(dir: string, out: string[]): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (isNonRoutableDir(entry.name)) continue;
            walk(full, out);
        } else if (entry.isFile() && entry.name === 'route.ts') {
            out.push(full);
        }
    }
    return out;
}

/**
 * Every `route.ts` under `src/app/api`, repo-relative and sorted.
 *
 * Throws rather than returning a short list — see the header.
 */
export function routeFiles(): string[] {
    const abs = path.join(ROOT, API_REL);
    if (!fs.existsSync(abs)) {
        throw new Error(
            `route root does not exist: ${API_REL} — a renamed root would walk zero ` +
                `files and report every route accounted for (#875).`,
        );
    }
    const found = walk(abs, [])
        .map((p) => path.relative(ROOT, p).split(path.sep).join('/'))
        .sort();
    if (found.length < ROUTE_FILE_FLOOR) {
        throw new Error(
            `found ${found.length} route files under ${API_REL}, below the floor of ` +
                `${ROUTE_FILE_FLOOR}. An empty or truncated selection reads as "nothing ` +
                `to check" (#865) — fix the walk rather than the floor.`,
        );
    }
    return found;
}

/** `src/app/api/t/[tenantSlug]/journal/[id]/route.ts` -> `/api/t/{tenantSlug}/journal/{id}` */
export function toOpenApiPath(routeFile: string): string {
    const dir = routeFile.slice('src/app'.length, -'/route.ts'.length);
    return dir.replace(/\[([^\]]+)\]/g, (_m, name: string) => `{${name}}`);
}

/** `/api/t/{tenantSlug}/journal/{id}` -> the route file it must have come from */
export function toRouteFile(openApiPath: string): string {
    const dir = openApiPath.replace(/\{([^}]+)\}/g, (_m, name: string) => `[${name}]`);
    return `src/app${dir}/route.ts`;
}

/**
 * Every path template the HTTP surface serves, sorted, excluding the
 * non-surface files above.
 */
export function routePathTemplates(): string[] {
    return routeFiles()
        .filter((f) => !NON_SURFACE_ROUTE_FILES.has(f))
        .map(toOpenApiPath)
        .sort();
}
