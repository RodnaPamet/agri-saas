/**
 * The assistant can take a person to every page of the app.
 *
 * `src/lib/assistant/screens.ts` lists the screens it opens. The pages come
 * from the action list, which its own guard compares with `src/app`, so a new
 * page arrives here by itself:
 *
 *   1. every page an action is done on is opened by a row, or is in
 *      `NOT_OPENED` with a reason;
 *   2. a row names a real entry with a page, once, and an exclusion names a
 *      page that exists and that no row opens;
 *   3. a page about ONE record says which kind, and which list opens when the
 *      record is not found. Without that the assistant would build an address
 *      with a bracket in it.
 *
 * ## If you came here because it failed
 *
 * You most likely added a page. Add `{ key: '<area>.<name>' }` to
 * `ASSISTANT_SCREENS`, with `title` when the entry is named after what is done
 * there and not after the place.
 *
 * Each rule is a function over plain data, and `is caught` hands it a broken
 * example.
 */
import { pageTemplates } from '../../scripts/lib/page-routes';
import { ASSISTANT_ACTIONS } from '../../src/lib/assistant/actions';
import {
    ASSISTANT_SCREENS,
    NOT_OPENED,
    SCREEN_FILTERS,
    SCREEN_RECORDS,
    screenTitle,
    type AssistantScreen,
} from '../../src/lib/assistant/screens';

interface Entry {
    readonly key: string;
    readonly web: string | null;
}
interface List {
    readonly actions: readonly Entry[];
    readonly screens: readonly AssistantScreen[];
    readonly notOpened: Readonly<Record<string, string>>;
}
const LIST: List = { actions: ASSISTANT_ACTIONS, screens: ASSISTANT_SCREENS, notOpened: NOT_OPENED };

const FARM = '/t/[tenantSlug]';
const webOf = (list: List, key: string): string | null | undefined => list.actions.find((a) => a.key === key)?.web;

function pagesNobodyOpens(list: List): string[] {
    const opened = new Set(list.screens.map((s) => webOf(list, s.key)));
    const pages = new Set(list.actions.flatMap((a) => (a.web === null ? [] : [a.web])));
    return [...pages]
        .filter((page) => !opened.has(page) && !(page in list.notOpened))
        .map((page) => `${page} is opened by no row (${list.actions.find((a) => a.web === page)?.key})`);
}

function rowsThatNameNothing(list: List): string[] {
    const seen = new Set<string>();
    return list.screens.flatMap((s) => {
        const problems: string[] = [];
        if (seen.has(s.key)) problems.push(`${s.key} is listed twice`);
        seen.add(s.key);
        const web = webOf(list, s.key);
        if (web === undefined) problems.push(`${s.key} is not in the action list`);
        if (web === null) problems.push(`${s.key} has no page`);
        return problems;
    });
}

function staleExclusions(list: List, pages: readonly string[]): string[] {
    const opened = new Set(list.screens.map((s) => webOf(list, s.key)));
    return Object.keys(list.notOpened).flatMap((page) => {
        if (!pages.includes(page)) return [`${page} does not exist`];
        return opened.has(page) ? [`${page} is opened by a row`] : [];
    });
}

/** `[locationId]` and the like, the farm's own segment aside. */
const recordSegments = (web: string): number => (web.replace(FARM, '').match(/\[/g) ?? []).length;

function recordPagesWithoutAFinder(list: List): string[] {
    return list.screens.flatMap((s) => {
        const web = webOf(list, s.key);
        if (!web) return [];
        const wanted = recordSegments(web);
        if (s.record) {
            const back = list.screens.find((other) => other.key === s.record?.list);
            if (!back) return [`${s.key}: its list ${s.record.list} is not a row`];
            if (back.record) return [`${s.key}: its list ${s.record.list} is about one record too`];
            // On its list's own page, named by the query, or in the page's address: one of the two.
            return (wanted === 0) === (s.record.query === undefined) ? [`${s.key} looks a record up and has nowhere to put it`] : [];
        }
        return wanted > 0 ? [`${s.key} needs a record and does not say which kind`] : [];
    });
}

describe('the assistant opens every page (#3897)', () => {
    it('reads a list and pages of the size the app has', () => {
        expect(ASSISTANT_SCREENS.length).toBeGreaterThan(80);
        expect(pageTemplates().length).toBeGreaterThan(80);
    });

    it('opens every page an action is done on, or says why not', () => {
        expect(pagesNobodyOpens(LIST)).toEqual([]);
    });

    it('names real entries, once each', () => {
        expect(rowsThatNameNothing(LIST)).toEqual([]);
    });

    it('excludes only pages that exist and that no row opens', () => {
        expect(staleExclusions(LIST, pageTemplates())).toEqual([]);
        expect(Object.values(NOT_OPENED).filter((reason) => reason.trim().length < 10)).toEqual([]);
    });

    it('knows which record a page is about', () => {
        expect(recordPagesWithoutAFinder(LIST)).toEqual([]);
    });

    it('uses every kind of record and every filter it declares', () => {
        const kinds = new Set(ASSISTANT_SCREENS.map((s) => s.record?.kind));
        expect(SCREEN_RECORDS.filter((kind) => !kinds.has(kind))).toEqual([]);
        const filters = new Set(ASSISTANT_SCREENS.flatMap((s) => s.filters ?? []));
        expect(SCREEN_FILTERS.filter((f) => !filters.has(f))).toEqual([]);
    });

    it('gives every screen a Bulgarian name of its own', () => {
        const titles = ASSISTANT_SCREENS.map(screenTitle);
        expect(titles.filter((t, i) => titles.indexOf(t) !== i)).toEqual([]);
        // «Microsoft Entra ID» is a product's name.
        expect(titles.filter((t) => !/[а-я]/iu.test(t))).toEqual(['Microsoft Entra ID']);
    });

    it('is caught: each rule fails on a broken example', () => {
        const actions = [
            { key: 'a.list', web: `${FARM}/a` },
            { key: 'a.one', web: `${FARM}/a/[id]` },
            { key: 'a.none', web: null },
        ];
        const list = { key: 'a.list' };
        expect(pagesNobodyOpens({ actions, screens: [list], notOpened: {} })).toEqual([
            `${FARM}/a/[id] is opened by no row (a.one)`,
        ]);
        expect(
            rowsThatNameNothing({ actions, screens: [list, list, { key: 'a.none' }, { key: 'b' }], notOpened: {} }),
        ).toEqual(['a.list is listed twice', 'a.none has no page', 'b is not in the action list']);
        expect(
            staleExclusions({ actions, screens: [list], notOpened: { [`${FARM}/a`]: '', '/gone': '' } }, [`${FARM}/a`]),
        ).toEqual([`${FARM}/a is opened by a row`, '/gone does not exist']);

        const rows = (screens: AssistantScreen[]) => recordPagesWithoutAFinder({ actions, screens, notOpened: {} });
        const record = { kind: 'task', list: 'a.list' } as const;
        expect(rows([{ key: 'a.one' }])).toEqual(['a.one needs a record and does not say which kind']);
        expect(rows([{ key: 'a.one', record }])).toEqual(['a.one: its list a.list is not a row']);
        expect(rows([{ key: 'a.list', record }, { key: 'a.one', record }])).toEqual([
            'a.list: its list a.list is about one record too',
            'a.one: its list a.list is about one record too',
        ]);
        expect(rows([list, { key: 'a.one', record }])).toEqual([]);
    });
});
