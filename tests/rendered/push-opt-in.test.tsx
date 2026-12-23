/**
 * @jest-environment jsdom
 *
 * The alerts switch shows the server's answer for THIS person and farm, never
 * the bare fact that the browser holds a subscription.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import { readCatalogue } from '../helpers/catalogue';

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantContext: () => ({ tenantId: 'farm-1' }),
}));
let pathname = '/a';
jest.mock('next/navigation', () => ({ usePathname: () => pathname }));

import { PushOptIn } from '@/components/pwa/PushOptIn';
import { PushSessionSync } from '@/components/pwa/PushSessionSync';

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/1';
const en = readCatalogue('en') as unknown as { pushOptIn: Record<string, string> };
const copy = en.pushOptIn;

let subscription: object | null;
let farms: string[];
let fails: Set<string>;
let calls: { method: string; url: string; body: unknown }[];

const answer = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, headers: new Headers(), json: async () => body, clone() { return this; }, text: async () => JSON.stringify(body) }) as unknown as Response;

beforeEach(() => {
    subscription = { endpoint: ENDPOINT, toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'k', auth: 'a' } }) };
    farms = [];
    fails = new Set();
    calls = [];
    pathname = '/a';
    const reg = {
        pushManager: {
            getSubscription: async () => subscription,
            subscribe: async () => subscription,
        },
    };
    Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: { getRegistration: async () => reg, ready: Promise.resolve(reg) },
    });
    Object.assign(window, {
        PushManager: class {},
        Notification: { permission: 'granted', requestPermission: async () => 'granted' },
    });
    global.fetch = jest.fn(async (url: string, init: RequestInit) => {
        const method = init.method ?? 'GET';
        calls.push({ method, url, body: JSON.parse(String(init.body)) });
        if (fails.has(method + url)) return answer({ error: { code: 'X', message: 'x' } }, 500);
        return answer(url === '/api/account/push-device' ? { farms } : { ok: true, id: '1' });
    }) as unknown as typeof fetch;
});

afterEach(() => {
    delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
    delete (window as unknown as { PushManager?: unknown }).PushManager;
    delete (window as unknown as { Notification?: unknown }).Notification;
});

const show = () =>
    render(
        <NextIntlClientProvider locale="en" messages={en as never}>
            <PushOptIn vapidPublicKey="AAAA" />
        </NextIntlClientProvider>,
    );

it('is off when the browser is subscribed for another person or farm', async () => {
    farms = ['farm-2'];
    show();
    expect(await screen.findByRole('button', { name: copy.enableAlerts })).toBeEnabled();
    expect(screen.queryByText(copy.alertsOn)).toBeNull();
});

it('is on for this farm, and the off switch removes this farm’s registration', async () => {
    farms = ['farm-1'];
    show();
    expect(await screen.findByText(copy.alertsOn)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: copy.turnOff }));

    expect(await screen.findByRole('button', { name: copy.enableAlerts })).toBeEnabled();
    expect(calls).toContainEqual({
        method: 'DELETE',
        url: '/api/t/acme/push-subscriptions',
        body: { endpoint: ENDPOINT },
    });
});

it('stays on, and says so, when switching off fails', async () => {
    farms = ['farm-1'];
    fails.add('DELETE/api/t/acme/push-subscriptions');
    show();
    fireEvent.click(await screen.findByRole('button', { name: copy.turnOff }));
    expect(await screen.findByRole('alert')).toHaveTextContent(copy.turnOffFailed);
    expect(screen.getByRole('button', { name: copy.turnOff })).toBeEnabled();
});

it('switches on, and says so when that fails', async () => {
    fails.add('POST/api/t/acme/push-subscriptions');
    show();
    fireEvent.click(await screen.findByRole('button', { name: copy.enableAlerts }));
    expect(await screen.findByRole('alert')).toHaveTextContent(copy.turnOnFailed);

    fails.clear();
    fireEvent.click(screen.getByRole('button', { name: copy.enableAlerts }));
    expect(await screen.findByText(copy.alertsOn)).toBeInTheDocument();
});

it('claims neither on nor off when the server cannot be asked, and asks again online', async () => {
    farms = ['farm-1'];
    fails.add('POST/api/account/push-device');
    show();
    expect(await screen.findByText(copy.statusUnknown)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();

    fails.clear();
    act(() => void window.dispatchEvent(new Event('online')));
    expect(await screen.findByText(copy.alertsOn)).toBeInTheDocument();
});

describe('PushSessionSync', () => {
    it('asks nothing for a browser with no subscription, or with nobody signed in', async () => {
        const { rerender } = render(<PushSessionSync userId={null} />);
        subscription = null;
        rerender(<PushSessionSync userId="u1" />);
        await act(async () => {});
        expect(calls).toEqual([]);
    });

    it('syncs once per person, and tries again on the next page if unanswered', async () => {
        fails.add('POST/api/account/push-device');
        const { rerender } = render(<PushSessionSync userId="u1" />);
        await waitFor(() => expect(calls).toHaveLength(1));
        await act(async () => {});

        fails.clear();
        pathname = '/b';
        rerender(<PushSessionSync userId="u1" />);
        await waitFor(() => expect(calls).toHaveLength(2));
        await act(async () => {});

        pathname = '/c';
        rerender(<PushSessionSync userId="u1" />);
        await act(async () => {});
        expect(calls).toHaveLength(2);
        expect(calls[1]).toMatchObject({ url: '/api/account/push-device', body: { endpoint: ENDPOINT } });
    });
});
