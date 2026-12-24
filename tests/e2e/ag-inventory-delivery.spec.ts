/**
 * «Нова доставка» in a real browser, on the phone it is used from.
 *
 * The rendered suite locks the form's rules one by one; what it cannot see is
 * the whole path: a product the farm did not have, its lot, the stock and the
 * purchase, all from one press, read back from the page and from «Разходи».
 */
import { test, expect } from './fixtures';

test('inventory: one form records a new product, its stock, its price and the purchase', async ({
    authedPage: page,
    isolatedTenant,
}) => {
    const slug = isolatedTenant.tenantSlug;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/t/${slug}/inventory`);

    await page.getByRole('button', { name: 'New delivery' }).first().click();
    const dialog = page.getByRole('dialog');
    // A farm with no products starts on a new one.
    await dialog.getByLabel(/^Name/).fill('Sample nitrate');
    await dialog.getByRole('combobox', { name: 'Category' }).click();
    await page.getByRole('option', { name: 'Fertilizer' }).click();
    await dialog.getByLabel(/^Quantity/).fill('100');
    await dialog.getByRole('combobox', { name: 'Unit' }).click();
    await page.getByRole('option', { name: 'kg', exact: true }).click();
    await dialog.getByLabel(/^Price/).fill('0,8');
    await expect(dialog.getByText('Total: €80.00')).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: /Costs/ })).toBeChecked();
    await dialog.getByRole('button', { name: 'Save delivery' }).click();

    const saved = page.getByTestId('delivery-saved');
    await expect(saved).toContainText('0 → 100 kg');
    await expect(saved).toContainText('The purchase is in “Costs”.');
    await expect(page.getByText('€0.80/kg')).toBeVisible();

    const costs = await (await page.request.get(`/api/t/${slug}/grain/costs`)).json();
    expect(costs.rows).toHaveLength(1);
    expect(Number(costs.rows[0].amount)).toBe(80);

    // The same product again: the stock adds up, and nothing is created twice.
    await page.getByRole('button', { name: 'New delivery' }).first().click();
    await dialog.getByRole('combobox', { name: 'Product' }).click();
    await page.getByRole('option', { name: 'Sample nitrate', exact: true }).click();
    await dialog.getByLabel(/^Quantity/).fill('120');
    await dialog.getByRole('button', { name: 'Save delivery' }).click();
    await expect(saved).toContainText('100 → 220 kg');
    await expect(page.getByText('no price')).toBeVisible();
    const items = await (await page.request.get(`/api/t/${slug}/items`)).json();
    expect(items).toHaveLength(1);
});
