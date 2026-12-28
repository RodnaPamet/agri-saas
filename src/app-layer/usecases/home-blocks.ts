/**
 * P10.4 — the two person blocks on the farm dashboard («Табло»), as ONE
 * server read for the web and iOS (owner ruling 2026-12-21, narrowed
 * 2026-12-22).
 *
 *   awaitingAnswer — DM requests waiting for the CALLER's answer
 *                    (`listInbox`'s `awaitingMyAnswer`), person-scoped
 *   topThreads     — the busiest threads in channels the caller has JOINED
 *
 * "Followed farms" is deliberately absent: the ruling dropped it. So are a
 * price block and a "today on the farm" block, which were built and then
 * removed before merge (2026-12-22): «Табло» already shows prices in
 * `MarketTrendsWidget` and today's work in `MyFarmTasksCard` /
 * `RecentJournalCard`, and a second copy read from a different source could
 * show a farmer two different wheat prices, or "3 tasks today" under a
 * greeting saying there are none. Do not re-add either here without a
 * ruling; extend the existing card instead.
 *
 * ## Each block answers for itself
 *
 * A block carries a `state`, and a failure in one never fails the other:
 * `off` (a flag decided this block does not exist for this caller),
 * `unavailable` (we could not read it; logged) and `ok`. An empty `ok` list
 * means "nothing to show", which is the only state that may be rendered as
 * such.
 *
 * ## Two contexts, because both blocks are about the PERSON
 *
 * DMs and channels have no tenant; their policies key on `app.user_id`, which
 * only `runInUserContext` sets (#1664). So the route resolves a `UserContext`
 * beside the tenant one and passes it in. It may be null — an API key is not a
 * person — and then both blocks are `off`.
 *
 * ## Gates
 *
 * - `social.direct-messages` / `social.channels`, per person, string literals.
 * - The DM block depends on NO module: P8.4's ruling is that a direct message
 *   is not the marketplace, so a farm without EXCHANGE still has its DMs.
 * - The MECHANISATOR persona never reaches this: the route is under
 *   `/api/t/{slug}/dashboard/`, which `isOperatorAllowedPath` does not admit,
 *   and the usecase refuses the role as well.
 */
import type { RequestContext, UserContext } from '../types';
import { assertCanRead } from '../policies/common';
import { codedForbidden } from '@/lib/errors/types';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { logger } from '@/lib/observability/logger';
import { listInbox, INBOX_PAGE_SIZE } from './inbox';
import type { PersonIdentityView } from './direct-messages';
import { readTopThreads, type TopThreadItem } from './channels';

/** Rows per list block. A glance, not a list page. */
export const HOME_BLOCK_LIMIT = 5;

export type BlockState = 'ok' | 'off' | 'unavailable';

export interface AwaitingAnswerItem {
    conversationId: string;
    lastMessageAt: string;
    /** The newest message's text. Null when it was deleted, or is a photo with no text. */
    preview: string | null;
    /** Which of the two a null `preview` is. */
    newestDeleted: boolean;
    /**
     * WHO is waiting: their published display name and the farm they speak as,
     * by #3772's rules (`person-attribution`), read with the inbox page — no
     * query per row. Never an id: the row links to the conversation, and a
     * block target is taken from a message's sender there.
     */
    from: PersonIdentityView;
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
    generatedAt: string;
    awaitingAnswer: AwaitingAnswerBlock;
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

async function awaitingAnswerBlock(person: UserContext | null): Promise<AwaitingAnswerBlock> {
    if (!person || !(await isFeatureEnabled('social.direct-messages', person.userId))) {
        return { state: 'off', items: [], truncated: false };
    }
    // Nor somebody the caller blocked: that request can never be answered.
    const page = await listInbox(person, { sources: ['dm'], limit: INBOX_PAGE_SIZE, hideBlockedByMe: true });
    const items = page.items
        .filter((i) => i.awaitingMyAnswer === true)
        .slice(0, HOME_BLOCK_LIMIT)
        .map((i) => ({
            conversationId: i.id,
            lastMessageAt: i.lastMessageAt.toISOString(),
            preview: i.title,
            newestDeleted: i.newestDeleted,
            from: {
                displayName: i.counterparty?.displayName ?? null,
                farmName: i.counterparty?.farmName ?? null,
            },
        }));
    return { state: 'ok', items, truncated: page.hasMore };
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
    const [awaitingAnswer, topThreads] = await Promise.all([
        guarded('awaitingAnswer', ctx, () => awaitingAnswerBlock(self), {
            state: 'unavailable' as const,
            items: [],
            truncated: false,
        }),
        guarded('topThreads', ctx, () => topThreadsBlock(self, now), {
            state: 'unavailable' as const,
            items: [],
        }),
    ]);

    return { generatedAt: now.toISOString(), awaitingAnswer, topThreads };
}
