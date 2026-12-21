/**
 * The app-icon badge (P11.5) — executed against a fake `navigator`.
 *
 * Pins the four properties `src/lib/pwa/app-badge.ts` argues for: nothing
 * touches the icon until the flag-gated island switches it on; zero CLEARS
 * rather than setting 0; a browser without the API, or one that rejects, is a
 * silent no-op; and an unchanged total does not call the platform again.
 */
import {
    _resetAppBadgeStateForTesting,
    applyAppBadge,
    appBadgeSupported,
    reportBadgeSource,
    resetAppBadge,
    setAppBadgeEnabled,
} from '@/lib/pwa/app-badge';

type Nav = { setAppBadge?: jest.Mock; clearAppBadge?: jest.Mock };

function installNavigator(nav: Nav | undefined): void {
    Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('app badge', () => {
    let nav: Required<Nav>;
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

    beforeEach(() => {
        _resetAppBadgeStateForTesting();
        nav = { setAppBadge: jest.fn().mockResolvedValue(undefined), clearAppBadge: jest.fn().mockResolvedValue(undefined) };
        installNavigator(nav);
    });
    afterAll(() => {
        if (original) Object.defineProperty(globalThis, 'navigator', original);
    });

    it('does not touch the icon until badging is switched on', async () => {
        reportBadgeSource('notifications', 3);
        await flush();
        expect(nav.setAppBadge).not.toHaveBeenCalled();
        expect(nav.clearAppBadge).not.toHaveBeenCalled();
    });

    it('applies the SUM of every source once on, including what arrived before', async () => {
        reportBadgeSource('notifications', 3);
        setAppBadgeEnabled(true);
        reportBadgeSource('messages', 2);
        await flush();
        expect(nav.setAppBadge).toHaveBeenLastCalledWith(5);
    });

    it('clears rather than setting 0 when the last unread is read', async () => {
        setAppBadgeEnabled(true);
        reportBadgeSource('messages', 2);
        reportBadgeSource('messages', 0);
        await flush();
        expect(nav.clearAppBadge).toHaveBeenCalled();
        expect(nav.setAppBadge).not.toHaveBeenCalledWith(0);
    });

    it('a withdrawn source counts as zero', async () => {
        setAppBadgeEnabled(true);
        reportBadgeSource('notifications', 4);
        reportBadgeSource('messages', 1);
        reportBadgeSource('notifications', null);
        await flush();
        expect(nav.setAppBadge).toHaveBeenLastCalledWith(1);
    });

    it('does not call the platform again for an unchanged total', async () => {
        setAppBadgeEnabled(true);
        nav.setAppBadge.mockClear();
        reportBadgeSource('notifications', 2);
        reportBadgeSource('notifications', 2);
        reportBadgeSource('notifications', 2);
        await flush();
        expect(nav.setAppBadge).toHaveBeenCalledTimes(1);
    });

    it('switching off clears the icon', async () => {
        setAppBadgeEnabled(true);
        reportBadgeSource('notifications', 2);
        setAppBadgeEnabled(false);
        await flush();
        expect(nav.clearAppBadge).toHaveBeenCalled();
    });

    it('sign-out reset clears the icon and forgets the counts', async () => {
        setAppBadgeEnabled(true);
        reportBadgeSource('notifications', 2);
        resetAppBadge();
        reportBadgeSource('messages', 1);
        await flush();
        expect(nav.setAppBadge).toHaveBeenLastCalledWith(1);
    });

    it('is a silent no-op where the API does not exist', async () => {
        installNavigator({});
        expect(appBadgeSupported()).toBe(false);
        setAppBadgeEnabled(true);
        reportBadgeSource('notifications', 2);
        await expect(applyAppBadge(2)).resolves.toBeUndefined();
        installNavigator(undefined);
        await expect(applyAppBadge(2)).resolves.toBeUndefined();
    });

    it('swallows a rejection (not installed, no permission)', async () => {
        nav.setAppBadge.mockRejectedValue(new DOMException('nope', 'NotAllowedError'));
        await expect(applyAppBadge(3)).resolves.toBeUndefined();
    });

    it('CONTROL: a supported browser is reported as supported', () => {
        expect(appBadgeSupported()).toBe(true);
    });
});
