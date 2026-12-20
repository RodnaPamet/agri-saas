/**
 * The bottom-bar TRIAL — two candidate layouts behind `nav.hub-trial`
 * (ADR 0003, owner ruling 2026-12-20).
 *
 * This module is the CROSS-CLIENT contract for the trial, in the same sense
 * `resolve-bottom-tabs.ts` is for the stored arrangement: iOS draws the same
 * two layouts from the same path strings, so the strings and the rules live
 * in one pure place.
 *
 * ── what the trial must never do ──
 *
 * It never reads or writes `User.bottomTabOrder`. While the flag is on, the
 * layout under test REPLACES the bar's resolution; the saved arrangement is
 * not applied and not changed. When the flag goes off, the bar resolves from
 * that column exactly as before. So flipping the flag is a render switch in
 * both directions, and nobody's saved order is lost or stranded.
 *
 * ── a preference, never a grant ──
 *
 * Both layouts resolve against the caller's LIVE, already-gated nav, like the
 * normal bar. Layout A goes through `resolveBottomTabs` unchanged. Layout B's
 * hubs are shown only when at least one screen they hold is in that nav, so a
 * hub can never lead to an empty launcher, and the launcher itself filters
 * its links against the same nav.
 */
import { BOTTOM_TAB_LIMIT, resolveBottomTabs } from './resolve-bottom-tabs';

/** The flag key. A literal, so an operator can find it by reading this file. */
export const NAV_HUB_TRIAL_FLAG = 'nav.hub-trial';

/** Matches the Prisma `NavTrialLayout` enum. */
export const NAV_TRIAL_LAYOUTS = ['USAGE', 'HUBS'] as const;
export type NavTrialLayout = (typeof NAV_TRIAL_LAYOUTS)[number];

/**
 * The layout a cohort member sees. `null` — never chose — is Layout A: it is
 * the smaller change from today's bar, so the less surprising round comes
 * first for anyone who never opens the setting.
 */
export function effectiveTrialLayout(stored: NavTrialLayout | null | undefined): NavTrialLayout {
    return stored === 'HUBS' ? 'HUBS' : 'USAGE';
}

/**
 * Layout A, "by usage": the five most-opened screens over 49 days of
 * production `UsageEvent` rows, in rank order (ADR 0003 states the evidence
 * and its limits).
 */
export const USAGE_LAYOUT_SUFFIXES: readonly string[] = [
    '/locations',
    '/journal',
    '/exchange',
    '/grain/calculator',
    '/dashboard',
];

export type HubId = 'home' | 'field' | 'conversations' | 'profile';

export interface HubDef {
    id: HubId;
    /** Tenant-relative path. Shared VERBATIM with iOS — never rename. */
    suffix: string;
    /**
     * The tenant-relative screens this hub holds, in launcher order. A tab is
     * active on any of them, and the hub is shown only if one of them is in
     * the caller's gated nav. Профил holds no tenant nav screen, so it lists
     * none and is always shown (see `alwaysShown`).
     */
    holds: readonly string[];
    /** Shown even when it holds nothing from the gated nav. */
    alwaysShown?: boolean;
}

export const HUBS: Readonly<Record<HubId, HubDef>> = {
    home: { id: 'home', suffix: '/hubs/home', holds: ['/dashboard', '/news', '/trends'] },
    field: { id: 'field', suffix: '/hubs/field', holds: ['/locations', '/journal', '/farm-tasks'] },
    conversations: {
        id: 'conversations',
        suffix: '/hubs/conversations',
        // The message inbox is `/exchange/threads` (P8.4): it is not a nav item
        // of its own, so the launcher gates it on the exchange item instead.
        holds: ['/channels', '/channels/for-you', '/exchange/threads'],
    },
    profile: { id: 'profile', suffix: '/hubs/profile', holds: [], alwaysShown: true },
};

/**
 * Layout B, "social hubs", slot by slot. `/exchange` is a plain nav screen,
 * not a hub.
 */
export const HUBS_LAYOUT: readonly (HubId | '/exchange')[] = [
    'home',
    'field',
    '/exchange',
    'conversations',
    'profile',
];

/**
 * A held screen counts as reachable when the gated nav carries it. The
 * message inbox has no nav item; it is reachable when the exchange is.
 */
const NAV_PROXY: Readonly<Record<string, string>> = {
    '/exchange/threads': '/exchange',
};

interface HasHref {
    href: string;
}

/** Does the gated nav reach this tenant-relative screen? */
export function navReaches(suffix: string, available: readonly HasHref[]): boolean {
    const target = NAV_PROXY[suffix] ?? suffix;
    return available.some((it) => it.href.endsWith(target));
}

/** A resolved trial tab: either a real nav item, or a hub. */
export type TrialTab<T extends HasHref> =
    | { kind: 'nav'; item: T; holds: readonly string[] }
    | { kind: 'hub'; hub: HubDef; holds: readonly string[] };

/**
 * Resolve the trial bar for one render.
 *
 * @param layout    The effective layout (`effectiveTrialLayout`).
 * @param available The caller's live, already-gated nav items.
 */
export function resolveTrialTabs<T extends HasHref>(
    layout: NavTrialLayout,
    available: readonly T[],
): TrialTab<T>[] {
    if (layout === 'USAGE') {
        return resolveBottomTabs(USAGE_LAYOUT_SUFFIXES, available).map((item) => ({
            kind: 'nav' as const,
            item,
            holds: [],
        }));
    }

    const out: TrialTab<T>[] = [];
    for (const slot of HUBS_LAYOUT) {
        if (slot === '/exchange') {
            const item = available.find((it) => it.href.endsWith('/exchange'));
            if (item) out.push({ kind: 'nav', item, holds: [] });
            continue;
        }
        const hub = HUBS[slot];
        const reachable = hub.holds.filter((s) => navReaches(s, available));
        if (hub.alwaysShown || reachable.length > 0) {
            out.push({ kind: 'hub', hub, holds: reachable });
        }
    }
    return out.slice(0, BOTTOM_TAB_LIMIT);
}

/**
 * Which tab is active on `pathname`: the one with the LONGEST matching
 * prefix across its own path and the screens it holds. Longest, because
 * `/exchange/threads` starts with Борса's `/exchange` and belongs to
 * Разговори.
 *
 * @param tabPaths For each tab, its own full href followed by the full hrefs
 *                 of the screens it holds.
 * @returns the index of the active tab, or -1.
 */
export function activeTrialTabIndex(pathname: string, tabPaths: readonly (readonly string[])[]): number {
    let best = -1;
    let bestLength = -1;
    tabPaths.forEach((paths, index) => {
        for (const p of paths) {
            const matches = pathname === p || pathname.startsWith(`${p}/`);
            if (matches && p.length > bestLength) {
                best = index;
                bestLength = p.length;
            }
        }
    });
    return best;
}
