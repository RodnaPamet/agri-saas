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
    useTenantContext: () => ({ tenantId: 'farm-1', tenantSlug: 'north' }),
}));
let pathname = '/a';
jest.mock('next/navigation', () => ({ usePathname: () => pathname }));

import { PushOptIn } from '@/components/pwa/PushOptIn';
import { PushAlertsCard } from '@/app/account/profile/PushAlertsCard';
import { PushSessionSync } from '@/components/pwa/PushSessionSync';

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/1';
const en = readCatalogue('en') as unknown as {
    pushOptIn: Record<string, string>;
    account: { pushAlerts: Record<string, string> };
};
const copy = en.pushOptIn;
const card = en.account.pushAlerts;
const DEVICE = '/api/account/push-device';
const FARM_ROUTE = '/api/t/north/push-subscriptions';
const USER_AGENT = navigator.userAgent;
const userAgent = (value: string) =>
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value });
const touchPoints = (value: number) =>
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value });

let subscription: object | null;
let farms: string[];
let fails: Set<string>;
/** A code owed to another farm: every person route refuses, a farm's own does not. */
let owesElsewhere: boolean;
let calls: { method: string; url: string; body: unknown }[];

const answer = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, headers: new Headers(), json: async () => body, clone() { return this; }, text: async () => JSON.stringify(body) }) as unknown as Response;

beforeEach(() => {
    subscription = { endpoint: ENDPOINT, toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'k', auth: 'a' } }) };
    farms = [];
    fails = new Set();
    owesElsewhere = false;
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
        if (owesElsewhere && url === DEVICE) return answer({ error: { code: 'MFA_REQUIRED', message: 'x' } }, 403);
        if (url === FARM_ROUTE) return answer({ ok: true });
        const { farmId } = JSON.parse(String(init.body)) as { farmId?: string };
        const named = farmId ? [farmId] : ['farm-1', 'farm-2'];
        if (method === 'PUT') farms = [...new Set([...farms, ...named])];
        if (method === 'DELETE') farms = farmId ? farms.filter((f) => f !== farmId) : [];
        return answer({ farms });
    }) as unknown as typeof fetch;
});

afterEach(() => {
    userAgent(USER_AGENT);
    touchPoints(0);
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
        url: DEVICE,
        body: { endpoint: ENDPOINT, farmId: 'farm-1' },
    });
});

it('stays on, and says so, when switching off fails', async () => {
    farms = ['farm-1'];
    fails.add(`DELETE${DEVICE}`);
    show();
    fireEvent.click(await screen.findByRole('button', { name: copy.turnOff }));
    expect(await screen.findByRole('alert')).toHaveTextContent(copy.turnOffFailed);
    expect(screen.getByRole('button', { name: copy.turnOff })).toBeEnabled();
});

it('switches on, and says so when that fails', async () => {
    fails.add(`PUT${DEVICE}`);
    show();
    fireEvent.click(await screen.findByRole('button', { name: copy.enableAlerts }));
    expect(await screen.findByRole('alert')).toHaveTextContent(copy.turnOnFailed);

    fails.clear();
    fireEvent.click(screen.getByRole('button', { name: copy.enableAlerts }));
    expect(await screen.findByText(copy.alertsOn)).toBeInTheDocument();
});

it('works in this farm while another farm still wants a code from this session', async () => {
    owesElsewhere = true;
    // Nothing in this browser yet, so nothing is asked on the way in.
    const made = subscription;
    subscription = null;
    show();
    const enable = await screen.findByRole('button', { name: copy.enableAlerts });
    subscription = made;
    fireEvent.click(enable);
    expect(await screen.findByText(copy.alertsOn)).toBeInTheDocument();
    expect(calls.at(-1)).toEqual({
        method: 'POST', url: FARM_ROUTE, body: { endpoint: ENDPOINT, keys: { p256dh: 'k', auth: 'a' } },
    });

    fireEvent.click(screen.getByRole('button', { name: copy.turnOff }));
    expect(await screen.findByRole('button', { name: copy.enableAlerts })).toBeEnabled();
    expect(calls.at(-1)).toEqual({ method: 'DELETE', url: FARM_ROUTE, body: { endpoint: ENDPOINT } });
});

it('does not turn to the farm’s route for any other refusal', async () => {
    fails.add(`PUT${DEVICE}`);
    show();
    fireEvent.click(await screen.findByRole('button', { name: copy.enableAlerts }));
    expect(await screen.findByRole('alert')).toHaveTextContent(copy.turnOnFailed);
    expect(calls.map((c) => c.url)).not.toContain(FARM_ROUTE);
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

describe('the same switch on the profile, for every farm', () => {
    // «ⓘ» beside the title only opens the explanation: it is not an action.
    const actions = () => screen.queryAllByRole('button').filter((b) => !b.hasAttribute('aria-expanded'));
    const ONE = [{ id: 'farm-1', name: 'North' }];
    const TWO = [...ONE, { id: 'farm-2', name: 'South' }];
    const showCard = (mine = TWO, vapidPublicKey: string | null = 'AAAA') =>
        render(
            <NextIntlClientProvider locale="en" messages={en as never}>
                <PushAlertsCard farms={mine} vapidPublicKey={vapidPublicKey} />
            </NextIntlClientProvider>,
        );

    it('switches every farm on and off, naming no farm', async () => {
        showCard();
        fireEvent.click(await screen.findByRole('button', { name: copy.enableAlerts }));
        expect(await screen.findByText(card.onAll)).toBeInTheDocument();
        expect(calls.at(-1)).toEqual({
            method: 'PUT', url: DEVICE, body: { endpoint: ENDPOINT, keys: { p256dh: 'k', auth: 'a' } },
        });

        fireEvent.click(screen.getByRole('button', { name: copy.turnOff }));
        expect(await screen.findByRole('button', { name: copy.enableAlerts })).toBeEnabled();
        expect(calls.at(-1)).toEqual({ method: 'DELETE', url: DEVICE, body: { endpoint: ENDPOINT } });
    });

    it('names the farms that are missing and offers to add them', async () => {
        farms = ['farm-1'];
        showCard();
        expect(await screen.findByText(card.onSome.replace('{farms}', 'South'))).toBeInTheDocument();
        expect(screen.getByRole('button', { name: copy.turnOff })).toBeEnabled();

        fails.add(`PUT${DEVICE}`);
        fireEvent.click(screen.getByRole('button', { name: card.addMissing }));
        expect(await screen.findByRole('alert')).toHaveTextContent(copy.turnOnFailed);
        // Still on for the first farm, so it can still be switched off.
        expect(screen.getByRole('button', { name: copy.turnOff })).toBeEnabled();

        fails.clear();
        fireEvent.click(screen.getByRole('button', { name: card.addMissing }));
        expect(await screen.findByText(card.onAll)).toBeInTheDocument();
    });

    it('is still on, and can be switched off, when only a former farm is registered', async () => {
        farms = ['farm-left'];
        showCard(ONE);
        expect(await screen.findByRole('button', { name: copy.turnOff })).toBeEnabled();
    });

    it('says how to allow what the browser blocks, and offers no dead button', async () => {
        Object.assign(window.Notification, { permission: 'denied' });
        showCard();
        expect(await screen.findByText(card.blocked)).toBeInTheDocument();
        expect(actions()).toEqual([]);
        expect(calls).toEqual([]);
    });

    const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)';
    const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.5 Safari/605.1.15';

    it.each([
        ['an old desktop browser', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0],
        ['a Mac', MAC, 0],
        ['Android', 'Mozilla/5.0 (Linux; Android 14) Mobile', 5],
    ])('says push is unsupported on %s, without advice for another device', async (_name, agent, touch) => {
        delete (window as unknown as { PushManager?: unknown }).PushManager;
        userAgent(agent);
        touchPoints(touch);
        showCard();
        expect(await screen.findByText(card.unsupported)).toBeInTheDocument();
        expect(card.unsupported).not.toMatch(/iPad|iPhone/);
    });

    it.each([
        ['Safari on an iPhone', `${IPHONE} Version/17.5 Mobile Safari/604.1`],
        ['Chrome on an iPhone', `${IPHONE} CriOS/126.0 Mobile Safari/604.1`],
        ['Firefox on an iPhone', `${IPHONE} FxiOS/127.0 Mobile Safari/605.1.15`],
        // An iPad says it is a Mac; only the touch screen tells them apart.
        ['an iPad', MAC],
    ])('says how to get it on %s', async (_name, agent) => {
        delete (window as unknown as { PushManager?: unknown }).PushManager;
        userAgent(agent);
        touchPoints(5);
        showCard();
        expect(await screen.findByText(card.installFirst)).toBeInTheDocument();
        expect(actions()).toEqual([]);
    });

    it('is not there without a server key, or for a person with no farm', async () => {
        const { container, rerender } = showCard(TWO, null);
        await act(async () => {});
        expect(container).toBeEmptyDOMElement();
        rerender(
            <NextIntlClientProvider locale="en" messages={en as never}>
                <PushAlertsCard farms={[]} vapidPublicKey="AAAA" />
            </NextIntlClientProvider>,
        );
        await act(async () => {});
        expect(container).toBeEmptyDOMElement();
        expect(calls).toEqual([]);
    });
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
