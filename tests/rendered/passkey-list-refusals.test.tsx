/** The passkey list says what a refusal says, and offers the way on (#3741). */
import { fireEvent, render, screen } from '@testing-library/react';

jest.mock('next/navigation', () => ({ useRouter: () => ({ back: jest.fn(), push: jest.fn() }) }));
jest.mock('@simplewebauthn/browser', () => ({
    browserSupportsWebAuthn: () => true,
    startRegistration: async () => ({ id: 'x' }),
}));

import { PasskeyList } from '@/app/account/security/PasskeyList';
import { restoreViewport, setViewport } from './viewport';
import messages from '../../messages/en/app.json';

const M = messages.account.security;
const row = { id: 'pk', name: 'iPhone', deviceType: 'multiDevice', createdAt: '2026-12-01T10:00:00Z', lastUsedAt: null };
const refuse = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
const OLD = refuse(403, 'RECENT_SIGN_IN_REQUIRED', 'Sign in again to change how you sign in.');

function server(answers: Record<string, { status: number; body: unknown }>) {
    global.fetch = jest.fn(async (url: string, init: RequestInit = {}) => {
        const key = `${init.method ?? 'GET'} ${url.replace('/api/account/passkeys', '')}`;
        const { status, body } = answers[key] ?? { status: 200, body: { passkeys: [row] } };
        return { ok: status < 400, status, json: async () => body } as Response;
    }) as never;
    render(<PasskeyList />);
}
const removeIt = async () => {
    fireEvent.click(await screen.findByRole('button', { name: M.passkeys.remove }));
    fireEvent.click(await screen.findByRole('button', { name: M.passkeys.confirmAction }));
};
const signInAgain = () => screen.queryByRole('link', { name: M.signInMethods.signInAgain });

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(restoreViewport);

    it('adding from an old session offers to sign in again and come back', async () => {
        server({ 'POST /options': OLD });
        fireEvent.click(await screen.findByRole('button', { name: M.passkeys.add }));
        await screen.findByText(OLD.body.error.message);
        expect(signInAgain()).toHaveAttribute('href', '/login?next=/account/security');
    });

    it('so does removing', async () => {
        server({ 'DELETE /pk': OLD });
        await removeIt();
        await screen.findByText(OLD.body.error.message);
        expect(signInAgain()).toBeInTheDocument();
    });

    it('the last way in is explained, without that offer', async () => {
        server({ 'DELETE /pk': refuse(409, 'LAST_SIGN_IN_METHOD', 'This is your only way to sign in.') });
        await removeIt();
        await screen.findByText('This is your only way to sign in.');
        expect(signInAgain()).not.toBeInTheDocument();
    });
});
