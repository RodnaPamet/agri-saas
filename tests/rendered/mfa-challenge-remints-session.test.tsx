/**
 * #3212 — a correct MFA code re-mints the session cookie before navigating.
 *
 * Nothing re-minted it: the page navigated on success expecting "the JWT will
 * be refreshed on next request", which it is not without a SessionProvider. The
 * Edge then read the old cookie, still saw the farm as owed a factor, and sent
 * the person back to the challenge after every correct code.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mockSignOut = jest.fn(async () => undefined) as jest.Mock;
let verifyStatus = 200;

jest.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('next=/t/farm/dashboard') }));
jest.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
jest.mock('next-auth/react', () => ({
    getCsrfToken: jest.fn(async () => 'csrf-1'),
    signOut: (...a: unknown[]) => mockSignOut(...a),
}));
let href = '';
jest.mock('@/lib/navigation/full-page', () => ({ goToFullPage: (url: string) => { href = url; } }));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantContext: () => ({ tenantId: 't-farm' }),
    useTenantApiUrl: () => (p: string) => `/api/t/farm${p}`,
    useTenantHref: () => (p: string) => `/t/farm${p}`,
}));

import MfaChallengePage from '@/app/t/[tenantSlug]/(app)/auth/mfa/page';

const calls: Array<{ url: string; init?: RequestInit }> = [];
// What the enrolment read says this session owes, and what a re-mint answers.
let owedHere: boolean | undefined = undefined;
let remintSession: { status: number; body: unknown } = { status: 200, body: { user: { mfaPendingTenantIds: [] } } };

beforeEach(() => {
    calls.length = 0;
    verifyStatus = 200;
    owedHere = undefined;
    remintSession = { status: 200, body: { user: { mfaPendingTenantIds: [] } } };
    mockSignOut.mockClear();
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        const u = String(url);
        const body = u.endsWith('/security/mfa/enroll')
            ? { isVerified: true, ...(owedHere === undefined ? {} : { secondFactorOwed: owedHere }) }
            : u.endsWith('/challenge/verify') ? { success: true }
            : u === '/api/auth/session' ? remintSession.body : {};
        const status = u.endsWith('/challenge/verify') ? verifyStatus
            : u === '/api/auth/session' ? remintSession.status : 200;
        return { ok: status === 200, status, json: async () => body } as Response;
    }) as typeof fetch;
});

it('POSTs /api/auth/session with the CSRF token and a JSON body after a correct code', async () => {
    render(<MfaChallengePage />);
    const input = await screen.findByRole('textbox', { hidden: true }).catch(() => document.getElementById('mfa-challenge-input')!);
    fireEvent.change(input as HTMLElement, { target: { value: '123456' } });
    fireEvent.click(document.getElementById('mfa-challenge-submit')!);

    await waitFor(() => expect(calls.some((c) => c.url === '/api/auth/session')).toBe(true));
    const remint = calls.find((c) => c.url === '/api/auth/session')!;
    expect(remint.init?.method).toBe('POST');
    expect((remint.init?.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(remint.init?.body))).toEqual({ csrfToken: 'csrf-1', data: {} });
    // After the verify that cleared the factor, never before it.
    const order = calls.map((c) => c.url);
    expect(order.indexOf('/api/auth/session')).toBeGreaterThan(order.indexOf('/api/t/farm/security/mfa/challenge/verify'));
});

it('signs out to the login page when this session cannot record a second factor', async () => {
    verifyStatus = 401;
    render(<MfaChallengePage />);
    const input = await waitFor(() => document.getElementById('mfa-challenge-input')!);
    fireEvent.change(input, { target: { value: '123456' } });
    fireEvent.click(document.getElementById('mfa-challenge-submit')!);

    await waitFor(() => expect(mockSignOut).toHaveBeenCalledWith({ callbackUrl: '/login', redirect: false }));
    // No code would ever clear it, so it must not look like a wrong one.
    expect(calls.some((c) => c.url === '/api/auth/session')).toBe(false);
});

describe('a hold the cookie still carries after the farm stopped asking', () => {
    beforeEach(() => {
        href = '';
    });
    const remints = () => calls.filter((c) => c.url === '/api/auth/session').length;

    it('re-mints once and continues to next when the server says nothing is owed', async () => {
        owedHere = false;
        render(<MfaChallengePage />);
        await waitFor(() => expect(href).toBe('/t/farm/dashboard'));
        expect(remints()).toBe(1);
    });

    it('stays on the page, with no second re-mint, when the re-mint does not clear the farm', async () => {
        owedHere = false;
        remintSession = { status: 200, body: { user: { mfaPendingTenantIds: ['t-farm'] } } };
        render(<MfaChallengePage />);
        await waitFor(() => expect(document.getElementById('mfa-challenge-input')).not.toBeNull());
        await waitFor(() => expect(remints()).toBe(1));
        expect(href).toBe('');
    });

    it('stays on the page when the re-mint itself fails', async () => {
        owedHere = false;
        remintSession = { status: 500, body: null };
        render(<MfaChallengePage />);
        await waitFor(() => expect(remints()).toBe(1));
        expect(href).toBe('');
        expect(document.getElementById('mfa-challenge-input')).not.toBeNull();
    });

    it('a code that is really owed does not re-mint before one is typed', async () => {
        owedHere = true;
        render(<MfaChallengePage />);
        await waitFor(() => expect(calls.some((c) => c.url.endsWith('/security/mfa/enroll'))).toBe(true));
        expect(remints()).toBe(0);
        expect(href).toBe('');
    });
});
