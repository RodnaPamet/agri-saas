/**
 * Opening a screen of the app from the chat — #3897.
 *
 * Owner, 2026-12-24: the assistant must reach every page. «Отвори дневника с
 * пръсканията» opens the diary, filtered; «покажи ми блок Север» opens that
 * block.
 *
 * ## The model names a screen, never an address
 *
 * It sends a key of `ASSISTANT_SCREENS` and the person's own words: a record's
 * name, a crop, a region. Everything else is worked out here. The address
 * comes from the action list, an id only from a read made under the caller's
 * own context, and the label from what that read returned. So an answer cannot
 * carry a link the model made up, nor name a record the person may not open.
 *
 * ## Refused before, not after
 *
 * A page behind a module, a flag or a role is checked first, with the same
 * helpers the page itself uses. Opening a page that then refuses the person is
 * worse than saying why it cannot be opened.
 *
 * ## `now` or a button
 *
 * `now` moves the person without a tap, so it is only for a request to open
 * something that led to exactly one place. A suggestion, several matches or a
 * turn that read text written by strangers (`tool-loop.ts`) gets a button.
 */
import { z } from 'zod';

import { TASK_DUE, type TaskDue } from '@/lib/tasks/due-window';
import { isIndexLayer, MAP_LAYERS, type MapLayer } from '@/lib/agro/map-address';
import { farmToday } from '@/lib/calendar-day-key';
import { filtersByDay, opensInApp, type ScreenClient } from '@/app-layer/ai/assistant/openable-screens';
import type { AiToolDef } from '@/app-layer/ai/provider/types';
import { isWithheld } from '@/app-layer/policies/common';
import type { RequestContext } from '@/app-layer/types';
import { listChannels } from '@/app-layer/usecases/channels';
import { listCropPlans } from '@/app-layer/usecases/crop-planning';
import { listBins } from '@/app-layer/usecases/grain-bin';
import { listLogEntriesPaginated } from '@/app-layer/usecases/journal';
import { listBooks } from '@/app-layer/usecases/library';
import { listItems } from '@/app-layer/usecases/catalog';
import { listCostEntries } from '@/app-layer/usecases/cost-entry';
import { TREND_CHARTABLE } from '@/app-layer/schemas/trends.schemas';
import { listLocationsPaginated } from '@/app-layer/usecases/location';
import { isModuleAvailable } from '@/app-layer/usecases/modules';
import { listParcelPlaceOptions } from '@/app-layer/usecases/parcel';
import { hasVisiblePromotions } from '@/app-layer/usecases/promotions';
import { getUnifiedSearch } from '@/app-layer/usecases/search';
import { enumLabel } from '@/lib/assistant/enum-labels';
import {
    ASSISTANT_SCREENS,
    screenAction,
    screenByKey,
    screenTitle,
    type AssistantScreen,
    type ScreenRecord,
} from '@/lib/assistant/screens';
import { isPlatformTenant } from '@/lib/auth/platform-support';
import { isScimEnabled, isTenantSsoEnabled } from '@/lib/auth/tenant-sso-availability';
import { farmDayRange } from '@/lib/calendar-day-key';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { localizedRegionName, regionCodesMatchingName } from '@/lib/geo/bulgaria-regions';
import { cropPickerValueFor } from '@/lib/grain/crop-picker';
import { translateFor } from '@/lib/i18n/server-messages';
import { LOG_ENTRY_TYPE_VALUES } from '@/lib/schemas';

import { cropOf, fold, landName } from './place';
import { isConfinedOperator, isOperatorScreen } from './operator-scope';
import { ownTasks } from './own-tasks';
import { COST_CATEGORY_VALUES } from './propose';

/** The titles are Bulgarian, so the words beside them are too. */
const LABEL_LOCALE = 'bg';
const FARM_PAGES = '/t/[tenantSlug]';
const MAX_CHOICES = 5;
const MAX_LABEL_CHARS = 120;
/** How many diary entries are looked through for a name. */
const DIARY_LOOKBACK = 100;
/** The newest expenses the words are looked for in. */
const COST_LOOKBACK = 200;
const SUM = new Intl.NumberFormat('bg-BG', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: true });

const RECORD_STATUSES = ['PLANNED', 'DONE'] as const;
const TASK_STATUSES = [
    'OPEN',
    'TRIAGED',
    'IN_PROGRESS',
    'BLOCKED',
    'PENDING_REVIEW',
    'RESOLVED',
    'CLOSED',
    'CANCELED',
] as const;
const DUE_WORDS: Readonly<Record<TaskDue, string>> = {
    overdue: 'просрочени', today: 'днес', tomorrow: 'утре', next7d: 'следващите 7 дни',
};
const SIDE_WORDS = { SELL: 'продажба', BUY: 'покупка' } as const;
const LAYER_WORDS: Readonly<Partial<Record<MapLayer, string>>> = {
    soil: 'почва', cadastre: 'кадастър', orthophoto: 'ортофото',
};
const TAB_WORDS = { overview: 'обзор', map: 'карта', operations: 'дейности' } as const;

const Day = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((day) => {
        const d = new Date(`${day}T00:00:00.000Z`);
        return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
    }, 'not a day of the calendar');

/** What the model may send. `.strict()`: an unknown field is a refusal. */
export const OpenScreenArgs = z
    .object({
        screen: z.string().min(1).max(64),
        name: z.string().trim().min(1).max(120).optional(),
        latest: z.boolean().optional(),
        suggestion: z.boolean().optional(),
        filters: z
            .object({
                recordType: z.enum(LOG_ENTRY_TYPE_VALUES).optional(),
                recordStatus: z.enum(RECORD_STATUSES).optional(),
                crop: z.string().trim().min(1).max(60).optional(),
                taskStatus: z.enum(TASK_STATUSES).optional(),
                due: z.enum(TASK_DUE).optional(),
                side: z.enum(['SELL', 'BUY']).optional(),
                region: z.string().trim().min(1).max(60).optional(),
                costCategory: z.enum(COST_CATEGORY_VALUES).optional(),
                from: Day.optional(),
                to: Day.optional(),
                tab: z.enum(['overview', 'map', 'operations']).optional(),
                mapLayer: z.enum(MAP_LAYERS).optional(),
                mapDate: Day.optional(),
                words: z.string().trim().min(2).max(60).optional(),
            })
            .strict()
            .optional(),
    })
    .strict();
export type OpenScreenArgsT = z.infer<typeof OpenScreenArgs>;
type Filters = NonNullable<OpenScreenArgsT['filters']>;

/** One place the app can go to, as it rides the `answer` event. */
export const ScreenTargetSchema = z
    .object({
        key: z.string().min(1),
        label: z.string().min(1).max(MAX_LABEL_CHARS),
        /** The record's id, for an app that opens screens itself. */
        id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
        /** The filters by our own names, for the same app. */
        params: z.record(z.string(), z.string()),
        /** The web address: inside the farm's pages unless `outsideFarm`. */
        web: z.string().regex(/^\/(?!\/)/),
        outsideFarm: z.literal(true).optional(),
        /** `now` opens at once, `tap` is a button. */
        mode: z.enum(['now', 'tap']),
    })
    .strict();
export type ScreenTarget = z.infer<typeof ScreenTargetSchema>;

/** The tool's result: where to go, or why nowhere, and what to say about it. */
export interface OpenScreenResult {
    readonly open?: ScreenTarget;
    readonly choices?: readonly ScreenTarget[];
    /** For the model: a sentence it can turn into the answer. */
    readonly note?: string;
}

// ── May the person open it ─────────────────────────────────────────

/**
 * The screens to name to the model for this person. Only Agrent's own pages
 * are left out, and only elsewhere: they do not exist for another farm. A page
 * the person's role cannot open stays, so the answer can say why.
 */
export function screensToName(ctx: RequestContext): readonly AssistantScreen[] {
    if (isConfinedOperator(ctx)) return ASSISTANT_SCREENS.filter((screen) => isOperatorScreen(screen.key));
    if (isPlatformTenant(ctx.tenantSlug)) return ASSISTANT_SCREENS;
    return ASSISTANT_SCREENS.filter((screen) => screen.need !== 'operator');
}

const ADMINS_ONLY = 'Only an administrator of the farm can open this screen.';
const SWITCHED_OFF = 'This screen is switched off for this person\'s role; the farm\'s administrator can change that.';
const NOT_AVAILABLE = 'This screen is not available for this farm at the moment.';
const WRITERS_ONLY = 'This person may look at the farm\'s records and not change them, and this page only adds. Say so.';
const WEBSITE_ONLY =
    'This screen is not in the phone app. It opens on the website, app.agrent.bg, after signing in. Say so.';

/** Null when the person may open it, otherwise the reason. */
async function whyNot(ctx: RequestContext, screen: AssistantScreen): Promise<string | null> {
    // Asked here as well as in their own tool's arguments: every page an answer
    // opens passes this, a list opened in place of its record included.
    if (isConfinedOperator(ctx) && !isOperatorScreen(screen.key)) return NOT_AVAILABLE;
    // The layout above every «Администрация» page asks for the second one.
    const admin = ctx.permissions.canAdmin && !isWithheld(ctx, 'admin.view');
    switch (screen.need) {
        case 'admin':
            if (!admin) return ADMINS_ONLY;
            break;
        case 'manage_farm':
            if (!admin || isWithheld(ctx, 'admin.manage')) return ADMINS_ONLY;
            break;
        case 'scim':
            if (!admin) return ADMINS_ONLY;
            if (!(await isScimEnabled())) return NOT_AVAILABLE;
            break;
        case 'company_sign_in':
            if (!admin) return ADMINS_ONLY;
            if (!(await isTenantSsoEnabled())) return NOT_AVAILABLE;
            break;
        case 'public_page':
            if (!admin) return ADMINS_ONLY;
            if (!(await isFeatureEnabled('social.public-profile', ctx.userId))) return NOT_AVAILABLE;
            break;
        case 'write':
            if (!ctx.permissions.canWrite) return WRITERS_ONLY;
            break;
        case 'operator':
            if (!isPlatformTenant(ctx.tenantSlug) || !admin) return NOT_AVAILABLE;
            break;
        case 'documents':
            if (!ctx.appPermissions.documents.view) return SWITCHED_OFF;
            break;
        case 'evidence':
            if (isWithheld(ctx, 'evidence.view')) return SWITCHED_OFF;
            break;
        case 'tasks':
            if (isWithheld(ctx, 'tasks.view')) return SWITCHED_OFF;
            break;
        case 'channels':
            if (!(await isFeatureEnabled('social.channels', ctx.userId))) return NOT_AVAILABLE;
            break;
        case 'library':
            if (!(await isFeatureEnabled('library.enabled', ctx.userId))) return NOT_AVAILABLE;
            break;
        case 'referrals':
            if (!(await isFeatureEnabled('social.referrals', ctx.userId))) return NOT_AVAILABLE;
            break;
        case 'art70':
            if (!(await isFeatureEnabled('arenda.art70', ctx.userId))) return NOT_AVAILABLE;
            break;
        case 'promotions':
            if (!(await hasVisiblePromotions())) return 'There are no offers published at the moment.';
            break;
        case undefined:
            break;
    }
    if (screen.module && !(await isModuleAvailable(ctx, screen.module))) {
        return 'The module this screen belongs to is switched off for the farm.';
    }
    return null;
}

// ── One record by its name ─────────────────────────────────────────

interface Found {
    readonly id: string;
    readonly name: string;
    /** Other names it answers to: a parcel's nickname, its cadastral number. */
    readonly also?: readonly (string | null)[];
}

/** `place.ts`' rule: the exact name, then a name containing the words. */
export function matching(options: readonly Found[], said: string): Found[] {
    const word = fold(said);
    if (word === '') return [];
    const names = (o: Found) => [o.name, ...(o.also ?? [])].filter((n): n is string => !!n).map(fold);
    const exact = options.filter((o) => names(o).includes(word));
    if (exact.length > 0) return exact;
    return options.filter((o) => names(o).some((n) => n.includes(word)));
}

/**
 * What is read off a row of the two paginated lists, whose items are typed
 * `unknown`. Parsed, not cast: a renamed field has to fail a test here instead
 * of quietly matching nothing.
 */
const BlockRow = z.object({ id: z.string(), name: z.string() });
const DiaryRow = z.object({
    id: z.string(),
    type: z.string(),
    title: z.string().nullish(),
    operationParcel: z.object({ parcel: z.object({ name: z.string() }).nullish() }).nullish(),
    // The list is one row per treatment, with the treatment's own words here.
    treatment: z.object({
        occurredOn: z.string(),
        productName: z.string().nullable(),
        blockNames: z.array(z.string()),
    }),
});

/** Lists that hold nothing of the farm's, so they need no second AI switch. */
const PUBLIC_RECORDS: ReadonlySet<ScreenRecord> = new Set(['book', 'channel']);

/** The blocks the words could mean. */
export async function blocksCalled(ctx: RequestContext, said: string): Promise<Found[]> {
    const page = await listLocationsPaginated(ctx, {
        limit: 50,
        filters: { q: fold(said), kind: ['FIELD'] },
    });
    return matching(z.array(BlockRow).parse(page.items), said);
}

async function searched(
    ctx: RequestContext,
    type: 'task' | 'asset' | 'knowledge',
    said: string,
): Promise<Found[]> {
    const { hits } = await getUnifiedSearch(ctx, said, { perTypeLimit: 10 });
    const found = hits.filter((hit) => hit.type === type).map((hit) => ({ id: hit.id, name: hit.title }));
    const named = matching(found, said);
    // A hit on something other than the title is still an answer to the words.
    return named.length > 0 ? named : found;
}

/** «12.11.2026», as the diary prints it. */
function bgDay(day: string): string {
    const [y, m, d] = day.split('-');
    return `${d}.${m}.${y}`;
}

async function diaryEntries(
    ctx: RequestContext,
    said: string | undefined,
    latest: boolean,
    filters: Filters,
): Promise<Found[]> {
    const page = await listLogEntriesPaginated(ctx, {
        limit: DIARY_LOOKBACK,
        filters: {
            ...(filters.recordType ? { type: [filters.recordType] } : {}),
            ...(filters.from ? { occurredFrom: farmDayRange(filters.from).start.toISOString() } : {}),
            ...(filters.to
                ? { occurredTo: new Date(farmDayRange(filters.to).end.getTime() - 1).toISOString() }
                : {}),
        },
    });
    const word = said === undefined ? '' : fold(said);
    const found: Found[] = [];
    // Newest first, as the list returns them.
    for (const entry of z.array(DiaryRow).parse(page.items)) {
        const { productName, blockNames, occurredOn } = entry.treatment;
        const words = [entry.title, productName, entry.operationParcel?.parcel?.name, ...blockNames];
        if (word !== '' && !words.some((w) => !!w && fold(w).includes(word))) continue;
        const type = await enumLabel('logType', entry.type, LABEL_LOCALE);
        found.push({
            id: entry.id,
            name: [type, productName, blockNames[0], bgDay(occurredOn)].filter(Boolean).join(', '),
        });
        if (latest) break;
    }
    return found;
}

/**
 * An expense has no name: it is found by its supplier, its product, its kind
 * and its days, and shown by the same. Never by its description: that is
 * private text, encrypted at rest, which the list leaves out and the model is
 * not given (`COST_LIST_SELECT`).
 */
async function expenses(ctx: RequestContext, said: string | undefined, filters: Filters): Promise<Found[]> {
    const { rows } = await listCostEntries(
        ctx,
        {
            ...(filters.costCategory ? { categories: [filters.costCategory] } : {}),
            ...(filters.from ? { incurredFrom: farmDayRange(filters.from).start } : {}),
            ...(filters.to ? { incurredTo: new Date(farmDayRange(filters.to).end.getTime() - 1) } : {}),
        },
        { take: COST_LOOKBACK },
    );
    const word = said === undefined ? '' : fold(said);
    const found: Found[] = [];
    // Newest first, as the list returns them.
    for (const row of rows) {
        const kind = (await enumLabel('costCategory', row.category, LABEL_LOCALE)) ?? '';
        if (word !== '' && ![row.supplier, row.item?.name, kind].some((w) => !!w && fold(w).includes(word))) continue;
        found.push({
            id: row.id,
            name: [row.supplier || row.item?.name || kind, `${SUM.format(row.amount)} €`, bgDay(new Date(row.incurredOn).toISOString().slice(0, 10))].join(', '),
        });
    }
    return found;
}

async function find(ctx: RequestContext, kind: ScreenRecord, args: OpenScreenArgsT): Promise<Found[]> {
    if (kind === 'diary_entry') {
        return diaryEntries(ctx, args.name, args.latest === true, args.filters ?? {});
    }
    if (kind === 'expense') return expenses(ctx, args.name, args.filters ?? {});
    const said = args.name;
    if (said === undefined) return [];
    const person = { requestId: ctx.requestId, userId: ctx.userId, email: '' };
    switch (kind) {
        case 'block':
            return blocksCalled(ctx, said);
        case 'parcel': {
            const options = await listParcelPlaceOptions(ctx);
            return matching(
                options.map((p) => ({
                    id: p.id,
                    name: `${p.displayName ?? p.name} (${p.locationName})`,
                    also: [p.name, p.displayName, p.cadastralId, landName(p.landDistrict)],
                })),
                said,
            );
        }
        case 'bin':
            return matching((await listBins(ctx)).map((b) => ({ id: b.id, name: b.name })), said);
        case 'crop_plan': {
            const plans = await listCropPlans(ctx);
            return matching(plans.map((p) => ({ id: p.id, name: p.name })), said);
        }
        case 'task':
            if (isConfinedOperator(ctx)) {
                return matching((await ownTasks(ctx)).map((task) => ({ id: task.id, name: task.title })), said);
            }
            return searched(ctx, 'task', said);
        case 'machine':
            return searched(ctx, 'asset', said);
        case 'article':
            return searched(ctx, 'knowledge', said);
        case 'book': {
            const books = await listBooks(person);
            return matching(books.map((b) => ({ id: b.slug, name: b.title, also: [b.author] })), said);
        }
        case 'product': {
            const items = await listItems(ctx);
            // Grain has its own pages; here it is what the farm buys and uses.
            return matching(items.filter((i) => i.category !== 'HARVESTED_PRODUCE').map((i) => ({ id: i.id, name: i.name })), said);
        }
        case 'channel': {
            const channels = await listChannels(person);
            return matching(channels.map((c) => ({ id: c.id, name: c.nameBg, also: [c.nameEn] })), said);
        }
    }
}

// ── The address and the label ──────────────────────────────────────

interface AppliedFilters {
    /** By our own names, resolved. */
    readonly params: Record<string, string>;
    /** By the web page's names. */
    readonly query: URLSearchParams;
    readonly words: string[];
    /** Said, and not something this screen can filter by. */
    readonly left: string[];
}

async function applyFilters(screen: AssistantScreen, filters: Filters, client: ScreenClient): Promise<AppliedFilters> {
    const params: Record<string, string> = {};
    const query = new URLSearchParams();
    const words: string[] = [];
    const left: string[] = [];
    const knows = new Set<string>(screen.filters ?? []);
    const on = (key: keyof Filters, web: string, value: string, word: string | null) => {
        params[key] = value;
        query.set(web, value);
        if (word) words.push(word);
    };
    for (const key of Object.keys(filters) as (keyof Filters)[]) {
        if (filters[key] !== undefined && !knows.has(key)) left.push(key);
    }
    const has = <K extends keyof Filters>(key: K) => (knows.has(key) ? filters[key] : undefined);

    const type = has('recordType');
    if (type) on('recordType', 'type', type, await enumLabel('logType', type, LABEL_LOCALE));
    const status = has('recordStatus');
    if (status) on('recordStatus', 'status', status, await enumLabel('logStatus', status, LABEL_LOCALE));
    const taskStatus = has('taskStatus');
    if (taskStatus) on('taskStatus', 'status', taskStatus, await enumLabel('taskStatus', taskStatus, LABEL_LOCALE));
    // A phone that does not say it knows single days gets the week they are in.
    const saidDue = has('due');
    const due = (saidDue === 'today' || saidDue === 'tomorrow') && !filtersByDay(client) ? 'next7d' : saidDue;
    if (due) on('due', 'due', due, DUE_WORDS[due]);
    const side = has('side');
    if (side) on('side', 'side', side, SIDE_WORDS[side]);
    const category = has('costCategory');
    if (category) {
        on('costCategory', 'category', category, await enumLabel('costCategory', category, LABEL_LOCALE));
    }
    const tab = has('tab');
    if (tab) on('tab', 'tab', tab, TAB_WORDS[tab]);
    // The website's map alone has these in its address. A layer is on the map
    // only, and a day belongs to a satellite one that has passed already.
    const layer = has('mapLayer');
    const drawnLayer = layer && client === 'web' && (tab === undefined || tab === 'map') ? layer : undefined;
    if (drawnLayer) on('mapLayer', 'layer', drawnLayer, LAYER_WORDS[drawnLayer] ?? drawnLayer.toUpperCase());
    else if (layer) left.push('mapLayer');
    const mapDate = has('mapDate');
    if (mapDate && isIndexLayer(drawnLayer) && mapDate <= farmToday()) on('mapDate', 'day', mapDate, bgDay(mapDate));
    else if (mapDate) left.push('mapDate');

    const crop = has('crop');
    if (crop) {
        const slug = cropOf(crop);
        // The market filters by the canonical slug, the farm's own lists by
        // the crop picker's value, which has fewer crops.
        const bySlug = screen.key === 'market.exchange' || screen.key === 'knowledge.trends';
        // «Тенденции» draws only what has a price series; another crop is said to be left out.
        const drawn = screen.key !== 'knowledge.trends' || (TREND_CHARTABLE as readonly string[]).includes(slug ?? '');
        const value = slug === null || !drawn ? '' : bySlug ? slug : cropPickerValueFor(slug);
        // A block opens on its map, and only its overview filters by crop.
        const block = screen.key === 'map.open-block';
        if (slug === null || value === '' || (block && (drawnLayer || (tab && tab !== 'overview')))) left.push('crop');
        else {
            params.crop = slug;
            query.set(bySlug ? 'commodity' : 'crop', value);
            if (block) query.set('tab', 'overview');
            words.push(await translateFor(LABEL_LOCALE, `trends.commodities.${slug}`));
        }
    }
    const region = has('region');
    if (region) {
        const codes = regionCodesMatchingName(region.replace(/^област\s+/iu, ''));
        // «София» is a city and an oblast: the exact name wins over the longer.
        const exact = codes.filter(
            (code) => localizedRegionName(code, LABEL_LOCALE).toLowerCase() === region.toLowerCase(),
        );
        const [code] = exact.length === 1 ? exact : codes;
        if (code === undefined || (codes.length > 1 && exact.length !== 1)) left.push('region');
        else on('region', 'region', code, localizedRegionName(code, LABEL_LOCALE));
    }

    const said = has('words');
    if (said) on('words', 'q', said, `„${said}“`);

    let from = has('from');
    let to = has('to');
    if (from && to && from > to) [from, to] = [to, from];
    if (from) params.from = from;
    if (to) params.to = to;
    if (from) words.push(`от ${bgDay(from)}`);
    if (to) words.push(`до ${bgDay(to)}`);
    if (from || to) query.set(screen.key.startsWith('diary.') ? 'occurredOn' : 'incurredOn', `${from ?? ''}|${to ?? ''}`);
    return { params, query, words, left };
}

function target(
    screen: AssistantScreen,
    applied: AppliedFilters,
    mode: ScreenTarget['mode'],
    record?: Found,
): ScreenTarget {
    const template = screenAction(screen.key).web;
    if (template === null) throw new Error('This screen has no page.');
    const insideFarm = template === FARM_PAGES || template.startsWith(`${FARM_PAGES}/`);
    const page = insideFarm ? template.slice(FARM_PAGES.length) || '/' : template;
    const inQuery = record ? screen.record?.query : undefined;
    const path = record && !inQuery ? page.replace(/\[[A-Za-z]+\]/, encodeURIComponent(record.id)) : page;
    if (record && inQuery) applied.query.set(inQuery, record.id);
    const query = applied.query.toString();
    const words = [record?.name, ...applied.words].filter((w): w is string => !!w).join(', ');
    const title = screenTitle(screen);
    const label = words === '' ? title : `${title}: ${words}`;
    return ScreenTargetSchema.parse({
        key: screen.key,
        label: label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS - 1)}…` : label,
        ...(record ? { id: record.id } : {}),
        params: applied.params,
        web: query === '' ? path : `${path}?${query}`,
        ...(insideFarm ? {} : { outsideFarm: true }),
        mode,
    });
}

// ── The tool ───────────────────────────────────────────────────────

const LEFT_OUT = (left: readonly string[]) =>
    left.length === 0
        ? undefined
        : `The screen opens without these filters, which it does not have or which matched nothing: ${left.join(', ')}. Say so.`;

export async function openScreen(
    ctx: RequestContext,
    args: OpenScreenArgsT,
    access: { readonly farmData: boolean; readonly opens?: ScreenClient },
): Promise<OpenScreenResult> {
    const client = access.opens ?? 'web';
    const opens = (key: string) => opensInApp(client, key);
    const screen = screenByKey(args.screen);
    if (!screen) throw new Error('No such screen. Use one of the listed keys.');
    const reason = await whyNot(ctx, screen);
    if (reason !== null) {
        // Which modules and roles a farm has is the farm's own data, so without
        // the second AI switch the model learns only that it cannot be opened.
        return { note: access.farmData ? reason : NOT_AVAILABLE };
    }

    const filters = args.filters ?? {};
    const mode = args.suggestion === true ? 'tap' : 'now';
    if (!screen.record) {
        if (!opens(screen.key)) return { note: WEBSITE_ONLY };
        const applied = await applyFilters(screen, filters, client);
        return { open: target(screen, applied, mode), note: LEFT_OUT(applied.left) };
    }

    const { kind, list: listKey } = screen.record;
    const list = screenByKey(listKey);
    if (!list) throw new Error('This record has no list.');
    // The list may refuse what its record does not, so it is asked as well.
    const openList = async (note: string): Promise<OpenScreenResult> => {
        if (!opens(list.key)) return { note: WEBSITE_ONLY };
        if ((await whyNot(ctx, list)) !== null) return { note };
        const applied = await applyFilters(list, filters, client);
        return { open: target(list, applied, mode), note };
    };

    if (!opens(screen.key)) {
        return openList('The app shows this list and not the record itself, so the list opens. Say so.');
    }
    if (!access.farmData && !PUBLIC_RECORDS.has(kind)) {
        return openList(
            'The list opens, not the record: finding a record needs «Асистентът да вижда данните на '
            + 'стопанството», which is off. Say so.',
        );
    }
    if (screen.record.writers && !ctx.permissions.canWrite) {
        return openList('This person may look and not change, so the list opens. Say so.');
    }
    // These two are found by their filters too, and then their page has none to set.
    const byFilters = kind === 'diary_entry' || kind === 'expense';
    const asked = byFilters
        ? args.name !== undefined || args.latest === true || Object.keys(filters).length > 0
        : args.name !== undefined;
    if (!asked) return openList('The person did not say which one, so the list opens.');

    let found = await find(ctx, kind, args);
    let shown = screen;
    const other = screenByKey(OTHER_PLACE[kind] ?? '');
    if (found.length === 0 && other?.record && opens(other.key) && (await whyNot(ctx, other)) === null) {
        found = await find(ctx, other.record.kind, args);
        shown = other;
    }
    if (found.length === 0) {
        return openList('Nothing with that name was found, so the list opens instead. Say that it was not found.');
    }
    const applied = () => applyFilters(shown, byFilters ? {} : filters, client);
    const [only] = found;
    if (found.length === 1 && only) {
        const filtered = await applied();
        return { open: target(shown, filtered, mode, only), note: LEFT_OUT(filtered.left) };
    }
    return {
        // Each with its own: the record goes into the query.
        choices: await Promise.all(
            found.slice(0, MAX_CHOICES).map(async (record) => target(shown, await applied(), 'tap', record)),
        ),
        note:
            `${found.length} records match, and the app shows ${Math.min(found.length, MAX_CHOICES)} of them `
            + 'as buttons under the answer. Ask which one; do not list them.',
    };
}

/** A farmer says «Юг 1» and «Север» alike: what is not one of them may be the other (#3904). */
const OTHER_PLACE: Partial<Record<ScreenRecord, string>> = { block: 'map.open-parcel', parcel: 'map.open-block' };

/** The JSON schema of the arguments, with the screens this person has. */
export function openScreenDef(screens: readonly AssistantScreen[]): AiToolDef {
    const day = (which: string) => ({ type: 'string', description: `${which} day, YYYY-MM-DD.` });
    return {
        name: 'open_screen',
        description:
            'OPEN a screen of the app for the person. Use it when they ask to open, show or go to '
            + 'something («отвори…», «покажи ми…», «дай да видя…», «заведи ме…»), or ask a question that '
            + 'one of the lists or charts below answers whole: what is planned for a day (tasks.open), who '
            + 'sells or buys a crop (market.exchange, with side and crop), how a price moves (knowledge.trends), what is written about a subject (knowledge.news, with words), what was done over a period (diary.open, with '
            + 'recordType; diary.open-one is for ONE entry). Then call it in the SAME step as the tool that '
            + 'reads the answer, not after it. Send suggestion: true only when a screen would '
            + 'help and none of this is so: it shows a button instead of moving them. One answer opens one '
            + 'screen, so never open one that was not asked for. «Направи Иван администратор» and any other '
            + 'change of what a person may do: open farm.members at once and ask nothing. It writes nothing. Pass a key from the list, never a path. `name` is the '
            + "person's own words for ONE record (a block, a parcel, a task, a machine, a product, an expense) and "
            + 'goes with a screen that opens one; the server finds it, so do not look it up first. '
            + 'Use filters only for what they said. The screens, key: title. '
            + screens.map((screen) => `${screen.key}: ${screenTitle(screen)}`).join('; '),
        parameters: {
            type: 'object',
            properties: {
                screen: { type: 'string', enum: screens.map((screen) => screen.key) },
                name: { type: 'string', description: "The record's name as the person said it." },
                latest: {
                    type: 'boolean',
                    description: 'diary.open-one only: the newest entry that matches («последното пръскане»).',
                },
                suggestion: { type: 'boolean', description: 'true only when neither the words nor the question ask for this screen.' },
                filters: {
                    type: 'object',
                    description: 'What the screen shows first. One it does not have is reported back.',
                    properties: {
                        recordType: { type: 'string', enum: [...LOG_ENTRY_TYPE_VALUES] },
                        recordStatus: { type: 'string', enum: [...RECORD_STATUSES] },
                        crop: { type: 'string', description: "The crop in the person's words." },
                        taskStatus: { type: 'string', enum: [...TASK_STATUSES] },
                        due: { type: 'string', enum: [...TASK_DUE] },
                        side: { type: 'string', enum: ['SELL', 'BUY'], description: 'Exchange: offers to sell or to buy.' },
                        region: { type: 'string', description: 'An oblast by name.' },
                        costCategory: { type: 'string', enum: [...COST_CATEGORY_VALUES] },
                        from: day('First'),
                        to: day('Last'),
                        tab: { type: 'string', enum: ['overview', 'map', 'operations'], description: 'Tab of a block.' },
                        mapLayer: {
                            type: 'string', enum: [...MAP_LAYERS],
                            description: 'What a block\'s map shows: a satellite index, soil, cadastre or orthophoto. Only when said.',
                        },
                        words: { type: 'string', description: 'News only: the subject in one or two words, as an article would spell it («субсидии»).' },
                        mapDate: { type: 'string', description: 'With a satellite index: the day of the picture, YYYY-MM-DD.' },
                    },
                    additionalProperties: false,
                },
            },
            required: ['screen'],
            additionalProperties: false,
        },
    };
}

/**
 * What the model reads back: the label and how it opens. Never the address or
 * an id, so there is nothing of the kind for it to print.
 */
export function openScreenForModel(result: OpenScreenResult): Record<string, unknown> {
    return {
        ...(result.open
            ? { opens: result.open.label, how: result.open.mode === 'now' ? 'at once' : 'with a button' }
            : { opens: null }),
        ...(result.choices ? { choices: result.choices.map((choice) => choice.label) } : {}),
        ...(result.note ? { note: result.note } : {}),
    };
}
