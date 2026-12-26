/**
 * «Запиши ми да проверя помпата», «в парцел 3 има балур» (#3891): the four
 * daily field forms, from the words to the draft the app opens.
 *
 * The parcel, the member and the catalogue entry are resolved here. What the
 * tests hold is the failure of each: a word that fits two things picks
 * neither, and a colleague's name never comes back.
 */
const listParcelPlaceOptions = jest.fn<Promise<unknown[]>, unknown[]>();
const listAssignableUsers = jest.fn<Promise<unknown[]>, unknown[]>();
const getUnifiedSearch = jest.fn<Promise<unknown>, unknown[]>();
jest.mock('@/app-layer/usecases/search', () => ({
    ...(jest.requireActual('@/app-layer/usecases/search') as object),
    getUnifiedSearch: (...a: unknown[]) => getUnifiedSearch(...a),
}));
jest.mock('@/app-layer/usecases/parcel', () => ({
    ...(jest.requireActual('@/app-layer/usecases/parcel') as object),
    listParcelPlaceOptions: (...a: unknown[]) => listParcelPlaceOptions(...a),
}));
const getTask = jest.fn<Promise<unknown>, unknown[]>();
jest.mock('@/app-layer/usecases/task', () => ({
    ...(jest.requireActual('@/app-layer/usecases/task') as object),
    getTask: (...a: unknown[]) => getTask(...a),
}));
jest.mock('@/app-layer/usecases/tenant-admin', () => ({
    listAssignableUsers: (...a: unknown[]) => listAssignableUsers(...a),
}));

import { cropValue, weedValue } from '@/app-layer/ai/assistant/catalogue-words';
import { matchPerson } from '@/app-layer/ai/assistant/people';
import { resolveOneAgainst } from '@/app-layer/ai/assistant/place';
import { PROPOSAL_KINDS } from '@/app-layer/ai/assistant/propose';
import { ASSISTANT_TOOLS, runTool } from '@/app-layer/ai/assistant/tools';
import { CROP_VALUES } from '@/lib/agriculture/crop-options';
import { WEED_VALUES } from '@/lib/agriculture/weed-options';
import { readCatalogue } from '../../helpers/catalogue';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1' });
const P = (id: string, name: string, locationName: string, cropType: string | null) => ({
    id, name, displayName: null, cadastralId: null, cropType, locationId: `loc_${locationName}`, locationName,
});
const FARM = [
    P('p1', 'Парцел 1', 'Север', 'Wheat'),
    P('p2', 'Парцел 2', 'Север', 'Barley'),
    P('p3', 'Парцел 3', 'Изток', 'Wheat'),
    P('p4', 'Парцел 1', 'Юг', null),
];
const TEAM = [
    { id: 'u1', name: 'Тест Собственик' },
    { id: 'u2', name: 'Иван Тестов' },
    { id: 'u3', name: 'Мария Тестова' },
    { id: 'u4', name: 'Мария Пробна' },
];
const PARCEL_1_NORTH = { id: 'p1', label: 'Север · Парцел 1' };

const ask = (tool: string, args: Record<string, unknown>) =>
    runTool(ctx, tool, JSON.stringify(args), { farmData: true, proposals: PROPOSAL_KINDS });

beforeEach(() => {
    listParcelPlaceOptions.mockReset().mockResolvedValue(FARM);
    listAssignableUsers.mockReset().mockResolvedValue(TEAM);
});

describe('propose_task', () => {
    const TASK = { title: 'Проверка на помпата', farmTaskType: 'IRRIGATION_REPAIR' };

    it('is not prepared for somebody whose page has no such form', async () => {
        const as = (who: typeof ctx) =>
            runTool(who, 'propose_task', JSON.stringify(TASK), { farmData: true, proposals: PROPOSAL_KINDS });
        expect((await as(makeRequestContext('READER'))).proposal).toBeNull();
        const { appPermissions } = makeRequestContext('EDITOR');
        const withheld = await as(
            makeRequestContext('EDITOR', { appPermissions: { ...appPermissions, tasks: { ...appPermissions.tasks, create: false } } }),
        );
        expect(withheld.proposal).toBeNull();
        expect(withheld.content).toContain('may not record this');
    });

    it('is ready with only the work, and asks for nothing more', async () => {
        const out = await ask('propose_task', TASK);
        expect(out.proposal).toEqual({ kind: 'task', draft: TASK });
        // Nobody and no field were named, so neither list was read.
        expect(listParcelPlaceOptions).not.toHaveBeenCalled();
        expect(listAssignableUsers).not.toHaveBeenCalled();
    });

    it('carries the day, the field and the person that were said', async () => {
        const out = await ask('propose_task', {
            ...TASK, dueOn: '2026-12-28', blockName: 'Север', assigneeName: 'Иван',
        });
        expect(out.proposal?.draft).toEqual({
            ...TASK,
            dueOn: '2026-12-28',
            chosenParcels: [PARCEL_1_NORTH, { id: 'p2', label: 'Север · Парцел 2' }],
            assignee: { id: 'u2', said: 'Иван' },
        });
    });

    it('«аз» is the person asking, without reading the members', async () => {
        const out = await ask('propose_task', { ...TASK, forMe: true });
        expect(out.proposal?.draft).toMatchObject({ assignee: { id: 'u1', said: null } });
        expect(listAssignableUsers).not.toHaveBeenCalled();
    });

    it.each(['Мария', 'Петър'])('«%s» picks nobody, and names nobody else', async (assigneeName) => {
        const out = await ask('propose_task', { ...TASK, assigneeName });
        expect(out.ok).toBe(true);
        expect(out.proposal).toBeNull();
        expect(out.content).toContain(assigneeName);
        expect(out.content).not.toMatch(/Тестов|Пробна|Собственик/);
    });

    it.each([
        ['an id', { assigneeUserId: 'u2' }],
        ['a priority', { priority: 'HIGH' }],
        ['a type the list does not have', { farmTaskType: 'PARTY' }],
        ['a day that does not exist', { dueOn: '2026-02-31' }],
    ])('refuses %s', async (_what, extra) => {
        const out = await ask('propose_task', { ...TASK, ...extra });
        expect(out.ok).toBe(false);
        expect(out.proposal).toBeNull();
    });
});

describe('a record on one parcel', () => {
    it('a note', async () => {
        const out = await ask('propose_field_note', { blockName: 'Север', parcelNumber: 'Парцел 1', body: 'Има вода' });
        expect(out.proposal).toEqual({ kind: 'field_note', draft: { chosenParcel: PARCEL_1_NORTH, body: 'Има вода' } });
    });

    it('weeds arrive as the list stores them, once each, and another word as it was said', async () => {
        const out = await ask('propose_weeds', {
            parcelNumber: 'Парцел 3', weeds: ['балур', 'Балур', 'Овча опашка'], observedOn: '2026-12-20',
        });
        expect(out.proposal).toEqual({
            kind: 'weeds',
            draft: {
                chosenParcel: { id: 'p3', label: 'Изток · Парцел 3' },
                weeds: ['Sorghum halepense', 'Овча опашка'],
                observedOn: '2026-12-20',
            },
        });
    });

    it('a crop from an earlier year', async () => {
        const out = await ask('propose_crop_season', {
            blockName: 'Изток', year: 2023, cropType: 'пшеница', yieldKgPerDca: 520,
        });
        expect(out.proposal).toEqual({
            kind: 'crop_season',
            draft: {
                chosenParcel: { id: 'p3', label: 'Изток · Парцел 3' },
                year: 2023, cropType: 'Wheat', yieldKgPerDca: 520,
            },
        });
    });

    it.each([
        ['no field at all', {}, 0],
        ['a name two blocks have', { parcelNumber: 'Парцел 1' }, 2],
        ['a block with several parcels', { blockName: 'Север' }, 2],
        ['a field the farm does not have', { parcelNumber: 'Парцел 77' }, 0],
    ])('%s: nothing is drafted, and the choices are offered', async (_what, place, choices) => {
        const out = await ask('propose_field_note', { ...place, body: 'Има вода' });
        expect(out.ok).toBe(true);
        expect(out.proposal).toBeNull();
        const said = JSON.parse(out.content) as { missing: string[]; unresolved: { candidates: string[] }[] };
        expect(said.missing.length).toBeGreaterThan(0);
        expect(said.unresolved.flatMap((u) => u.candidates)).toHaveLength(choices);
        // An id is never the model's to see.
        expect(out.content).not.toMatch(/"p\d"/);
    });

    it('refuses an id the model reaches for', async () => {
        expect((await ask('propose_weeds', { parcelId: 'p3', weeds: ['Балур'] })).ok).toBe(false);
    });
});

describe('propose_task_comment', () => {
    const PUMP = { id: 'w1', title: 'Проверка на помпата', badge: 'OPEN', type: 'task' };
    const found = (...hits: unknown[]) => getUnifiedSearch.mockReset().mockResolvedValue({ hits });

    it('is what was said, on the task that was named', async () => {
        found(PUMP);
        const out = await ask('propose_task_comment', { taskName: 'помпата', body: ' Чакаме част. ' });
        expect(out.proposal).toEqual({
            kind: 'task_comment', draft: { body: 'Чакаме част.', chosenTask: { id: 'w1', title: 'Проверка на помпата' } },
        });
    });

    it('«напиши тук» is the open task on the screen', async () => {
        getUnifiedSearch.mockReset();
        getTask.mockResolvedValue({ title: 'Проверка на помпата', status: 'OPEN' });
        const out = await runTool(ctx, 'propose_task_comment', JSON.stringify({ onScreen: true, body: 'Чакаме част' }), {
            farmData: true, proposals: PROPOSAL_KINDS, openRecord: { kind: 'task', id: 'w1' },
        });
        expect(out.proposal?.draft).toEqual({ body: 'Чакаме част', chosenTask: { id: 'w1', title: 'Проверка на помпата' } });
        expect(getUnifiedSearch).not.toHaveBeenCalled();
    });

    it('asks for what is missing, and keeps what was said', async () => {
        found(PUMP, { ...PUMP, id: 'w2', title: 'Смяна на помпата' });
        const two = await ask('propose_task_comment', { taskName: 'помпата', body: 'Чакаме част' });
        expect(two.proposal).toBeNull();
        for (const said of ['which open task', 'Смяна на помпата', 'Чакаме част']) expect(two.content).toContain(said);
        found(PUMP);
        const empty = await ask('propose_task_comment', { taskName: 'помпата' });
        expect(empty.proposal).toBeNull();
        expect(empty.content).toContain('what to write');
        expect((await ask('propose_task_comment', { taskId: 'w1', body: 'x' })).ok).toBe(false);
    });
});

describe('propose_task_close', () => {
    const hit = (id: string, title: string, badge: string, type = 'task') => ({ id, title, badge, type });
    const found = (...hits: unknown[]) => getUnifiedSearch.mockReset().mockResolvedValue({ hits });
    const PUMP = hit('w1', 'Проверка на помпата', 'OPEN');

    it('fills only the answers that were said', async () => {
        found(PUMP);
        const bare = await ask('propose_task_close', { taskName: 'помпата' });
        expect(bare.proposal).toEqual({
            kind: 'task_close', draft: { chosenTask: { id: 'w1', title: 'Проверка на помпата' } },
        });

        const full = await ask('propose_task_close', {
            taskName: 'помпата', completed: true, weeds: ['балур', 'балур'], comment: 'Сменен е филтърът.',
        });
        expect(full.proposal?.draft).toEqual({
            completed: true,
            weeds: ['Sorghum halepense'],
            comment: 'Сменен е филтърът.',
            chosenTask: { id: 'w1', title: 'Проверка на помпата' },
        });
    });

    it('«няма плевели» is an answer, and beside a named weed it is none', async () => {
        found(PUMP);
        const none = await ask('propose_task_close', { taskName: 'помпата', noWeeds: true });
        expect(none.proposal?.draft).toMatchObject({ noWeeds: true });
        const both = await ask('propose_task_close', { taskName: 'помпата', noWeeds: true, weeds: ['балур'] });
        expect(both.proposal?.draft).toEqual({ chosenTask: { id: 'w1', title: 'Проверка на помпата' } });
    });

    it('«приключи тази задача» closes the one on the screen, and only an open one', async () => {
        getUnifiedSearch.mockReset();
        const close = (openRecord?: { kind: 'task' | 'diary_record'; id: string }) =>
            runTool(ctx, 'propose_task_close', JSON.stringify({ onScreen: true, completed: true }), {
                farmData: true, proposals: PROPOSAL_KINDS, openRecord,
            });
        getTask.mockResolvedValue({ title: 'Проверка на помпата', status: 'IN_PROGRESS' });
        const out = await close({ kind: 'task', id: 'w1' });
        expect(out.proposal?.draft).toEqual({
            completed: true, chosenTask: { id: 'w1', title: 'Проверка на помпата' },
        });
        expect(getTask).toHaveBeenCalledWith(ctx, 'w1');
        expect(getUnifiedSearch).not.toHaveBeenCalled();

        getTask.mockResolvedValue({ title: 'Проверка на помпата', status: 'CLOSED' });
        expect((await close({ kind: 'task', id: 'w1' })).proposal).toBeNull();
        // Nothing open, or another kind of record: it asks which task.
        for (const other of [undefined, { kind: 'diary_record' as const, id: 'e1' }]) {
            const asked = await close(other);
            expect(asked.proposal).toBeNull();
            expect(asked.content).toContain('which open task');
        }
    });

    it('two tasks that fit pick neither, and both are offered', async () => {
        found(PUMP, hit('w2', 'Смяна на помпата', 'IN_PROGRESS'));
        const out = await ask('propose_task_close', { taskName: 'помпата' });
        expect(out.proposal).toBeNull();
        expect(out.content).toContain('Проверка на помпата');
        expect(out.content).toContain('Смяна на помпата');
    });

    it.each(['RESOLVED', 'CLOSED', 'CANCELED', 'PENDING_REVIEW'])('a task that is %s is not offered', async (badge) => {
        found(hit('w1', 'Проверка на помпата', badge), hit('l1', 'Помпата', 'OPEN', 'location'));
        const out = await ask('propose_task_close', { taskName: 'помпата' });
        expect(out.proposal).toBeNull();
        expect(out.content).not.toContain('Проверка');
    });

    it('asks which one when none was named', async () => {
        found(PUMP);
        const out = await ask('propose_task_close', { completed: true });
        expect(out.proposal).toBeNull();
        expect(out.content).toContain('which open task');
        expect(getUnifiedSearch).not.toHaveBeenCalled();
    });

    it.each([['an id', { taskId: 'w1' }], ['a status', { status: 'CANCELED' }]])('refuses %s', async (_n, extra) => {
        found(PUMP);
        const out = await ask('propose_task_close', { taskName: 'помпата', ...extra });
        expect(out.ok).toBe(false);
    });
});

describe('the words behind them', () => {
    it('a block and a parcel narrow each other', () => {
        const found = resolveOneAgainst(FARM as never, { block: 'Юг', parcel: 'Парцел 1' });
        expect(found.parcel?.id).toBe('p4');
        expect(resolveOneAgainst(FARM as never, { block: 'Изток', parcel: 'Парцел 1' }).parcel).toBeNull();
    });

    it('a member by any part of the name, in either alphabet', () => {
        expect(matchPerson(TEAM, 'Иван')).toEqual({ id: 'u2' });
        expect(matchPerson(TEAM, 'ivan testov')).toEqual({ id: 'u2' });
        expect(matchPerson(TEAM, 'Мария Пробна')).toEqual({ id: 'u4' });
        // Part of a word is another name: «Ива» is not Иван.
        for (const said of ['Ива', '', ' . ']) expect(matchPerson(TEAM, said)).toEqual({ id: null, why: 'nobody' });
        expect(matchPerson(TEAM, 'Мария')).toEqual({ id: null, why: 'several' });
        expect(matchPerson([{ id: 'u9', name: null }], 'Иван')).toEqual({ id: null, why: 'nobody' });
    });

    it('every weed and crop of the two lists is found by its Bulgarian name', async () => {
        const bg = readCatalogue('bg') as unknown as Record<'weeds' | 'crops', Record<string, string>>;
        const described = JSON.stringify(ASSISTANT_TOOLS.propose_weeds?.def.parameters);
        for (const weed of WEED_VALUES) {
            expect(await weedValue(bg.weeds[weed] as string)).toBe(weed);
            // The model is told the names to use; one it is not told goes in as free text.
            expect(described).toContain(bg.weeds[weed]);
        }
        for (const crop of CROP_VALUES) expect(await cropValue(bg.crops[crop] as string)).toBe(crop);
        expect(await cropValue('рапица')).toBe('Canola');
        expect(await cropValue(' лавандула ')).toBe('лавандула');
    });
});
