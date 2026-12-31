/**
 * The assistant beside the page (#3903), in a real browser: what the rendered
 * tests cannot show is that a page really opens, a form in a window really
 * survives it, and the field stays on a phone's screen. The answer comes from
 * the test, so no model is asked.
 */
import type { Page } from '@playwright/test';

import { sseFormat, type AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';

import { runA11yScan } from './a11y-scan';
import { agPrisma } from './ag-fixtures';
import { safeGoto } from './e2e-utils';
import { enableFlags } from './feature-flag-fixtures';
import { expect, test } from './fixtures';

type Answer = Extract<AssistantStreamEvent, { type: 'answer' }>;
const COSTS: Answer = {
    type: 'answer',
    text: 'Here they are.',
    open: { key: 'grain.costs', label: 'Expenses', params: {}, web: '/grain/costs', mode: 'now' },
};
const TASKS: Answer = {
    type: 'answer',
    text: 'Here they are.',
    open: { key: 'tasks.open', label: 'Overdue tasks', params: {}, web: '/farm-tasks?due=overdue', mode: 'now' },
};
const EXPENSE: Answer = {
    type: 'answer',
    text: 'I filled it in.',
    proposals: [{ id: 'p1', kind: 'cost', draft: { category: 'FUEL', amount: 120.5, supplier: 'Test Supplier' } }],
};

/** One of everything an answer can bring. The company and the product are invented. */
const EVERYTHING: Answer = {
    type: 'answer',
    text: 'Three tasks are **late**.\n\n- Test task one\n- Test task two',
    open: { key: 'tasks.open', label: 'Overdue tasks', params: {}, web: '/farm-tasks?due=overdue', mode: 'tap' },
    choices: [{ key: 'grain.costs', label: 'Expenses', params: {}, web: '/grain/costs', mode: 'tap' }],
    links: [{ route: '/journal', label: 'Test entry' }],
    proposals: EXPENSE.proposals,
    promotions: [
        { id: 'a1', company: 'Test Company', product: 'Test Product', details: 'Ten percent off.', validTo: '2030-01-31', safetyWording: 'Use plant protection products safely.' },
    ],
};

/** Every question is answered with `answer`, once `until` comes. */
async function answerWith(page: Page, answer: Answer, until: Promise<void> = Promise.resolve()) {
    await page.unroute('**/assistant/stream');
    await page.route('**/assistant/stream', async (route) => {
        await until;
        const events: AssistantStreamEvent[] = [answer, { type: 'done', truncatedAny: false, partialAny: false }];
        await route.fulfill({ status: 200, contentType: 'text/event-stream', body: events.map(sseFormat).join('') });
    });
}

const question = (page: Page) => page.getByLabel('Question', { exact: true });
async function ask(page: Page, words: string) {
    await question(page).fill(words);
    await question(page).press('Enter');
}
/** The first question asks for consent, and goes on its own once given. */
async function agree(page: Page) {
    await page.locator('#ai-consent-switch-ai').click();
    await page.locator('#ai-consent-save').click();
    await expect(page.locator('#ai-consent-body')).toHaveCount(0);
}

/** As a person who chose it; the scan itself reads the browser's scheme. */
async function inTheme(page: Page, theme: 'light' | 'dark') {
    await page.context().addCookies([{ name: 'agrent_theme_v2', value: theme, url: page.url() }]);
    await page.emulateMedia({ colorScheme: theme });
    await page.reload();
}

test.describe('the assistant beside the page', () => {
    let restore: (() => Promise<void>) | undefined;
    test.beforeAll(async () => {
        restore = await enableFlags('assistant.enabled', 'assistant.web', 'assistant.memory');
    });
    test.afterAll(async () => {
        await restore?.();
    });

    test('opens a page, leaves an unsaved form alone, and fills one in', async ({ authedPage: page, isolatedTenant }) => {
        const farm = `/t/${isolatedTenant.tenantSlug}`;
        await page.setViewportSize({ width: 1280, height: 800 });

        await answerWith(page, COSTS);
        await page.locator('#assistant-toggle').click();
        await ask(page, 'Show me the expenses');
        await agree(page);
        await page.waitForURL(`**${farm}/grain/costs`);
        await expect(page.getByText('Here they are.')).toBeVisible();

        // A window with a form in it is opened while the next answer is coming.
        let letGo = () => {};
        await answerWith(page, TASKS, new Promise((resolve) => (letGo = resolve)));
        await ask(page, 'Which tasks are overdue?');
        await page.locator('#new-cost-btn').click();
        await page.locator('#cost-amount-input').fill('99');
        letGo();
        await expect(page.getByText(/did not open by itself/)).toBeAttached();
        await expect(page.locator('#cost-amount-input')).toHaveValue('99');
        await expect(page).toHaveURL(new RegExp(`${farm}/grain/costs$`));

        await safeGoto(page, `${farm}/journal`);
        await answerWith(page, EXPENSE);
        await page.locator('#assistant-toggle').click();
        await ask(page, 'Write down 120.50 for fuel');
        await page.getByRole('button', { name: 'Open the form' }).click();
        await page.waitForURL(`**${farm}/grain/costs`);
        await expect(page.locator('#cost-amount-input')).toHaveValue('120.5');
        await expect(page.getByText(/already opened this form/)).toBeAttached();
    });

    test('gets out of the way on a phone, and is there again @mobile', async ({ authedPage: page, isolatedTenant }) => {
        await answerWith(page, TASKS);
        await page.locator('#assistant-toggle').tap();
        await expect(question(page)).toBeInViewport();
        await ask(page, 'Which tasks are overdue?');
        await agree(page);
        await page.waitForURL(`**/t/${isolatedTenant.tenantSlug}/farm-tasks?due=overdue`);
        await expect(question(page)).toHaveCount(0);

        await page.locator('#assistant-toggle').tap();
        await expect(page.getByText('Here they are.')).toBeVisible();
        await expect(question(page)).toBeInViewport();
        await page.goBack();
        await expect(question(page)).toHaveCount(0);
    });

    // The list is in a sheet on a phone, and an open sheet takes the taps from
    // everything outside it: the rendered tests cannot see that.
    test('takes a deletion back over the open sheet on a phone @mobile', async ({ authedPage: page, isolatedTenant }) => {
        const prisma = agPrisma();
        try {
            const { tenantId, userId } = await prisma.tenantMembership.findFirstOrThrow({
                where: { tenant: { slug: isolatedTenant.tenantSlug } },
            });
            const turns = [
                { tenantId, role: 'user', content: 'How much was the fuel?' },
                { tenantId, role: 'assistant', content: 'Here it is.' },
            ];
            await prisma.assistantConversation.create({ data: { tenantId, userId, turns: { create: turns } } });
        } finally {
            await prisma.$disconnect();
        }
        const talk = page.getByRole('button', { name: /How much was the fuel/ });

        await page.locator('#assistant-toggle').tap();
        await page.getByRole('button', { name: 'Past conversations' }).tap();
        await expect(talk).toBeVisible();
        await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).tap();
        await expect(talk).toHaveCount(0);
        // It slides in from below the screen: a tap sent on the way lands where it was.
        const toast = page.locator('[data-sonner-toast][data-mounted="true"]');
        await toast.evaluate((el) => Promise.all(el.getAnimations().map((moving) => moving.finished)));
        await toast.getByRole('button', { name: 'Undo' }).tap();
        await expect(talk).toBeVisible();
    });

    test('is used with the keyboard alone', async ({ authedPage: page, isolatedTenant }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await answerWith(page, EVERYTHING);
        const toggle = page.locator('#assistant-toggle');
        await toggle.focus();
        await page.keyboard.press('Enter');
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(question(page)).toBeFocused();
        await ask(page, 'Which tasks are overdue?');
        await agree(page);

        const panel = page.getByRole('complementary', { name: 'Agrent' });
        await expect(panel.getByRole('status').filter({ hasText: /answer/i })).toBeAttached();
        // Back from the field through what the answer brought, each with its name.
        await question(page).focus();
        const passed: string[] = [];
        for (let i = 0; i < 12 && !passed.includes('Open the form'); i += 1) {
            await page.keyboard.press('Shift+Tab');
            passed.push(await page.evaluate(() => {
                const at = document.activeElement;
                return at?.getAttribute('aria-label') ?? at?.textContent?.trim() ?? '';
            }));
        }
        expect(passed).toEqual(expect.arrayContaining(['Test entry', 'Expenses', 'Overdue tasks', 'Open the form']));

        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
        await page.waitForURL(`**/t/${isolatedTenant.tenantSlug}/farm-tasks?due=overdue`);

        await question(page).focus();
        await page.keyboard.press('Escape');
        await expect(question(page)).toHaveCount(0);
        await expect(toggle).toBeFocused();
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    });

    for (const scheme of ['light', 'dark'] as const) {
        test(`has no serious accessibility fault, ${scheme}`, async ({ authedPage: page }) => {
            await page.setViewportSize({ width: 1280, height: 800 });
            await inTheme(page, scheme);
            await answerWith(page, EVERYTHING);
            await page.locator('#assistant-toggle').click();
            await ask(page, 'Which tasks are overdue?');
            await expect(page.locator('#ai-consent-body')).toBeVisible();
            await runA11yScan(page, `assistant consent, ${scheme}`);
            await agree(page);
            await expect(page.getByTestId('assistant-promotion')).toBeVisible();
            await runA11yScan(page, `assistant answer, ${scheme}`);
        });

        test(`has no serious accessibility fault on a phone, ${scheme} @mobile`, async ({ authedPage: page }) => {
            await inTheme(page, scheme);
            await answerWith(page, EVERYTHING);
            await page.locator('#assistant-toggle').tap();
            await ask(page, 'Which tasks are overdue?');
            await agree(page);
            await expect(page.getByTestId('assistant-promotion')).toBeVisible();
            await runA11yScan(page, `assistant sheet, ${scheme}`);
        });
    }
});
