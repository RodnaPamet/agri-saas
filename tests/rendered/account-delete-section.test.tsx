/**
 * «Изтриване на профила» on the account Security screen (owner decision
 * 2026-12-22). The properties a person depends on:
 *
 *   · what goes and what stays is the privacy notice's OWN wording, with the
 *     real grace period interpolated;
 *   · a farm the person is the only owner of must be handed over or explicitly
 *     left before the confirm step opens — and one with nobody else on it
 *     needs neither;
 *   · confirming needs a typed word, so the request cannot go on one click;
 *   · a pending deletion shows its date and a cancel, and cancelling works;
 *   · a failure says so and does not move the flow forward.
 *
 * Runs as a phone (the project default), which is the device a farmer has.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/account/security',
    useSearchParams: () => new URLSearchParams(),
}));

jest.mock('next-intl', () => ({
    useLocale: () => 'bg',
    useTranslations: (ns: string) => (key: string, vars?: Record<string, unknown>) =>
        vars ? `${ns}.${key}:${Object.values(vars).join('|')}` : `${ns}.${key}`,
}));

const signOut = jest.fn();
jest.mock('@/lib/auth/sign-out', () => ({ signOutAndPurge: (...a: unknown[]) => signOut(...a) }));

import { DeleteAccountSection } from '@/app/account/security/DeleteAccountSection';
import { mobileOnly, restoreViewport } from './viewport';

const D = 'account.security.deletion';
const FARMS = 'account.security.deletion.farms';
const WORD = `${D}.confirmWord`;

type Farm = {
    tenantSlug: string;
    farmName: string;
    otherActiveMembers: number;
    candidates: { userId: string; name: string | null; role: string }[];
};

const fetchMock = jest.fn();
beforeEach(() => {
    // Stated, not inherited: the section has no viewport branch of its own,
    // and a phone is where a farmer reaches for it.
    mobileOnly('the deletion section has no viewport branch, and a phone is where it is read');
    fetchMock.mockReset();
    signOut.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(restoreViewport);

function ok(body: unknown) {
    return Promise.resolve({ ok: true, json: () => Promise.resolve(body) } as Response);
}
function fail() {
    return Promise.resolve({ ok: false, json: () => Promise.resolve({}) } as Response);
}

/** Route by method + path, recording every call. */
function serve(farms: Farm[], overrides: Partial<Record<string, () => Promise<Response>>> = {}) {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        const key = `${init?.method ?? 'GET'} ${url}`;
        if (overrides[key]) return overrides[key]!();
        if (key === 'GET /api/account/deletion/farms') return ok({ farms });
        if (key === 'POST /api/account/deletion/handover') return ok({ previousOwnerRole: 'ADMIN' });
        if (key === 'POST /api/account/deletion') return ok({ requested: true });
        if (key === 'DELETE /api/account/deletion') return ok({ requested: false, wasRequested: true });
        throw new Error(`unexpected ${key}`);
    });
}

const calls = (method: string, url: string) =>
    fetchMock.mock.calls.filter(([u, init]) => u === url && ((init as RequestInit | undefined)?.method ?? 'GET') === method);

const IZGREV: Farm = {
    tenantSlug: 'izgrev',
    farmName: 'Изгрев',
    otherActiveMembers: 2,
    candidates: [{ userId: 'u-2', name: 'Мария', role: 'EDITOR' }],
};

function renderIdle() {
    return render(<DeleteAccountSection graceDays={30} initialDeletion={null} />);
}

describe('DeleteAccountSection', () => {
    it('explains what goes and what stays in the privacy notice’s own words, with the real grace period', () => {
        renderIdle();
        for (const line of ['deleteRequest', 'deleteWhatHappens', 'deleteFiles', 'deleteIncomplete']) {
            expect(screen.getByText(`privacy.${line}:30`)).toBeInTheDocument();
        }
        expect(screen.getByText('privacy.deleteTitle')).toBeInTheDocument();
    });

    it('with no farms at risk, goes straight to a confirm that needs the typed word, then signs out', async () => {
        const user = userEvent.setup();
        serve([]);
        renderIdle();

        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await user.click(await screen.findByRole('button', { name: `${D}.continue` }));

        const confirm = screen.getByRole('button', { name: `${D}.confirmAction` });
        expect(confirm).toBeDisabled();
        await user.type(screen.getByRole('textbox'), 'нещо друго');
        expect(confirm).toBeDisabled();

        await user.clear(screen.getByRole('textbox'));
        await user.type(screen.getByRole('textbox'), WORD.toLowerCase());
        expect(confirm).toBeEnabled();
        await user.click(confirm);

        await waitFor(() => expect(calls('POST', '/api/account/deletion')).toHaveLength(1));
        await waitFor(() => expect(signOut).toHaveBeenCalledWith({ callbackUrl: '/login' }));
    });

    it('holds the confirm step until each farm is handed over or explicitly left', async () => {
        const user = userEvent.setup();
        serve([IZGREV]);
        renderIdle();

        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        expect(await screen.findByText(`${FARMS}.row:Изгрев|2`)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeDisabled();

        await user.click(screen.getByRole('button', { name: `${FARMS}.skip` }));
        expect(screen.getByText(`${FARMS}.skipWarning:Изгрев`)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
        // Leaving a farm is a decision, not a request: nothing was sent.
        expect(calls('POST', '/api/account/deletion/handover')).toHaveLength(0);
    });

    it('hands a farm over to the chosen person and says who now owns it', async () => {
        const user = userEvent.setup();
        serve([IZGREV]);
        renderIdle();

        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        const handOver = await screen.findByRole('button', { name: `${FARMS}.handOver` });
        expect(handOver).toBeDisabled();

        await user.click(screen.getByRole('combobox', { name: `${FARMS}.picker` }));
        await user.click(await screen.findByRole('option', { name: 'Мария' }));
        await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));

        expect(await screen.findByText(`${FARMS}.done:Мария|Изгрев`)).toBeInTheDocument();
        const [, init] = calls('POST', '/api/account/deletion/handover')[0];
        expect(JSON.parse((init as RequestInit).body as string)).toEqual({ tenantSlug: 'izgrev', newOwnerUserId: 'u-2' });
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
    });

    it('a failed handover says so and leaves the farm undecided', async () => {
        const user = userEvent.setup();
        serve([IZGREV], { 'POST /api/account/deletion/handover': fail });
        renderIdle();

        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await user.click(await screen.findByRole('combobox', { name: `${FARMS}.picker` }));
        await user.click(await screen.findByRole('option', { name: 'Мария' }));
        await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));

        expect(await screen.findByText(`${D}.failed.handover`)).toBeInTheDocument();
        expect(screen.queryByText(`${FARMS}.done:Мария|Изгрев`)).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeDisabled();
    });

    it('only mentions a farm with nobody else on it, and asks nothing about it', async () => {
        const user = userEvent.setup();
        serve([{ tenantSlug: 'sam', farmName: 'Сам', otherActiveMembers: 0, candidates: [] }]);
        renderIdle();

        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        expect(await screen.findByText(`${FARMS}.alone:Сам`)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: `${FARMS}.skip` })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
    });

    it('explains why somebody on the farm cannot be chosen', async () => {
        const user = userEvent.setup();
        serve([{ tenantSlug: 'mech', farmName: 'Нива', otherActiveMembers: 1, candidates: [] }]);
        renderIdle();

        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        expect(await screen.findByText(`${FARMS}.mechanisatorNote`)).toBeInTheDocument();
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
        // Leaving is still possible, so the person is never stuck.
        expect(screen.getByRole('button', { name: `${FARMS}.skip` })).toBeInTheDocument();
    });

    it('a pending deletion shows its date and cancels, without the start button', async () => {
        const user = userEvent.setup();
        serve([]);
        render(
            <DeleteAccountSection
                graceDays={30}
                initialDeletion={{ requestedAt: '2026-12-01T10:00:00Z', erasesAt: '2026-12-31T10:00:00Z' }}
            />,
        );

        expect(screen.getByText(new RegExp(`^${D}.pendingTitle:`))).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: `${D}.start` })).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));
        await waitFor(() => expect(calls('DELETE', '/api/account/deletion')).toHaveLength(1));
        expect(await screen.findByRole('button', { name: `${D}.start` })).toBeInTheDocument();
    });

    it('a failed cancel says so and keeps the pending state', async () => {
        const user = userEvent.setup();
        serve([], { 'DELETE /api/account/deletion': fail });
        render(
            <DeleteAccountSection
                graceDays={30}
                initialDeletion={{ requestedAt: '2026-12-01T10:00:00Z', erasesAt: '2026-12-31T10:00:00Z' }}
            />,
        );
        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));
        expect(await screen.findByText(`${D}.failed.cancel`)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.cancel` })).toBeInTheDocument();
    });

    it('a failed request does not sign the person out', async () => {
        const user = userEvent.setup();
        serve([], { 'POST /api/account/deletion': fail });
        renderIdle();

        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await user.click(await screen.findByRole('button', { name: `${D}.continue` }));
        await user.type(screen.getByRole('textbox'), WORD);
        await user.click(screen.getByRole('button', { name: `${D}.confirmAction` }));

        expect(await screen.findByText(`${D}.failed.request`)).toBeInTheDocument();
        expect(signOut).not.toHaveBeenCalled();
    });
});
