/**
 * ADR 0003 — the bottom-bar trial's pure contract: which tabs each layout
 * draws against a gated nav, which tab is lit, and what a never-chosen
 * layout means. iOS mirrors these rules, so they are pinned here rather than
 * through the component alone.
 */
import {
    HUBS,
    NAV_HUB_TRIAL_FLAG,
    USAGE_LAYOUT_SUFFIXES,
    activeTrialTabIndex,
    effectiveTrialLayout,
    navReaches,
    resolveTrialTabs,
} from '@/lib/nav/hub-trial';
import { FLAG_KEY_PATTERN, FLAG_KEY_MAX_LENGTH } from '@/lib/feature-flags';

const nav = (...suffixes: string[]) => suffixes.map((s) => ({ href: `/t/acme${s}` }));

const FULL = nav(
    '/dashboard', '/news', '/trends', '/locations', '/journal', '/farm-tasks',
    '/grain/calculator', '/exchange', '/channels', '/channels/for-you',
);

const ids = (tabs: ReturnType<typeof resolveTrialTabs>) =>
    tabs.map((t) => (t.kind === 'nav' ? t.item.href.replace('/t/acme', '') : t.hub.suffix));

describe('the flag key', () => {
    it('is a key the console accepts', () => {
        // A route gated on a key the console refuses is permanently off.
        expect(NAV_HUB_TRIAL_FLAG).toMatch(FLAG_KEY_PATTERN);
        expect(NAV_HUB_TRIAL_FLAG.length).toBeLessThanOrEqual(FLAG_KEY_MAX_LENGTH);
    });
});

describe('effectiveTrialLayout', () => {
    it('reads a never-chosen layout as A (USAGE)', () => {
        expect(effectiveTrialLayout(null)).toBe('USAGE');
        expect(effectiveTrialLayout(undefined)).toBe('USAGE');
        expect(effectiveTrialLayout('USAGE')).toBe('USAGE');
        expect(effectiveTrialLayout('HUBS')).toBe('HUBS');
    });
});

describe('Layout A — by usage', () => {
    it('draws the five most-opened screens in rank order', () => {
        expect(ids(resolveTrialTabs('USAGE', FULL))).toEqual([
            '/locations', '/journal', '/exchange', '/grain/calculator', '/dashboard',
        ]);
        expect(USAGE_LAYOUT_SUFFIXES).toHaveLength(5);
    });

    it('drops a gated-out screen rather than drawing it', () => {
        const noGrain = FULL.filter((i) => !i.href.endsWith('/grain/calculator'));
        expect(ids(resolveTrialTabs('USAGE', noGrain))).toEqual([
            '/locations', '/journal', '/exchange', '/dashboard',
        ]);
    });
});

describe('Layout B — social hubs', () => {
    it('draws Начало, Поле, Борса, Разговори, Профил', () => {
        expect(ids(resolveTrialTabs('HUBS', FULL))).toEqual([
            '/hubs/home', '/hubs/field', '/exchange', '/hubs/conversations', '/hubs/profile',
        ]);
    });

    it('drops a hub that holds nothing reachable, but never Профил', () => {
        // Channels off AND the exchange module off: Разговори would be an empty
        // launcher, and Борса is gone too.
        const bare = nav('/dashboard', '/locations');
        expect(ids(resolveTrialTabs('HUBS', bare))).toEqual([
            '/hubs/home', '/hubs/field', '/hubs/profile',
        ]);
        expect(ids(resolveTrialTabs('HUBS', []))).toEqual(['/hubs/profile']);
    });

    it('reaches the message inbox through the exchange item', () => {
        expect(navReaches('/exchange/threads', nav('/exchange'))).toBe(true);
        expect(navReaches('/exchange/threads', nav('/channels'))).toBe(false);
        const tabs = resolveTrialTabs('HUBS', nav('/exchange'));
        const conv = tabs.find((t) => t.kind === 'hub' && t.hub.id === 'conversations');
        expect(conv?.holds).toEqual(['/exchange/threads']);
    });

    it('hub paths live under /hubs/ and never collide with an existing route', () => {
        // `/field/{taskId}` exists; a bare `/field` hub would light on it.
        for (const hub of Object.values(HUBS)) expect(hub.suffix).toMatch(/^\/hubs\/[a-z]+$/);
    });
});

describe('the trial never consults the saved arrangement', () => {
    it('resolveTrialTabs takes no saved order, so none can leak in', () => {
        // Arity is the structural claim: the trial cannot read a value it is
        // never given, which is what keeps `bottomTabOrder` untouched.
        expect(resolveTrialTabs.length).toBe(2);
    });
});

describe('activeTrialTabIndex — longest matching prefix', () => {
    const p = (s: string) => `/t/acme${s}`;
    const B = [
        [p('/hubs/home'), p('/dashboard'), p('/news'), p('/trends')],
        [p('/hubs/field'), p('/locations'), p('/journal'), p('/farm-tasks')],
        [p('/exchange')],
        [p('/hubs/conversations'), p('/channels'), p('/exchange/threads')],
        [p('/hubs/profile')],
    ];

    it('lights the hub on a screen it holds', () => {
        expect(activeTrialTabIndex(p('/journal'), B)).toBe(1);
        expect(activeTrialTabIndex(p('/locations/loc-1'), B)).toBe(1);
        expect(activeTrialTabIndex(p('/hubs/home'), B)).toBe(0);
    });

    it('gives /exchange/threads to Разговори, not Борса', () => {
        expect(activeTrialTabIndex(p('/exchange/threads/abc'), B)).toBe(3);
        expect(activeTrialTabIndex(p('/exchange/my-listings'), B)).toBe(2);
    });

    it('needs a segment boundary, and lights nothing off the bar', () => {
        expect(activeTrialTabIndex(p('/exchanges'), B)).toBe(-1);
        expect(activeTrialTabIndex(p('/assets'), B)).toBe(-1);
    });
});
