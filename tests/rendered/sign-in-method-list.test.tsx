/**
 * «Вход с Google и Apple» (#3741): coming back from the provider, moving from
 * an empty account, removing, and signing in again first.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('next/navigation', () => ({ useRouter: () => ({ back: jest.fn(), push: jest.fn() }) }));

import { SignInMethodList } from '@/app/account/security/SignInMethodList';
import { restoreViewport, setViewport } from './viewport';
import messages from '../../messages/en/app.json';

const M = messages.account.security.signInMethods;
const named = (s: string, provider: string) => s.replaceAll('{provider}', provider).replace('{days}', '30');

interface Call { url: string; method: string; body: unknown }
let calls: Call[];
let answers: Array<{ status: number; body: unknown }>;
let list: { signedInRecently: boolean; methods: object[] };

const method = (provider: string, over: object = {}) => ({
    provider, connected: false, canDisconnect: false, connectableOnWeb: true, connectableInApp: true, ...over,
});

beforeEach(() => {
    calls = [];
    answers = [];
    list = { signedInRecently: true, methods: [method('google', { connected: true, canDisconnect: true }), method('apple')] };
    global.fetch = jest.fn(async (url: string, init: RequestInit = {}) => {
        const verb = init.method ?? 'GET';
        if (verb !== 'GET') calls.push({ url, method: verb, body: init.body ? JSON.parse(String(init.body)) : null });
        const { status, body } = verb === 'GET' ? { status: 200, body: list } : answers.shift()!;
        return { ok: status < 400, status, json: async () => body } as Response;
    }) as never;
    window.history.replaceState(null, '', '/account/security');
});

const show = () => render(<SignInMethodList graceDays={30} />);

const COMPLETE = '/api/account/sign-in-methods/connect/complete';

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(restoreViewport);

    it('spends the returned code once and cleans the address', async () => {
        window.history.replaceState(null, '', '/account/security?connect_code=abc&connect_provider=apple');
        answers = [{ status: 200, body: { provider: 'apple', outcome: 'connected', otherAccountErasesAt: null } }];
        show();
        await screen.findByText(named(M.doneConnected, 'Apple'));
        expect(calls).toEqual([{ url: COMPLETE, method: 'POST', body: { code: 'abc', move: false } }]);
        expect(window.location.search).toBe('');
    });

    it('asks before moving from an empty account, and moves with the same code', async () => {
        window.history.replaceState(null, '', '/account/security?connect_code=abc&connect_provider=apple');
        answers = [
            { status: 409, body: { error: { code: 'IDENTITY_ON_EMPTY_ACCOUNT', message: 'x' } } },
            { status: 200, body: { provider: 'apple', outcome: 'moved', otherAccountErasesAt: '2027-01-22T10:00:00.000Z' } },
        ];
        show();
        await screen.findAllByText(named(M.moveBody, 'Apple'));
        expect(calls).toHaveLength(1);
        fireEvent.click(screen.getByRole('button', { name: named(M.moveConfirm, 'Apple') }));
        await screen.findByText(/The empty account will be deleted on/);
        expect(calls[1].body).toEqual({ code: 'abc', move: true });
    });

    it('shows the server’s sentence when the other account is in use', async () => {
        window.history.replaceState(null, '', '/account/security?connect_code=abc&connect_provider=google');
        answers = [{ status: 409, body: { error: { code: 'IDENTITY_ON_ACTIVE_ACCOUNT', message: 'We cannot combine them.' } } }];
        show();
        await screen.findByText('We cannot combine them.');
        expect(screen.queryByText(named(M.moveTitle, 'Google'))).not.toBeInTheDocument();
    });

    it.each([['cancelled', M.cancelled], ['expired', M.expired], ['<b>x', M.failed]])(
        'says what happened when the provider step ended in %s',
        async (error, text) => {
            window.history.replaceState(null, '', `/account/security?connect_error=${encodeURIComponent(error)}`);
            show();
            await screen.findByText(text);
            expect(calls).toEqual([]);
        },
    );

    it('removes after a confirmation', async () => {
        answers = [{ status: 200, body: { sessionsRevoked: 1 } }];
        show();
        fireEvent.click(await screen.findByRole('button', { name: M.remove }));
        expect(calls).toEqual([]);
        fireEvent.click(await screen.findByRole('button', { name: named(M.removeConfirm, 'Google') }));
        await screen.findByText(named(M.doneRemoved, 'Google'));
        expect(calls).toEqual([{ url: '/api/account/sign-in-methods/google', method: 'DELETE', body: null }]);
    });

    it('offers no removal for the last way in', async () => {
        list.methods = [method('google', { connected: true })];
        show();
        await screen.findByText(M.last);
        expect(screen.queryByRole('button', { name: M.remove })).not.toBeInTheDocument();
    });

    it('an old session signs in again first, and comes back here', async () => {
        list.signedInRecently = false;
        show();
        const again = await screen.findByRole('link', { name: M.signInAgain });
        expect(again).toHaveAttribute('href', '/login?next=/account/security');
        await waitFor(() => expect(screen.getByRole('button', { name: named(M.connect, 'Apple') })).toBeDisabled());
    });
});
