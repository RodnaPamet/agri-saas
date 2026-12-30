/**
 * «Вход с passkey от друго устройство»: the browser is asked to start with the
 * code another device scans, and what comes back is verified as any passkey is.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockStart = jest.fn();
const mockCapabilities = jest.fn();
const mockProviders = jest.fn();
const mockSignIn = jest.fn();

jest.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(),
    useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
}));
jest.mock('next-auth/react', () => ({
    getProviders: () => mockProviders(),
    signIn: (...args: unknown[]) => mockSignIn(...args),
}));
jest.mock('@simplewebauthn/browser', () => ({
    browserSupportsWebAuthn: () => true,
    getBrowserCapabilities: () => mockCapabilities(),
    startAuthentication: (...args: unknown[]) => mockStart(...args),
}));

import LoginPage from '@/app/login/page';
import messages from '../../messages/en/auth.json';

const M = messages.login;
const OPTIONS = { challenge: 'c', rpId: 'app.agrent.bg', userVerification: 'required' };
const here = () => screen.findByRole('button', { name: M.continueWithPasskey });
const elsewhere = () => screen.findByRole('button', { name: M.continueWithPasskeyElsewhere });

beforeEach(() => {
    jest.resetAllMocks();
    mockProviders.mockResolvedValue({ passkey: { id: 'passkey' } });
    mockCapabilities.mockResolvedValue({ hybridTransport: 'supported' });
    mockStart.mockResolvedValue({ id: 'credential' });
    // Refused, so the page stays: jsdom cannot navigate.
    mockSignIn.mockResolvedValue({ error: 'CredentialsSignin' });
    global.fetch = jest.fn(async (url: string) => ({
        ok: true,
        json: async () => (url === '/api/auth/passkey/options' ? { challengeId: 'ch', options: OPTIONS } : {}),
    })) as never;
});

it('asks the browser for the code, and sends the answer to the passkey provider', async () => {
    render(<LoginPage />);
    fireEvent.click(await elsewhere());
    await waitFor(() => expect(mockSignIn).toHaveBeenCalled());
    expect(mockStart).toHaveBeenCalledWith({ optionsJSON: { ...OPTIONS, hints: ['hybrid'] } });
    expect(mockSignIn).toHaveBeenCalledWith(
        'passkey',
        expect.objectContaining({ challengeId: 'ch', response: JSON.stringify({ id: 'credential' }) }),
    );
    expect(await screen.findByText(M.passkeyFailed)).toBeInTheDocument();
});

it('leaves the ordinary button as it was', async () => {
    render(<LoginPage />);
    fireEvent.click(await here());
    await waitFor(() => expect(mockStart).toHaveBeenCalledWith({ optionsJSON: OPTIONS }));
    await screen.findByText(M.passkeyFailed);
});

it('says what the other device needs', async () => {
    render(<LoginPage />);
    expect(await elsewhere()).toHaveAccessibleDescription(M.passkeyElsewhereHint);
});

it('says nothing when the person closes the code', async () => {
    mockStart.mockRejectedValue(Object.assign(new Error('closed'), { name: 'NotAllowedError' }));
    render(<LoginPage />);
    const button = await elsewhere();
    fireEvent.click(button);
    await waitFor(() => expect(mockStart).toHaveBeenCalled());
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByText(M.passkeyFailed)).not.toBeInTheDocument();
});

it('is not offered where the browser says it cannot', async () => {
    mockCapabilities.mockResolvedValue({ hybridTransport: 'unsupported' });
    render(<LoginPage />);
    await here();
    expect(screen.queryByRole('button', { name: M.continueWithPasskeyElsewhere })).not.toBeInTheDocument();
});

it.each([
    ['does not say', () => mockCapabilities.mockResolvedValue({ hybridTransport: 'unknown' })],
    ['fails to answer', () => mockCapabilities.mockRejectedValue(new Error('no'))],
])('is offered where the browser %s', async (_name, arrange) => {
    arrange();
    render(<LoginPage />);
    expect(await elsewhere()).toBeInTheDocument();
});

it('is not offered where the server has no passkeys', async () => {
    mockProviders.mockResolvedValue({ google: { id: 'google' } });
    mockCapabilities.mockResolvedValue({ hybridTransport: 'supported' });
    render(<LoginPage />);
    await waitFor(() => expect(mockCapabilities).toHaveBeenCalled());
    await screen.findByRole('button', { name: M.continueWithGoogle });
    expect(screen.queryByRole('button', { name: M.continueWithPasskeyElsewhere })).not.toBeInTheDocument();
});
