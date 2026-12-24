/**
 * The screens the assistant can open — #3897.
 *
 * One row per screen, named by its entry in the action list (`./actions`),
 * which holds the title, the words a farmer uses and the web page. Only what
 * opening needs beyond that is here: what must be switched on, which kind of
 * record the screen shows, and which list filters it understands.
 *
 * Plain data: no import of anything that runs on the server. The finders and
 * the checks are in `src/app-layer/ai/assistant/open-screen.ts`.
 *
 * `tests/guards/assistant-screens-complete.test.ts` holds both directions:
 * every row names a real entry with a page, and every entry that opens a page
 * is either a row here or in `NOT_OPENED` with a reason.
 */
import type { ModuleKey } from '@prisma/client';

import { ASSISTANT_ACTIONS } from './actions';
import type { AssistantAction } from './actions/types';

/** What the person can name so that ONE record opens instead of a list. */
export const SCREEN_RECORDS = [
    'block',
    'parcel',
    'task',
    'machine',
    'article',
    'book',
    'diary_entry',
    'bin',
    'crop_plan',
    'channel',
] as const;
export type ScreenRecord = (typeof SCREEN_RECORDS)[number];

/** The list filters a request may carry. Every one is optional. */
export const SCREEN_FILTERS = [
    'recordType',
    'recordStatus',
    'crop',
    'taskStatus',
    'due',
    'side',
    'region',
    'costCategory',
    'from',
    'to',
    'tab',
] as const;
export type ScreenFilter = (typeof SCREEN_FILTERS)[number];

/**
 * Who may open it, beyond being a member of the farm.
 *
 *   · `admin`      — the «Администрация» screens, which refuse everybody else.
 *   · `operator`   — Agrent's own farm only; the page does not exist elsewhere.
 *   · `evidence`   — a custom role can switch the evidence list off.
 *   · `tasks`      — the same for tasks.
 *   · `channels`, `library` — behind a feature flag, per person.
 *   · `promotions` — the row is in the menu only while something is published.
 */
export type ScreenNeed = 'admin' | 'operator' | 'evidence' | 'tasks' | 'channels' | 'library' | 'promotions';

export interface AssistantScreen {
    /** A key of the action list. */
    readonly key: string;
    readonly module?: ModuleKey;
    readonly need?: ScreenNeed;
    /**
     * The screen shows ONE record of this kind. Without a name, or when no
     * record matches, `list` opens instead.
     */
    readonly record?: { readonly kind: ScreenRecord; readonly list: string };
    readonly filters?: readonly ScreenFilter[];
}

export const ASSISTANT_SCREENS: readonly AssistantScreen[] = [
    // Every day
    { key: 'farm.dashboard' },
    {
        key: 'diary.open',
        module: 'JOURNAL',
        filters: ['recordType', 'recordStatus', 'crop'],
    },
    {
        key: 'diary.open-one',
        module: 'JOURNAL',
        record: { kind: 'diary_entry', list: 'diary.open' },
        filters: ['recordType', 'from', 'to'],
    },
    { key: 'diary.epord-open', module: 'JOURNAL' },
    { key: 'tasks.open', need: 'tasks', filters: ['taskStatus', 'due'] },
    { key: 'tasks.open-one', need: 'tasks', record: { kind: 'task', list: 'tasks.open' } },
    { key: 'tasks.my-work' },
    { key: 'map.open' },
    { key: 'map.open-block', record: { kind: 'block', list: 'map.open' }, filters: ['tab', 'crop'] },
    { key: 'map.open-parcel', record: { kind: 'parcel', list: 'map.open' } },
    { key: 'map.risk' },
    { key: 'map.climate' },

    // Warehouse, grain and money
    { key: 'stock.open', module: 'INVENTORY' },
    { key: 'grain.bins', module: 'GRAIN' },
    { key: 'grain.bin-open', module: 'GRAIN', record: { kind: 'bin', list: 'grain.bins' } },
    { key: 'grain.calculator', module: 'GRAIN' },
    { key: 'grain.contracts', module: 'GRAIN' },
    { key: 'grain.costs', module: 'GRAIN', filters: ['costCategory', 'from', 'to'] },
    { key: 'grain.payroll', module: 'GRAIN' },
    { key: 'grain.yields', module: 'GRAIN' },
    { key: 'rent.open' },
    { key: 'rent.owners' },
    { key: 'rent.year' },

    // Planning
    { key: 'planning.open', module: 'PLANNING' },
    {
        key: 'planning.open-one',
        module: 'PLANNING',
        record: { kind: 'crop_plan', list: 'planning.open' },
    },
    { key: 'planning.seasons', module: 'PLANNING' },
    { key: 'planning.calendar' },
    { key: 'planning.schemes' },

    // Market and messages
    { key: 'market.exchange', module: 'EXCHANGE', filters: ['side', 'crop', 'region'] },
    { key: 'market.my-listings', module: 'EXCHANGE' },
    { key: 'market.my-inquiries', module: 'EXCHANGE' },
    { key: 'market.offers', need: 'promotions' },
    { key: 'messages.open', module: 'EXCHANGE' },
    { key: 'messages.channels', need: 'channels' },
    { key: 'messages.channel-open', need: 'channels', record: { kind: 'channel', list: 'messages.channels' } },
    { key: 'messages.for-you', need: 'channels' },

    // Machines, documents, reading
    { key: 'machines.open' },
    { key: 'machines.open-one', record: { kind: 'machine', list: 'machines.open' } },
    { key: 'documents.evidence-open', need: 'evidence' },
    { key: 'knowledge.open' },
    { key: 'knowledge.open-one', record: { kind: 'article', list: 'knowledge.open' } },
    { key: 'knowledge.library', need: 'library' },
    { key: 'knowledge.library-book', need: 'library', record: { kind: 'book', list: 'knowledge.library' } },
    { key: 'knowledge.news' },
    { key: 'knowledge.trends' },
    { key: 'knowledge.soil' },
    { key: 'knowledge.satellite' },

    // The farm and the person
    { key: 'farm.admin', need: 'admin' },
    { key: 'farm.members', need: 'admin' },
    { key: 'farm.role-table', need: 'admin' },
    { key: 'farm.audit-log', need: 'admin' },
    { key: 'farm.sharepoint-health', need: 'admin' },
    { key: 'farm.usage', need: 'operator' },
    { key: 'account.open' },
    { key: 'account.security' },
    { key: 'account.safety' },
    { key: 'account.switch-farm' },
    { key: 'account.offline' },
    { key: 'account.contact' },
    { key: 'account.privacy' },
    { key: 'account.terms' },
    { key: 'account.cookies' },
];

/** Entries that open a page and are not offered, each with the reason. */
export const NOT_OPENED: Readonly<Record<string, string>> = {
    'account.theme': 'Changes how the app looks. A command of its own, not a page.',
    'tasks.library': 'A picker inside «Задачи», with no address of its own.',
    'stock.trace': 'A lot is named by its code, and there is no list to look one up in yet.',
    'messages.thread-open': 'Conversations are named after other people; the assistant does not read them.',
    'messages.dm-open': 'As the conversation about a listing.',
    'guests.farm-page': 'Another farm. Reached from its listing.',
    'organisation.open': 'The assistant answers inside one farm; the group is outside it.',
    'organisation.farms': 'As the group overview.',
    'organisation.grain': 'As the group overview.',
    'organisation.evidence': 'As the group overview.',
    'organisation.audit': 'As the group overview.',
};

const ACTION_BY_KEY: ReadonlyMap<string, AssistantAction> = new Map(ASSISTANT_ACTIONS.map((a) => [a.key, a]));
const SCREEN_BY_KEY: ReadonlyMap<string, AssistantScreen> = new Map(ASSISTANT_SCREENS.map((s) => [s.key, s]));

export function screenByKey(key: string): AssistantScreen | undefined {
    return SCREEN_BY_KEY.get(key);
}

/** The action list's own entry for a screen: its title, its words, its page. */
export function screenAction(key: string): AssistantAction {
    const action = ACTION_BY_KEY.get(key);
    // Unreachable while the guard holds; a wrong title would be worse.
    if (!action) throw new Error(`No action named ${key}.`);
    return action;
}
