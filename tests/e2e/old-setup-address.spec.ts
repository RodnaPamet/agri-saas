/**
 * A bookmark of the old setup page (#3924) opens the farm's start page, for an
 * administrator and for a member who may only read.
 */
import { test, expect } from '@playwright/test';
import { loginAndGetTenant } from './e2e-utils';

const PEOPLE = [
    { who: 'an administrator', user: undefined },
    { who: 'a reader', user: { email: 'viewer@acme.com', password: 'password123' } },
];

for (const { who, user } of PEOPLE) {
    test(`${who} lands on the dashboard`, async ({ page }) => {
        const slug = await loginAndGetTenant(page, user);
        await page.goto(`/t/${slug}/onboarding`);
        await expect(page).toHaveURL(new RegExp(`/t/${slug}/dashboard$`));
        await expect(page.getByRole('main').first()).toBeVisible();
    });
}
