/**
 * «Моите устройства» on the account Security screen (#3271).
 *
 * The routes without this screen would be a capability nothing mounts, which
 * is the shape `pages-are-reachable` exists for and which #2844 and #3030 each
 * cost. So the screen is part of the deliverable, and these are the properties
 * a farmer actually depends on:
 *
 *   · the device they are holding is LABELLED, and no row is labelled when the
 *     server marks none;
 *   · signing out another device asks first, then leaves this one alone;
 *   · signing out THIS device navigates away, because every cached render
 *     belongs to a session that no longer exists;
 *   · a failed refresh does not blank the list — an empty device list claims
 *     "you are signed in nowhere", which is never true of the session asking.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

/**
 * `<ConfirmDialog>` renders through `<Modal>`, which calls `useRouter()` — and
 * jsdom has no app router mounted, so without this every confirm case fails
 * inside the primitive rather than on anything this suite is about.
 */
jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(),
        replace: jest.fn(),
        refresh: jest.fn(),
        back: jest.fn(),
        forward: jest.fn(),
        prefetch: jest.fn(),
    }),
    usePathname: () => '/account/security',
    useSearchParams: () => new URLSearchParams(),
}));

jest.mock('next-intl', () => ({
    useLocale: () => 'bg',
    // The key, so an assertion names the catalogue entry rather than prose a
    // copy edit would break. Interpolations are appended so a missing
    // parameter is visible.
    useTranslations: (ns: string) => (key: string, vars?: Record<string, unknown>) =>
        vars ? `${ns}.${key}:${Object.values(vars).join('|')}` : `${ns}.${key}`,
}));

const purgeMock = jest.fn(async () => undefined);
jest.mock('@/lib/auth/sign-out', () => ({ purgeDeviceCaches: () => purgeMock() }));

import { DeviceList } from '@/app/account/security/DeviceList';
import { mobileOnly, restoreViewport } from './viewport';

/**
 * `<Modal>` mounts its title and footer TWICE under jsdom — the phone drawer
 * and the dialog both render, which is the "scope your locator, a duplicate
 * can match" rule this repo already applies to Next's streaming duplicates. So
 * every query INTO the dialog is an AllBy variant and asserts a non-empty
 * match rather than exactly one.
 */
async function dialogTitle(key: string) {
    const found = await screen.findAllByText(`account.security.devices.${key}`);
    expect(found.length).toBeGreaterThan(0);
    return found[0];
}

function confirmButton() {
    const buttons = screen.getAllByRole('button', { name: 'account.security.devices.confirmAction' });
    expect(buttons.length).toBeGreaterThan(0);
    return buttons[0];
}

const THIS_DEVICE = 'sid-this';
const TABLET = 'sid-tablet';

function session(sessionId: string, over: Record<string, unknown> = {}) {
    return {
        sessionId,
        current: false,
        tenantId: 'tenant-1',
        ipAddress: '81.161.0.0',
        userAgent: `UA-${sessionId}`,
        createdAt: '2026-12-01T08:00:00.000Z',
        lastActiveAt: '2026-12-07T09:00:00.000Z',
        expiresAt: '2026-12-15T08:00:00.000Z',
        ...over,
    };
}

let fetchMock: jest.Mock;

function listOf(sessions: unknown[]) {
    return { ok: true, json: async () => ({ sessions }) };
}

beforeEach(() => {
    purgeMock.mockClear();
    // Stated, not inherited: this screen has no viewport branch, and a phone
    // is the device somebody reaches for when another one is lost.
    mobileOnly('the device list has no viewport branch, and a phone is where it is read');
    fetchMock = jest.fn().mockResolvedValue(
        listOf([session(THIS_DEVICE, { current: true }), session(TABLET)]),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(restoreViewport);

async function mounted() {
    const view = render(<DeviceList />);
    await waitFor(() => expect(screen.getByText(`UA-${TABLET}`)).toBeInTheDocument());
    return view;
}

it('labels the device making the request, and only that one', async () => {
    await mounted();
    const badges = screen.getAllByText('account.security.devices.thisDevice');
    expect(badges).toHaveLength(1);
    // The badge sits with the current session's own row, not merely somewhere
    // on the page — a count alone would pass with it on the wrong device.
    expect(badges[0].closest('li')).toHaveTextContent(`UA-${THIS_DEVICE}`);
});

it('labels NO row when the server marks none', async () => {
    // A pre-Epic-C.3 session or the legacy cookie. Marking the wrong device on
    // a security screen is worse than marking none.
    fetchMock.mockResolvedValue(listOf([session(THIS_DEVICE), session(TABLET)]));
    await mounted();
    expect(screen.queryByText('account.security.devices.thisDevice')).toBeNull();
});

it('asks before signing another device out, and sends its id', async () => {
    const user = userEvent.setup();
    await mounted();
    const row = screen.getByText(`UA-${TABLET}`).closest('li') as HTMLElement;

    await user.click(row.querySelector('button') as HTMLElement);
    // The confirm step is what makes this not a fire-and-forget DELETE.
    expect(await dialogTitle('confirmTitle')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1); // still only the initial list

    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ revoked: true, sessionId: TABLET }) });
    fetchMock.mockResolvedValueOnce(listOf([session(THIS_DEVICE, { current: true })]));
    await user.click(confirmButton());

    await waitFor(() => {
        const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE');
        expect(call).toBeDefined();
        expect(JSON.parse(call![1].body)).toEqual({ sessionId: TABLET });
    });
    // And the list reloads, so the signed-out device stops being offered.
    await waitFor(() => expect(screen.queryByText(`UA-${TABLET}`)).toBeNull());
    expect(screen.getByText(`UA-${THIS_DEVICE}`)).toBeInTheDocument();
});

it('does nothing at all when the confirm is dismissed', async () => {
    const user = userEvent.setup();
    await mounted();
    const row = screen.getByText(`UA-${TABLET}`).closest('li') as HTMLElement;
    await user.click(row.querySelector('button') as HTMLElement);
    await dialogTitle('confirmTitle');

    // Through the dialog's own Cancel, which is the control a person uses —
    // Escape is the primitive's business and dismissing that way left the
    // drawer copy mounted under jsdom, which would make this assert the
    // harness rather than the screen.
    await user.click(screen.getAllByRole('button', { name: 'common.cancel' })[0]);
    await waitFor(() =>
        expect(screen.queryAllByText('account.security.devices.confirmTitle')).toHaveLength(0),
    );
    // A revoke cannot be undone, so the dialog is the only chance to stop it.
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
    expect(screen.getByText(`UA-${TABLET}`)).toBeInTheDocument();
});

it('offers a different sentence for signing THIS device out', async () => {
    const user = userEvent.setup();
    await mounted();
    const row = screen.getByText(`UA-${THIS_DEVICE}`).closest('li') as HTMLElement;
    await user.click(row.querySelector('button') as HTMLElement);
    // «You will be signed out here» rather than «that device will be signed
    // out» — the same action with a consequence for the reader.
    expect(await dialogTitle('confirmSelfTitle')).toBeInTheDocument();
});

it('keeps the rows on screen when a sign-out fails', async () => {
    const user = userEvent.setup();
    await mounted();
    const row = screen.getByText(`UA-${TABLET}`).closest('li') as HTMLElement;
    await user.click(row.querySelector('button') as HTMLElement);
    await dialogTitle('confirmTitle');

    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    await user.click(confirmButton());

    await waitFor(() =>
        expect(screen.getByText('account.security.devices.revokeFailed')).toBeInTheDocument(),
    );
    // BOTH rows are still on screen. An empty device list reads as "you are
    // signed in nowhere", which is never true of the session asking — and
    // dropping the row the call failed to revoke would say it had worked.
    expect(screen.getByText(`UA-${TABLET}`)).toBeInTheDocument();
    expect(screen.getByText(`UA-${THIS_DEVICE}`)).toBeInTheDocument();
});

it('says so when the list itself cannot be loaded', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(<DeviceList />);
    await waitFor(() =>
        expect(screen.getByText('account.security.devices.loadFailed')).toBeInTheDocument(),
    );
    // Not an EmptyState: "no devices" would be a claim, and this is an absence
    // of knowledge.
    expect(screen.queryByText('account.security.devices.emptyTitle')).toBeNull();
});

it('names an unrecognised client rather than showing a blank row', async () => {
    fetchMock.mockResolvedValue(listOf([session(TABLET, { userAgent: null, ipAddress: null })]));
    render(<DeviceList />);
    await waitFor(() =>
        expect(screen.getByText('account.security.devices.unknownDevice')).toBeInTheDocument(),
    );
    expect(screen.getByText('account.security.devices.addressUnknown')).toBeInTheDocument();
});

it('signing THIS device out clears what it cached; another device does not', async () => {
    const user = userEvent.setup();
    await mounted();
    const revoke = async (id: string) => {
        const row = screen.getByText(`UA-${id}`).closest('li') as HTMLElement;
        await user.click(row.querySelector('button') as HTMLElement);
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ revoked: true, sessionId: id }) });
        await waitFor(() =>
            expect(
                screen.queryAllByRole('button', { name: 'account.security.devices.confirmAction' }).length,
            ).toBeGreaterThan(0),
        );
        await user.click(confirmButton());
        await waitFor(() =>
            expect(
                fetchMock.mock.calls.some(
                    ([, init]) => init?.method === 'DELETE' && init.body.includes(id),
                ),
            ).toBe(true),
        );
    };

    await revoke(TABLET);
    expect(purgeMock).not.toHaveBeenCalled();
    await waitFor(() =>
        expect(screen.queryAllByText('account.security.devices.confirmTitle')).toHaveLength(0),
    );
    await revoke(THIS_DEVICE);
    await waitFor(() => expect(purgeMock).toHaveBeenCalledTimes(1));
});
