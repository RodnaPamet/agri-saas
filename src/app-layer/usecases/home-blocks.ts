/**
 * P10.4 — the four «Начало» blocks on the farm dashboard («Табло»), as ONE
 * server read for the web and iOS (owner ruling 2026-12-21).
 *
 *   awaitingAnswer — DM requests waiting for the CALLER's answer
 *                    (`listInbox`'s `awaitingMyAnswer`), person-scoped
 *   prices         — the benchmark price per headline crop
 *                    (`getMarketReferences`), dated and marked stale
 *   farmToday      — the farm's open tasks due today or overdue, and today's
 *                    journal entries, tenant-scoped, Europe/Sofia day
 *   topThreads     — the busiest threads in channels the caller has JOINED
 *
 * "Followed farms" is deliberately absent: the ruling dropped it.
 *
 * ## Each block answers for itself
 *
 * A block carries a `state`, and a failure in one never fails the others:
 * the dashboard is the first screen, and a dead price feed must not blank a
 * farmer's task list. The states are distinct on purpose — `off` (a flag or a
 * module decided this block does not exist for this caller), `restricted`
 * (PAST_DUE closed it), `unavailable` (we could not read it; logged) and
 * `ok`. An empty `ok` list means "nothing to show", which is the only state
 * that may be rendered as such.
 *
 * ## Two contexts, because two of the blocks are about the PERSON
 *
 * DMs and channels have no tenant; their policies key on `app.user_id`, which
 * only `runInUserContext` sets (#1664). So the route resolves a `UserContext`
 * beside the tenant one and passes it in. It may be null — an API key is not a
 * person — and then both person blocks are `off`.
 *
 * ## Gates
 *
 * - `social.direct-messages` / `social.channels`, per person, string literals.
 * - The DM block depends on NO module: P8.4's ruling is that a direct message
 *   is not the marketplace, so a farm without EXCHANGE still has its DMs.
 * - The journal half needs the JOURNAL module, as everywhere else.
 * - Prices honour PAST_DUE's `trends` capability (#1325) — reported as
 *   `restricted` rather than thrown, so the rest of the dashboard still loads.
 * - The MECHANISATOR persona never reaches this: the route is under
 *   `/api/t/{slug}/dashboard/`, which `isOperatorAllowedPath` does not admit,
 *   and the usecase refuses the role as well.
 */
import type { RequestContext, UserContext } from '../types';
import { assertCanRead } from '../policies/common';
import { codedForbidden } from '@/lib/errors/types';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { assertNotPastDueRestricted } from '@/lib/billing/entitlements';
import { farmDayRange, farmToday } from '@/lib/calendar-day-key';
import { logger } from '@/lib/observability/logger';
import { listInbox, INBOX_PAGE_SIZE } from './inbox';
import { getMarketReferences, STALE_AFTER_DAYS } from './trends';
import { listMyFarmTasks } from './farm-task';
import { listLogEntries } from './journal';
import { getEnabledModules } from './modules';
import { readTopThreads, type TopThreadItem } from './channels';

/** The crops the price block shows — the same four as the trends widget. */
export const HOME_PRICE_COMMODITIES = ['wheat', 'maize', 'barley', 'sunflower'] as const;

/** Rows per list block. A glance, not a list page. */
export const HOME_BLOCK_LIMIT = 5;

/** A stale price's default age, for a source `STALE_AFTER_DAYS` does not name. */
const DEFAULT_STALE_DAYS = 21;

export type BlockState = 'ok' | 'off' | 'restricted' | 'unavailable';

export interface AwaitingAnswerItem {
    conversationId: string;
    lastMessageAt: string;
    /** The newest message's text, or null when it was deleted. */
    preview: string | null;
}

export interface AwaitingAnswerBlock {
    state: BlockState;
    items: AwaitingAnswerItem[];
    /**
     * Whether the inbox page this was read from was FULL. The block reads the
     * newest `INBOX_PAGE_SIZE` conversations only, so a request older than
     * that is not counted — said rather than hidden.
     */
    truncated: boolean;
}

export interface HomePriceItem {
    commodity: string;
    pricePerTonne: number;
    currency: string;
    /** `YYYY-MM-DD` of the observation. */
    observedAt: string;
    source: string;
    /** True when the newest price is older than its source's freshness window. */
    stale: boolean;
}

export interface PricesBlock {
    state: BlockState;
    items: HomePriceItem[];
    /** Crops with NO usable price at all — named, never silently dropped. */
    missing: string[];
}

export interface FarmTodayTask {
    id: string;
    title: string;
    status: string;
    dueAt: string;
    overdue: boolean;
}

export interface FarmTodayJournalItem {
    id: string;
    type: string;
    title: string;
    occurredAt: string;
}

export interface FarmTodayBlock {
    state: BlockState;
    tasks: { dueToday: number; overdue: number; items: FarmTodayTask[] };
    /** `off` when the farm has no JOURNAL module. */
    journal: { state: BlockState; count: number; items: FarmTodayJournalItem[] };
}

export interface TopThreadView {
    postId: string;
    channelId: string;
    channelNameBg: string;
    channelNameEn: string;
    kind: string;
    body: string;
    replyCount: number;
    createdAt: string;
    resolved: boolean;
}

export interface TopThreadsBlock {
    state: BlockState;
    items: TopThreadView[];
}

export interface HomeBlocks {
    /** The Europe/Sofia day the blocks describe, `YYYY-MM-DD`. */
    today: string;
    generatedAt: string;
    awaitingAnswer: AwaitingAnswerBlock;
    prices: PricesBlock;
    farmToday: FarmTodayBlock;
    topThreads: TopThreadsBlock;
}

/** Run one block, turning a failure into `unavailable` rather than a 500. */
async function guarded<T>(block: string, ctx: RequestContext, fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
        return await fn();
    } catch (err) {
        logger.warn('home-blocks: block unavailable', {
            component: 'home-blocks',
            block,
            tenantId: ctx.tenantId,
            error: err instanceof Error ? err.message : String(err),
        });
        return fallback;
    }
}

function isoOrNull(d: Date | string | null | undefined): string | null {
    if (!d) return null;
    return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

async function awaitingAnswerBlock(person: UserContext | null): Promise<AwaitingAnswerBlock> {
    if (!person || !(await isFeatureEnabled('social.direct-messages', person.userId))) {
        return { state: 'off', items: [], truncated: false };
    }
    const page = await listInbox(person, { sources: ['dm'], limit: INBOX_PAGE_SIZE });
    const items = page.items
        .filter((i) => i.awaitingMyAnswer === true)
        .slice(0, HOME_BLOCK_LIMIT)
        .map((i) => ({
            conversationId: i.id,
            lastMessageAt: i.lastMessageAt.toISOString(),
            preview: i.title,
        }));
    return { state: 'ok', items, truncated: page.hasMore };
}

export function isPriceStale(source: string, observedAt: string, now: Date): boolean {
    const days = STALE_AFTER_DAYS[source] ?? DEFAULT_STALE_DAYS;
    const observed = Date.parse(`${observedAt}T00:00:00Z`);
    if (Number.isNaN(observed)) return true;
    return now.getTime() - observed > days * 86_400_000;
}

async function pricesBlock(ctx: RequestContext, now: Date): Promise<PricesBlock> {
    try {
        await assertNotPastDueRestricted(ctx, 'trends');
    } catch (err) {
        if ((err as { code?: string })?.code === 'PAST_DUE_RESTRICTED') {
            return { state: 'restricted', items: [], missing: [] };
        }
        throw err;
    }
    const refs = await getMarketReferences(HOME_PRICE_COMMODITIES, now);
    const items: HomePriceItem[] = [];
    const missing: string[] = [];
    for (const commodity of HOME_PRICE_COMMODITIES) {
        const ref = refs.get(commodity);
        if (!ref) {
            missing.push(commodity);
            continue;
        }
        items.push({
            commodity,
            pricePerTonne: ref.pricePerTonne,
            currency: ref.currency,
            observedAt: ref.observedAt,
            source: ref.source,
            stale: isPriceStale(ref.source, ref.observedAt, now),
        });
    }
    return { state: 'ok', items, missing };
}

async function farmTodayBlock(ctx: RequestContext, today: string): Promise<FarmTodayBlock> {
    const { start, end } = farmDayRange(today);
    const modules = await getEnabledModules(ctx);
    const journalOn = modules.includes('JOURNAL');

    const [tasks, entries] = await Promise.all([
        listMyFarmTasks(ctx, { scope: 'all', openOnly: true }),
        journalOn
            ? listLogEntries(ctx, { occurredFrom: start.toISOString(), occurredTo: end.toISOString() })
            : Promise.resolve([]),
    ]);

    // Open work due by the END of today. `listMyFarmTasks` sorts soonest-due
    // first with undated work last, so the overdue rows lead.
    const due = tasks.filter((t) => t.dueAt && new Date(t.dueAt).getTime() < end.getTime());
    const overdue = due.filter((t) => new Date(t.dueAt as Date | string).getTime() < start.getTime());

    const todaysEntries = entries.filter((e) => {
        if (!e.occurredAt) return false;
        const at = new Date(e.occurredAt).getTime();
        return at >= start.getTime() && at < end.getTime();
    });

    return {
        state: 'ok',
        tasks: {
            dueToday: due.length - overdue.length,
            overdue: overdue.length,
            items: due.slice(0, HOME_BLOCK_LIMIT).map((t) => {
                const dueAt = isoOrNull(t.dueAt) as string;
                return {
                    id: t.id,
                    title: t.title,
                    status: t.status,
                    dueAt,
                    overdue: new Date(dueAt).getTime() < start.getTime(),
                };
            }),
        },
        journal: journalOn
            ? {
                  state: 'ok',
                  count: todaysEntries.length,
                  items: todaysEntries.slice(0, HOME_BLOCK_LIMIT).map((e) => ({
                      id: e.id,
                      type: e.type,
                      title: e.title,
                      occurredAt: isoOrNull(e.occurredAt) as string,
                  })),
              }
            : { state: 'off', count: 0, items: [] },
    };
}

function toTopThreadView(t: TopThreadItem): TopThreadView {
    return {
        postId: t.post.id,
        channelId: t.channelId,
        channelNameBg: t.channelNameBg,
        channelNameEn: t.channelNameEn,
        kind: t.post.kind,
        body: t.post.body,
        replyCount: t.post.replyCount,
        createdAt: t.post.createdAt.toISOString(),
        resolved: t.post.resolvedAt !== null,
    };
}

async function topThreadsBlock(person: UserContext | null, now: Date): Promise<TopThreadsBlock> {
    if (!person || !(await isFeatureEnabled('social.channels', person.userId))) {
        return { state: 'off', items: [] };
    }
    const threads = await readTopThreads(person, { now });
    return { state: 'ok', items: threads.map(toTopThreadView) };
}

export async function getHomeBlocks(
    ctx: RequestContext,
    person: UserContext | null,
    now: Date = new Date(),
): Promise<HomeBlocks> {
    assertCanRead(ctx);
    // Belt and braces — the Edge already keeps this persona off the route.
    if (ctx.role === 'MECHANISATOR') {
        throw codedForbidden('OPERATOR_SCOPE', 'A machine operator cannot use this surface.');
    }
    // A person context must be the SAME person as the tenant one.
    const self = person && person.userId === ctx.userId ? person : null;
    const today = farmToday(now);

    const [awaitingAnswer, prices, farmToday_, topThreads] = await Promise.all([
        guarded('awaitingAnswer', ctx, () => awaitingAnswerBlock(self), {
            state: 'unavailable' as const,
            items: [],
            truncated: false,
        }),
        guarded('prices', ctx, () => pricesBlock(ctx, now), {
            state: 'unavailable' as const,
            items: [],
            missing: [],
        }),
        guarded('farmToday', ctx, () => farmTodayBlock(ctx, today), {
            state: 'unavailable' as const,
            tasks: { dueToday: 0, overdue: 0, items: [] },
            journal: { state: 'unavailable' as const, count: 0, items: [] },
        }),
        guarded('topThreads', ctx, () => topThreadsBlock(self, now), {
            state: 'unavailable' as const,
            items: [],
        }),
    ]);

    return {
        today,
        generatedAt: now.toISOString(),
        awaitingAnswer,
        prices,
        farmToday: farmToday_,
        topThreads,
    };
}
