/**
 * Roadmap-7 PR-4 — FilterToolbar coverage ratchet.
 *
 * Heavy entity-level list pages — Risks, Vendors, Audits, Frameworks
 * (templates), Tasks, Evidence, Practices — wear `<FilterToolbar>` so
 * search, faceted filters, view-toggle, and primary action sit in
 * the same order, with the same spacing, on every page. New pages
 * mounting `<DataTable>` should reach for `<FilterToolbar>` before
 * inventing their own toolbar chrome.
 *
 * The ratchet enforces that any file mounting `<DataTable>` either
 * also mounts `<FilterToolbar>` OR appears in EXEMPTIONS with a
 * written reason describing why the page legitimately doesn't need
 * faceted filters. Today's exemption list captures the empirical
 * pattern after surveying production: cross-tenant read-only
 * aggregation tables, admin sub-pages with one fixed entity-type
 * and inline practices, wizards, dashboard composites, and detail-
 * tab sub-tables.
 *
 * The direction of travel: this list shrinks as pages organically
 * gain faceted filtering. New pages added to the codebase should
 * either mount FilterToolbar or land in this list with reasoning —
 * never bypass silently.
 */
import * as fs from "fs";
import * as path from "path";

import { assertAllowlistIsLive } from "../helpers/assert-allowlist-is-live";
import { blankNonCode } from "../helpers/blank-non-code";

const ROOT = path.resolve(__dirname, "../..");
const SCAN_DIR = "src/app";

const EXEMPT_DIR_NAMES = new Set<string>([
    "node_modules",
    "__tests__",
    "__mocks__",
]);
const EXEMPT_FILE_PATTERNS: RegExp[] = [
    /\.test\.tsx?$/,
    /\.spec\.tsx?$/,
    /\.stories\.tsx?$/,
];

/**
 * Files mounting `<DataTable>` without `<FilterToolbar>`. Each entry
 * documents the structural reason the page doesn't need (or doesn't
 * yet have) faceted filters. PRs that ADD a new entry must carry a
 * non-trivial reason in this map; the ratchet validates the reason
 * length to stop hand-waved exemptions.
 */
const EXEMPTIONS: Record<string, string> = {
    // «От таблица» (#3899).
    "src/app/t/[tenantSlug]/(app)/tables/TableImportClient.tsx":
        "step two of bringing in a person's own table: the rows of ONE file, read a moment ago and stored nowhere. They stand in the file's order, which is how the person finds a row in it, and every column is one they have just matched themselves. No records to filter and no column that may be hidden before it is saved.",
    // «Заявление по чл. 70» (#3636).
    "src/app/t/[tenantSlug]/(app)/rent/art70/Art70Client.tsx":
        "one official form for ONE землище and ONE farming year. The two Comboboxes choose which form it is and feed the server; the rows are what that form will contain, so filtering them would show a paper that is not the one downloaded.",
    // «Рента за година» (#3636).
    "src/app/t/[tenantSlug]/(app)/rent/year/RentYearClient.tsx":
        "the rent of one season, one row per PERSON computed from the register, not a list of stored records. Its four narrowing controls (year, contract, местност, land category) are SERVER parameters of the calculation — the totals, the payments share and the «Не е сметнато» list all change with them — so they are Comboboxes feeding the query, which a client-side FilterToolbar over the rendered rows could not reproduce.",
    // #493 — the superuser usage console.
    "src/app/t/[tenantSlug]/(app)/admin/usage/UsageConsoleClient.tsx":
        "cross-tenant read-only aggregation. The rows are counts over every farm, already ordered by volume, and the only control the page has is a ?days window in the URL. A FilterToolbar filters a list of RECORDS; there are no records here, so the toolbar would be an empty strip above three summary tables.",
    // Asset maintenance tab (assets roadmap PR2).
    "src/app/t/[tenantSlug]/(app)/assets/[id]/MaintenanceTab.tsx":
        "detail-page sub-table — one machine's service history, not a list page. The set is bounded by MAINTENANCE_PAGE_SIZE and already ordered newest-first, which is how a service log is read; the open records a farmer is actually looking for sit at the top by construction. Faceted filtering, a column gear and viewport-clamping all add chrome without adding reach.",

    // Certification scheme detail (schemes roadmap PR2).

    // Grain calculator (GRAIN_NET_WORTH report).

    // Grain bin detail (bins roadmap PR2).
    "src/app/t/[tenantSlug]/(app)/grain/bins/[binId]/BinDetailClient.tsx":
        "detail-page sub-table — the lots INSIDE one bin, not a list page. The set is one bin's contents (bounded, already sorted soonest-expiry first), so faceted filtering, a column gear and viewport-clamping all add chrome without adding reach.",

    // Platform-support console (#12) — admin sub-pages over a GLOBAL catalogue
    // that only platform staff can reach. Both are bounded curation rosters
    // (hundreds of rows at most, not a tenant's operational data), and support
    // works from the derived status column rather than faceted filters.
    "src/app/t/[tenantSlug]/(app)/admin/promotions/PromotionsAdminClient.tsx":
        "Admin sub-page, one fixed entity type + inline publish/edit practices — bounded global catalogue, no faceted filtering.",
    "src/app/t/[tenantSlug]/(app)/admin/companies/CompaniesAdminClient.tsx":
        "Admin sub-page, one fixed entity type + inline edit practice — bounded supplier roster, no faceted filtering.",
    // Assets Trash (B2) — a bounded ADMIN-only soft-deleted list reached
    // in-page from the assets toggle. Restore/purge affordances only; no
    // faceted filtering (the parent list owns filters).
    "src/app/t/[tenantSlug]/(app)/assets/DeletedAssetsView.tsx":
        "Bounded ADMIN Trash sub-view — restore/purge only, filters live on the parent assets list.",
    // Agriculture (Feature 1) — lean locations roster.
    "src/app/t/[tenantSlug]/(app)/locations/LocationsClient.tsx":
        "Lean agriculture roster — name/status/parcel-count with no faceted filters yet; search/filter arrives with the Phase 2 inventory module.",
    // Land administration (roadmap 3/3) — lean lease register.
    "src/app/t/[tenantSlug]/(app)/rent/RentClient.tsx":
        "Lean lease register (lessor/parcel/type/rent/term/status) fronted by the rent-roll summary; no faceted filters yet — search/filter arrives if the register grows.",
    // Agriculture (Phase 1) — lean inventory lots roster.
    "src/app/t/[tenantSlug]/(app)/inventory/InventoryClient.tsx":
        "Lean inventory lots roster — lot/product/on-hand/expiry; faceted filtering (by item/low-stock) arrives once the catalog grows past a single screen.",
    // ── Cross-tenant read-only aggregation views (org-level) ──
    // These render a portfolio of tenant-scoped data without the
    // per-tenant filtering surface that FilterToolbar provides.
    // Sort + cursor pagination is the entire interaction surface.
    "src/app/org/[orgSlug]/(app)/audit/AuditLogTable.tsx":
        "Org-level cross-tenant audit log — chronological view with sort + load-more, no faceted filters appropriate at the portfolio aggregation tier.",
    "src/app/org/[orgSlug]/(app)/evidence/EvidenceTable.tsx":
        "Org-level overdue-evidence digest — fixed scope (review past due) + sort, no per-tenant facets.",
    "src/app/org/[orgSlug]/(app)/members/MembersTable.tsx":
        "Org-level membership list — small aggregate with sort, faceted filtering not yet a need at this scale.",
    "src/app/org/[orgSlug]/(app)/tenants/TenantsTable.tsx":
        "Org-level tenant health roll-up — fixed scope, no faceted filtering at portfolio tier.",
    "src/app/org/[orgSlug]/(app)/grain/PortfolioGrainClient.tsx":
        "Org-level grain portfolio roll-up — per-farm contracted/yield/cost/bin aggregation with sort only; faceted filtering is not meaningful over a cross-tenant aggregate.",

    // ── Admin sub-pages with one fixed entity-type ──
    // Each surface owns a small fixed entity list with inline
    // practices (toggle / revoke / archive) baked into the page chrome.
    // FilterToolbar is overkill — the entity volume sits in the
    // dozens, not the thousands.
    // R13-PR10 — audit log moved out of the admin landing into
    // its own `/admin/audit-log` page; AdminClient.tsx was
    // deleted. The exemption follows the audit log to the new
    // sub-component.
    "src/app/t/[tenantSlug]/(app)/admin/audit-log/AuditLogClient.tsx":
        "Chronological audit log bound to one tenant — not a faceted-filter surface.",
    "src/app/t/[tenantSlug]/(app)/admin/api-keys/page.tsx":
        "API keys admin — small fixed list (typical: <20) with inline create + revoke practices.",
    "src/app/t/[tenantSlug]/(app)/admin/billing/BillingEventLog.tsx":
        "Detail-tab sub-table inside the billing page — chronological event log with fixed scope.",
    "src/app/t/[tenantSlug]/(app)/admin/ledger-integrity/LedgerIntegrityClient.tsx":
        "Reconciliation-history sub-table on a multi-section admin page (status hero + history) — small fixed chronological log, no faceting.",
    // A11y pass — location detail parcels list (a DataTable, now inside the
    // Overview tab's collapsible Parcels dropdown). Detail-page sub-table
    // (parcels of this one location); not a faceted-filter list surface.
    "src/app/t/[tenantSlug]/(app)/locations/[locationId]/page.tsx":
        "Detail-page parcels sub-table — fixed scope (parcels of this one location); not a faceted-filter surface.",
    // B4 (2026-06-07): the practices DETAIL page no longer has a DataTable —
    // the legacy 'Practice tasks' sub-table was removed when the Tasks tab
    // was aligned to Asset/Risk (a single LinkedTasksPanel). It's no longer
    // a DataTable surface, so it drops out of this exemption list.
    "src/components/EvidenceSubTable.tsx":
        "Detail-page evidence sub-table (R10-PR3 follow-up) — fixed scope (evidence links + direct evidence for this one practice) with per-row unlink action; not a faceted-filter surface.",
    // A3 — a lot's trace evidence page. Two read-only sub-tables whose rows
    // are the walk's result: filtering one would hide lots from a recall view
    // whose whole job is to say what it read and what it did not.
    "src/app/t/[tenantSlug]/(app)/inventory/lots/[lotId]/trace/TraceEvidenceClient.tsx":
        "Detail-page trace sub-tables — fixed scope (the ancestors and descendants of this one lot); a filter would hide lots from a recall view, not a faceted-filter surface.",
    "src/app/t/[tenantSlug]/(app)/farm-tasks/[taskId]/FarmTaskDetailClient.tsx":
        "Detail-page links sub-table — fixed scope (cross-links from this one farm task); not a faceted-filter surface.",
    "src/app/t/[tenantSlug]/(app)/planning/[cropPlanId]/PlantingBoard.tsx":
        "Detail-page succession board — fixed scope (the plantings of this one crop plan), paired with a Gantt timeline; plan-vs-actual rows, not a faceted-filter surface.",
    "src/app/t/[tenantSlug]/(app)/admin/integrations/page.tsx":
        "Integrations admin — small fixed catalogue with inline toggle practices.",
    "src/app/t/[tenantSlug]/(app)/admin/members/page.tsx":
        "Members admin — single tenant's roster with inline role + invite practices; faceting belongs to the org-level view.",
    "src/app/t/[tenantSlug]/(app)/admin/notifications/page.tsx":
        "Notifications admin — small fixed channel list with inline rule practices.",
    "src/app/t/[tenantSlug]/(app)/admin/roles/page.tsx":
        "Custom roles admin — small fixed list with inline create + permission practices.",


    // ── Templates / sub-resource lists ──

    // ── Tests / planning surfaces ──
    // tests/page.tsx now carries a real FilterToolbar (Status / Last
    // Result / Frequency / Due + search), so it is no longer exempt.
};

function isExempt(rel: string): boolean {
    const segments = rel.split(path.sep);
    if (segments.some((s) => EXEMPT_DIR_NAMES.has(s))) return true;
    if (EXEMPT_FILE_PATTERNS.some((rx) => rx.test(rel))) return true;
    return false;
}

function walk(dir: string): string[] {
    const out: string[] = [];
    if (!fs.existsSync(dir)) {
        throw new Error(`scan root does not exist: ${dir} — a renamed root would scan zero files and pass (#875)`);
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(ROOT, full);
        if (isExempt(rel)) continue;
        if (entry.isDirectory()) out.push(...walk(full));
        else if (/\.tsx$/.test(entry.name)) out.push(full);
    }
    return out;
}

interface Violation {
    file: string;
}

describe("FilterToolbar coverage", () => {
    it("every file mounting <DataTable> either mounts <FilterToolbar> or is in EXEMPTIONS", () => {
        const violations: Violation[] = [];
        for (const file of walk(path.join(ROOT, SCAN_DIR))) {
            // COMMENTS BLANKED — #2414.
            //
            // The satisfaction check is `/FilterToolbar/`, and it read raw
            // text, so MENTIONING the component in a comment satisfied the
            // rule. Measured 2026-10-30: `admin/members/page.tsx` mounts
            // <DataTable> twice, mounts no toolbar, and its only occurrence of
            // the word is a note advising a future reader to "adopt
            // FilterToolbar" — so the page was skipped here and its EXEMPTIONS
            // entry was never consulted. A third kind of dead exemption beyond
            // #2414's gone/irrelevant pair: UNREACHABLE, because the guard
            // short-circuits before the list is read.
            //
            // Blanking changes no verdict today (28 files in the population
            // and 0 violations, both ways) and makes that entry do its job.
            const content = blankNonCode(fs.readFileSync(file, "utf8"));
            if (!/<DataTable\b/.test(content)) continue;
            if (/FilterToolbar/.test(content)) continue;
            const rel = path.relative(ROOT, file);
            if (rel in EXEMPTIONS) continue;
            violations.push({ file: rel });
        }
        if (violations.length > 0) {
            const sample = violations
                .slice(0, 15)
                .map((v) => `  ${v.file}`)
                .join("\n");
            throw new Error(
                `Found ${violations.length} file(s) mounting <DataTable> without <FilterToolbar>. Either wire the page through <FilterToolbar> + <FilterProvider> for a consistent toolbar shape, OR add the file to EXEMPTIONS with a written structural reason (cross-tenant aggregation, admin sub-page with inline practices, dashboard composite, wizard, sub-table — see existing entries for the vocabulary).\n\nFirst ${Math.min(15, violations.length)} offender(s):\n${sample}`,
            );
        }
        expect(violations).toHaveLength(0);
    });

    it("[filter-toolbar-coverage] every EXEMPTIONS entry still earns its place", () => {
        // Was an existence check plus HALF the relevance predicate: it
        // asserted the file still mounts <DataTable> and never asked whether
        // it had since gained a FilterToolbar — in which case the exemption
        // excuses a page that now satisfies the rule, reading as accepted debt
        // on a file that is clean (#2414).
        //
        // `assertAllowlistIsLive` takes the guard's own predicate, so both
        // halves are checked by the code that knows them, and it classifies a
        // missing file too — strictly stronger than the existence check it
        // replaces.
        const report = assertAllowlistIsLive({
            label: "filter-toolbar-coverage EXEMPTIONS",
            entries: Object.keys(EXEMPTIONS),
            // The SAME transform the scan above applies, or this would judge
            // prose while the scan judges code.
            blankOptions: {},
            violates: (code) => /<DataTable\b/.test(code) && !/FilterToolbar/.test(code),
        });
        console.log(
            `[filter-toolbar-coverage] ${report.live.length} of ${Object.keys(EXEMPTIONS).length} `
                + "exemption(s) still mount <DataTable> without a FilterToolbar",
        );
        expect(report.live.length).toBe(Object.keys(EXEMPTIONS).length);
    });

    it("EXEMPTIONS entries each have a non-trivial reason", () => {
        for (const [, reason] of Object.entries(EXEMPTIONS)) {
            // 40+ chars rules out hand-waves; force a real
            // sentence about the structural shape.
            expect(reason.length).toBeGreaterThan(40);
        }
    });

    // ── Controls — `isExempt` had NO TEETH ────────────────────────────
    //
    // Measured 2026-09-20 with `scripts/selector-teeth.mjs`: gutting
    // `isExempt` to each of the nine constants the tool tries
    // (`[] '' 0 null undefined false new Set() new Map() {}`) left the
    // three tests above GREEN — "3 passed, 3 total", nine times over.
    // Nothing depended on what it returned, in EITHER direction:
    //
    //   • The four TRUTHY guts (`[]` / `{}` / `new Set()` / `new Map()`)
    //     make `if (isExempt(rel)) continue` skip every entry `walk`
    //     sees, so the walk collects nothing and the first test's "no
    //     file mounts <DataTable> without <FilterToolbar>" becomes a
    //     statement about the empty set. The `: boolean` return
    //     annotation stops none of them: `tsconfig.json` sets
    //     `isolatedModules`, so ts-jest transpiles without type-checking.
    //   • The five FALSY guts are mutations that do not mutate *for
    //     today's population*. Measured: `src/app` holds 214 `.tsx`
    //     files and ZERO `node_modules` / `__tests__` / `__mocks__`
    //     directories and ZERO `*.test.tsx` / `*.spec.tsx` /
    //     `*.stories.tsx`, so `isExempt` already returns false for every
    //     path this guard feeds it. Asserting today's emptiness would
    //     prove nothing, so the first control asserts the predicate's
    //     CONTRACT instead — against paths that genuinely are exempt and
    //     genuinely exist on disk.
    //
    // The floors sit far below the measured numbers, so ordinary feature
    // work never moves them.

    it("control: isExempt exempts every shape it lists, on real paths", () => {
        // Derived from the guard's own lists, so editing either one stays
        // covered — and each list is floored, or the loops below pass
        // vacuously over nothing.
        expect(EXEMPT_DIR_NAMES.size).toBeGreaterThan(0); // measured: 3
        for (const dirName of EXEMPT_DIR_NAMES) {
            expect(isExempt(path.join(SCAN_DIR, dirName, "Widget.tsx"))).toBe(true);
            expect(
                isExempt(path.join(SCAN_DIR, "journal", dirName, "Widget.tsx")),
            ).toBe(true);
        }
        expect(EXEMPT_FILE_PATTERNS.length).toBeGreaterThan(0); // measured: 3
        for (const name of ["Widget.test.tsx", "Widget.spec.tsx", "Widget.stories.tsx"]) {
            expect(EXEMPT_FILE_PATTERNS.some((rx) => rx.test(name))).toBe(true);
            expect(isExempt(path.join(SCAN_DIR, "journal", name))).toBe(true);
        }

        // REAL anchors — two paths that exist on disk right now, exempt
        // for two DIFFERENT reasons, so neither arm can be deleted (or
        // gutted) without a red. `walk` feeds `isExempt` directory rels
        // as well as file rels, which is why the second one is a bare
        // directory.
        const selfRel = path.relative(ROOT, __filename).split(path.sep).join("/");
        expect(selfRel).toMatch(/\.test\.ts$/);
        expect(fs.existsSync(path.join(ROOT, selfRel))).toBe(true);
        expect(isExempt(selfRel)).toBe(true); // via EXEMPT_FILE_PATTERNS

        const realTestsDir = "src/components/ui/hooks/__tests__";
        expect(fs.existsSync(path.join(ROOT, realTestsDir))).toBe(true);
        expect(isExempt(realTestsDir)).toBe(true); // via EXEMPT_DIR_NAMES
    });

    it("control: the exemptions cannot swallow the population this ratchet scans", () => {
        const files = walk(path.join(ROOT, SCAN_DIR));

        // Measured 2026-09-20: 214 `.tsx` files under `src/app`. A
        // blanket-true `isExempt` empties this, and the floor is what
        // turns that into a red rather than a quieter green. It is
        // asserted BEFORE everything below, which would otherwise pass
        // vacuously over an empty population.
        expect(files.length).toBeGreaterThan(120);

        // Same consumption seam as the ban itself — `for…of` (which
        // throws on a non-iterable) over absolute paths that get read.
        // Assert the SHAPE before touching disk: `0` is a valid file
        // descriptor and `fs.readFileSync(0)` blocks on stdin forever.
        for (const file of files) {
            expect(typeof file).toBe("string");
            expect(fs.existsSync(file)).toBe(true);
        }

        const rels = files.map((f) =>
            path.relative(ROOT, f).split(path.sep).join("/"),
        );
        expect(rels.filter((r) => isExempt(r))).toEqual([]);

        // Every EXEMPTIONS entry under the scan root must be REACHED by
        // the walk and must NOT be predicate-exempt — an entry the walk
        // never reaches is cover for nothing, and the "points at real
        // files" test above cannot tell the difference. Derived from the
        // map, so a new entry is covered the moment it is added.
        const scanned = Object.keys(EXEMPTIONS).filter((p) =>
            p.startsWith(`${SCAN_DIR}/`),
        );
        expect(scanned.length).toBeGreaterThan(15); // measured: 28 of 29
        for (const rel of scanned) {
            expect(isExempt(rel)).toBe(false);
            expect(rels).toContain(rel);
        }
    });
});
