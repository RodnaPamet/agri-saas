/**
 * «Известия»: the page, and the newest one on «Табло» (owner, 2026-12-30).
 * Both read one list; the network is the only thing faked.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantHref: () => (path: string) => `/t/acme${path}`,
    useTenantApiUrl: () => (path: string) => `/api/t/acme${path}`,
}));
jest.mock('next-intl', () => {
    const t = (key: string) => key;
    return { useLocale: () => 'bg', useTranslations: () => t };
});

import NewestNotificationCard from '@/app/t/[tenantSlug]/(app)/dashboard/NewestNotificationCard';
import NotificationsPage from '@/app/t/[tenantSlug]/(app)/notifications/page';
import { announceNotificationRead, onNotificationRead } from '@/lib/notifications-sync';

const row = (id: string, over: Record<string, unknown> = {}) => ({
    id, type: 'GENERAL', title: `Заглавие ${id}`, message: `Текст ${id}`, linkUrl: null, read: false, createdAt: '2026-12-30T08:00:00.000Z', ...over,
});
let list: unknown = [];
let status = 200;
let putStatus = 200;
const calls: Array<{ url: string; method: string }> = [];

beforeEach(() => {
    [list, status, putStatus] = [[], 200, 200];
    calls.length = 0;
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ url: String(url), method });
        const [body, code] = method === 'GET' ? [list, status] : [{ success: true }, putStatus];
        return { ok: code < 400, status: code, headers: new Headers({ 'content-type': 'application/json' }), json: async () => body, text: async () => JSON.stringify(body) } as Response;
    }) as unknown as typeof fetch;
});

const show = (ui: React.ReactElement) => render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>);
const reads = () => calls.filter((c) => c.method === 'GET').length;

describe('the newest one on «Табло»', () => {
    it('shows only the first of the list, read or not, and its title opens the list', async () => {
        list = [row('new', { read: true, linkUrl: '/t/acme/rent' }), row('old')];
        show(<NewestNotificationCard />);
        expect(await screen.findByText('Заглавие new')).toBeInTheDocument();
        expect(screen.queryByText('Заглавие old')).toBeNull();
        expect(within(screen.getByRole('heading', { name: 'title' })).getByRole('link')).toHaveAttribute('href', '/t/acme/notifications');
        expect(screen.getByRole('link', { name: /Текст new/ })).toHaveAttribute('href', '/t/acme/rent');
        // Already read: nothing to mark.
        expect(screen.queryByRole('button')).toBeNull();
    });

    it('says there are none, and never says so for a read that failed', async () => {
        const { unmount } = show(<NewestNotificationCard />);
        expect(await screen.findByText('noNotifications')).toBeInTheDocument();
        unmount();
        [list, status] = [{ error: { message: 'x' } }, 403];
        show(<NewestNotificationCard />);
        expect(await screen.findByText('loadError')).toBeInTheDocument();
        expect(screen.queryByText('noNotifications')).toBeNull();
    });
});

describe('«Известия»', () => {
    it('shows every title and text, and marks one read by the verb the route has', async () => {
        list = [row('a'), row('b')];
        show(<NotificationsPage />);
        expect(await screen.findByText('Заглавие a')).toBeInTheDocument();
        expect(screen.getByText('Текст b')).toBeInTheDocument();
        const heard = jest.fn();
        const stop = onNotificationRead('bell', heard);
        fireEvent.click(screen.getAllByRole('button', { name: 'markRead' })[0]);
        await waitFor(() => expect(screen.getAllByRole('button', { name: 'markRead' })).toHaveLength(1));
        expect(calls.filter((c) => c.method !== 'GET')).toEqual([{ url: '/api/t/acme/notifications/a', method: 'PUT' }]);
        await waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
        stop();
    });

    it('is unread again when the server refuses', async () => {
        [list, putStatus] = [[row('a')], 500];
        show(<NotificationsPage />);
        fireEvent.click(await screen.findByRole('button', { name: 'markRead' }));
        await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
        expect(await screen.findByRole('button', { name: 'markRead' })).toBeInTheDocument();
    });

    it('marks a row read when its link is followed', async () => {
        list = [row('a', { linkUrl: '/t/acme/rent' })];
        show(<NotificationsPage />);
        fireEvent.click(await screen.findByRole('link', { name: /Текст a/ }));
        await waitFor(() => expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1));
    });

    it('reads again when the bell marked one read, and not for its own', async () => {
        list = [row('a')];
        show(<NotificationsPage />);
        await screen.findByText('Заглавие a');
        const before = reads();
        await act(async () => announceNotificationRead('list'));
        expect(reads()).toBe(before);
        list = [row('a', { read: true })];
        await act(async () => announceNotificationRead('bell'));
        await waitFor(() => expect(screen.queryByRole('button', { name: 'markRead' })).toBeNull());
    });

    it('says a failed read failed, where it used to break the page', async () => {
        [list, status] = [{ error: { message: 'x' } }, 403];
        show(<NotificationsPage />);
        expect(await screen.findByText('loadError')).toBeInTheDocument();
    });
});
