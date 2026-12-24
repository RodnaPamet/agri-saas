/**
 * `<AppBadgeSync>` (P11.5) — the icon follows the inbox, at both viewports.
 *
 * Mounting switches badging on; the unread conversations on the inbox's first
 * page become the messages source; a `dm` frame refetches; a failed fetch
 * reports nothing (never "caught up"); unmounting — which is what switching
 * `pwa.app-integration` off does — clears the icon.
 */
import { act, render } from '@testing-library/react';

let pathname = '/t/acme/dashboard';
jest.mock('next/navigation', () => ({ usePathname: () => pathname }));
const realtimeListeners: Record<string, () => void> = {};
const reopenListeners: Record<string, (() => void) | undefined> = {};
jest.mock('@/lib/realtime/use-realtime', () => ({
    useRealtime: (kind: string, fn: () => void, onReopen?: () => void) => {
        realtimeListeners[kind] = fn;
        reopenListeners[kind] = onReopen;
        return 'open';
    },
}));

import { AppBadgeSync } from '@/components/pwa/AppBadgeSync';
import { _resetAppBadgeStateForTesting, reportBadgeSource } from '@/lib/pwa/app-badge';
import { restoreViewport, setViewport } from './viewport';

const setAppBadge = jest.fn().mockResolvedValue(undefined);
const clearAppBadge = jest.fn().mockResolvedValue(undefined);

function inbox(unread: number, read: number) {
    return {
        ok: true,
        json: async () => ({
            items: [
                ...Array.from({ length: unread }, () => ({ unread: true })),
                ...Array.from({ length: read }, () => ({ unread: false })),
            ],
        }),
    };
}

beforeAll(() => {
    Object.assign(navigator, { setAppBadge, clearAppBadge });
});

afterEach(() => {
    restoreViewport();
    _resetAppBadgeStateForTesting();
    setAppBadge.mockClear();
    clearAppBadge.mockClear();
    pathname = '/t/acme/dashboard';
    (global as { fetch?: unknown }).fetch = undefined;
});

const settle = () => act(async () => {
    await new Promise((r) => setTimeout(r, 0));
});

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('badges the icon with unread conversations plus the bell, and follows a dm frame', async () => {
        const fetchMock = jest.fn().mockResolvedValueOnce(inbox(2, 3)).mockResolvedValueOnce(inbox(3, 2));
        (global as { fetch?: unknown }).fetch = fetchMock;
        reportBadgeSource('notifications', 1);

        render(<AppBadgeSync />);
        await settle();
        expect(fetchMock.mock.calls[0][0]).toBe('/api/social/inbox?limit=20');
        expect(setAppBadge).toHaveBeenLastCalledWith(3);

        await act(async () => realtimeListeners.dm());
        await settle();
        expect(setAppBadge).toHaveBeenLastCalledWith(4);
    });

    it('reads the inbox again when the connection comes back', async () => {
        // A `dm` frame is not replayed, so a message sent meanwhile has none.
        const fetchMock = jest.fn().mockResolvedValueOnce(inbox(1, 0)).mockResolvedValueOnce(inbox(2, 0));
        (global as { fetch?: unknown }).fetch = fetchMock;
        render(<AppBadgeSync />);
        await settle();
        await act(async () => reopenListeners.dm?.());
        await settle();
        expect(setAppBadge).toHaveBeenLastCalledWith(2);
    });

    it('clears the badge when everything has been read', async () => {
        (global as { fetch?: unknown }).fetch = jest.fn().mockResolvedValueOnce(inbox(1, 0)).mockResolvedValueOnce(inbox(0, 1));
        const { rerender } = render(<AppBadgeSync />);
        await settle();
        expect(setAppBadge).toHaveBeenLastCalledWith(1);

        pathname = '/t/acme/exchange/threads/dm/c1'; // reading happens on a route
        rerender(<AppBadgeSync />);
        await settle();
        expect(clearAppBadge).toHaveBeenCalled();
    });

    it('a failed inbox read reports nothing rather than "caught up"', async () => {
        (global as { fetch?: unknown }).fetch = jest.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
        reportBadgeSource('notifications', 2);
        render(<AppBadgeSync />);
        await settle();
        expect(setAppBadge).toHaveBeenLastCalledWith(2);
        expect(clearAppBadge).not.toHaveBeenCalled();
    });

    it('unmounting (the flag switched off) clears the icon', async () => {
        (global as { fetch?: unknown }).fetch = jest.fn().mockResolvedValue(inbox(2, 0));
        const { unmount } = render(<AppBadgeSync />);
        await settle();
        unmount();
        await settle();
        expect(clearAppBadge).toHaveBeenCalled();
    });
});
