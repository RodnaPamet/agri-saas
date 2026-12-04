/**
 * Epic 56 E2E — canonical tooltip + copy interactions.
 *
 * Exercises the highest-value user journeys that depend on the Epic 56
 * primitive layer working end-to-end in a real browser:
 *
 *   1. A canonical <Tooltip> opens on focus and announces its content
 *      via the standard Radix `aria-describedby` linkage.
 *   2. CopyText on a prominent entity identifier (task key) writes the
 *      value to the clipboard and shows a toast.
 *   3. CopyButton on a rendered value (the SCIM endpoint URL) writes it
 *      to the clipboard and shows a toast.
 *
 * GRC teardown phase 2 — check 3 used to drive the audit-pack share
 * link. `/audits` was deleted along with the whole inherited GRC
 * surface, and so were `#share-link-card` / `#share-pack-btn` /
 * `#share-link-url`. It is re-pointed at `/admin/scim`, which is the
 * only surviving <CopyButton> call site in the product. The assertion
 * shape is unchanged and is what this check is for: click the button,
 * a toast appears, and the clipboard holds exactly the value rendered
 * beside it. `/admin/scim` also keeps the check read-only — the
 * endpoint URL is returned by `GET /admin/scim` on page load, so no
 * token has to be minted against the shared seeded tenant.
 *
 * These are the smoke checks — we don't re-verify every tooltip copy
 * target. The source-contract guards
 * (`tests/guards/no-ad-hoc-tooltip-title.test.ts`,
 *  `tests/guards/no-inline-clipboard.test.ts`) keep the surface durable
 * between runs; these E2Es prove the primitives actually wire up in a
 * real browser with the real `TooltipProvider` + Sonner `<Toaster />`.
 */

import { test, expect, type Page } from '@playwright/test';
import {
    expectRouteTransition,
    loginAndGetTenant,
    safeGoto,
    waitForHydration,
    readNavCounters,
    instrumentRowGestures,
    instrumentUrlChanges,
    installRouterProbe,
} from './e2e-utils';
import { enableFlags } from './feature-flag-fixtures';

const ADMIN_USER = { email: 'admin@acme.com', password: 'password123' };

async function readClipboard(page: Page): Promise<string> {
    // Playwright grants clipboard permissions automatically when the
    // test requests them via browser contexts; on chromium the
    // navigator.clipboard API is fully available for same-origin
    // scripts after the page grants via user gesture. Our primitives
    // already gate copies behind a click handler, so by the time we
    // read here, the write has resolved.
    return page.evaluate(async () => {
        try {
            return await navigator.clipboard.readText();
        } catch {
            return '';
        }
    });
}

test.describe('Epic 56 — tooltip + copy primitives', () => {
    test.beforeEach(async ({ context }) => {
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    });

    // Re-enabled with the TOOLTIPS_ENABLED kill-switch. Desktop Playwright
    // runs a fine pointer, so hover-reveal is still the path under test here;
    // touch devices now open the same tooltip by tap instead (see the
    // coarse-pointer branch in src/components/ui/tooltip.tsx).
    test('selection-toolbar Clear tooltip exposes its hint on hover', async ({ page }) => {
        const tenantSlug = await loginAndGetTenant(page, ADMIN_USER);
        // GRC teardown phase 2 — was `/practices`; re-pointed to
        // `/assets`. The subject is the shared DataTable's
        // SelectionToolbar, not the entity, and `/assets` is a
        // surviving list page with seeded rows on acme-corp and row
        // selection left at its default-on setting.
        await safeGoto(page, `/t/${tenantSlug}/assets`, {
            waitUntil: 'domcontentloaded',
        });

        // Select the first row to make the SelectionToolbar visible.
        // The shared DataTable wraps its Radix Checkbox in a
        // `<div role="presentation" title="Select">` (a plain <button>
        // wrapper triggers the "<button> inside <button>" hydration
        // mismatch because Radix Checkbox already renders as <button>;
        // GAP-CI-77 changed the wrapper from role="button" to
        // role="presentation" so axe sees only the inner labelled
        // Radix button as the canonical control). The inner checkbox
        // has `pointer-events-none` so the click reaches the wrapping
        // div's handler.
        const firstRowSelect = page
            .locator('tbody tr')
            .first()
            .locator('[title="Select"]')
            .first();
        await firstRowSelect.waitFor({ state: 'visible', timeout: 30_000 });
        // Visible is not clickable: this row is server-rendered before React
        // attaches, so a click can land on markup and do nothing. The
        // `networkidle` removed above was buying that time incidentally, which
        // is why it looked redundant next to the `waitFor` and was not. Name
        // the element being CLICKED — hydration is top-down, so fibers on this
        // node mean the handler-owning ancestor is live, and waiting on `main`
        // would return long before the table body attached.
        await waitForHydration(page, 'tbody tr [title="Select"]');
        await firstRowSelect.click();

        const toolbar = page.locator('[data-testid="selection-toolbar"]');
        await expect(toolbar).toBeVisible({ timeout: 5000 });

        // Hover the Clear button — the Tooltip wrapper installed by
        // Epic 56 should render "Clear selection" content and keep the
        // `Esc` shortcut inside a <kbd> element.
        const clearBtn = toolbar.getByRole('button', { name: 'Clear selection' });
        await clearBtn.hover();

        const tip = page.getByRole('tooltip', { name: /Clear selection/i });
        await expect(tip).toBeVisible({ timeout: 5000 });
        // The shortcut chip renders inside a <kbd>.
        await expect(tip.locator('kbd')).toContainText('Esc');
    });

    // GRC teardown phase 2 — this was the audit-pack share link
    // (`/audits/cycles` → cycle → pack → `#share-link-card`). The whole
    // `/audits` surface was deleted, so the flow has no route to walk.
    // Re-pointed at `/admin/scim`, the only surviving <CopyButton> call
    // site: `<CopyButton value={state.scimEndpoint}
    // label="Copy SCIM endpoint" successMessage="SCIM endpoint copied">`
    // sits next to the `#scim-endpoint-url` <code> that renders the same
    // value, which is exactly the "copy what you can see" shape the
    // share-link banner had. Read-only — the endpoint arrives with the
    // page's `GET /admin/scim`, no token generation on the shared tenant.
    test.describe('with SCIM turned back on', () => {
        // SCIM is dormant in production (owner ruling 2026-11-18), and its
        // token screen is the one surviving <CopyButton> call site, so this
        // case turns `auth.scim` on for its own duration.
        let restoreFlags: () => Promise<void> = async () => {};
        test.beforeAll(async () => {
            restoreFlags = await enableFlags('auth.scim');
        });
        test.afterAll(async () => {
            await restoreFlags();
        });

        test('SCIM endpoint — CopyButton writes to clipboard + shows toast', async ({ page }) => {
            const tenantSlug = await loginAndGetTenant(page, ADMIN_USER);

            await safeGoto(page, `/t/${tenantSlug}/admin/scim`, {
                waitUntil: 'domcontentloaded',
            });

            // The <code> starts as a loading placeholder and fills in once
            // `GET /admin/scim` resolves; wait for a real URL rather than a
            // dash/placeholder so the clipboard comparison is meaningful.
            const endpointEl = page.getByRole('main').locator('#scim-endpoint-url');
            await expect(endpointEl).toBeVisible({ timeout: 30_000 });
            await expect(endpointEl).toContainText(/https?:\/\/.+\/api\/scim\/v2/, {
                timeout: 30_000,
            });

            const endpointUrl = (await endpointEl.textContent()) ?? '';
            expect(endpointUrl.trim().length).toBeGreaterThan(0);

            await page
                .getByRole('button', { name: /Copy SCIM endpoint/i })
                .click();

            // Toast appears.
            await expect(
                page.getByText('SCIM endpoint copied', { exact: false }),
            ).toBeVisible({ timeout: 5000 });

            // Clipboard contains the exact URL rendered beside the button.
            const clipboard = await readClipboard(page);
            expect(clipboard).toBe(endpointUrl.trim());
        });
    });

    test('task detail header — task.key is copyable via CopyText', async ({
        page,
    }) => {
        // Before the first navigation: the probe must wrap Next's router as
        // Next creates it, or `useRouter()`'s copies never reach it (#1076).
        await installRouterProbe(page);
        const tenantSlug = await loginAndGetTenant(page, ADMIN_USER);
        await safeGoto(page, `/t/${tenantSlug}/farm-tasks`, {
            waitUntil: 'domcontentloaded',
        });

        // First task ROW link inside the farm-tasks table (the title cell is a
        // TableTitleCell <Link>). Not the page-level header / FAB nav buttons
        // that share the `/farm-tasks/` prefix. Seeded tasks always carry a key.
        const firstTask = page
            .locator('[data-testid="farm-tasks-table"] tbody tr a[href*="/farm-tasks/"]')
            .first();
        await expect(firstTask).toBeVisible({ timeout: 30_000 });
        // Same reason as the selection-toolbar test above: a click on an
        // unhydrated <Link> is a no-op that surfaces later as a navigation
        // that never happened.
        await waitForHydration(page, '[data-testid="farm-tasks-table"] tbody tr a[href*="/farm-tasks/"]');

        // `task.key` renders as the CopyText button — accessible name
        // is "Copy task key {KEY}". Seeded tasks always have a key.
        const keyBtn = page.locator(
            'button[aria-label^="Copy task key "]',
        );

        // Rows BEFORE the gesture, which only the caller can see — the #1076
        // capture showed `rows: 1` at failure against a seed of four, and
        // whether the set shrank DURING the gesture or was already short is
        // the next fact that family needs.
        const rowsBefore = await page
            .locator('[data-testid="farm-tasks-table"] tbody tr')
            .count();

        // Read BEFORE the gesture, so the capture can report a DELTA. The
        // cumulative `SPA navigations` total cannot distinguish this click
        // navigating from the three navigations the test already made.
        const navBefore = await readNavCounters(page);
        // The two instruments this spec was MISSING, added because its own
        // failure capture said so in as many words (#1862, run 42378010288,
        // 2026-11-07):
        //
        //     url changes : NOT INSTRUMENTED (call `await instrumentUrlChanges(page)` …)
        //     row gestures: (not instrumented — call instrumentRowGestures …)
        //
        // That capture read `NAV DELTA: spa 3 -> 3 (+0)` — ZERO client
        // navigations committed — which is the shape #1700 showed and the
        // OPPOSITE of #1076's committed-then-rolled-back. With +0, the open
        // question is whether the click was DISPATCHED at all, and on what:
        // `instrumentRowGestures` records the event and the element, which
        // separates "the Link was a no-op" from "the click landed and the
        // router did nothing".
        //
        // `instrumentUrlChanges` is here too even though +0 implies nothing to
        // record, and the empty list is the point: it distinguishes "no URL
        // change was ever attempted" from "one was attempted and reverted".
        // Those are different faults and the counters alone cannot tell them
        // apart.
        await instrumentRowGestures(page);
        await instrumentUrlChanges(page);
        await firstTask.click();

        // `expectRouteTransition` rather than a bare `page.waitForURL` plus a
        // separate visibility wait (#1896). This test is in
        // `known-flakes.json` against #1862 for the dropped-transition shape,
        // and on 2026-10-15 it exhausted all three attempts on a MAIN run
        // whose commit was one markdown paragraph. The entire output was:
        //
        //     TimeoutError: page.waitForURL: Timeout 30000ms exceeded.
        //
        // Nothing about whether the click registered, whether the RSC request
        // went out, whether a service worker was controlling, or whether the
        // page had moved at all. The helper attaches all of that, and since
        // #1887 prints the requests NEAREST the failure rather than the
        // oldest six.
        //
        // It is the same two waits, not an extra one: the helper does the URL
        // wait and then waits for `content` to be visible, which is exactly
        // what the removed `expect(keyBtn.first()).toBeVisible()` did.
        //
        // This does NOT fix the flake. It makes the next recurrence arrive
        // with its state attached, which is the difference between another
        // tally mark on #1862 and a cause — that family has spent two
        // explanations on tally marks already.
        await expectRouteTransition(page, {
            url: /farm-tasks\/[a-z0-9]+$/i,
            content: keyBtn.first(),
            rowsBefore,
            navBefore,
        });

        const expected = (await keyBtn.textContent())?.trim() ?? '';
        expect(expected).toMatch(/^[A-Z]+-\d+$/);

        await keyBtn.click();
        await expect(
            page.getByText('Task key copied', { exact: false }),
        ).toBeVisible({ timeout: 5000 });

        const clipboard = await readClipboard(page);
        expect(clipboard).toBe(expected);
    });
});
