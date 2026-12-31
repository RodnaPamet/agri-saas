/**
 * The trace page on a small phone, in both languages (@mobile).
 *
 * READ-ONLY: the trace is answered here, so no lot is needed. What is under test
 * is layout: at 360 px the Bulgarian season label is wider than the space beside
 * its row's label, and it used to run out of its card.
 */
import { test, expect } from '@playwright/test';
import { loginAndGetTenant, safeGoto } from '../e2e-utils';

const node = (id: string, lotCode: string, category: string, fields: string[], over = {}) => ({
    id,
    lotCode,
    item: { id: `i-${id}`, name: lotCode, category },
    unitSymbol: 'kg',
    quantityOnHand: 1200,
    fields: fields.map((name) => ({ id: name, name })),
    ...over,
});
const step = (linkId: string, parentLotId: string, childLotId: string, seasonState: string) => ({
    linkId, type: 'DERIVATION', parentLotId, childLotId, seasonBounded: false, seasonState,
});
const TRACE = {
    root: node('r', 'HARV-2026-08-14-ab12cd', 'HARVESTED_PRODUCE', [], { harvestFieldRecorded: false }),
    ancestors: [
        node('a', 'SEED-2026-0001', 'SEED', ['20688.13', '15655-19', 'Долна нива до канала'], {
            depth: 1,
            witness: { lotIds: ['r', 'a'], steps: [step('l1', 'a', 'r', 'NOT_BOUNDED')] },
        }),
        node('b', 'GLY-2026-0001', 'PESTICIDE', ['20688.13'], {
            depth: 1,
            witness: { lotIds: ['r', 'b'], steps: [step('l2', 'b', 'r', 'NO_EARLIER_HARVEST')] },
        }),
    ],
    descendants: [],
    edges: [],
    completeness: { upstream: { status: 'COMPLETE', reasons: [] }, downstream: { status: 'COMPLETE', reasons: [] } },
    fieldsTruncated: false,
};

for (const [locale, label] of [['bg', 'Без сезонно ограничение'], ['en', 'Not season-bounded']] as const) {
    test(`trace evidence fits a 360 px phone (${locale}) @mobile`, async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 740 });
        const slug = await loginAndGetTenant(page);
        await page.context().addCookies([
            { name: 'NEXT_LOCALE', value: locale, url: process.env.URL || 'http://localhost:3006' },
        ]);
        await page.route('**/inventory/lots/any-lot/trace', (route) => route.fulfill({ json: TRACE }));
        await safeGoto(page, `/t/${slug}/inventory/lots/any-lot/trace`);

        const main = page.getByRole('main');
        const badge = main.getByText(label, { exact: true });
        await expect(badge).toBeVisible();
        const overrun = await badge.evaluate((el) => {
            const card = el.closest('dl')!.parentElement!;
            return el.getBoundingClientRect().right - card.getBoundingClientRect().right;
        });
        expect(overrun, 'the label runs past its card').toBeLessThanOrEqual(0);
        await expect(main.locator('#trace-harvest-without-field')).toContainText('HARV-2026-08-14-ab12cd');
        await expect(main.locator('#trace-export-pdf')).toBeInViewport();
        await expect(main.locator('#trace-export-csv')).toBeInViewport();
        const drift = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(drift, 'the page slides sideways').toBeLessThanOrEqual(1);
    });
}
