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
 * every row names a real entry with a page, and every page the action list
 * knows is either opened by a row here or in `NOT_OPENED` with a reason.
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
    'product',
    'expense',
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
    'mapLayer',
    'mapDate',
    'words',
] as const;
export type ScreenFilter = (typeof SCREEN_FILTERS)[number];

/**
 * Who may open it, beyond being a member of the farm.
 *
 *   · `admin`      — the «Администрация» screens, which refuse everybody else.
 *   · `manage_farm` — those of them that need the right to manage the farm.
 *   · `scim`, `company_sign_in` — «Администрация» screens switched off for all.
 *   · `write`      — a page that only records, for whoever may.
 *   · `operator`   — Agrent's own farm only; the page does not exist elsewhere.
 *   · `evidence`   — a custom role can switch the evidence list off.
 *   · `tasks`      — the same for tasks.
 *   · `channels`, `library`, `referrals` — behind a feature flag, per person.
 *   · `public_page` — an «Администрация» screen behind a flag of its own.
 *   · `promotions` — the row is in the menu only while something is published.
 */
export type ScreenNeed =
    | 'admin'
    | 'manage_farm'
    | 'scim'
    | 'company_sign_in'
    | 'write'
    | 'operator'
    | 'documents'
    | 'evidence'
    | 'tasks'
    | 'channels'
    | 'library'
    | 'referrals'
    | 'public_page'
    | 'promotions';

export interface AssistantScreen {
    /** A key of the action list. */
    readonly key: string;
    /**
     * The screen's own name, where the entry is named after what is DONE there
     * («Изключи модул»). Absent: the entry's title already names a place.
     */
    readonly title?: string;
    readonly module?: ModuleKey;
    readonly need?: ScreenNeed;
    /**
     * The screen shows ONE record of this kind. Without a name, or when no
     * record matches, `list` opens instead.
     */
    readonly record?: {
        readonly kind: ScreenRecord;
        readonly list: string;
        /** The record goes in this part of the query: it opens on its list's own page. */
        readonly query?: string;
        /** It opens as a form to change it, so somebody who may only look gets the list. */
        readonly writers?: true;
    };
    readonly filters?: readonly ScreenFilter[];
}

export const ASSISTANT_SCREENS: readonly AssistantScreen[] = [
    // Every day
    { key: 'farm.dashboard' },
    {
        key: 'diary.open',
        module: 'JOURNAL',
        filters: ['recordType', 'recordStatus', 'crop', 'from', 'to'],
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
    { key: 'map.open-block', record: { kind: 'block', list: 'map.open' }, filters: ['tab', 'crop', 'mapLayer', 'mapDate'] },
    { key: 'map.open-parcel', record: { kind: 'parcel', list: 'map.open' } },
    { key: 'map.risk' },
    { key: 'map.climate' },

    // Warehouse, grain and money
    { key: 'stock.open', module: 'INVENTORY' },
    { key: 'stock.open-one', module: 'INVENTORY', record: { kind: 'product', list: 'stock.open', query: 'itemId' } },
    { key: 'stock.table', need: 'write' },
    { key: 'grain.bins', module: 'GRAIN' },
    { key: 'grain.bin-open', module: 'GRAIN', record: { kind: 'bin', list: 'grain.bins' } },
    { key: 'grain.calculator', module: 'GRAIN' },
    { key: 'grain.contracts', module: 'GRAIN' },
    { key: 'grain.costs', module: 'GRAIN', filters: ['costCategory', 'from', 'to'] },
    {
        key: 'grain.cost-open',
        module: 'GRAIN',
        record: { kind: 'expense', list: 'grain.costs', query: 'costId', writers: true },
        filters: ['costCategory', 'from', 'to'],
    },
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
    { key: 'messages.invite-farmer', need: 'referrals' },
    { key: 'messages.notifications' },

    // Machines, documents, reading
    { key: 'machines.open' },
    { key: 'machines.open-one', record: { kind: 'machine', list: 'machines.open' } },
    { key: 'documents.open', need: 'documents' },
    { key: 'documents.evidence-open', need: 'evidence' },
    { key: 'knowledge.open' },
    { key: 'knowledge.open-one', record: { kind: 'article', list: 'knowledge.open' } },
    { key: 'knowledge.library', need: 'library' },
    { key: 'knowledge.library-book', need: 'library', record: { kind: 'book', list: 'knowledge.library' } },
    { key: 'knowledge.news', filters: ['words'] },
    { key: 'knowledge.trends', filters: ['crop'] },
    { key: 'knowledge.soil' },
    { key: 'knowledge.satellite' },

    // The farm and the person
    { key: 'farm.admin', need: 'admin' },
    { key: 'farm.members', need: 'admin' },
    { key: 'farm.role-table', need: 'admin' },
    { key: 'farm.audit-log', need: 'admin' },
    { key: 'farm.sharepoint-health', need: 'admin' },
    { key: 'farm.details', title: 'Данни за стопанството', need: 'admin' },
    { key: 'farm.modules', title: 'Модули', need: 'admin' },
    { key: 'farm.role-edit', title: 'Роли', need: 'admin' },
    { key: 'farm.two-step-rule', title: 'Сигурност на стопанството', need: 'admin' },
    { key: 'farm.email-notices', title: 'Известия по имейл', need: 'admin' },
    { key: 'farm.billing', title: 'Абонамент', need: 'manage_farm' },
    { key: 'farm.stock-ledger-check', title: 'Цялост на складовия регистър', need: 'manage_farm' },
    { key: 'farm.public-page', title: 'Публична страница', need: 'public_page' },
    { key: 'farm.integrations', title: 'Връзки с други системи', need: 'admin' },
    { key: 'farm.api-keys', title: 'API ключове', need: 'operator' },
    { key: 'farm.scim', title: 'Автоматично добавяне на хора (SCIM)', need: 'scim' },
    { key: 'farm.company-sign-in', title: 'Вход с фирмен акаунт (SSO)', need: 'company_sign_in' },
    { key: 'farm.entra', title: 'Microsoft Entra ID', need: 'admin' },
    { key: 'account.open' },
    { key: 'account.security' },
    { key: 'account.safety' },
    { key: 'account.switch-farm' },
    { key: 'account.offline' },
    { key: 'account.contact' },
    { key: 'account.privacy' },
    { key: 'account.terms' },
    { key: 'account.cookies' },
    { key: 'account.two-step', title: 'Двустепенна проверка' },

    // Agrent's own farm
    { key: 'farm.usage', need: 'operator' },
    { key: 'platform.access-keys', title: 'Ключове за достъп', need: 'operator' },
    { key: 'platform.event-write', title: 'Събития в календара', need: 'operator' },
    { key: 'platform.farm-claims', title: 'Заявки за стопанства', need: 'operator' },
    { key: 'platform.features', title: 'Функции', need: 'operator' },
    { key: 'platform.prices', title: 'Цени', need: 'operator' },
    { key: 'platform.promotion-write', title: 'Управление на промоциите', need: 'operator' },
    { key: 'platform.company-edit', title: 'Доставчици', need: 'operator' },
    { key: 'platform.call-requests', title: 'Заявки за обаждане', need: 'operator' },
    { key: 'platform.moderation', title: 'Модерация', need: 'operator' },
];

/** The pages nobody is taken to, each with the reason. */
export const NOT_OPENED: Readonly<Record<string, string>> = {
    // One record, and no way to say which one in words.
    '/t/[tenantSlug]/inventory/lots/[lotId]/trace':
        'A lot is named by its code, and there is no list to look one up in yet.',
    '/t/[tenantSlug]/exchange/threads/[threadId]':
        'Conversations are named after other people; the assistant does not read them. «Съобщения» opens.',
    '/t/[tenantSlug]/exchange/threads/dm/[conversationId]': 'As the conversation about a listing.',
    '/t/[tenantSlug]/channels/[channelId]/posts/[postId]': 'A post has no name. Its channel opens.',
    '/t/[tenantSlug]/field/[taskId]': "The field worker's view of a task, reached from «Моята работа».",
    '/t/[tenantSlug]/assets/new': 'Only redirects to the machine form in «Активи».',
    '/f/[handle]': "Another farm's page. Reached from its listing.",
    '/social/message/[handle]': "Opens a conversation with the farm whose page it is reached from.",

    // Switched off for everybody for now.
    '/t/[tenantSlug]/rent/art70':
        'Behind `arenda.art70` until the owner has seen a sample. When it goes on, it becomes a row above with a need of its own.',

    // Not reachable, or pointless, for somebody who is signed in to a farm.
    '/t/[tenantSlug]/auth/mfa': 'A step of signing in.',
    '/login': 'A step of signing in.',
    '/start': 'Registration.',
    '/forgot-password': 'A step of signing in.',
    '/reset-password': 'Needs the link from the email.',
    '/access-key': 'A step of registration.',
    '/accept-terms': 'A step of signing in.',
    '/confirm-age': 'A step of signing in.',
    '/suspended': 'Shown only to a suspended account.',
    '/invite/[token]': 'Needs the link from the invitation.',
    '/invite/org/[token]': 'Needs the link from the invitation.',
    '/r/[code]': 'For somebody without an account.',

    // The assistant answers inside ONE farm; a group is outside it.
    '/org/[orgSlug]': 'Outside the farm.',
    '/org/[orgSlug]/members': 'Outside the farm.',
    '/org/[orgSlug]/tenants': 'Outside the farm.',
    '/org/[orgSlug]/tenants/new': 'Outside the farm.',
    '/org/[orgSlug]/evidence': 'Outside the farm.',
    '/org/[orgSlug]/grain': 'Outside the farm.',
    '/org/[orgSlug]/audit': 'Outside the farm.',
};

const ACTION_BY_KEY: ReadonlyMap<string, AssistantAction> = new Map(ASSISTANT_ACTIONS.map((a) => [a.key, a]));
const SCREEN_BY_KEY: ReadonlyMap<string, AssistantScreen> = new Map(ASSISTANT_SCREENS.map((s) => [s.key, s]));

export function screenByKey(key: string): AssistantScreen | undefined {
    return SCREEN_BY_KEY.get(key);
}

/** What the button says: the screen's own name, or its entry's title. */
export function screenTitle(screen: AssistantScreen): string {
    return screen.title ?? screenAction(screen.key).title;
}

/** The action list's own entry for a screen: its words and its page. */
export function screenAction(key: string): AssistantAction {
    const action = ACTION_BY_KEY.get(key);
    // Unreachable while the guard holds; a wrong title would be worse.
    if (!action) throw new Error(`No action named ${key}.`);
    return action;
}
