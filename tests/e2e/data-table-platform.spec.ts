import { test, expect } from '@playwright/test';
import {
    expectRouteTransition,
    expectSettledSingle,
    instrumentRowGestures,
    instrumentUrlChanges,
    loginAndGetTenant,
    waitForHydration,
    readNavCounters,
    installRouterProbe,
} from './e2e-utils';

/**
 * DataTable Platform E2E — Validates that all migrated list pages render
 * consistently using the shared DataTable architecture.
 *
 * These tests do NOT test business logic (that's in entity-specific specs).
 * They test platform-level table behaviors:
 *   - Tables render with proper structure (thead/tbody/rows)
 *   - Column headers are visible
 *   - Empty states work
 *   - Loading doesn't crash
 *   - Row click navigation works
 *   - Filter interactions are wired
 *
 * This spec is the "one team owns the platform" regression net.
 */

test.describe('DataTable Platform — Cross-page regression', () => {
    let tenantSlug: string;

    // ── Helper: verify a list page renders a DataTable ───

    async function assertTableRendered(page: import('@playwright/test').Page, path: string, opts?: {
        heading?: string;
        testId?: string;
        minHeaders?: number;
    }) {
        await page.goto(`/t/${tenantSlug}${path}`);

        // Wait for heading. During an App Router transition the outgoing and
        // incoming trees are both mounted, so a bare `locator('h1')` is a
        // strict-mode violation rather than a wait, and strict mode throws
        // immediately — the 15s never applies. #1010 hit exactly this once its
        // `networkidle` (which had been hiding it by running late) was removed.
        //
        // That reasoning was right and the two-statement form it produced was
        // not: a count assertion returns on its first sight of one, so the
        // text assertion on the next line re-queried and could see the double
        // again, and then throw immediately for the stated reason. #1567.
        //
        // `also` carries the TEXT assertion rather than the default visibility
        // one, which is parity with what this site asserted before — a hidden
        // `h1` containing the heading passed here and still does.
        if (opts?.heading) {
            await expectSettledSingle(page.locator('h1'), {
                timeout: 15_000,
                also: (only) => expect(only).toContainText(opts.heading!, { timeout: 1_000 }),
            });
        } else {
            await page.waitForSelector('h1', { timeout: 15000 });
        }

        // Verify table structure exists (DataTable renders <table> internally)
        const tableLocator = opts?.testId
            ? page.locator(`[data-testid="${opts.testId}"] table`)
            : page.locator('table').first();

        // The table, or the empty state when there is genuinely no data — ONE
        // auto-waiting wait for whichever arrives (#3493).
        //
        // This was two `isVisible({ timeout })` probes, nominally 15s and 3s,
        // and **both budgets were fiction**. The installed playwright-core
        // types say so in terms: `@deprecated This option is ignored.` /
        // "does not wait for the element to become visible and returns
        // immediately". So the helper sampled the DOM at one instant, and any
        // load that delayed first paint past it failed all three attempts
        // together.
        //
        // It reddened main at `cb78bb056`. The artifact is what settles the
        // diagnosis rather than fitting it: the failing attempt's
        // `error-context.md` carries a page snapshot with the table PRESENT,
        // because the snapshot is taken after the assertion — which lost a
        // race, on a page that was fine. `Assets row double-click navigates to
        // detail`, same page and same data, passed eleven seconds later.
        //
        // The comment this replaces recorded a careful 5s → 15s bump "because
        // the 5s budget produced a flake under load". That bump changed
        // nothing — the option was ignored before and after — and the flake it
        // was written to fix is the one that reddened main. The skeleton check
        // below has used the auto-waiting matcher all along, with a comment
        // explaining this exact distinction; the lesson was learnt in one block
        // and not applied in this one.
        //
        // `.or()` is the idiomatic either/or wait (Playwright ≥1.33; this repo
        // is on 1.65.2) and is what makes ONE budget cover both outcomes. The
        // old shape could not: a slow EMPTY page had to lose the table race
        // first before its own probe even started.
        const emptyState = page
            .locator('text=/no .+ found|no .+ yet|no .+ match/i')
            .first();
        await expect(tableLocator.or(emptyState).first()).toBeVisible({
            // Admin audit-log takes longer than most on a first load: the
            // audit-log API runs a hash-chain integrity check before it
            // returns. This is the budget that bump MEANT to give.
            timeout: 15_000,
        });

        // Now a bare `isVisible()` is meaningful — the race above is settled,
        // so this reads a decided state rather than sampling an undecided one.
        if (await tableLocator.isVisible()) {
            const headerCount = await tableLocator.locator('thead th').count();
            const minHeaders = opts?.minHeaders ?? 2;
            expect(headerCount).toBeGreaterThanOrEqual(minHeaders);
        }

        // No legacy skeleton rows once the table has loaded. This was a
        // count, then a flat 1s sleep, then a recount — which asks "were they
        // gone after exactly one second". The auto-waiting matcher asks the
        // question actually intended, returns as soon as they clear, and does
        // not spend the second when they already had.
        await expect(page.locator('.data-table tbody .animate-pulse')).toHaveCount(0, {
            timeout: 15_000,
        });
    }

    // GRC teardown phase 2 — the Practices and Policies list tests were
    // deleted with `/practices` and `/policies`. They asserted nothing
    // about those entities that the surviving pages below do not also
    // assert (this describe block is deliberately entity-agnostic — it
    // tests the shared DataTable, not the domain), so the platform
    // contract is still covered by Tasks / Assets / Evidence / audit-log.

    // ── Tasks ──

    test('Tasks page renders DataTable', async ({ page }) => {
        tenantSlug = await loginAndGetTenant(page);
        await assertTableRendered(page, '/farm-tasks', {
            heading: 'Tasks',
            testId: 'farm-tasks-table',
            minHeaders: 4,
        });
    });

    // GRC teardown phase 2 — the Vendors test went with `/vendors`.

    // ── Assets ──

    test('Assets page renders DataTable', async ({ page }) => {
        tenantSlug = await loginAndGetTenant(page);
        await assertTableRendered(page, '/assets', {
            heading: 'Asset',
            testId: 'assets-table',
            minHeaders: 3,
        });
    });

    // GRC teardown phase 2 — the Findings test went with `/findings`
    // (the "Nonconformity Register" reseat did not survive the uproot).

    // ── Evidence ──

    test('Evidence page renders DataTable', async ({ page }) => {
        tenantSlug = await loginAndGetTenant(page);
        await assertTableRendered(page, '/evidence', {
            // Reseated: evidence.title → "Records" (ag vocabulary).
            heading: 'Records',
            minHeaders: 3,
        });
    });

    // ── Admin Audit Log ──
    // R13-PR10 — audit log was extracted to its own page
    // (`/admin/audit-log`) reachable via the "Audit log" pill on
    // the admin landing. The data-testid + DataTable contract is
    // preserved; only the URL changed.

    test('Admin audit log renders DataTable', async ({ page }) => {
        tenantSlug = await loginAndGetTenant(page);
        await assertTableRendered(page, '/admin/audit-log', {
            testId: 'audit-log-table',
            minHeaders: 3,
        });
    });
});

test.describe('DataTable Platform — Row click navigation', () => {
    let tenantSlug: string;

    // GRC teardown phase 2 — the two cases here drove `/practices` and
    // `/policies`. The assertion is about the PLATFORM (R13-PR2:
    // selection owns the single click, so the row action moves to
    // double-click), not about either entity, so both were re-pointed
    // at surviving seeded list pages rather than dropped: Assets and
    // farm Tasks. Both wire `onRowClick` and leave `selectionEnabled`
    // at its `true` default, which is exactly the configuration that
    // puts navigation on the double-click.

    test('Assets row double-click navigates to detail', async ({ page }) => {
        // Before the first navigation: the probe must wrap Next's router as
        // Next creates it, or `useRouter()`'s copies never reach it (#1076).
        await installRouterProbe(page);
        tenantSlug = await loginAndGetTenant(page);
        await page.goto(`/t/${tenantSlug}/assets`);
        await page.waitForSelector('h1', { timeout: 15000 });

        // Seed provisions 3 tenant assets.
        const rows = page.getByRole('main').locator('[data-testid="assets-table"] tbody tr');
        await expect(rows.first()).toBeVisible({ timeout: 15_000 });

        // Target the LAST cell — DataTable's trailing chevron column,
        // which it appends whenever `onRowClick` is wired. Its contents
        // are `aria-hidden` decoration with `pointer-events-none`, so
        // the double-click always lands on the `<td>` itself and never
        // on an interactive child (the select checkbox in the leading
        // cell, or the title `<Link>` in the name cell — DataTable
        // ignores double-clicks on both). Using `.last()` rather than a
        // fixed index also survives the Code column being hidden by
        // default, which would shift every positional index by one.
        // #1010 removed the `networkidle` that used to sit above this, and
        // nothing replaced the hydration it was incidentally buying: a
        // double-click on a server-rendered row is two no-ops, and the failure
        // surfaces 10s later as a URL that never changed. Name the row.
        await waitForHydration(page, '[data-testid="assets-table"] tbody tr');
        // Counted BEFORE the gesture so the failure can say whether the row
        // set SHRANK under it (#1076). The capture showed 1 row at failure
        // against a seed of four; without a before-count that is ambiguous
        // between "it shrank" and "it was always 1".
        const rowsBefore = await rows.count();
        // Installed BEFORE the gesture: the failure message can then say
        // whether both clicks reached the same row, which is the fork every
        // remaining #1076 hypothesis sits on and the one thing reading the DOM
        // afterwards cannot settle.
        await instrumentRowGestures(page);
        // WHO changes the URL back (#1076). Four captures agree the push
        // COMMITS and the URL then returns to the list with no reload; every
        // probe so far samples state after the fact, so `back()`, a
        // `replaceState` and a framework revert are all still live. This
        // records the CALL, which separates them.
        await instrumentUrlChanges(page);
        const navBefore = await readNavCounters(page);
        await rows.first().locator('td').last().dblclick();
        // ONE helper, two budgets sized for what each half does (#1076). The
        // paint had 10s here — less than the URL wait that precedes it and
        // returns early — so the slow half was the one with the smaller
        // allowance. This spec flaked on the same CI run that exhausted
        // entity-detail's retries.
        await expectRouteTransition(page, {
            viaRouterPush: true,
            content: page.getByRole('main').locator('#asset-title-heading'),
            url: /\/assets\/[a-zA-Z0-9-]+$/,
            rowsBefore,
            navBefore,
        });
    });

    test('Tasks row double-click navigates to detail', async ({ page }) => {
        // Before the first navigation: the probe must wrap Next's router as
        // Next creates it, or `useRouter()`'s copies never reach it (#1076).
        await installRouterProbe(page);
        tenantSlug = await loginAndGetTenant(page);
        await page.goto(`/t/${tenantSlug}/farm-tasks`);
        await page.waitForSelector('h1', { timeout: 15000 });

        // Seed provisions 4 tenant tasks.
        const rows = page.getByRole('main').locator('[data-testid="farm-tasks-table"] tbody tr');
        await expect(rows.first()).toBeVisible({ timeout: 15_000 });

        // Same as the Assets case above.
        await waitForHydration(page, '[data-testid="farm-tasks-table"] tbody tr');
        // Counted BEFORE the gesture so the failure can say whether the row
        // set SHRANK under it (#1076). The capture showed 1 row at failure
        // against a seed of four; without a before-count that is ambiguous
        // between "it shrank" and "it was always 1".
        const rowsBefore = await rows.count();
        // Installed BEFORE the gesture: the failure message can then say
        // whether both clicks reached the same row, which is the fork every
        // remaining #1076 hypothesis sits on and the one thing reading the DOM
        // afterwards cannot settle.
        await instrumentRowGestures(page);
        // WHO changes the URL back (#1076). Four captures agree the push
        // COMMITS and the URL then returns to the list with no reload; every
        // probe so far samples state after the fact, so `back()`, a
        // `replaceState` and a framework revert are all still live. This
        // records the CALL, which separates them.
        await instrumentUrlChanges(page);
        const navBefore = await readNavCounters(page);
        await rows.first().locator('td').last().dblclick();
        // Same shape, same fix as the Assets case above.
        await expectRouteTransition(page, {
            viaRouterPush: true,
            content: page.getByRole('main').locator('#task-title'),
            url: /\/farm-tasks\/[a-zA-Z0-9-]+$/,
            rowsBefore,
            navBefore,
        });
    });
});

// R14 (#443) removed the standalone FilterToolbar text-search input from
// every list page. The "Filter interaction" describe block here drove
// `#practice-search` / `#task-search` directly and was deleted — the
// surviving filter UI is the FilterSelect popover, covered by
// `filters.spec.ts` (URL-param contract) and `search-affordances.spec.ts`
// (the live content search that now lives inside that popover).
//
// GRC teardown phase 2 — the earlier pointer here was to
// `practices-filter-epic53.spec.ts`, which went with `/practices`.
