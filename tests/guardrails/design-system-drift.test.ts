/**
 * Guardrail: design system anti-drift.
 *
 * Prevents raw Tailwind color utilities from creeping back into pages
 * that have been migrated to the semantic token system. Also detects
 * duplicate button/badge component implementations.
 *
 * Two modes:
 * 1. Migrated pages: strict — no raw slate/gray/neutral color classes allowed
 * 2. All new pages: advisory — should use semantic tokens from the start
 */
import * as fs from 'fs';
import * as path from 'path';

const TENANT_ROUTES_DIR = path.resolve(__dirname, '../../src/app/t/[tenantSlug]/(app)');
const COMPONENTS_DIR = path.resolve(__dirname, '../../src/components');

/**
 * Pages fully migrated to the design system in Epic 51.
 * These pages must NOT regress to raw color utilities.
 */
const MIGRATED_PAGES = [
    // P8.4 (#2798) — the DM conversation surface. Promoted on arrival:
    // semantic tokens throughout, no raw colour utilities and no legacy
    // btn/badge/glass-card classes, which the three assertions below check
    // rather than take on trust.
    'exchange/threads/dm/[conversationId]/page.tsx',
    'exchange/threads/dm/[conversationId]/DmConversationClient.tsx',
    // #493 the superuser usage console — design-system-native from birth:
    // DataTable / EmptyState / Heading / PageBreadcrumbs and semantic tokens
    // only, no raw colours and no legacy btn/badge/glass-card.
    //
    // PROMOTED rather than parked in the unmigrated tally, which is the
    // stronger position and the one `admin/public-profile` set: the cap stays
    // where it is and the allowlist grows, so these two files now carry the
    // raw-colour and legacy-class assertions from day one instead of being
    // counted as debt they do not owe.
    'admin/usage/page.tsx',
    'admin/usage/UsageConsoleClient.tsx',
    // P10.5 §1b — «Заявки за обаждане», the referral-lead console. Promoted on
    // arrival rather than raising the cap: EntityListPage / StatusBadge /
    // EmptyState and semantic tokens only, which the assertions below check.
    'admin/referral-leads/page.tsx',
    'admin/referral-leads/ReferralLeadsConsoleClient.tsx',
    // P6.6 public-profile editor (#1884) — design-system-native from birth:
    // cardVariants / Heading / FormField / Input / Textarea / Switch /
    // Checkbox / Button / InlineNotice / QrCode and semantic tokens only, no
    // raw colours and no legacy btn/badge/glass-card. Promoted on arrival
    // rather than parked in the unmigrated tally, so it carries the
    // raw-colour and legacy-class assertions from day one — the stronger
    // position: the cap stays at 94 and the allowlist grows.
    'admin/public-profile/page.tsx',
    // «Почва» soil guide (owner, 2026-11-26) — semantic tokens, Heading,
    // TextLink and PageBreadcrumbs only, no raw colours and no legacy classes.
    // Promoted on arrival for the same reason as the two above: the cap stays
    // put and this page carries the assertions from day one.
    'knowledge/soil/page.tsx',
    'admin/public-profile/PublicProfileClient.tsx',
    // #12 platform-support console — design-system-native from birth
    // (ListPageShell / DataTable / Modal / Combobox / DatePicker / FormField /
    // StatusBadge / Button + semantic tokens only; no raw colors, no legacy
    // btn/badge). Promoted on arrival rather than parked in the unmigrated
    // tally, so these files carry the raw-colour and legacy-class assertions
    // from day one.
    'admin/promotions/page.tsx',
    'admin/promotions/PromotionsAdminClient.tsx',
    'admin/companies/page.tsx',
    'admin/companies/CompaniesAdminClient.tsx',
    // «Функции» (#2706) — the superuser flag switchboard, design-system-native
    // from birth (ListPageShell / Switch / InlineNotice / StatusBadge /
    // EmptyState / Heading + semantic tokens only; no raw colours, no legacy
    // btn/badge). PROMOTED on arrival rather than parked in the unmigrated
    // tally, so these two carry the raw-colour and legacy-class assertions
    // from day one — which is the stronger position, and keeps the cap moving
    // in the one direction it is allowed to move.
    'admin/feature-flags/page.tsx',
    'admin/feature-flags/FeatureFlagsAdminClient.tsx',
    // MECHANISATOR operator screen — design-system-native from birth
    // (Card / Button / Heading / Skeleton + semantic tokens only; no raw
    // colors, no legacy btn/badge).
    'my-work/page.tsx',
    'my-work/MyWorkClient.tsx',
    // EI-1 — Entra provider wizard; design-system-native from birth
    // (Input / FormField / ToggleGroup / Card + semantic tokens only).
    'admin/entra/page.tsx',
    // SP-5 — SharePoint sync-health dashboard; semantic tokens + KPIStat only.
    'admin/integrations/sharepoint-health/page.tsx',
    // RQ-2 — risk appetite config; semantic tokens + Card/Input/Textarea only.
    // RQ-4 — risk scenarios; semantic tokens + Card/Input/Button/StatusBadge only.
    // RQ-5 — risk hierarchy; semantic tokens + Card/Button/Input/ProgressBar only.
    // RQ-6 — KRI dashboard; semantic tokens + Card/Button/Input/StatusBadge only.
    // RQ-8 — correlation matrix; semantic tokens + Card/Button/Input + heat bands.
    // RQ-10 — reports; semantic tokens + Card/Button/StatusBadge only.
    // Field Journal — design-system-native from birth. Server shell +
    // EntityListPage client + EntityDetailLayout detail page; semantic
    // tokens + Card/Button/StatusBadge/Modal/EntityListPage only, no
    // raw color / legacy btn / legacy badge classes.
    'journal/page.tsx',
    'journal/JournalClient.tsx',
    'journal/[id]/page.tsx',
    'dashboard/page.tsx',
    // Epic 69 split the dashboard into a thin server shell + a
    // `'use client'` component owning the card composition. Both
    // sides of the split clean on the design-system checks.
    'dashboard/DashboardClient.tsx',
    'admin/members/page.tsx',
    // Second migration pass — Epic 51 finishing guide. A page is only
    // added here once it is clean on ALL three checks: raw color
    // utilities, legacy `.btn btn-*`, and legacy `.badge badge-*`.
    // Pages that have had their raw colors migrated but still use
    // legacy button/badge CSS are tracked by the raw-color ratchet
    // instead (`tests/guardrails/raw-color-ratchet.test.ts`) — they
    // get promoted here when the component migration also lands.
    //
    // GRC teardown phase 2 removed two entries whose pages no longer
    // exist: `vendors/VendorsClient.tsx` and `clauses/loading.tsx`.
    //
    // P9.5 «Канали» (#2939) — PROMOTED ON ARRIVAL rather than parked in the
    // unmigrated tally and the cap raised, which this file's own rule calls
    // the path forward: "promotion to MIGRATED_PAGES is the path forward,
    // never silent floor-bumping". All four are clean on the three checks —
    // no raw colour utilities (semantic `content-*`/`bg-*`/`border-*` only),
    // no legacy `.btn`, no legacy `.badge` — and built from platform
    // primitives: ListPageShell, PageBreadcrumbs, Heading, Button,
    // EmptyState, ErrorState, Skeleton, StatusBadge, plus P8.3's
    // MessageTimeline and MessageComposer.
    //
    // The two `page.tsx` files are server gates with no markup at all: they
    // resolve the `social.channels` flag, answer `notFound()` when it is off,
    // and render their island.
    'channels/page.tsx',
    'channels/ChannelsDirectoryClient.tsx',
    'channels/[channelId]/page.tsx',
    'channels/[channelId]/ChannelFeedClient.tsx',
    //
    // #2963 farm-claim review console — PROMOTED ON ARRIVAL, same as the
    // channels pair above and for this file's own stated reason: "promotion to
    // MIGRATED_PAGES is the path forward, never silent floor-bumping". Both are
    // clean on the three checks — no raw colour utilities (semantic
    // `content-*`/`border-*` only), no legacy `.btn`, no legacy `.badge` — and
    // built from platform primitives: ListPageShell, PageBreadcrumbs, Heading,
    // ToggleGroup, FormField, Input, Button, InlineNotice, StatusBadge,
    // EmptyState, ErrorState, Skeleton.
    //
    // `page.tsx` is a server gate with no markup: it resolves the platform
    // tenant, `notFound()`s otherwise, and renders its island.
    'admin/farm-claims/page.tsx',
    'admin/farm-claims/FarmClaimsReviewClient.tsx',
    // #2735 «Сигнали» — the moderation console. PROMOTED ON ARRIVAL, following
    // the farm-claims pair immediately above and this file's own rule:
    // "promotion to MIGRATED_PAGES is the path forward, never silent
    // floor-bumping". Clean on all three checks — no raw colour utilities
    // (semantic `content-*`/`border-*` only), no legacy `.btn`, no `.badge` —
    // and built from platform primitives: ListPageShell, PageBreadcrumbs,
    // Heading, ToggleGroup, FormField, RadioGroup, Textarea, Input, Button,
    // EmptyState, ErrorState, InlineNotice, Skeleton, StatusBadge.
    //
    // `page.tsx` is a server gate with no markup: it resolves the tenant,
    // `notFound()`s unless this is the platform tenant with `canAdmin`, and
    // renders its island.
    'admin/moderation/page.tsx',
    'admin/moderation/ModerationQueueClient.tsx',
    // #2735 PR 3 — the restore + suspension section, promoted on arrival for
    // the same reason as its sibling above: clean on all three checks and built
    // from Heading / FormField / Input / Textarea / Button / InlineNotice with
    // semantic tokens only.
    'admin/moderation/AccountActionsClient.tsx',
    // #2735 PR 4 — the handling-time reading and the undelivered queue.
    // Promoted on arrival like its two siblings: semantic tokens only, and
    // built from Heading / FormField / Input / Textarea / Button /
    // InlineNotice / EmptyState / ErrorState / Skeleton.
    'admin/moderation/HandlingStatsClient.tsx',
    // #3463 «Ключове за достъп» — promoted on arrival: semantic tokens only,
    // built from ListPageShell / PageBreadcrumbs / Heading / FormField / Input
    // / Button / InlineNotice / EmptyState / StatusBadge. `page.tsx` is the
    // platform gate and renders its island.
    'admin/access-keys/page.tsx',
    'admin/access-keys/AccessKeysAdminClient.tsx',
    // «Заявление по чл. 70» (#3636): new, and promoted at birth rather than
    // raising the unmigrated cap below.
    'rent/art70/page.tsx',
    'rent/art70/Art70Client.tsx',
];

const RAW_COLOR_RE = /\b(?:text|bg|border)-(?:slate|gray|neutral|zinc)-\d{2,3}\b/g;

const LEGACY_BTN_RE = /className="btn btn-/g;
const LEGACY_BADGE_RE = /className="badge badge-|className=\{`badge \$/g;

function readFile(...segments: string[]): string {
    return fs.readFileSync(path.join(TENANT_ROUTES_DIR, ...segments), 'utf-8');
}

describe('Migrated page anti-drift', () => {
    it.each(MIGRATED_PAGES)('%s uses no raw Tailwind color utilities', (rel) => {
        const src = readFile(rel);
        const lines = src.split('\n');
        const violations: string[] = [];

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.trim().startsWith('//') || line.trim().startsWith('*') || line.trim().startsWith('import')) continue;
            // Data-viz segment colors (progress bars, charts) are intentional literal values
            if (/color:\s*['"]bg-/.test(line)) continue;

            for (const m of line.matchAll(RAW_COLOR_RE)) {
                violations.push(`  Line ${i + 1}: "${m[0]}" — use semantic token instead`);
            }
        }

        expect(violations).toEqual([]);
    });

    it.each(MIGRATED_PAGES)('%s uses no legacy .btn CSS classes', (rel) => {
        const src = readFile(rel);
        expect(src).not.toMatch(LEGACY_BTN_RE);
    });

    it.each(MIGRATED_PAGES)('%s uses no legacy .badge CSS classes', (rel) => {
        const src = readFile(rel);
        expect(src).not.toMatch(LEGACY_BADGE_RE);
    });
});

describe('Duplicate implementation detector', () => {
    function findComponentFiles(dir: string, acc: string[] = []): string[] {
        if (!fs.existsSync(dir)) {
            throw new Error(`scan root does not exist: ${dir} — a renamed root would scan zero files and pass (#875)`);
        }
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) findComponentFiles(full, acc);
            else if (entry.name.endsWith('.tsx')) acc.push(full);
        }
        return acc;
    }

    const componentFiles = findComponentFiles(COMPONENTS_DIR);

    it('only one Button component exists (src/components/ui/button.tsx)', () => {
        const buttonFiles = componentFiles.filter(f => {
            const base = path.basename(f).toLowerCase();
            return (base === 'button.tsx' || base === 'btn.tsx' || base === 'appbutton.tsx')
                && !f.includes('node_modules');
        });
        const rel = buttonFiles.map(f => path.relative(COMPONENTS_DIR, f).replace(/\\/g, '/'));
        expect(rel).toEqual(['ui/button.tsx']);
    });

    it('only one StatusBadge component exists (src/components/ui/status-badge.tsx)', () => {
        const badgeFiles = componentFiles.filter(f => {
            const base = path.basename(f).toLowerCase();
            return (base === 'status-badge.tsx' || base === 'statusbadge.tsx')
                && !f.includes('node_modules');
        });
        const rel = badgeFiles.map(f => path.relative(COMPONENTS_DIR, f).replace(/\\/g, '/'));
        expect(rel).toEqual(['ui/status-badge.tsx']);
    });

    it('only one EmptyState component exists (src/components/ui/empty-state.tsx)', () => {
        const emptyFiles = componentFiles.filter(f => {
            const base = path.basename(f).toLowerCase();
            return (base === 'empty-state.tsx' || base === 'emptystate.tsx')
                && !f.includes('node_modules');
        });
        const rel = emptyFiles.map(f => path.relative(COMPONENTS_DIR, f).replace(/\\/g, '/'));
        expect(rel).toEqual(['ui/empty-state.tsx']);
    });

    it('no parallel CVA button definitions outside ui/button.tsx', () => {
        const violations: string[] = [];
        for (const f of componentFiles) {
            if (f.endsWith('button.tsx') && f.includes(path.join('ui', 'button.tsx'))) continue;
            const content = fs.readFileSync(f, 'utf-8');
            if (/\bcva\b.*variant/.test(content) && /button/i.test(path.basename(f))) {
                violations.push(path.relative(COMPONENTS_DIR, f).replace(/\\/g, '/'));
            }
        }
        expect(violations).toEqual([]);
    });
});

describe('New page token discipline', () => {
    function findPageFiles(dir: string, acc: string[] = []): string[] {
        if (!fs.existsSync(dir)) {
            throw new Error(`scan root does not exist: ${dir} — a renamed root would scan zero files and pass (#875)`);
        }
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) findPageFiles(full, acc);
            else if (entry.name === 'page.tsx' || entry.name.endsWith('Client.tsx') || entry.name.endsWith('Browser.tsx')) {
                acc.push(full);
            }
        }
        return acc;
    }

    const allPages = findPageFiles(TENANT_ROUTES_DIR);
    const migratedSet = new Set(MIGRATED_PAGES);

    const unmigrated = allPages.filter(f => {
        const rel = path.relative(TENANT_ROUTES_DIR, f).replace(/\\/g, '/');
        return !migratedSet.has(rel);
    });

    it('tracks unmigrated page count (should decrease over time)', () => {
        // Cap history:
        //   - 85: pre-Epic-49 baseline.
        //   - 87 (+2): Epic 49 added /calendar/page.tsx +
        //     /calendar/CalendarClient.tsx, both leaning on legacy
        //     `btn btn-*` + `glass-card` classes for header chrome.
        //   - 88 (+1): Epic 66 added the frameworks client island
        //     view toggle. Uses one `glass-card` class for the empty
        //     state — bounded follow-up to migrate alongside the
        //     other Epic 66 polish surfaces.
        //   - 92 (+4): Epic G-3 added the vendor-questionnaire
        //     builder admin surface — admin/vendor-templates/page.tsx,
        //     VendorTemplatesIndexClient.tsx, [templateId]/page.tsx,
        //     and [templateId]/VendorTemplateBuilderClient.tsx. Uses
        //     `glass-card` + a small set of legacy `btn` / `badge`
        //     classes that match the rest of the admin surface.
        //     Bounded follow-up to migrate alongside the other admin
        //     pages.
        //   - 94 (+2): Epic G-3 prompt 7 added the reviewer page —
        //     admin/vendor-assessment-reviews/[assessmentId]/page.tsx
        //     + VendorAssessmentReviewClient.tsx. Same `glass-card`
        //     + legacy `btn` / `badge` shape as the rest of the
        //     admin surface; bounded follow-up.
        //   - 98 (+4): Epic G-4 added the access-reviews surface —
        //     access-reviews/page.tsx + AccessReviewsClient.tsx +
        //     access-reviews/[reviewId]/page.tsx +
        //     AccessReviewDetailClient.tsx. The pages already use
        //     token classes (text-content-*, bg-bg-*, ProgressBar,
        //     StatusBadge) so they don't actually trip the
        //     raw-color/btn/badge checks — they're listed in the
        //     unmigrated tally only because they aren't yet in
        //     `MIGRATED_PAGES` (promotion is a separate landing).
        //     Bounded follow-up promotes them.
        //   - 99 (+1): R13-PR10 — audit log split out of the admin
        //     landing into its own page (admin/audit-log/page.tsx +
        //     AuditLogClient.tsx). The new page uses
        //     PageHeader / ListPageShell / DataTable directly so it
        //     doesn't trip the raw-color/btn/badge checks; it's in
        //     the unmigrated tally only because the surface is new
        //     and not yet listed in MIGRATED_PAGES. Bounded follow-up
        //     promotes it.
        //   - 101 (+2): R25 — Processes canvas (processes/page.tsx +
        //     ProcessesClient.tsx). The pages use WorkspaceShell +
        //     ProcessCanvas; token-only classes throughout. Listed
        //     in the unmigrated tally only because the surface is
        //     new and not yet promoted to MIGRATED_PAGES. The
        //     promotion is a separate landing per the documented
        //     convention.
        //   - 103 (+2): Modal-form follow-up — assets/new/page.tsx +
        //     audits/new/page.tsx redirect shims for the create-flow
        //     modal migrations. Each is a one-liner
        //     `redirect(`/t/${tenantSlug}/<entity>?create=1`)` —
        //     no UI classes at all, but Next requires a page.tsx at
        //     the segment. Listed in the unmigrated tally only
        //     because the surfaces are new and not yet promoted to
        //     MIGRATED_PAGES; promotion is a separate landing.
        //   - 104 (+1): VR-10 — processes/governance/page.tsx, the
        //     cross-map governance graph. Token-clean (no raw colour
        //     utilities — uses content-*/border-*/bg-* tokens + health
        //     ring tokens); in the unmigrated tally only because the
        //     surface is new and not yet promoted to MIGRATED_PAGES.
        //     loss-event register (predicted-vs-actual). Token-clean
        //     (content-*/bg-*/border-* semantic tokens only; bars via
        //     <ProgressBar>, date via <DatePicker>); in the unmigrated
        //     tally only because the surface is new and not yet
        //     promoted to MIGRATED_PAGES.
        //     board-altitude view. Token-clean (semantic tokens only,
        //     reuses <Card>/<KPIStat>/<StatusBadge>/<DashboardLayout>);
        //     in the unmigrated tally only because the surface is new
        //     and not yet promoted to MIGRATED_PAGES.
        // Each increment names the epic + page + reason; promotion
        // to MIGRATED_PAGES is the path forward, never silent
        // floor-bumping.
        //   - 109: Feature 1 (spray-prescription map) adds three new
        //     surfaces — locations list (page + LocationsClient island)
        //     and the location detail page. Semantic tokens throughout;
        //     they count as new until promoted to MIGRATED_PAGES.
        //   - 110 (+1): WP-2 module gating — admin/modules/page.tsx, the
        //     per-tenant "simple mode" settings page. Token-clean
        //     (semantic tokens only; uses <Switch>/<Button>/<StatusBadge>/
        //     <Heading>/<PageBreadcrumbs>/cardVariants); in the unmigrated
        //     tally only because the surface is new and not yet promoted
        //     to MIGRATED_PAGES.
        //   - 112 (+2): inventory ledger — inventory/page.tsx shim +
        //     inventory/InventoryClient.tsx (the lots list + ledger
        //     surface). Token-clean (semantic tokens + platform primitives:
        //     DataTable/Modal/Combobox/DatePicker/ToggleGroup/StatusBadge);
        //     new surfaces, not yet promoted to MIGRATED_PAGES.
        //   - 113 (+1): offline operator PWA — field/[taskId]/page.tsx, the
        //     phones-with-gloves field-execution surface. Token-clean
        //     (semantic tokens + Button/StatusBadge/Heading/MapCanvas);
        //     new surface, not yet promoted.
        //   - 115 (+2): farm tasks (#28) — farm-tasks/page.tsx shim +
        //     farm-tasks/FarmTasksClient.tsx, the operator field-work queue
        //     on the IC Task module. Token-clean (semantic tokens +
        //     EntityListPage/DataTable/StatusBadge/Modal); new surfaces,
        //     not yet promoted to MIGRATED_PAGES.
        //   - 118 (+3): knowledge base (#29) — knowledge/page.tsx +
        //     knowledge/KnowledgeClient.tsx + knowledge/[id]/page.tsx, the
        //     versioned-SOP/growing-guide surface (the Policy feature's
        //     twin). Token-clean (semantic tokens + EntityListPage/
        //     EntityDetailLayout/StatusBadge/Modal); new surfaces, not yet
        //     promoted to MIGRATED_PAGES.
        //   - 120 (+2): certification schemes (Certification Reseat) —
        //     schemes/page.tsx shim + schemes/SchemesClient.tsx, the
        //     AG_SCHEME framework catalog surface. Token-clean (semantic
        //     tokens + EntityListPage/DataTable/Modal/FormField/Input/
        //     ProgressBar); new surfaces, not yet promoted to MIGRATED_PAGES.
        //   - 125 (+5, 2026-06-15): crop planning integration —
        //     planning/page.tsx + planning/CropPlansClient.tsx +
        //     planning/[cropPlanId]/page.tsx + planning/seasons/page.tsx +
        //     planning/seasons/SeasonsClient.tsx, the succession-planning
        //     surface (crop plans list + detail board + seasons).
        //     Token-clean (semantic tokens + EntityListPage/
        //     EntityDetailLayout/DataTable/GanttTimeline/Modal/FormField/
        //     Combobox/DatePicker/StatusBadge); new surfaces, not yet
        //     promoted to MIGRATED_PAGES.
        //   - 133 (+8, 2026-06-16): enterprise-grain tenant UI —
        //     grain/layout.tsx gate + the Contracts / Bins / Yield
        //     list surfaces (page + client each) + Costs report
        //     (page + client). Token-clean (semantic tokens +
        //     EntityListPage/DataTable/Modal/FormField/Combobox/
        //     DatePicker/RadioGroup/StatusBadge/ProgressBar/ToggleGroup);
        //     new surfaces, not yet promoted to MIGRATED_PAGES.
        //   - 135 (+2, 2026-06-17): Stock Ledger Integrity admin page —
        //     admin/ledger-integrity/page.tsx + LedgerIntegrityClient.tsx
        //     (the reconciliation status hero + run button + history
        //     table). Token-clean (semantic tokens only: content-*/bg-*/
        //     border-* + Card/Button/DataTable/StatusBadge/InlineNotice/
        //     Heading); new surfaces, not yet promoted to MIGRATED_PAGES.
        //   - 136 (+1, 2026-07-03): Exchange marketplace —
        //     exchange/ExchangeClient.tsx, the cross-tenant P2P map +
        //     synced offer list. Token-clean (semantic tokens only:
        //     content-*/bg-*/border-* + ListPageShell/PageBreadcrumbs/
        //     FilterToolbar/Button/Heading/Sheet); new surface, not yet
        //     promoted to MIGRATED_PAGES.
        //   - 140 (+4, 2026-07-04): Exchange write flows — the create-offer
        //     + express-interest modals (CreateOfferModal / InquiryModal) and
        //     the My-listings / My-interests management views
        //     (MyListingsClient / MyInterestsClient). Token-clean (semantic
        //     tokens only + Modal/FormField/Combobox/RadioGroup/DatePicker/
        //     Textarea/StatusBadge/Button/Heading/ListPageShell); new
        //     surfaces, not yet promoted to MIGRATED_PAGES.
        //   - 141 (+1, #15 Agriculture events): events/page.tsx — the global
        //     upcoming-events feed. Token-clean (semantic tokens only +
        //     Heading/PageBreadcrumbs); new surface, not yet promoted.
        //   - 143 (+2, #14 Climate): climate/page.tsx +
        //     climate/ClimateClient.tsx — the native Open-Meteo weather surface
        //     (current conditions, temperature-trend chart, spray window).
        //     Token-clean (semantic tokens only + Heading/PageBreadcrumbs/
        //     Combobox/StatusBadge/EmptyState/Card/TimeSeriesChart); new
        //     surfaces, not yet promoted to MIGRATED_PAGES.
        //   - 144 (+1, #12 Offers): offers/page.tsx — the global company-
        //     promotions feed. Token-clean (semantic tokens only +
        //     Heading/PageBreadcrumbs/Button/Modal via AskForOfferModal);
        //     new surface, not yet promoted to MIGRATED_PAGES.
        //   - 146 (+2, #13 Farm Risk): farm-risk/page.tsx + FarmRiskClient.tsx
        //     — the per-parcel satellite AI risk page. Token-clean (semantic
        //     tokens only + Heading/PageBreadcrumbs/Combobox/StatusBadge/Modal
        //     via AskInsuranceModal); new surfaces, not yet promoted.
        //   - 147 (+1): knowledge/satellite/page.tsx — the satellite-imagery
        //     explainer (NDVI/NDMI/NDRE/GNDVI/EVI) the map legend "Learn more"
        //     link deep-links into. Token-clean (semantic tokens only +
        //     Heading/PageBreadcrumbs/Button); new surface, not yet promoted.
        //   - 148 (+1, feat/trends-page): trends/page.tsx — the market-price
        //     charts shell (renders TrendsPageClient). Token-clean (thin server
        //     shell, no styling of its own); new surface, not yet promoted.
        //   - 150 (+2, feat/rent-page): rent/page.tsx shim + rent/RentClient.tsx
        //     — the tenant-wide rent roll + lease register (roadmap 3/3). Token-
        //     clean (semantic tokens only + ListPageShell/PageBreadcrumbs/
        //     DataTable/Modal/Combobox/ToggleGroup/DatePicker/StatusBadge/
        //     EmptyState/Heading/Button); new surfaces, not yet promoted.
        //   - 151 (+1, 2026-07-15, feat/news-standalone): news/page.tsx — the
        //     decoupled News destination (News split out of the Trends tabs into
        //     its own nav button + route). Token-clean thin shell (renders
        //     NewsPageClient, which lives under src/components/ so it isn't
        //     scanned); in the tally only because the route surface is new and
        //     not yet promoted to MIGRATED_PAGES.
        // 151 → 152: the new scheme detail page. It is a genuinely NEW route
        // (there was no [schemeKey] page at all — /schemes was a dead end), so
        // it enters the tally the same way every unpromoted route does. It is
        // not drift: the page uses semantic tokens throughout and adopts
        // EntityDetailLayout + MetaStrip + breadcrumbs.
        // 152 → 153: the new /support-schemes page. A genuinely NEW route, so
        // it enters the tally the way every unpromoted route does. Not drift:
        // semantic tokens throughout, EntityListPage, bilingual copy.
        // 153 → 94 (GRC teardown phase 2): the inherited GRC pages were
        // deleted, so the tally is re-floored at the post-deletion reality
        // rather than left at a ceiling nothing can reach.
        // 94 → 96 (+2, #1587): admin/market-prices/page.tsx +
        // PriceOverridesClient.tsx — «Цени», the superuser daily price
        // override console. A genuinely new route, so it enters the tally the
        // way every unpromoted route above does. Not drift: semantic tokens
        // only, and the shape is PageHeader/FormField/Input/Button/
        // ConfirmDialog/DatePicker/InlineNotice/SkeletonInput + cardVariants.
        // It uses PageHeader rather than a hand-rolled breadcrumbs+Heading+<p>
        // stack precisely because the inline-subtitle budget names that
        // component as the canonical home for a page subtitle.
        // 96 → 97 (+1, #2948 stage 5's link fix): the
        // `/machines/[assetId]` REDIRECT. A genuinely new route, so it enters
        // the tally the way every unpromoted route above does, and it is not
        // drift — three lines of `text-content-subtle` copied from
        // `/issues/[issueId]`, which is the same kind of page for the same
        // reason.
        //
        // It is deliberately NOT promoted to MIGRATED_PAGES: that list is for
        // pages that adopt the design system's shape, and a redirect has no
        // shape to adopt. Promoting it to dodge a +1 would put a mislabel in
        // the one list a reader consults to see what "migrated" means.
        //
        // MEASURED from the failing assertion (97), not computed from the line
        // above — the cap and the count can disagree for reasons that are not
        // this diff, and taking the number from the failure is what keeps a
        // shared ratchet honest when two branches raise it at once.
        //
        // This one is expected to come DOWN rather than stay: the entry in
        // `pages-are-reachable`'s `DELIBERATELY_UNLINKED` names the condition —
        // when the web gets a fleet surface, the alert points there and this
        // page goes.
        // 97 → 99 (+2, #3030): the channel-post permalink —
        // `channels/[channelId]/posts/[postId]/page.tsx` +
        // `PostPermalinkClient.tsx`. A genuinely new route, so it enters the
        // tally the way every unpromoted route above does, and the +2 is the
        // #1587 shape exactly (a page and its client are two page-ish files).
        //
        // Not drift, checked rather than asserted: no raw colour scale in
        // either file, and the className vocabulary is the one the feed client
        // beside it already uses — `text-content-muted`, `space-y-tight`,
        // `pb-default`/`pt-default`, plus layout utilities.
        //
        // Deliberately NOT promoted to MIGRATED_PAGES, for the reason the
        // `/machines/[assetId]` note above gives: that list is what a reader
        // consults to see what "migrated" means, and promoting a page to dodge
        // a +2 puts a mislabel in it. This page is a thin reader over
        // `MessageTimeline` and has no EntityListPage/EntityDetailLayout shape
        // to adopt.
        //
        // MEASURED from the failing assertion (99), not computed as 97+2 — a
        // shared ratchet stays honest only if the number comes from the run.
        // 99 -> 101 (+2, #2941): «За Вас» —
        // `channels/for-you/page.tsx` + `ForYouClient.tsx`. A genuinely new
        // route, so it enters the tally like every unpromoted route above,
        // and the +2 is the same page-and-client shape as #1587 and #3030.
        //
        // Not drift, checked rather than asserted: no raw colour scale in
        // either file, and the vocabulary is semantic throughout —
        // `border-border-subtle`, `text-content-muted`, `space-y-section`,
        // `space-y-default`, `p-default`, `pt-tight`.
        //
        // Deliberately NOT promoted to MIGRATED_PAGES: this is a flat list of
        // activity rows, not an EntityListPage — it has no filter toolbar, no
        // DataTable and no columns, so there is no shape for that shell to
        // carry. Promoting it to dodge a +2 would put a mislabel in the one
        // list a reader consults to see what "migrated" means.
        //
        // MEASURED from the failing assertion (101), for the reason the line
        // above gives.
        // 101 -> 104 (ADR 0003): the bottom-bar trial's four hub pages,
        // `hubs/{home,field,conversations,profile}/page.tsx`. Each is a
        // one-line server wrapper over the shared `HubPage` component under
        // `src/components/nav/hubs/`, so the four page files carry no
        // className at all — the vocabulary lives in the component, and it is
        // semantic (`space-y-section`, `gap-default`, `text-content-muted`,
        // `border-border-default`, `bg-bg-default`). Not promoted to MIGRATED_PAGES for the
        // reason the «За Вас» note above gives: a launcher is not an
        // EntityListPage. MEASURED from the failing assertion on the merge
        // with main (104), not computed as +4 — main moved underneath twice.
        // 104 -> 106 (#3636): «Аренда»'s owners and heirs register,
        // `rent/owners/{page,OwnersClient}.tsx`. No raw colour scale; the
        // vocabulary is semantic (`text-content-muted`, `space-y-section`,
        // `border-border-subtle`). Not promoted to MIGRATED_PAGES: a list of
        // person cards with two editing modals, no filter toolbar, no
        // DataTable — no EntityListPage shape to carry.
        // 106 -> 108 (P10.5, #1201): «Покани земеделец» —
        // `invite-farmer/page.tsx` + `InviteFarmerClient.tsx`, the #1587
        // page-and-client shape again. Not drift, checked rather than asserted:
        // semantic vocabulary only (`space-y-section`, `space-y-default`,
        // `text-content-muted`, `p-4`/`p-6` layout) over Card, FormField,
        // Textarea, PageBreadcrumbs and the shared ShareKitPanel. Not promoted
        // to MIGRATED_PAGES: a share form is not an EntityListPage. MEASURED
        // from the failing assertion (108).
        // 108 -> 110 (P11.5, #1202): the share-target landing,
        // `share/{page,ShareClient}.tsx`. Semantic vocabulary only
        // (`space-y-section`, `space-y-default`, `text-content-muted`,
        // `border-border-subtle`) over EmptyState, Button and the photo hint's
        // HintCard. Not promoted: a single-photo landing has no list shape.
        // MEASURED from the failing assertion (110).
        // 110 -> 112 (#3636, rent by owner): «Рента за година» —
        // `rent/year/{page,RentYearClient}.tsx`. Semantic vocabulary only
        // (`text-content-muted`, `gap-section`, `gap-default`) over
        // ListPageShell, DataTable, Combobox and FormField. Not promoted to
        // MIGRATED_PAGES: a calculated roll with server-side narrowing is not
        // an EntityListPage. MEASURED from the failing assertion (112).
        // 112 -> 108 (ADR 0003 retired, owner ruling 2026-12-21): the four
        // `hubs/*/page.tsx` files left with the bottom-bar trial. MEASURED
        // from the printed reading (108).
        // 108 -> 110 (#3898): «Документи», `documents/{page,DocumentsClient}.tsx`.
        // Semantic vocabulary only, over EntityListPage. MEASURED from the
        // failing assertion (110).
        // 110 -> 112 (#3899): «От таблица», `tables/{page,TableImportClient}.tsx`.
        // Semantic vocabulary only, over ListPageShell, PageHeader and DataTable.
        // Not promoted: the rows of a file being checked are not an
        // EntityListPage. MEASURED from the failing assertion (112).
        // THE DENOMINATOR, BEFORE THE CAP — #2377.
        //
        // `unmigrated` derives from `allPages`, so a walk that found nothing
        // leaves it empty and `0 <= 96` passes: the ratchet reports that no
        // page is unmigrated having discovered no pages at all. `selector-teeth`
        // reported `findPageFiles()` DEAD for exactly that reason.
        //
        // The sibling "migrated page count is at least 4" does not close this —
        // `existing` derives from the hard-coded MIGRATED_PAGES list, not from
        // the walk, so it is green whatever the filesystem says.
        //
        // Measured 2026-10-30 at 112 page-ish files (`page.tsx`, `*Client.tsx`,
        // `*Browser.tsx`). The floor sits well below that so ordinary churn
        // does not move it, and far above zero so an emptied walk fails.
        console.log(
            `[design-system-drift] ${allPages.length} page-ish file(s) under the tenant tree, `
                + `${unmigrated.length} unmigrated (cap 112)`,
        );
        expect(allPages.length).toBeGreaterThanOrEqual(80);

        expect(unmigrated.length).toBeLessThanOrEqual(112);
    });

    it('migrated page count is at least 4', () => {
        const existing = MIGRATED_PAGES.filter(rel => {
            try { readFile(rel); return true; } catch { return false; }
        });
        expect(existing.length).toBeGreaterThanOrEqual(4);
    });

    it('control: readFile returns the page source, not an empty string', () => {
        // The check above proves each page is READABLE. It cannot prove the
        // read returned anything, because `''` does not throw — so
        // `selector-teeth` (#971) found `readFile` survives being gutted to
        // `''`: every page then reads as empty, every scan below finds no
        // violations, and all three anti-drift tests pass having examined
        // nothing.
        //
        // That is the same hole the tally guard above closes from the other
        // side, and the reason a "no violations found" result needs a
        // companion that says the input was real.
        for (const rel of MIGRATED_PAGES) {
            let src: string;
            try {
                src = readFile(rel);
            } catch {
                continue; // absent pages are the tally check's business
            }
            expect(src.length).toBeGreaterThan(0);
            // Non-empty is not enough on its own: a single character would
            // satisfy it. These are React route files, so every one of them
            // has to import something and export something — the cheapest
            // assertion that the CONTENT is a page rather than a stub.
            expect(src).toMatch(/\bimport\b/);
            expect(src).toMatch(/\bexport\b/);
        }
    });
});
