/**
 * «Google and Apple only» on the server (OD71): while the password form is
 * hidden, no route gives an account a password. Unset, all of them work.
 */
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

import { NextRequest } from 'next/server';

const touched = jest.fn();
jest.mock('@/lib/prisma', () => {
    const db = new Proxy({}, { get: (_t, model) => (model === 'then' ? undefined : touched(String(model))) });
    return { __esModule: true, default: db, prisma: db };
});
const issue = jest.fn(async () => undefined);
const consume = jest.fn(async () => ({ ok: true }));
const hasPassword = jest.fn(async () => false);
jest.mock('@/lib/auth/password-management', () => ({
    issuePasswordReset: (...a: unknown[]) => issue(...(a as [])),
    consumePasswordReset: (...a: unknown[]) => consume(...(a as [])),
    accountHasPassword: (...a: unknown[]) => hasPassword(...(a as [])),
}));
const verificationMail = jest.fn(async () => undefined);
jest.mock('@/lib/auth/email-verification', () => ({
    exchangeVerificationForPasswordReset: async () => null,
    issueEmailVerification: (...a: unknown[]) => verificationMail(...(a as [])),
}));
jest.mock('@/lib/auth/suspension-page', () => ({ redirectIfSuspended: async () => undefined }));
jest.mock('@/lib/security/password-check', () => ({ checkPasswordAgainstHIBP: async () => ({ breached: false }) }));
jest.mock('@/lib/http/run-after-response', () => ({ runAfterResponse: (_n: string, fn: () => unknown) => fn() }));

const session: { user: Record<string, unknown> | null } = { user: null };
jest.mock('@/auth', () => ({ auth: async () => (session.user ? { user: session.user } : null) }));
jest.mock('@/lib/feature-flags', () => ({ isFeatureEnabled: async () => true }));
jest.mock('@/app-layer/usecases/account-erasure', () => ({
    DELETION_GRACE_DAYS: 30,
    getAccountDeletionState: async () => ({}),
}));
jest.mock('@/app-layer/usecases/apple-link', () => ({ appleLinkState: async () => ({ canEndOnWeb: false }) }));
jest.mock('next-intl/server', () => ({ getTranslations: async () => (k: string) => k }));
jest.mock('next/navigation', () => ({
    redirect: (to: string) => {
        throw new Error(`redirect ${to}`);
    },
    notFound: () => {
        throw new Error('notFound');
    },
}));
jest.mock('@/app/start/FarmWizard', () => ({ FarmWizard: function FarmWizard() { return null; } }));
for (const section of ['ChangePasswordForm', 'DataExportSection', 'DeleteAccountSection', 'DeviceList', 'PasskeyList']) {
    jest.doMock(`@/app/account/security/${section}`, () => ({ [section]: { section } }));
}

import { blankNonCode } from '../helpers/blank-non-code';
import { collectTrackedFiles } from '../helpers/collect-files';

const ROUTES = {
    'register/start': { email: 'a@example.test', password: 'short', name: 'A' },
    'register/verify': { email: 'a@example.test', code: '123456', password: 'short' },
    'forgot-password': { email: 'a@example.test' },
    'reset-password': { token: 't', newPassword: 'a long enough password' },
} as const;

async function call(route: keyof typeof ROUTES): Promise<{ status: number; code?: string }> {
    const { POST } = await import(`@/app/api/auth/${route}/route`);
    const res: Response = await POST(
        new NextRequest(`http://localhost/api/auth/${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(ROUTES[route]),
        }),
        { params: Promise.resolve({}) },
    );
    const body = (await res.json()) as { error?: { code?: string } };
    return { status: res.status, code: body.error?.code };
}

const before = process.env.AUTH_CREDENTIALS_UI_HIDDEN;
const closed = (value: string | undefined) => {
    if (value === undefined) delete process.env.AUTH_CREDENTIALS_UI_HIDDEN;
    else process.env.AUTH_CREDENTIALS_UI_HIDDEN = value;
};
beforeEach(() => {
    jest.clearAllMocks();
    session.user = null;
});
afterAll(() => closed(before));

describe('the routes that give an account a password', () => {
    it.each(Object.keys(ROUTES) as (keyof typeof ROUTES)[])('%s refuses, having read and sent nothing', async (route) => {
        closed('1');
        expect(await call(route)).toEqual({ status: 403, code: 'PASSWORD_ACCOUNTS_CLOSED' });
        expect(touched).not.toHaveBeenCalled();
        expect(issue).not.toHaveBeenCalled();
        expect(consume).not.toHaveBeenCalled();
    });

    it.each([undefined, '0'])('all answer as before when the flag is %s', async (value) => {
        closed(value);
        // The two registration bodies carry a password that is too short.
        expect((await call('register/start')).status).toBe(400);
        expect((await call('register/verify')).status).toBe(400);
        expect((await call('forgot-password')).status).toBe(200);
        expect((await call('reset-password')).status).toBe(200);
        expect(issue).toHaveBeenCalledTimes(1);
        expect(consume).toHaveBeenCalledTimes(1);
    });

    it('nor does anybody get the mail that leads to choosing one', async () => {
        touched.mockReturnValue({ findFirst: async () => ({ id: 'u1', emailVerified: null }) });
        const { POST } = await import('@/app/api/auth/verify-email/resend/route');
        const ask = async () => {
            const res = await POST(
                new NextRequest('http://localhost/api/auth/verify-email/resend', {
                    method: 'POST',
                    body: JSON.stringify({ email: 'a@example.test' }),
                }),
            );
            await new Promise((r) => setImmediate(r));
            return { status: res.status, body: await res.json() };
        };
        closed('1');
        const refused = await ask();
        expect(verificationMail).not.toHaveBeenCalled();
        closed(undefined);
        // The caller cannot tell the two apart.
        expect(await ask()).toEqual(refused);
        expect(verificationMail).toHaveBeenCalledTimes(1);
        touched.mockReset();
    });

    it('are all of them: every route that hashes or resets a password asks first', () => {
        // Each of these gives nobody a first password: changing one needs the
        // current one, and the seed runs only against staging.
        const ELSEWHERE = ['src/app/api/auth/change-password/route.ts', 'src/app/api/staging/seed/route.ts'];
        const code = (f: string) => blankNonCode(readFileSync(f, 'utf8'));
        const makers = collectTrackedFiles({ roots: ['src/app/api'], extensions: ['.ts'] })
            .map((f) => relative(process.cwd(), f))
            .filter((f) => /\b(hashPassword|consumePasswordReset|issuePasswordReset|changePassword|passwordHash:)/.test(code(f)));
        const unasked = makers.filter((f) => !/\bassertPasswordAccountsOpen\(\)/.test(code(f)));
        expect(unasked.sort()).toEqual(ELSEWHERE);
        expect(makers).toHaveLength(ELSEWHERE.length + Object.keys(ROUTES).length);
    });
});

describe('the pages', () => {
    it.each(['forgot-password', 'reset-password'])('%s leads to the sign-in page', async (page) => {
        const { default: Layout } = await import(`@/app/${page}/layout`);
        closed('1');
        expect(() => Layout({ children: 'form' })).toThrow('redirect /login?passwords=closed');
        closed(undefined);
        expect(Layout({ children: 'form' })).toBe('form');
    });

    const wizardProps = async () => (await (await import('@/app/start/page')).default({ searchParams: Promise.resolve({}) })).props;

    it('/start registers with a provider only where passwords are closed', async () => {
        closed('1');
        expect(await wizardProps()).toMatchObject({ providersOnly: true, startAtFarmType: false });
        closed(undefined);
        expect(await wizardProps()).toMatchObject({ providersOnly: false, startAtFarmType: false });
    });

    it.each([
        [{ accessPending: true, termsPending: true }, '/access-key?next=%2Fstart'],
        [{ termsPending: true, agePending: true }, '/accept-terms?next=%2Fstart'],
        [{ agePending: true }, '/confirm-age?next=%2Fstart'],
    ])('/start sends somebody who owes %j there first', async (owed, to) => {
        session.user = { id: 'u1', ...owed };
        await expect(wizardProps()).rejects.toThrow(`redirect ${to}`);
    });

    it('/start is the farm step for somebody who owes nothing', async () => {
        session.user = { id: 'u1' };
        expect(await wizardProps()).toMatchObject({ startAtFarmType: true });
    });

    it('the security page offers a password change to those who have one', async () => {
        session.user = { id: 'u1' };
        const { default: Page } = await import('@/app/account/security/page');
        const offered = async () => JSON.stringify(await Page()).length;
        closed('1');
        const without = await offered();
        hasPassword.mockResolvedValueOnce(true);
        const withOne = await offered();
        closed(undefined);
        expect(await offered()).toBe(withOne);
        expect(withOne).toBeGreaterThan(without);
    });
});
