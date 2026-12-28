/**
 * Everything a person can do in this app is in the action list.
 *
 * `src/lib/assistant/actions` is what the assistant, the guide and the phone
 * will read to know what the app can do. A list like that is right on the day
 * it is written and then quietly falls behind, one route at a time, and
 * nothing looks broken: the assistant just says it cannot help with something
 * that has had a button for a month.
 *
 * So the routes and pages are read from `src/app` and compared with the list:
 *
 *   1. every write, every download and every page is in an action, or is
 *      excluded with a reason;
 *   2. an action or an exclusion cannot name what does not exist;
 *   3. a card or a command may only stand for a write that is named below
 *      with a reason (`ALLOWED`), a card's write is safe to send twice, and
 *      neither is ever a delete, a message, a publication or a legal record.
 *
 * ## If you came here because it failed
 *
 * You most likely added a route or a page. The message has the two lines to
 * act on. `SCREEN` is always an acceptable `way` if you are not sure.
 *
 * Every rule below is one function over plain data, so each can be handed a
 * broken example: `is caught` further down proves that it does fail.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { appHandlers, type Handler } from '../../scripts/lib/app-surface';
import { pageTemplates } from '../../scripts/lib/page-routes';
import { ACTIONS_BY_AREA, ASSISTANT_ACTIONS, type AssistantAction } from '../../src/lib/assistant/actions';
import {
    EXCLUDED_PAGES,
    EXCLUDED_ROUTE_PREFIXES,
    EXCLUDED_ROUTES,
} from '../../src/lib/assistant/actions/exclusions';

const AREAS_DIR = 'src/lib/assistant/actions/areas';
const EXCLUSIONS = 'src/lib/assistant/actions/exclusions.ts';
const GUARD = 'tests/guards/assistant-actions-complete.test.ts';

// ── What the app has, and what the list says. Read once, at module level, so
//    a selection that comes back empty is visible in the counts test. ──
const { writes: WRITES, downloads: DOWNLOADS } = appHandlers();
const HANDLERS: readonly Handler[] = [...WRITES, ...DOWNLOADS];
const PAGES: readonly string[] = pageTemplates();

interface List {
    readonly actions: readonly AssistantAction[];
    readonly excludedRoutes: readonly string[];
    readonly excludedPrefixes: readonly string[];
    readonly excludedPages: readonly string[];
}

const LIST: List = {
    actions: ASSISTANT_ACTIONS,
    excludedRoutes: EXCLUDED_ROUTES.flatMap((e) => e.routes),
    excludedPrefixes: EXCLUDED_ROUTE_PREFIXES.map((e) => e.prefix),
    excludedPages: EXCLUDED_PAGES.flatMap((e) => e.pages),
};

const pathOf = (key: string): string => key.slice(key.indexOf(' ') + 1);
const methodOf = (key: string): string => key.slice(0, key.indexOf(' '));

/** Two lines: what is missing, and exactly what to write where. */
function addThis(what: string, field: string): string {
    return (
        `${what} is not in the action list. If a person does this, add to ${AREAS_DIR}/<area>.ts:\n`
        + `  { key: '<area>.<name>', title: '<бутон>', words: ['<как го казва фермерът>', '<още едно>'], way: 'SCREEN', ${field} }  `
        + `— if nobody ever does, add it with a reason to ${EXCLUSIONS}. Then: npm run assistant-actions:generate`
    );
}

/** Rule 1 for routes: each handler has exactly one home. */
function routesWithoutOneHome(list: List, handlers: readonly Handler[]): string[] {
    const homes = new Map<string, string[]>();
    const put = (key: string, home: string): void => void homes.set(key, [...(homes.get(key) ?? []), home]);
    for (const a of list.actions) for (const c of a.covers) put(c, a.key);
    for (const r of list.excludedRoutes) put(r, 'the exclusions');
    for (const h of handlers) {
        if (list.excludedPrefixes.some((p) => pathOf(h.key).startsWith(p))) put(h.key, 'an excluded prefix');
    }
    return handlers.flatMap((h) => {
        const found = homes.get(h.key) ?? [];
        if (found.length === 1) return [];
        if (found.length === 0) return [addThis(`${h.key} (${h.file})`, `web: null, covers: ['${h.key}']`)];
        return [`${h.key} is in ${found.length} places: ${found.join(', ')}.\n  Keep it in the one it belongs to.`];
    });
}

/**
 * Rule 1 for pages: some action is done there, or the page is excluded. Not
 * "exactly one" as for routes: the map page is where thirty different things
 * are done, and one of those entries is enough to find it.
 */
function pagesWithoutAHome(list: List, pages: readonly string[]): string[] {
    const used = new Set(list.actions.map((a) => a.web));
    const excluded = new Set(list.excludedPages);
    return pages.flatMap((p) => {
        if (used.has(p) && excluded.has(p)) return [`The page ${p} is excluded, but an action is done there.\n  Remove it from ${EXCLUSIONS}.`];
        return used.has(p) || excluded.has(p) ? [] : [addThis(`The page ${p}`, `web: '${p}', covers: []`)];
    });
}

/** Rule 2: a name nothing answers to. It is how a typed route turns into a dead button. */
function unknownNames(list: List, handlers: readonly Handler[], pages: readonly string[]): string[] {
    const keys = new Set(handlers.map((h) => h.key));
    const known = new Set(pages);
    const no = (where: string, name: string): string =>
        `${where} names "${name}", which is not in src/app.\n  It was moved, removed or mistyped (or it is a plain read, which is not listed).`;
    return [
        ...list.actions.flatMap((a) => a.covers.filter((c) => !keys.has(c)).map((c) => no(a.key, c))),
        ...list.actions.flatMap((a) => (a.web !== null && !known.has(a.web) ? [no(a.key, a.web)] : [])),
        ...list.excludedRoutes.filter((r) => !keys.has(r)).map((r) => no(EXCLUSIONS, r)),
        ...list.excludedPages.filter((p) => !known.has(p)).map((p) => no(EXCLUSIONS, p)),
        ...list.excludedPrefixes
            .filter((p) => !handlers.some((h) => pathOf(h.key).startsWith(p)))
            .map((p) => no(EXCLUSIONS, p)),
    ];
}

/**
 * DELETE handlers that remove no record: turning a switch back. Everything
 * else that answers to DELETE is a delete.
 */
const DELETES_NOTHING: Readonly<Record<string, string>> = {
    'DELETE /api/t/[tenantSlug]/push-subscriptions': 'turns notifications off on this one device',
    'DELETE /api/account/push-device': 'turns notifications off in this one browser',
    'DELETE /api/social/channels/[channelId]/mute': 'turns the notifications of a channel back on',
    // The one real removal that may be a card. The assistant's notes are about
    // the person, and «забрави това» has to work where the note was used.
    'DELETE /api/account/assistant-memory/[id]': 'forgets a note the assistant itself keeps',
};

/** Kinds of write that a person must do on a screen, read from the route itself. */
const SCREEN_ONLY: readonly { readonly kind: string; readonly is: (key: string) => boolean }[] = [
    {
        kind: 'a delete',
        is: (k) =>
            (methodOf(k) === 'DELETE' && !(k in DELETES_NOTHING)) || /\/(bulk\/delete|bulk\/remove|purge)$/.test(k),
    },
    {
        kind: 'a message to somebody',
        is: (k) =>
            /\/(messages|replies|posts|conversations|threads|inquiries|leads|notices|respond|reactions|invites|members)(\/|$)/.test(k)
            || /\/social\/reports(\/|$)/.test(k),
    },
    {
        kind: 'a publication',
        is: (k) =>
            /\/(publication|publish|unpublish|listings|farm-brand)(\/|$)/.test(k)
            // PUT on a promotion is its publish switch; the path does not say so.
            || /\/admin\/promotions(\/|$)/.test(k),
    },
    {
        kind: 'the end of an account or a farm changing hands',
        is: (k) => /\/account\/deletion(\/|$)/.test(k),
    },
    {
        // Finishing a job is what writes the diary and moves the stock.
        kind: 'a change of the state of a job',
        is: (k) => /\/tasks\/(\[taskId\]|bulk)\/status$/.test(k),
    },
    {
        kind: 'a legal record',
        is: (k) =>
            /\/(journal|treatments|activities|epord|nitrate[a-z-]*|landscape[a-z-]*|leases|payouts|heirs|shares|contracts|consent|eik|certificates|accept-terms|confirm-age|field-operations)(\/|$)/.test(k)
            || /\/arenda\/(owners|properties)(\/|$)/.test(k),
    },
];

/**
 * Downloads that carry everything at once: all of a person's data, or every
 * farm of a group. They change nothing, but the file leaves the app, so a
 * misheard sentence must not start one.
 */
const WHOLE_EXPORT = /^GET \/api\/(account|org\/\[orgSlug\]\/portfolio)\/export$/;

/**
 * The writes that may happen without the person reading a form first, each
 * with the reason it is harmless. Nothing else may be a card or a command.
 *
 * It is a list of what is allowed because the list above, of what is
 * forbidden, can only recognise a path somebody thought of: until this was
 * here, deleting one's own account could be made a card and the guard passed.
 * `SCREEN_ONLY` still comes first, so a line here cannot let a delete through.
 *
 * Whether a second send is harmless is a different question, answered by the
 * route or by the entry's `naturalKey`.
 */
const ALLOWED: Readonly<Record<'CARD' | 'COMMAND', Readonly<Record<string, string>>>> = {
    // One tap on a card that shows what will be saved: small, and easy to put
    // right on the page the entry names.
    CARD: {
        // The person's own settings, set back the same way.
        'PATCH /api/account/assistant-memory/[id]': 'the text of one note the assistant keeps',
        'DELETE /api/account/assistant-memory/[id]': 'see DELETES_NOTHING',
        'PUT /api/account/bottom-tabs': 'the order of the person\'s own tabs',
        'PUT /api/account/channel-digest': 'a switch of the person\'s own',
        'PUT /api/account/epord-reminder': 'a switch of the person\'s own',
        'PUT /api/account/language': 'the person\'s own language',
        'PUT /api/me/news-preferences': 'which news the person sees',
        'PUT /api/t/[tenantSlug]/me/interests': 'which prices the person sees',
        'POST /api/social/channels/[channelId]/join': 'left again with one tap, and says nothing in the channel',
        'POST /api/social/channels/[channelId]/mute': 'a switch of the person\'s own',
        'DELETE /api/social/channels/[channelId]/mute': 'a switch of the person\'s own',
        // One new row, which the card shows whole.
        'POST /api/t/[tenantSlug]/farm-tasks': 'a task, edited or deleted afterwards',
        'POST /api/t/[tenantSlug]/grain/costs': 'a cost, edited or deleted afterwards',
        'POST /api/t/[tenantSlug]/agro/parcels/[parcelId]/comments': 'a note on a parcel, deleted afterwards',
        'POST /api/t/[tenantSlug]/tasks/[taskId]/comments': 'a remark on a task of the farm',
        'POST /api/t/[tenantSlug]/tasks/[taskId]/links': 'a link, removed afterwards',
        'POST /api/t/[tenantSlug]/farm-tasks/[taskId]/assets': 'a machine on a task, removed afterwards',
        'POST /api/t/[tenantSlug]/inventory/lots/[lotId]/receive': 'a quantity taken in, put right with a correction',
        'POST /api/t/[tenantSlug]/sample-data': 'the sample farm, cleared with its own button',
        // One value changed to another, and back.
        'PATCH /api/t/[tenantSlug]/tasks/[taskId]': 'the words and the date of a task, never its state',
        'POST /api/t/[tenantSlug]/tasks/[taskId]/assign': 'who does a task',
        'PATCH /api/t/[tenantSlug]/locations/[id]': 'the name of a block; the rest of the body is for a form',
        'PUT /api/t/[tenantSlug]/locations/[id]': 'the same as PATCH, one line up',
        'PATCH /api/t/[tenantSlug]/locations/[id]/parcels/[parcelId]': 'the crop or the name; the rest of the body is for a form',
        'PATCH /api/t/[tenantSlug]/map-markers/[markerId]': 'the note of a marker',
        'PATCH /api/t/[tenantSlug]/planning/plantings/[plantingId]': 'the expected yield, a guess by nature',
        'PATCH /api/t/[tenantSlug]/inventory/lots/[lotId]': 'where a lot is kept',
        'PUT /api/t/[tenantSlug]/arenda/rent/price': 'the price of a season, set again the same way',
        'PATCH /api/t/[tenantSlug]/assets/[id]/maintenance/[maintenanceId]': 'closes one service record',
        'POST /api/t/[tenantSlug]/evidence/[id]/archive': 'undone by the next line',
        'POST /api/t/[tenantSlug]/evidence/[id]/unarchive': 'undone by the line above',
        'POST /api/t/[tenantSlug]/documents/[documentId]/drive-copy': 'asks again for a copy that failed',
    },
    // Runs with no tap at all, so it leaves nothing on the farm.
    COMMAND: {
        // POSTs that only build a file or an answer.
        'POST /api/t/[tenantSlug]/reports/campaign-diary': 'builds a PDF and keeps nothing',
        'POST /api/t/[tenantSlug]/reports/season-diary': 'builds a PDF and keeps nothing',
        'POST /api/t/[tenantSlug]/reports/year-on-farm': 'builds a PDF and keeps nothing',
        'POST /api/t/[tenantSlug]/locations/[id]/farm-record': 'builds a PDF; it keeps one only when asked with `save`, which a command never sends',
        'POST /api/t/[tenantSlug]/knowledge/ask': 'an answer to a question',
        'POST /api/t/[tenantSlug]/cadastre/parcels/within': 'a search, a POST because the outline is long',
        'POST /api/t/[tenantSlug]/locations/[id]/warning-explanation': 'an explanation of a warning',
        'POST /api/t/[tenantSlug]/mzh/documents/[id]/key-points': 'a summary of a public document',
        // The person's own, and nobody else sees a difference.
        'POST /api/social/referrals': 'makes the person\'s own invitation link once, and sends it to nobody',
        'PUT /api/t/[tenantSlug]/notifications/[id]': 'marks the person\'s own notification as read',
        'PATCH /api/notifications/[id]': 'marks the person\'s own notification as read',
        'POST /api/t/[tenantSlug]/push-subscriptions': 'notifications on this one device',
        'DELETE /api/t/[tenantSlug]/push-subscriptions': 'see DELETES_NOTHING',
        'PUT /api/account/push-device': 'notifications in this one browser',
        'DELETE /api/account/push-device': 'see DELETES_NOTHING',
    },
};

/** Rule 3. A download changes nothing, so only a whole export is held back. */
function unsafeShortcuts(list: List, handlers: readonly Handler[], allowed: typeof ALLOWED = ALLOWED): string[] {
    const byKey = new Map(handlers.map((h) => [h.key, h]));
    const out: string[] = [];
    for (const a of list.actions) {
        const writes = a.covers.filter((c) => methodOf(c) !== 'GET');
        if (a.way === 'CARD' || a.way === 'COMMAND') {
            for (const c of a.covers.filter((k) => WHOLE_EXPORT.test(k))) {
                out.push(`${a.key} is a ${a.way}, but ${c} is a copy of everything.\n  Use way: 'SCREEN': the person asks for the file on its page.`);
            }
            for (const w of writes) {
                const kind = SCREEN_ONLY.find((s) => s.is(w))?.kind;
                if (kind) {
                    out.push(`${a.key} is a ${a.way}, but ${w} is ${kind}.\n  Use way: 'SCREEN' (or 'FORM'): the person does this on the app's own screen.`);
                } else if (!(w in allowed[a.way])) {
                    out.push(
                        `${a.key} is a ${a.way}, and nobody has said yet that ${w} may be ${a.way === 'CARD' ? 'saved with one tap' : 'done with no tap at all'}.\n`
                            + `  Use way: 'FORM' or 'SCREEN', or add the route with a reason to ALLOWED.${a.way} in ${GUARD}.`,
                    );
                }
            }
        }
        const needsKey = writes.filter((w) => !byKey.get(w)?.takesRepeatKey);
        if (a.way === 'CARD' && writes.length === 0) {
            out.push(`${a.key} is a CARD that saves nothing.\n  Use way: 'COMMAND' if it only opens, shows or downloads.`);
        }
        if (a.way === 'CARD' && needsKey.length > 0 && !a.naturalKey) {
            out.push(
                `${a.key} is a CARD, but ${needsKey.join(', ')} does not read an Idempotency-Key, so a card tapped twice may save twice.\n`
                    + `  Read the key in the route, or add naturalKey: '<why a second send changes nothing>', or use way: 'FORM'.`,
            );
        }
        if (a.naturalKey !== undefined && (a.way !== 'CARD' || needsKey.length === 0)) {
            out.push(`${a.key} has a naturalKey that nothing needs.\n  Remove it: it is only for a CARD whose route takes no Idempotency-Key.`);
        }
    }
    return out;
}

/** The entry itself: what a reader of the list relies on. */
function badEntries(byArea: Readonly<Record<string, readonly AssistantAction[]>>): string[] {
    const out: string[] = [];
    const keys = new Set<string>();
    const titles = new Map<string, string>();
    const words = new Map<string, string>();
    const bulgarian = /[а-яА-Я]/;
    for (const [area, actions] of Object.entries(byArea)) {
        for (const a of actions) {
            if (!new RegExp(`^${area}\\.[a-z][a-z0-9-]*$`).test(a.key)) out.push(`${a.key}: the key must be '${area}.<name>', in small letters and dashes.`);
            if (keys.has(a.key)) out.push(`${a.key}: this key is used twice.`);
            keys.add(a.key);
            // The failure message prints an entry to copy, with <…> to fill in.
            if ([a.title, ...a.words].some((text) => /[<>]/.test(text))) out.push(`${a.key}: replace the <…> from the message with real text.`);
            if (!bulgarian.test(a.title)) out.push(`${a.key}: the title must be Bulgarian.`);
            const sameTitle = titles.get(a.title);
            if (sameTitle) out.push(`${a.key}: has the same title as ${sameTitle}, so a person cannot tell which is which.`);
            titles.set(a.title, a.key);
            if (a.words.length < 2 || a.words.length > 4) out.push(`${a.key}: give 2 to 4 ways to say it, not ${a.words.length}.`);
            for (const w of a.words) {
                if (!bulgarian.test(w)) out.push(`${a.key}: "${w}" must be Bulgarian.`);
                const same = words.get(w);
                if (same) out.push(`${a.key}: "${w}" is also how ${same} is asked for.`);
                words.set(w, a.key);
            }
        }
    }
    return out;
}

/** The whole text is the failure, so nothing has to be looked up. */
function expectNone(problems: readonly string[]): void {
    if (problems.length > 0) throw new Error(`${problems.length} problem(s):\n\n${problems.join('\n\n')}\n`);
}

describe('the list of everything the app can do', () => {
    it('is compared with a real number of routes and pages', () => {
        console.log(
            `[assistant-actions] ${WRITES.length} write(s), ${DOWNLOADS.length} download(s), ${PAGES.length} page(s); `
                + `${LIST.actions.length} action(s), ${LIST.excludedRoutes.length} excluded route(s), ${LIST.excludedPages.length} excluded page(s)`,
        );
        // Floors well under today's numbers (437, 35, 126, 362): they catch a
        // scan that found almost nothing, not a route that was retired.
        expect(WRITES.length).toBeGreaterThanOrEqual(380);
        expect(DOWNLOADS.length).toBeGreaterThanOrEqual(25);
        expect(PAGES.length).toBeGreaterThanOrEqual(100);
        expect(LIST.actions.length).toBeGreaterThanOrEqual(300);
        // A scan that stopped telling the two kinds of route apart would make
        // every card look safe, or none.
        const withKey = WRITES.filter((h) => h.takesRepeatKey).length;
        expect(withKey).toBeGreaterThanOrEqual(20);
        expect(withKey).toBeLessThan(WRITES.length / 2);
    });

    it('has every write and every download, each in one place', () => {
        expectNone(routesWithoutOneHome(LIST, HANDLERS));
    });

    it('has every page', () => {
        expectNone(pagesWithoutAHome(LIST, PAGES));
    });

    it('names nothing that does not exist', () => {
        expectNone(unknownNames(LIST, HANDLERS, PAGES));
    });

    it('offers a card or a command only where that is safe', () => {
        expectNone(unsafeShortcuts(LIST, HANDLERS));
    });

    it('keeps its entries in order', () => {
        expectNone(badEntries(ACTIONS_BY_AREA));
    });

    it('says why, for everything it leaves out', () => {
        const thin = [...EXCLUDED_ROUTES, ...EXCLUDED_ROUTE_PREFIXES, ...EXCLUDED_PAGES].filter((e) => e.why.trim().length < 20);
        expect(thin).toEqual([]);
    });

    it('needs every line of the map of DELETEs that delete nothing', () => {
        const keys = new Set(WRITES.map((h) => h.key));
        expect(Object.keys(DELETES_NOTHING).filter((k) => !keys.has(k))).toEqual([]);
    });

    it.each(['CARD', 'COMMAND'] as const)('needs every line of the writes a %s may do', (way) => {
        const done = new Set(LIST.actions.filter((a) => a.way === way).flatMap((a) => a.covers));
        expect(Object.keys(ALLOWED[way]).filter((k) => !done.has(k))).toEqual([]);
    });
});

describe('a mistake is caught', () => {
    const route = (key: string, takesRepeatKey = false): Handler => ({
        key,
        method: methodOf(key) as Handler['method'],
        file: 'src/app/api/example/route.ts',
        takesRepeatKey,
    });
    const action = (over: Partial<AssistantAction>): AssistantAction => ({
        key: 'tasks.example',
        title: 'Пример',
        words: ['направи пример', 'дай пример'],
        way: 'SCREEN',
        web: null,
        covers: [],
        ...over,
    });
    const list = (actions: readonly AssistantAction[], over: Partial<List> = {}): List => ({
        actions,
        excludedRoutes: [],
        excludedPrefixes: [],
        excludedPages: [],
        ...over,
    });

    it('a new route nobody listed, with the file, the fix and the command', () => {
        const made = route('POST /api/example');
        const [message, ...rest] = routesWithoutOneHome(list([]), [made]);
        expect(rest).toEqual([]);
        expect(message).toContain('POST /api/example (src/app/api/example/route.ts)');
        expect(message).toContain(`covers: ['POST /api/example']`);
        expect(message).toContain(AREAS_DIR);
        expect(message).toContain(EXCLUSIONS);
        expect(message).toContain('npm run assistant-actions:generate');
        expect(message.split('\n')).toHaveLength(2);
    });

    it.each(['GET /api/account/export', 'GET /api/org/[orgSlug]/portfolio/export'])('%s started from a sentence', (key) => {
        const as = (way: AssistantAction['way']): string[] => unsafeShortcuts(list([action({ way, covers: [key] })]), [route(key)]);
        expect(as('COMMAND')).toEqual([expect.stringContaining('a copy of everything')]);
        expect(as('SCREEN')).toEqual([]);
        // The pattern is over real paths, so a moved route cannot slip out of it.
        expect(DOWNLOADS.map((h) => h.key)).toContain(key);
    });

    it('a second method on a listed path', () => {
        const got = routesWithoutOneHome(list([action({ covers: ['PATCH /api/example'] })]), [
            route('PATCH /api/example'),
            route('DELETE /api/example'),
        ]);
        expect(got).toHaveLength(1);
        expect(got[0]).toContain('DELETE /api/example');
    });

    it('a route in two places', () => {
        const twice = list([action({ covers: ['POST /api/example'] })], { excludedRoutes: ['POST /api/example'] });
        expect(routesWithoutOneHome(twice, [route('POST /api/example')])[0]).toContain('is in 2 places');
    });

    it('a new page nobody listed, and one that is both used and excluded', () => {
        // An empty list on purpose, here and above: with the real one, a route
        // or page somebody forgot would fail this too and point at /example.
        expect(pagesWithoutAHome(list([]), ['/example'])).toHaveLength(1);
        const both = list([action({ web: '/example' })], { excludedPages: ['/example'] });
        expect(pagesWithoutAHome(both, ['/example'])[0]).toContain('is excluded, but');
    });

    it('a name that does not exist, in an action and in an exclusion', () => {
        const wrong = list([action({ web: '/nowhere', covers: ['POST /api/nowhere'] })], {
            excludedRoutes: ['POST /api/gone'],
            excludedPrefixes: ['/api/none/'],
            excludedPages: ['/gone'],
        });
        expect(unknownNames(wrong, HANDLERS, PAGES)).toHaveLength(5);
    });

    it('a card that would save twice, until the route or the entry answers for it', () => {
        const card = (over: Partial<AssistantAction> = {}): List =>
            list([action({ way: 'CARD', covers: ['POST /api/example'], ...over })]);
        const allowed = { CARD: { 'POST /api/example': 'an example' }, COMMAND: {} };
        const check = (cards: List, ...handlers: Handler[]): string[] => unsafeShortcuts(cards, handlers, allowed);
        expect(check(card(), route('POST /api/example'))[0]).toContain('may save twice');
        expect(check(card(), route('POST /api/example', true))).toEqual([]);
        expect(check(card({ naturalKey: 'sets one value' }), route('POST /api/example'))).toEqual([]);
        expect(check(card({ naturalKey: 'sets one value' }), route('POST /api/example', true))[0]).toContain('nothing needs');
        expect(check(card({ covers: [] }))[0]).toContain('saves nothing');
    });

    it.each(['CARD', 'COMMAND'] as const)('a write nobody has allowed as a %s, with the place to allow it', (way) => {
        const got = unsafeShortcuts(list([action({ way, covers: ['POST /api/example'] })]), [route('POST /api/example', true)]);
        expect(got).toHaveLength(1);
        expect(got[0]).toContain(`ALLOWED.${way} in ${GUARD}`);
        expect(got[0].split('\n')).toHaveLength(2);
        // What one of them may do says nothing about the other.
        const other = way === 'CARD' ? 'COMMAND' : 'CARD';
        const allowed = { CARD: {}, COMMAND: {}, [other]: { 'POST /api/example': 'an example' } };
        expect(unsafeShortcuts(list([action({ way, covers: ['POST /api/example'] })]), [route('POST /api/example', true)], allowed)).toHaveLength(1);
    });

    it.each([
        ['DELETE /api/t/[tenantSlug]/notes/[id]', 'a delete'],
        ['POST /api/t/[tenantSlug]/assets/bulk/delete', 'a delete'],
        ['POST /api/social/conversations/[conversationId]/messages', 'a message'],
        ['POST /api/t/[tenantSlug]/farm-brand/publication', 'a publication'],
        ['POST /api/t/[tenantSlug]/journal/treatments', 'a legal record'],
        ['POST /api/t/[tenantSlug]/journal', 'a legal record'],
        ['POST /api/t/[tenantSlug]/arenda/owners', 'a legal record'],
        ['PATCH /api/t/[tenantSlug]/arenda/properties/[propertyId]', 'a legal record'],
        ['PUT /api/t/[tenantSlug]/admin/promotions/[id]', 'a publication'],
        ['POST /api/account/deletion', 'the end of an account'],
        ['POST /api/account/deletion/handover', 'the end of an account'],
        ['POST /api/account/deletion/org-handover', 'the end of an account'],
        ['POST /api/t/[tenantSlug]/tasks/[taskId]/status', 'a change of the state of a job'],
    ])('%s as a card or a command, whatever else is true of it', (key, kind) => {
        const allowed = { CARD: { [key]: 'an example' }, COMMAND: { [key]: 'an example' } };
        for (const way of ['CARD', 'COMMAND'] as const) {
            const got = unsafeShortcuts(list([action({ way, covers: [key] })]), [route(key, true)], allowed);
            expect(got[0]).toContain(`is ${kind}`);
        }
        expect(unsafeShortcuts(list([action({ covers: [key] })]), [route(key, true)])).toEqual([]);
    });

    it('an entry that is not in order', () => {
        const got = badEntries({
            tasks: [
                action({ key: 'stock.example' }),
                action({ title: 'Example', words: ['само едно'] }),
                action({ title: 'Друг', words: ['направи пример', 'third one'] }),
                action({ key: 'tasks.pasted', title: '<бутон>', words: ['<как го казва фермерът>', '<още едно>'] }),
            ],
        }).join('\n');
        for (const part of ["must be 'tasks.<name>'", 'used twice', 'title must be Bulgarian', '2 to 4 ways', 'is also how', '"third one" must be Bulgarian', 'tasks.pasted: replace the <…>']) {
            expect(got).toContain(part);
        }
    });

    it('a handler however it is written: function, wrapped, renamed or passed on', () => {
        // The real tree has no re-exported handler today, so only a fixture
        // can show that the scan would see one.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-surface-'));
        const put = (rel: string, text: string): void => {
            fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
            fs.writeFileSync(path.join(dir, rel), text);
        };
        try {
            put('api/plain/route.ts', 'export async function POST() {}\nexport async function GET() { return Response.json({}); }\n');
            put('api/(group)/wrapped/[id]/route.ts', 'export const PATCH = wrap(async (req) => req.headers.get("Idempotency-Key"));\n');
            put('api/renamed/route.ts', '// Idempotency-Key is not read here.\nconst handler = async () => {};\nexport { handler as PUT };\n');
            put('api/passed-on/route.ts', "export { DELETE, GET } from '../plain/route';\n");
            put('api/file/route.ts', "const send = (b) => new Response(b, { headers: { 'Content-Disposition': 'attachment' } });\nexport async function GET() { return send(await bytes()); }\n");
            put('outside/route.ts', 'export async function POST() {}\n');
            const got = appHandlers(dir);
            expect(got.writes.map((h) => [h.key, h.takesRepeatKey])).toEqual([
                ['DELETE /api/passed-on', false],
                ['PATCH /api/wrapped/[id]', true],
                ['POST /api/plain', false],
                ['POST /outside', false],
                ['PUT /api/renamed', false],
            ]);
            expect(got.downloads.map((h) => h.key)).toEqual(['GET /api/file', 'GET /api/passed-on']);

            put('api/star/route.ts', "export * from '../plain/route';\n");
            expect(() => appHandlers(dir)).toThrow(/export \*/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
