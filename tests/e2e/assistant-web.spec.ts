/**
 * The assistant on the web (#3903), in a real browser. Everything else about
 * the panel is in `tests/rendered/assistant-panel.test.tsx`; here is what only
 * a browser can show: the conversation outlives the page, the keyboard is
 * enough, the page beside the panel still fits, and the colours can be read.
 *
 * The answer comes from the test, so no model is asked.
 */
import type { Page } from '@playwright/test';

import { sseFormat, type AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';

import { runA11yScan } from './a11y-scan';
import { agPrisma } from './ag-fixtures';
import { createIsolatedTenant, safeGoto } from './e2e-utils';
import { enableFlags } from './feature-flag-fixtures';
import { expect, test } from './fixtures';

const ANSWER: readonly AssistantStreamEvent[] = [
    { type: 'answer_delta', seq: 0, text: 'You have 900 kg ' },
    {
        type: 'answer',
        text: 'You have 900 kg of urea in the store.',
        links: [],
        promotions: [
            {
                id: 'p1',
                company: 'Test Supplier',
                product: 'Test Product',
                details: 'A detail long enough to need more than one line in a narrow panel.',
                validTo: '2027-01-31',
                safetyWording: 'Use plant protection products safely.',
            },
        ],
    },
    { type: 'done', truncatedAny: true, partialAny: false },
];

/** Answers every question, each after `until`. Returns what was asked. */
async function answerFromHere(page: Page, until: Promise<void> = Promise.resolve()): Promise<string[]> {
    const asked: string[] = [];
    await page.route('**/api/t/*/assistant/stream', async (route) => {
        asked.push((route.request().postDataJSON() as { question: string }).question);
        await until;
        await route.fulfill({
            status: 200,
            contentType: 'text/event-stream',
            body: `: connected\n\n${ANSWER.map(sseFormat).join('')}`,
        });
    });
    return asked;
}

const launcher = (page: Page) => page.locator('#assistant-launcher');
const box = (page: Page) => page.locator('#assistant-question');

/** The first question asks for consent, and goes on its own once given. */
async function agree(page: Page) {
    await page.locator('#ai-consent-switch-ai').press('Space');
    await page.locator('#ai-consent-save').press('Enter');
    await expect(page.locator('#ai-consent-body')).toHaveCount(0);
}

test('is not there while its switch is off', async ({ authedPage: page }) => {
    // The bar is drawn, so the button had its chance.
    await expect(page.locator('[data-testid="top-chrome-user-menu"]').first()).toBeVisible();
    await expect(launcher(page)).toHaveCount(0);
});

test.describe('with the switch on', () => {
    let restore: (() => Promise<void>) | undefined;
    test.beforeAll(async () => {
        restore = await enableFlags('assistant.enabled', 'assistant.web');
    });
    test.afterAll(async () => {
        await restore?.();
    });

    test('an answer goes on from page to page, with the keyboard alone', async ({ authedPage: page, isolatedTenant }) => {
        const farm = `/t/${isolatedTenant.tenantSlug}`;
        await page.setViewportSize({ width: 1280, height: 800 });
        let finish = () => {};
        const asked = await answerFromHere(page, new Promise((resolve) => (finish = resolve)));

        await launcher(page).press('Enter');
        await expect(box(page)).toBeFocused();
        await page.keyboard.type('How much urea do I have?');
        await page.keyboard.press('Control+Enter');
        // Nothing leaves before the person agrees.
        await expect(page.locator('#ai-consent-body')).toBeVisible();
        expect(asked).toEqual([]);
        await agree(page);
        await expect(page.locator('#assistant-stop')).toBeVisible();
        expect(asked).toEqual(['How much urea do I have?']);

        // Two pages of the farm, and one outside it, while it is answering.
        const nav = page.getByRole('complementary').first();
        await nav.getByRole('button', { name: 'Govern' }).press('Enter');
        for (const path of ['/inventory', '/farm-tasks']) {
            await nav.locator(`a[href="${farm}${path}"]`).first().press('Enter');
            await page.waitForURL(`**${farm}${path}`);
            await expect(page.locator('#assistant-stop')).toBeVisible();
            await expect
                .poll(() => page.getByRole('main').evaluate((el) => el.scrollWidth - el.clientWidth))
                .toBeLessThanOrEqual(1);
        }
        await page.locator('[data-testid="top-chrome-user-menu"]').first().click();
        await page.locator('[data-testid="user-menu-account-profile"]').click();
        await page.waitForURL('**/account/profile');
        await expect(launcher(page)).toHaveCount(0);
        finish();
        await page.goBack();
        await expect(page.getByText('You have 900 kg of urea in the store.')).toBeVisible();
        await expect(page.getByText('Use plant protection products safely.')).toBeVisible();

        await page.locator('#assistant-close').press('Enter');
        await expect(box(page)).toHaveCount(0);
        await expect(launcher(page)).toBeFocused();

        // And from the command palette, which gives the focus over.
        await page.keyboard.press('Control+k');
        await page.locator('[data-testid="command-palette-action-action:open-assistant"]').click();
        await expect(box(page)).toBeFocused();
    });

    test('can be read, beside the page, in dark and in light', async ({ authedPage: page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await answerFromHere(page);
        await launcher(page).click();
        await box(page).fill('How much urea do I have?');
        await page.locator('#assistant-send').click();
        await agree(page);
        await expect(page.getByText('You have 900 kg of urea in the store.')).toBeVisible();
        // Dark first: it is what the page starts in, and the scan waits for that.
        for (const colorScheme of ['dark', 'light'] as const) {
            await page.emulateMedia({ colorScheme });
            await runA11yScan(page, `assistant, ${colorScheme}`);
        }
    });

    test('the bars at the bottom right do not cover the question', async ({ authedPage: page, isolatedTenant }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        for (const path of ['farm-tasks', 'journal']) {
            await safeGoto(page, `/t/${isolatedTenant.tenantSlug}/${path}`);
            await launcher(page).click();
            await box(page).fill('How much urea do I have?');
            await page.context().setOffline(true);
            const bar = page.locator('.fixed', { hasText: /offline/i }).first();
            await expect(bar).toBeVisible();
            // `trial` fails when something else would take the click.
            await page.locator('#assistant-send').click({ trial: true });
            const [barBox, panelBox] = await Promise.all([
                bar.boundingBox(),
                page.getByRole('complementary', { name: 'Assistant' }).boundingBox(),
            ]);
            expect(barBox!.x + barBox!.width).toBeLessThanOrEqual(panelBox!.x);
            await page.context().setOffline(false);
        }
    });

    test('is a sheet over the page on a phone @mobile', async ({ authedPage: page }) => {
        await answerFromHere(page);
        await launcher(page).tap();
        await box(page).fill('How much urea do I have?');
        await page.locator('#assistant-send').tap();
        await agree(page);
        await expect(page.getByText('You have 900 kg of urea in the store.')).toBeVisible();
        // The box and its button stay on the screen under a long answer.
        await expect(box(page)).toBeInViewport();
        await expect(page.getByRole('button', { name: 'Ask', exact: true })).toBeInViewport();
        await runA11yScan(page, 'assistant on a phone');
        await page.locator('#assistant-close').tap();
        await expect(box(page)).toHaveCount(0);
    });

    test('is not there for a machine operator', async ({ authedPage: page, isolatedTenant }) => {
        await expect(launcher(page)).toBeVisible();
        // A farm must keep an owner, so somebody else becomes it first.
        const other = await createIsolatedTenant({ namePrefix: 'assistant-other' });
        const prisma = agPrisma();
        try {
            const farm = await prisma.tenant.findUniqueOrThrow({ where: { slug: isolatedTenant.tenantSlug } });
            const [mine, theirs] = await Promise.all(
                [isolatedTenant.tenantSlug, other.tenantSlug].map((slug) =>
                    prisma.tenantMembership.findFirstOrThrow({ where: { tenant: { slug }, role: 'OWNER' } }),
                ),
            );
            await prisma.tenantMembership.create({
                data: { tenantId: farm.id, userId: theirs.userId, role: 'OWNER', status: 'ACTIVE' },
            });
            await prisma.tenantMembership.update({ where: { id: mine.id }, data: { role: 'MECHANISATOR' } });
        } finally {
            await prisma.$disconnect();
        }
        // The role is in the session, so the session is made again.
        const { csrfToken } = (await (await page.request.get('/api/auth/csrf')).json()) as { csrfToken: string };
        await page.request.post('/api/auth/session', { data: { csrfToken, data: {} } });

        await safeGoto(page, `/t/${isolatedTenant.tenantSlug}/farm-tasks`);
        await expect(page.locator('[data-testid="top-chrome-user-menu"]').first()).toBeVisible();
        await expect(launcher(page)).toHaveCount(0);
    });
});
