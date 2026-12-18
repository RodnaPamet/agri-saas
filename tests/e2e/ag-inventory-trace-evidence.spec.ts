/**
 * A3 — the trace evidence page, opened from the lot modal.
 *
 * Seeds a small genealogy in an isolated tenant — a seed lot, an OLD harvest
 * (no season-window marker, so its step is not season-bounded), a NEW harvest
 * (marker present), and a blend made from the new harvest — opens the new
 * harvest's modal from its QR deep link, follows «Open full trace», and checks
 * the labels the page owes a recall: per-direction completeness, the
 * «not season-bounded» label on exactly the one unbounded step, and the line
 * that a witness is one path.
 *
 * The links are written through Prisma: there is no API that records a
 * genealogy link on its own (a harvest records DERIVATION links through the
 * journal, a blend MERGE links through the grain module), and either route
 * would bury the shape under a season and a field. A CUT trace is not seeded:
 * reaching a bound takes 13 levels or 501 links at one level, and the labels
 * for a cut are covered on both viewports by
 * `tests/rendered/inventory-trace-evidence.test.tsx`.
 */
import { test, expect } from './fixtures';
import { agPrisma, resolveUnits, createProduct, createLot } from './ag-fixtures';

test('inventory: the lot modal opens a read-only trace page with its evidence labels', async ({ authedPage, isolatedTenant }) => {
    const slug = isolatedTenant.tenantSlug;
    const tenantId = isolatedTenant.tenantId;
    const api = authedPage.request;
    const prisma = agPrisma();
    try {
        const units = await resolveUnits(prisma);
        const seedItem = await createProduct(prisma, tenantId, 'Barley seed', units.kg, 'AMENDMENT');
        const cropItem = await createProduct(prisma, tenantId, 'Barley', units.kg, 'FERTILIZER');
        const seedLot = await createLot(api, slug, seedItem, 'SEED-A3', 100);
        const oldHarvest = await createLot(api, slug, cropItem, 'HARV-OLD-A3', 500);
        const newHarvest = await createLot(api, slug, cropItem, 'HARV-NEW-A3', 600);
        const blend = await createLot(api, slug, cropItem, 'BLEND-A3', 50);

        // Only the new harvest was recorded under the season window.
        await prisma.inventoryLot.update({
            where: { id: newHarvest },
            data: { attributesJson: { derivationWindow: { version: 1, previousHarvestAt: null } } },
        });
        await prisma.lotLink.createMany({
            data: [
                { tenantId, parentLotId: seedLot, childLotId: oldHarvest, type: 'DERIVATION' },
                { tenantId, parentLotId: oldHarvest, childLotId: newHarvest, type: 'DERIVATION' },
                { tenantId, parentLotId: newHarvest, childLotId: blend, type: 'MERGE' },
            ],
        });

        // The modal, from the QR deep link, then the link to the full page.
        await authedPage.goto(`/t/${slug}/inventory?lotId=${newHarvest}`);
        const open = authedPage.locator('#lot-open-full-trace');
        await expect(open).toBeVisible();
        await open.click();
        await expect(authedPage).toHaveURL(new RegExp(`/t/${slug}/inventory/lots/${newHarvest}/trace$`));

        const main = authedPage.getByRole('main');
        await expect(main.locator('#trace-evidence-title')).toHaveText('Trace of HARV-NEW-A3');
        await expect(main.locator('#trace-status-upstream')).toHaveText(
            'Upstream: complete — every lot this one derives from was read.',
        );
        await expect(main.locator('#trace-status-downstream')).toHaveText(
            'Downstream: complete — every lot produced from this one was read.',
        );
        // Nothing was cut, so no direction says lots were not reached.
        await expect(main.locator('#trace-upstream-not-reached')).toHaveCount(0);
        await expect(main.locator('#trace-downstream-not-reached')).toHaveCount(0);

        // Both directions listed.
        for (const code of ['SEED-A3', 'HARV-OLD-A3', 'BLEND-A3']) {
            await expect(main.getByText(code, { exact: true }).first()).toBeVisible();
        }

        // Exactly one step is not season-bounded: old harvest ← seed, on the seed's path.
        await expect(main.getByText('Not season-bounded', { exact: true })).toHaveCount(1);
        const seedPath = main.getByRole('list', { name: 'Path from this lot to SEED-A3' });
        await expect(seedPath.getByText('Not season-bounded', { exact: true })).toBeVisible();
        await expect(main.locator('#trace-not-season-bounded-explained')).toBeVisible();
        await expect(main.locator('#trace-witness-one-path')).toContainText(
            'shows one path to each lot, not every path',
        );
    } finally {
        await prisma.$disconnect();
    }
});
