/**
 * The assistant's product guide (`agrent-services.ts`) — owner, 2026-11-19.
 *
 * Hand-written by ruling, so these tests are what keep it from going stale:
 * every route must be a page the app serves, the whole guide must fit one tool
 * result, the insurance entry must name every product the engine prices, and
 * a service the farm cannot open must not be offered.
 */
const isModuleAvailable = jest.fn(async (_ctx: unknown, _key: string) => true);
jest.mock('@/app-layer/usecases/modules', () => ({
    isModuleAvailable: (ctx: unknown, key: string) => isModuleAvailable(ctx, key),
}));
const isFeatureEnabled = jest.fn(async (_key: string, _userId: string | null) => true);
jest.mock('@/lib/feature-flags', () => ({
    isFeatureEnabled: (key: string, userId: string | null) => isFeatureEnabled(key, userId),
}));
const hasVisiblePromotions = jest.fn(async () => true);
jest.mock('@/app-layer/usecases/promotions', () => ({
    hasVisiblePromotions: () => hasVisiblePromotions(),
}));

import { PAGE_FORMS } from '@/lib/assistant/page-forms';
import {
    AGRENT_SERVICE_NAMES,
    AGRENT_SERVICES,
    answerAgrentServices,
    INSURANCE_PARTNER,
    listAgrentServices,
} from '@/app-layer/ai/assistant/agrent-services';
import { linkTemplateIsReal, linksFromPages } from '@/app-layer/ai/assistant/links';
import { PROPOSAL_KINDS } from '@/app-layer/ai/assistant/propose';
import { runTool, TOOL_RESULT_MAX_CHARS } from '@/app-layer/ai/assistant/tools';
/** The second AI switch on: these suites test what the tools do once allowed. */
const FULL_TOOL_ACCESS = { farmData: true } as const;
import { INSURANCE_COVER_KEYS } from '@/lib/insurance/cover';
import { readCatalogue } from '../../helpers/catalogue';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('EDITOR');

beforeEach(() => {
    isModuleAvailable.mockReset().mockResolvedValue(true);
    isFeatureEnabled.mockReset().mockResolvedValue(true);
    hasVisiblePromotions.mockReset().mockResolvedValue(true);
});

describe('the guide matches the app', () => {
    it('reports its population', () => {
        const linked = AGRENT_SERVICES.filter((s) => s.route).length;
        console.log(`[agrent-services] ${AGRENT_SERVICES.length} service(s), ${linked} with a page`);
        expect(AGRENT_SERVICES.length).toBeGreaterThanOrEqual(15);
        expect(linked).toBeGreaterThanOrEqual(15);
    });

    it.each(AGRENT_SERVICES.filter((s) => s.route).map((s) => [s.name, s.route!]))(
        '%s points at a page the app serves (%s)',
        (_name, route) => {
            expect(route).toMatch(/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/);
            expect(linkTemplateIsReal(route)).toBe(true);
        },
    );

    it('control: a route the app does not serve is caught', () => {
        expect(linkTemplateIsReal('/insurance-shop')).toBe(false);
    });

    it('names are unique, so a name the model passes back names one service', () => {
        const lower = AGRENT_SERVICE_NAMES.map((n) => n.toLocaleLowerCase('bg'));
        expect(new Set(lower).size).toBe(lower.length);
    });

    it('the whole guide fits one tool result, so asking for all of it is never truncated', async () => {
        // With every sentence about what the assistant prepares, the longest it gets.
        const all = JSON.stringify(
            await answerAgrentServices(ctx, undefined, { perFarm: true, proposals: PROPOSAL_KINDS, pageForms: PAGE_FORMS }),
        );
        console.log(`[agrent-services] full guide ${all.length} of ${TOOL_RESULT_MAX_CHARS} chars`);
        expect(all.length).toBeLessThanOrEqual(TOOL_RESULT_MAX_CHARS);
    });

    it('insurance names every risk that can be chosen, and says Agrent is not an insurer', () => {
        const insurance = AGRENT_SERVICES.find((s) => s.name === 'Застраховка на посев');
        expect(insurance).toBeDefined();
        const bg = readCatalogue('bg') as unknown as {
            insurance: { covers: Record<string, { name: string }> };
            ag: { risk: { ask: { open: string } } };
        };
        const names = ['hail', ...INSURANCE_COVER_KEYS].map((key) => String(bg.insurance.covers[key].name));
        expect(names.length).toBeGreaterThanOrEqual(7);
        for (const name of names) {
            // «Градушка» is «градушката» in a sentence.
            expect(insurance!.what.toLocaleLowerCase('bg')).toContain(name.toLocaleLowerCase('bg').slice(0, -1));
        }
        expect(insurance!.what).toMatch(/не е\s+застраховател/);
        // The partner (owner, 2026-11-19), named AS Agrent's partner.
        expect(INSURANCE_PARTNER).toBe('agrozastrahovane.bg');
        expect(insurance!.what).toContain(`партньора на Agrent за застраховки, ${INSURANCE_PARTNER}`);
        // The order (owner, 2026-11-20): the request reaches Agrent, a
        // registered insurance agent, BEFORE the partner — the code mails only
        // the operator's address, so a guide saying it goes straight to the
        // insurer would describe a hand-over nobody makes.
        expect(insurance!.what).toMatch(/първо\s+при\s+Agrent\s+като\s+регистриран\s+застрахователен\s+агент/);
        // The control the button label is checked against: the screen's own words.
        expect(insurance!.where).toContain(bg.ag.risk.ask.open);
    });
});

describe('filtered for the farm', () => {
    it('leaves out a service whose module is off, and only that one', async () => {
        isModuleAvailable.mockImplementation(async (_c, key) => key !== 'GRAIN');
        const names = (await listAgrentServices(ctx)).map((r) => r.name);
        expect(names).not.toContain('Калкулатор');
        expect(names).not.toContain('Разходи');
        expect(names).toContain('Дневник');
        expect(names).toContain('Застраховка на посев');
    });

    it('leaves out a flag-gated service when its flag is off', async () => {
        isFeatureEnabled.mockImplementation(async (key) => key !== 'social.channels');
        const names = (await listAgrentServices(ctx)).map((r) => r.name);
        expect(names).not.toContain('Канали');
        expect(names).toContain('Лунен календар');
        expect(isFeatureEnabled).toHaveBeenCalledWith('social.channels', ctx.userId);
    });

    it('a gate that throws leaves out its service rather than failing the guide', async () => {
        hasVisiblePromotions.mockRejectedValue(new Error('db down'));
        const names = (await listAgrentServices(ctx)).map((r) => r.name);
        expect(names).not.toContain('Промоции');
        expect(names.length).toBe(AGRENT_SERVICES.length - 1);
    });
});

describe('what the assistant can prepare here', () => {
    const warehouse = async (proposals?: readonly (typeof PROPOSAL_KINDS)[number][]) =>
        (await listAgrentServices(ctx, { perFarm: true, proposals })).find((r) => r.name === 'Склад')!.what;

    it('is said to an app that has the form, and not to one that does not', async () => {
        expect(await warehouse(PROPOSAL_KINDS)).toContain('Подготвям: доставка.');
        expect(await warehouse(['treatment', 'activity', 'cost'])).not.toContain('Подготвям');
        // An app from before the header says nothing, and has the cost form.
        expect(await warehouse()).not.toContain('Подготвям');
        const costs = (await listAgrentServices(ctx)).find((r) => r.name === 'Разходи')!.what;
        expect(costs).toContain('Подготвям: разход.');
    });

    it('through the dispatcher the calling app decides', async () => {
        const asked = JSON.stringify({ names: ['Склад'] });
        const withForm = await runTool(ctx, 'agrent_services', asked, { farmData: true, proposals: PROPOSAL_KINDS });
        const without = await runTool(ctx, 'agrent_services', asked, { farmData: true });
        expect(withForm.content).toContain('Подготвям: доставка.');
        expect(without.content).not.toContain('Подготвям');
    });
});

describe('asking about named services', () => {
    it('returns just those, case-blind, and marks the answer linked', async () => {
        const out = await answerAgrentServices(ctx, ['застраховка на посев']);
        expect(out.rows.map((r) => r.name)).toEqual(['Застраховка на посев']);
        expect(out.linked).toBe(true);
        expect(out.notOffered).toEqual([]);
    });

    it('says which are switched off here, and which Agrent does not offer at all', async () => {
        isModuleAvailable.mockImplementation(async (_c, key) => key !== 'EXCHANGE');
        const out = await answerAgrentServices(ctx, ['Борса', 'Кредити']);
        expect(out.rows).toEqual([]);
        expect(out.unavailableHere).toEqual(['Борса']);
        expect(out.notOffered).toEqual(['Кредити']);
    });

    it('with no names returns the whole open guide, unlinked', async () => {
        const out = await answerAgrentServices(ctx);
        expect(out.rows.length).toBe(AGRENT_SERVICES.length);
        expect(out.linked).toBe(false);
    });
});

describe('links to the screens', () => {
    it('builds a link per named service that has a page', async () => {
        const out = await answerAgrentServices(ctx, ['Застраховка на посев', 'Лунен календар']);
        expect(linksFromPages(out)).toEqual([{ route: '/farm-risk', label: 'Застраховка на посев' }]);
    });

    it('offers none for the whole guide, so an answer is not followed by every screen', async () => {
        expect(linksFromPages(await answerAgrentServices(ctx))).toEqual([]);
    });

    it('refuses a route that is not a page, or carries a parameter', () => {
        const rows = [
            { name: 'A', route: '/not-a-page' },
            { name: 'B', route: '/farm-tasks/[taskId]' },
            { name: 'C', route: 'https://example.com/x' },
            { name: 'D', route: '/journal' },
        ];
        expect(linksFromPages({ linked: true, rows })).toEqual([{ route: '/journal', label: 'D' }]);
    });

    it('through the dispatcher: the tool answers and the link reaches the outcome', async () => {
        const out = await runTool(ctx, 'agrent_services', JSON.stringify({ names: ['Застраховка на посев'] }), FULL_TOOL_ACCESS);
        expect(out.ok).toBe(true);
        expect(out.content).toContain('не е застраховател');
        expect(out.links).toEqual([{ route: '/farm-risk', label: 'Застраховка на посев' }]);
        // And an unknown key is refused, as for every tool.
        expect((await runTool(ctx, 'agrent_services', '{"topic":"x"}', FULL_TOOL_ACCESS)).ok).toBe(false);
    });
});

/*
 * Without «Асистентът да вижда данните на стопанството» the guide is STATIC:
 * which modules THIS farm has switched on is farm configuration, so it is not
 * read, nothing is reported as switched off here, and two farms with
 * different modules get byte-identical content.
 */
describe('without the second switch the guide is the same for every farm', () => {
    const asked = JSON.stringify({ names: ['Дневник', 'Борса', 'Склад'] });
    const farmA = makeRequestContext('EDITOR', { tenantId: 'farm-a' });
    const farmB = makeRequestContext('EDITOR', { tenantId: 'farm-b' });
    // Farm A has every module; farm B has none.
    const modulesFor = async (c: unknown) => (c as { tenantId: string }).tenantId === 'farm-a';

    it('two farms with different modules get identical content, and no module is read', async () => {
        isModuleAvailable.mockImplementation(modulesFor);
        const a = await runTool(farmA, 'agrent_services', asked, { farmData: false });
        const b = await runTool(farmB, 'agrent_services', asked, { farmData: false });
        expect(a.ok).toBe(true);
        expect(a.content).toBe(b.content);
        expect(JSON.parse(a.content).unavailableHere).toEqual([]);
        expect(isModuleAvailable).not.toHaveBeenCalled();
    });

    it('control: with the switch on, the same two farms differ', async () => {
        isModuleAvailable.mockImplementation(modulesFor);
        const a = await runTool(farmA, 'agrent_services', asked, FULL_TOOL_ACCESS);
        const b = await runTool(farmB, 'agrent_services', asked, FULL_TOOL_ACCESS);
        expect(a.content).not.toBe(b.content);
        expect(JSON.parse(b.content).unavailableHere.length).toBeGreaterThan(0);
    });

    it('a basic tool that fails reports one fixed sentence, not the error', async () => {
        // A failure inside the tool body: the argument JSON is valid, the run throws.
        const spy = jest
            .spyOn(await import('@/app-layer/ai/assistant/agrent-services'), 'answerAgrentServices')
            .mockRejectedValueOnce(new Error('module GRAIN is off for farm-b'));
        try {
            const off = await runTool(farmB, 'agrent_services', '{}', { farmData: false });
            expect(off.ok).toBe(false);
            expect(off.content).toBe('This tool could not answer.');
        } finally {
            spy.mockRestore();
        }
    });
});
