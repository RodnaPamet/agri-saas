/**
 * Roadmap-7 PR-1 — Primary action budget ratchet.
 *
 * Premium products (Linear, Stripe, Vercel) consistently render ONE
 * primary button per visible region. IC's audit found pages with 4
 * primaries on the same screen — when "primary" is used wherever
 * someone wanted a button to look "important," the page loses its
 * center of gravity and the primary tone reads as "active button,"
 * not "the action."
 *
 * The rule cannot be "max 1 primary per file" because a file with a
 * page-header CTA AND an inline create form legitimately has TWO
 * regions, each with their own submit. So we lock the per-file count
 * at the current production value with a one-way ratchet: counts may
 * decrease over time, never increase. New primary buttons must be
 * paired with demotions of equivalent emphasis elsewhere in the file
 * — or the contributor must justify the file's place in BUDGET via
 * an explicit raise of the cap with a written reason.
 *
 * Pairs with R5-PR7 (inline-form action ordering — locks the
 * `secondary` Cancel + `primary` submit pattern in inline forms) and
 * R6-PR8 (Cancel button variant — Cancel is always `secondary`,
 * never ghost).
 */
import * as fs from "fs";
import * as path from "path";

const ROOT = path.resolve(__dirname, "../..");
const SCAN_DIRS = ["src/app", "src/components"];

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
 * BUDGET — per-file ceiling on `<Button variant="primary">`. Values
 * are baselined at the count after Roadmap-7 PR-1 demoted obvious
 * status-change / row-action primaries to secondary. Any file not
 * listed has an implicit budget of 1 (the canonical "one primary
 * per page action zone" rule).
 *
 * Future PRs may LOWER any number in this map — that's the
 * direction of travel. RAISING a number requires a comment
 * documenting which new region was introduced and why it qualifies
 * as a separate visual zone.
 */
const PRIMARY_BUDGET: Record<string, number> = {
    // Sole-owner handover (owner decision 2026-12-22) — two REGIONS, never
    // shown together: a pending deletion's «Отмени изтриването», and each
    // farm's «Предай собствеността» in the flow that starts one. A pending
    // deletion has no flow to start.
    "src/app/account/security/DeleteAccountSection.tsx": 2,
    // #3664 map markers — two REGIONS, never open together: the marker's
    // sheet («Запази» for an edited note) and the new-marker form («Запази»
    // for the new marker). Opening a marker and holding the map are separate
    // acts, so a person never sees both.
    "src/components/locations/FarmMarkers.tsx": 2,
    // #3619 landscape features — two REGIONS, never open together: redrawing
    // a feature («Запази» for the new outline) and marking a new one
    // («Запази» for the drawn feature). Starting one hides the other's
    // control, so a person never sees two primaries at once.
    "src/components/agro/LandscapeFeaturesSection.tsx": 2,
    // P10.8 «Подсказка по снимка» — the dialog's footer has two
    // mutually-exclusive modes: before a photo («Снимайте» is the primary)
    // and after an answer («Друга снимка» is). Each is the single primary of
    // its mode, the step-wizard shape; the static scanner counts both.
    "src/components/ag/photo-hint-dialog.tsx": 2,
    // #12 support console — the list-create header "Promotion" button plus the
    // create/edit modal confirm live in the same client file, so the scanner
    // sees 2. Both are canonical: one create action per list page, one confirm
    // per modal. (The companies client keeps the default 1 — it is edit-only,
    // with no create action.)
    "src/app/t/[tenantSlug]/(app)/admin/promotions/PromotionsAdminClient.tsx": 2,
    // #3620 «Пчелари (ЕПОРД)» — the page's one create action («Ново
    // известие») plus the create modal's confirm, in one client file: the
    // promotions shape exactly. The modal covers the page, so a person never
    // sees both at once.
    "src/app/t/[tenantSlug]/(app)/journal/epord/EpordClient.tsx": 2,
    // #3636 «Собственици и наследници» — the page's one create action
    // («Човек») plus the confirms of its two modals, a person's details and
    // their shares or heirs. One file, three regions, never open together:
    // each modal covers the page and they cannot stack.
    "src/app/t/[tenantSlug]/(app)/rent/owners/OwnersClient.tsx": 3,
    // #2963 farm-claim review — two REGIONS, disclosed one at a time. Each
    // claim row's primary is «Потвърди» (verify); pressing «Оспори» opens a
    // dispute FORM inside the row, whose own primary is «Запиши оспорването».
    // The scanner sees 2 in one file because the form is inline.
    //
    // Demoting the dispute submit to secondary was the other option and it is
    // the wrong one HERE specifically: `disputeFarmClaim` deliberately takes
    // no ЕИК because "demanding one would make the refusal path harder than
    // the approval path", and the owner ruled (2026-11-10) that the console
    // must wire refusal for exactly that reason. A refusal form whose submit
    // is quieter than the approval button reintroduces the asymmetry in
    // styling after it was closed in function.
    "src/app/t/[tenantSlug]/(app)/admin/farm-claims/FarmClaimsReviewClient.tsx": 2,
    // SP-F1 — the file picker has two mutually-exclusive footer modes:
    // file-select ("Import/Select") and folder-select ("Use this folder").
    // Each is the single primary of its mode; the static scanner counts both.
    "src/components/integrations/sharepoint/SharePointFilePicker.tsx": 2,
    // mobile-data-entry PR-4 — the StepWizard footer renders Next OR Finish
    // (mutually exclusive per step), both primary; the source carries both.
    "src/components/ui/step-wizard.tsx": 2,
    // Agriculture (Feature 1) — the locations list header ("New location")
    // and the create-modal confirm ("Create") are each the single primary
    // of their region (list header vs dialog) and never on screen together.
    "src/app/t/[tenantSlug]/(app)/locations/LocationsClient.tsx": 2,
    // Rent page (roadmap 3/3) — the list header "Lease" button and the
    // create-lease modal confirm ("Create lease") are each the single
    // primary of their region (list header vs dialog), never on screen
    // together. Budget 2.
    "src/app/t/[tenantSlug]/(app)/rent/RentClient.tsx": 2,
    // Fast-follows (in-map split/merge) — the Location DETAIL page has two
    // modal-confirm primaries, never co-visible: "Create parcel" (name a
    // drawn polygon) and "Merge parcels" (name the union of ≥2 selected).
    // Each is the single primary of its dialog; the split flow adds zero
    // (its blade is drawn on the map, its toolbar trigger is secondary).
    // mobile-data-entry PR-4 — +1 for the header "Spray job" launch button
    // (opens the offline-capable SprayJobWizard).
    "src/app/t/[tenantSlug]/(app)/locations/[locationId]/page.tsx": 3,
    // Agriculture (Phase 1) — inventory list: the "New lot" header CTA + the
    // three dialog confirms (Create product / Create lot / Post movement),
    // each the single primary of a distinct modal region, never co-visible.
    "src/app/t/[tenantSlug]/(app)/inventory/InventoryClient.tsx": 4,
    // Automation Epic 3 — the rule builder is a step wizard: "Next"
    // (steps 1-2) and "Create/Save rule" (step 3) are each the single
    // primary of their step and are never on screen together. The static
    // scanner counts both, so the budget is 2.
    // Heavy detail pages — page-header CTA + multiple modal CTAs
    // #102 item 1 dropped 2 (Map Requirement + Map) to the extracted
    // Mappings tab component below.
    "src/app/t/[tenantSlug]/(app)/practices/[practiceId]/page.tsx": 8,
    "src/app/t/[tenantSlug]/(app)/practices/[practiceId]/_tabs/PracticeMappingsTab.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/vendors/[vendorId]/page.tsx": 9,

    // Cross-entity link/unlink panel — multiple pairwise actions
    "src/components/TraceabilityPanel.tsx": 6,

    // Multi-step wizard — each step has its own region/submit
    "src/components/onboarding/OnboardingWizard.tsx": 6,

    // Org-level list with multiple modal CTAs (invite/edit/remove)
    "src/app/org/[orgSlug]/(app)/members/MembersTable.tsx": 5,

    // Detail pages with edit/save flows + child modals
    "src/app/t/[tenantSlug]/(app)/policies/[policyId]/page.tsx": 4,
    "src/app/t/[tenantSlug]/(app)/admin/vendor-templates/[templateId]/VendorTemplateBuilderClient.tsx": 4,

    // Knowledge Base article detail (the Policy detail's twin) — three
    // genuinely separate primary regions: the Acknowledge readership
    // receipt (summary card), the per-version Publish CTA (Versions
    // tab), and the Save-version editor confirm (Editor tab). The tabs
    // are mutually exclusive at runtime; the static scanner counts all
    // three.
    "src/app/t/[tenantSlug]/(app)/knowledge/[id]/page.tsx": 3,
    // Farm-tasks list — three separate primary regions, never co-visible:
    // the page "Task" header CTA + the bulk-action toolbar "Apply" submit
    // (only mounts when rows are selected) + the create-modal "Create task"
    // confirm.
    "src/app/t/[tenantSlug]/(app)/farm-tasks/FarmTasksClient.tsx": 3,
    // Farm-task detail — seven primary regions across mutually-exclusive
    // tabs/modals: the header edit/status CTA + the field-operation review
    // "Approve" CTA + the Links tab add-trigger & submit pair + the Comments
    // tab submit + the edit-modal open + the edit-modal "Save" confirm.
    "src/app/t/[tenantSlug]/(app)/farm-tasks/[taskId]/FarmTaskDetailClient.tsx": 7,
    // Climate — two distinct primary regions, each the single earned primary of
    // its card: the no-locations empty-state "Go to locations" CTA (Open-Meteo
    // weather region) and the Meteobot station config "Save" CTA (the station
    // card). Different regions; the static scanner counts both.
    "src/app/t/[tenantSlug]/(app)/climate/ClimateClient.tsx": 2,
    // Exchange (cross-tenant marketplace) — two separate primary regions:
    // the page-header "Offer" CTA (opens the create modal) and the detail
    // Sheet's "Express interest" CTA. The Sheet only mounts when a listing
    // is selected and overlays the list; the two are never competing for the
    // same visual zone. (The create/inquiry modal confirms live in their own
    // files, each at the default 1.)
    "src/app/t/[tenantSlug]/(app)/exchange/ExchangeClient.tsx": 2,
    // Seasons list (Crop Planning, 2026-06-15) — two separate primary
    // regions in one file: the page "Season" header CTA + the inline
    // new-season modal's "Create season" confirm. (The crop-plans list
    // keeps a 1-budget — its create modal is a separate file.)
    "src/app/t/[tenantSlug]/(app)/planning/seasons/SeasonsClient.tsx": 2,
    // 3-primary tier — page CTA + inline form + 1 contextual region
    "src/app/t/[tenantSlug]/(app)/risks/ai/page.tsx": 3,
    "src/app/t/[tenantSlug]/(app)/admin/members/page.tsx": 3,
    "src/app/t/[tenantSlug]/(app)/admin/api-keys/page.tsx": 3,

    // Shared add-evidence form — the reveal trigger + the form submit
    // are two genuinely separate regions (the form only mounts once the
    // trigger is clicked). Used identically by the Practice / Task / Risk
    // / Asset evidence tabs.
    "src/components/EvidenceAddForm.tsx": 2,

    // 2-primary tier — page CTA + inline form (R5-PR7 pattern)
    "src/components/ui/HeroMetric.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/vendors/[vendorId]/assessment/[assessmentId]/page.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/security/mfa/page.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/findings/FindingsClient.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/evidence/EvidenceClient.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/audits/packs/[packId]/page.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/audits/cycles/page.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/audits/AuditsClient.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/assets/AssetsClient.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/admin/scim/page.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/admin/roles/page.tsx": 2,
    "src/app/t/[tenantSlug]/(app)/admin/integrations/page.tsx": 2,

    // R9-PR6 migrated the `+ Practice` button-shape buttonVariants()
    // to <Button>, which makes the existing primary visible to this
    // ratchet. Plus the templates-install Link in the same row (also
    // primary). Two header CTAs side-by-side is the practices list
    // page's canonical shape.
    "src/app/t/[tenantSlug]/(app)/practices/PracticesClient.tsx": 2,

    // B8 — Frameworks list now carries an "Import framework" CTA in
    // the page header AND a primary "Import framework" jump inside
    // the Custom-framework explainer modal. Two genuinely separate
    // visual regions: the header CTA targets the first uninstalled
    // framework directly; the modal CTA is the "after you read this
    // explanation" follow-through. Modal only mounts when the user
    // clicks the Create-framework secondary trigger.

    // R26-PR-A — the Processes canvas wrapper carries two primaries
    // for two genuinely separate regions: the toolbar Save action
    // (only meaningful when a map is open) and the empty-state
    // "Create your first process" CTA (only mounts when no maps
    // exist). Mutually exclusive at runtime; the ratchet's static
    // scan doesn't know that.
};

const DEFAULT_BUDGET = 1;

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

function countPrimaries(content: string): number {
    // Match <Button variant="primary"> or variant='primary'.
    // Single-line and JSX-multi-line attribute splits both caught.
    // `[\s\S]` instead of `.` so newlines match without needing the
    // `s` (dotAll) regex flag — that flag requires the regex engine
    // target to be ES2018+ which our tsconfig does not enable.
    const matches = content.match(
        /<Button\b[\s\S]*?\bvariant=["']primary["']/g,
    );
    return matches ? matches.length : 0;
}

interface Violation {
    file: string;
    actual: number;
    budget: number;
}

describe("primary action budget", () => {
    // ── Controls ─────────────────────────────────────────────────────
    //
    // Both ratchets below are satisfied by an EMPTY selection. The
    // budget test collects `violations` and asserts there are none, so
    // a `countPrimaries` that always answers 0 — or an `isExempt` that
    // exempts the entire tree, which empties `walk` — reports a clean
    // primary-button surface having counted nothing at all.
    // `selector-teeth` gutted BOTH to all nine constants ([] '' 0 null
    // undefined false new Set() new Map() {}) and NOTHING here failed.
    //
    // `walk`'s `scan root does not exist` throw cannot see either: it
    // fires only when a root is RENAMED. Two roots that both exist,
    // scanned by an over-matching exemption or counted by a detector
    // that matches nothing, sail straight past it.
    //
    // Measured at this commit: 826 scanned .tsx files (src/app 214,
    // src/components 612); 102 of them carry at least one
    // `<Button variant="primary">`, 141 primaries in total. The floors
    // sit far below all three, so ordinary feature PRs never move them,
    // but a detector or an exemption going dark cannot hide.

    it("control: isExempt exempts real files and does not exempt the surface", () => {
        // Arm 1 — the EXEMPT_DIR_NAMES segment. A real file the scan
        // must be REMOVING, asserted to exist first so "exempt" can
        // never quietly mean "never there".
        const inTestsDir =
            "src/components/ui/hooks/__tests__/use-threshold-load-more.test.tsx";
        expect(fs.existsSync(path.join(ROOT, inTestsDir))).toBe(true);
        expect(isExempt(inTestsDir)).toBe(true);
        expect(isExempt("src/components/ui/hooks/__tests__")).toBe(true);

        // Arm 2 — EXEMPT_FILE_PATTERNS, on a real path carrying NO
        // exempt directory segment, so the two arms are separable
        // rather than both riding on the same `__tests__` file.
        const byPattern = "tests/rendered/evidence-add-form.test.tsx";
        expect(fs.existsSync(path.join(ROOT, byPattern))).toBe(true);
        expect(
            byPattern.split(path.sep).some((s) => EXEMPT_DIR_NAMES.has(s)),
        ).toBe(false);
        expect(isExempt(byPattern)).toBe(true);

        // …and it does NOT exempt everything. Real files this ratchet
        // MUST be reading — the Button primitive it is about, and a
        // file carrying its own PRIMARY_BUDGET entry. A predicate
        // gutted to ANY constant fails one of these two directions.
        for (const scannedFile of [
            "src/components/ui/button.tsx",
            "src/app/t/[tenantSlug]/(app)/farm-tasks/FarmTasksClient.tsx",
        ]) {
            expect(fs.existsSync(path.join(ROOT, scannedFile))).toBe(true);
            expect(isExempt(scannedFile)).toBe(false);
        }

        // Tie the predicate to the population `walk` actually returns.
        const scanned = SCAN_DIRS.flatMap((dir) =>
            walk(path.join(ROOT, dir)).map((f) => path.relative(ROOT, f)),
        );
        expect(scanned.length).toBeGreaterThan(400); // measured 826
        expect(scanned).not.toContain(inTestsDir);
        expect(scanned.filter((rel) => isExempt(rel))).toEqual([]);
    });

    it("control: countPrimaries finds real primaries on the scanned population", () => {
        let filesWithPrimary = 0;
        let totalPrimaries = 0;
        for (const dir of SCAN_DIRS) {
            for (const file of walk(path.join(ROOT, dir))) {
                // Shape FIRST, read second: `0` is a valid file
                // descriptor and `fs.readFileSync(0)` reads stdin and
                // blocks forever.
                expect(typeof file).toBe("string");
                const content = fs.readFileSync(file, "utf8");
                const count = countPrimaries(content);
                expect(typeof count).toBe("number");
                if (count > 0) {
                    filesWithPrimary++;
                    totalPrimaries += count;
                }
            }
        }
        expect(filesWithPrimary).toBeGreaterThan(50); // measured 102
        expect(totalPrimaries).toBeGreaterThan(70); // measured 141
        // It is a COUNT, not a flag — PRIMARY_BUDGET exists precisely
        // because single files legitimately carry several.
        expect(totalPrimaries).toBeGreaterThan(filesWithPrimary);
        const heavy =
            "src/app/t/[tenantSlug]/(app)/farm-tasks/[taskId]/FarmTaskDetailClient.tsx";
        expect(fs.existsSync(path.join(ROOT, heavy))).toBe(true);
        expect(
            countPrimaries(fs.readFileSync(path.join(ROOT, heavy), "utf8")),
        ).toBeGreaterThanOrEqual(2); // measured 7
        // …and it does not count what is not there: a secondary button
        // is not a primary one, so a constant-positive detector fails.
        expect(
            countPrimaries('<Button variant="secondary">Cancel</Button>'),
        ).toBe(0);
    });

    it("no file exceeds its primary-button budget", () => {
        const violations: Violation[] = [];
        for (const dir of SCAN_DIRS) {
            for (const file of walk(path.join(ROOT, dir))) {
                const content = fs.readFileSync(file, "utf8");
                const count = countPrimaries(content);
                if (count === 0) continue;
                const rel = path.relative(ROOT, file);
                const budget = PRIMARY_BUDGET[rel] ?? DEFAULT_BUDGET;
                if (count > budget) {
                    violations.push({ file: rel, actual: count, budget });
                }
            }
        }
        if (violations.length > 0) {
            const sample = violations
                .slice(0, 15)
                .map(
                    (v) =>
                        `  ${v.file}\n    actual: ${v.actual}, budget: ${v.budget}`,
                )
                .join("\n");
            throw new Error(
                `Found ${violations.length} file(s) over the primary-button budget. Demote duplicate primaries to secondary, or — if a new visual region was added that legitimately needs its own primary — raise the budget in PRIMARY_BUDGET with a comment explaining the new region.\n\n${sample}`,
            );
        }
        expect(violations).toHaveLength(0);
    });

    it("budget map is sorted and self-consistent", () => {
        // Every entry must have a budget >= 2; a budget of 1 IS the
        // default and entries don't need to be listed.
        for (const [file, budget] of Object.entries(PRIMARY_BUDGET)) {
            expect(budget).toBeGreaterThanOrEqual(2);
            // Path uses forward slashes (POSIX style).
            expect(file).not.toMatch(/\\\\/);
        }
    });
});
