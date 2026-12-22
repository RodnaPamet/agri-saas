/**
 * «Изтриване на профила» on the account Security screen (owner decision
 * 2026-12-22), and its sibling on `/suspended`. The properties a person
 * depends on:
 *
 *   · what goes and what stays is the privacy notice's OWN wording, with the
 *     real grace period interpolated;
 *   · a farm the person is the only owner of must be handed over or explicitly
 *     left before the confirm step opens — and one with nobody else on it
 *     needs neither;
 *   · a handover is confirmed in a dialog naming who and which farm, and its
 *     refusal shows the server's own sentence beside the farm;
 *   · a failed farms check never blocks the deletion;
 *   · confirming needs a typed word, so the request cannot go on one click;
 *   · a recorded request is never reported as "not recorded", and an unknown
 *     one says so;
 *   · a pending deletion shows its date, a cancel, and the farm rows minus skip.
 *
 * Runs as a phone (the project default), which is the device a farmer has.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/account/security',
    useSearchParams: () => new URLSearchParams(),
}));

/** Keys the `errors` namespace "has" — a coded refusal with an entry. */
const KNOWN_ERRORS = new Set(['HANDOVER_CANDIDATE_INELIGIBLE']);

jest.mock('next-intl', () => ({
    useLocale: () => 'bg',
    useTranslations: (ns: string) => {
        const t = (key: string, vars?: Record<string, unknown>) =>
            vars ? `${ns}.${key}:${Object.values(vars).join('|')}` : `${ns}.${key}`;
        t.has = (key: string) => ns === 'errors' && KNOWN_ERRORS.has(key);
        return t;
    },
}));

const signOut = jest.fn();
jest.mock('@/lib/auth/sign-out', () => ({ signOutAndPurge: (...a: unknown[]) => signOut(...a) }));

import { DeleteAccountSection } from '@/app/account/security/DeleteAccountSection';
import { CancelErasure } from '@/app/suspended/CancelErasure';
import { DeletionRequestedNotice, parseErasesAt } from '@/app/login/DeletionRequestedNotice';
import { DeletionPendingBanner } from '@/components/account/DeletionPendingBanner';
import { mobileOnly, restoreViewport } from './viewport';

const D = 'account.security.deletion';
const FARMS = 'account.security.deletion.farms';
const WORD = `${D}.confirmWord`;
const ROLE = (r: string) => `authEnums.role.${r}`;

type Farm = {
    tenantSlug: string;
    farmName: string;
    otherActiveMembers: number;
    excludedMechanisators: number;
    needsSecondFactor: boolean;
    candidates: { userId: string; name: string | null; email: string; role: string }[];
};

const fetchMock = jest.fn();
beforeEach(() => {
    // Stated, not inherited: the section has no viewport branch of its own,
    // and a phone is where a farmer reaches for it.
    mobileOnly('the deletion section has no viewport branch, and a phone is where it is read');
    fetchMock.mockReset();
    signOut.mockReset();
    signOut.mockResolvedValue(undefined);
    global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(restoreViewport);

function respond(status: number, body: unknown = {}) {
    return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response);
}

/** Route by method + path, recording every call. */
function serve(farms: Farm[], overrides: Partial<Record<string, () => Promise<Response>>> = {}) {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        const key = `${init?.method ?? 'GET'} ${url}`;
        if (overrides[key]) return overrides[key]!();
        if (key === 'GET /api/account/deletion/farms') return respond(200, { farms });
        if (key === 'POST /api/account/deletion/handover') return respond(200, { previousOwnerRole: 'ADMIN' });
        if (key === 'POST /api/account/deletion') return respond(200, { requested: true, erasesAt: '2027-01-21T10:00:00.000Z' });
        if (key === 'DELETE /api/account/deletion') return respond(200, { requested: false, wasRequested: true });
        throw new Error(`unexpected ${key}`);
    });
}

const calls = (method: string, url: string) =>
    fetchMock.mock.calls.filter(([u, init]) => u === url && ((init as RequestInit | undefined)?.method ?? 'GET') === method);

const IZGREV: Farm = {
    tenantSlug: 'izgrev',
    farmName: 'Изгрев',
    otherActiveMembers: 2,
    excludedMechanisators: 0, needsSecondFactor: false,
    candidates: [{ userId: 'u-2', name: 'Мария', email: 'maria@example.com', role: 'EDITOR' }],
};

const PENDING = { requestedAt: '2026-12-01T10:00:00Z', erasesAt: '2026-12-31T10:00:00Z', cancellable: true };

function renderIdle() {
    return render(<DeleteAccountSection graceDays={30} initialDeletion={null} />);
}

/** `<Modal>` mounts its footer twice under jsdom; any copy will do. */
async function confirmInDialog(user: ReturnType<typeof userEvent.setup>, label: string) {
    const buttons = await screen.findAllByRole('button', { name: label });
    await user.click(buttons[buttons.length - 1]);
}

async function pickMaria(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('combobox', { name: `${FARMS}.picker` }));
    await user.click(await screen.findByRole('option', { name: `Мария — ${ROLE('EDITOR')}` }));
}

async function toConfirm(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: `${D}.start` }));
    await user.click(await screen.findByRole('button', { name: `${D}.continue` }));
}

describe('DeleteAccountSection', () => {
    it('explains what goes and what stays in the privacy notice’s own words, with the real grace period', () => {
        renderIdle();
        for (const line of ['deleteRequest', 'deleteWhatHappens', 'deleteFiles', 'deleteIncomplete']) {
            expect(screen.getByText(`privacy.${line}:30`)).toBeInTheDocument();
        }
        expect(screen.getByText('privacy.deleteTitle')).toBeInTheDocument();
    });

    it('with no farms at risk, goes to a confirm that needs the typed word, then signs out to a notice with the date', async () => {
        const user = userEvent.setup();
        serve([]);
        renderIdle();
        await toConfirm(user);

        const confirm = screen.getByRole('button', { name: `${D}.confirmAction` });
        expect(confirm).toBeDisabled();
        await user.type(screen.getByRole('textbox'), 'нещо друго');
        expect(confirm).toBeDisabled();
        await user.clear(screen.getByRole('textbox'));
        await user.type(screen.getByRole('textbox'), WORD.toLowerCase());
        await user.click(confirm);

        await waitFor(() => expect(calls('POST', '/api/account/deletion')).toHaveLength(1));
        await waitFor(() =>
            expect(signOut).toHaveBeenCalledWith({
                callbackUrl: `/login?deletion=requested&erasesAt=${encodeURIComponent('2027-01-21T10:00:00.000Z')}`,
            }),
        );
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
        expect(calls('POST', '/api/account/deletion/handover')).toHaveLength(0);
    });

    it('hands over only after a dialog naming the person and the farm', async () => {
        const user = userEvent.setup();
        serve([IZGREV]);
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await pickMaria(user);
        await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));

        // Nothing sent yet: the dialog is the deliberate step.
        expect(calls('POST', '/api/account/deletion/handover')).toHaveLength(0);
        // The title names the person AND the farm; the body says it is permanent.
        expect(
            (await screen.findAllByText(`${FARMS}.confirmTitle:Мария — ${ROLE('EDITOR')}|Изгрев`)).length,
        ).toBeGreaterThan(0);
        expect(screen.getAllByText(`${FARMS}.confirmBody`).length).toBeGreaterThan(0);
        await confirmInDialog(user, `${FARMS}.handOver`);

        expect(await screen.findByText(`${FARMS}.done:Мария|Изгрев`)).toBeInTheDocument();
        const [, init] = calls('POST', '/api/account/deletion/handover')[0];
        expect(JSON.parse((init as RequestInit).body as string)).toEqual({ tenantSlug: 'izgrev', newOwnerUserId: 'u-2' });
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
    });

    it('a refused handover shows the server’s sentence beside that farm and leaves it undecided', async () => {
        const user = userEvent.setup();
        serve([IZGREV], {
            'POST /api/account/deletion/handover': () =>
                respond(409, { error: { code: 'HANDOVER_CANDIDATE_INELIGIBLE' } }),
        });
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await pickMaria(user);
        await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));
        await confirmInDialog(user, `${FARMS}.handOver`);

        const row = (await screen.findByText(`${FARMS}.row:Изгрев|2`)).closest('li')!;
        expect(await within(row).findByText('errors.HANDOVER_CANDIDATE_INELIGIBLE')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeDisabled();
    });

    it('a refusal with no catalogue entry falls back to the screen’s own sentence', async () => {
        const user = userEvent.setup();
        serve([IZGREV], { 'POST /api/account/deletion/handover': () => respond(500, {}) });
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await pickMaria(user);
        await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));
        await confirmInDialog(user, `${FARMS}.handOver`);
        expect(await screen.findByText(`${FARMS}.handoverFailed`)).toBeInTheDocument();
    });

    it('tells two people with one name apart by email, and shows each role', async () => {
        const user = userEvent.setup();
        serve([
            {
                ...IZGREV,
                otherActiveMembers: 3,
                candidates: [
                    { userId: 'a', name: 'Иван', email: 'ivan1@example.com', role: 'EDITOR' },
                    { userId: 'b', name: 'Иван', email: 'ivan2@example.com', role: 'ADMIN' },
                    { userId: 'c', name: null, email: 'noname@example.com', role: 'READER' },
                ],
            },
        ]);
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await user.click(await screen.findByRole('combobox', { name: `${FARMS}.picker` }));
        expect(await screen.findByRole('option', { name: `Иван (ivan1@example.com) — ${ROLE('EDITOR')}` })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: `Иван (ivan2@example.com) — ${ROLE('ADMIN')}` })).toBeInTheDocument();
        expect(
            screen.getByRole('option', { name: `${FARMS}.unnamedMember (noname@example.com) — ${ROLE('READER')}` }),
        ).toBeInTheDocument();
    });

    it('only mentions a farm with nobody else on it, and asks nothing about it', async () => {
        const user = userEvent.setup();
        serve([{ tenantSlug: 'sam', farmName: 'Сам', otherActiveMembers: 0, excludedMechanisators: 0, needsSecondFactor: false, candidates: [] }]);
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        expect(await screen.findByText(`${FARMS}.alone:Сам`)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: `${FARMS}.skip` })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
    });

    it('shows the machine-operator note only when that is why somebody cannot be chosen', async () => {
        const user = userEvent.setup();
        serve([
            { tenantSlug: 'mech', farmName: 'Нива', otherActiveMembers: 1, excludedMechanisators: 1, needsSecondFactor: false, candidates: [] },
            { tenantSlug: 'susp', farmName: 'Поле', otherActiveMembers: 1, excludedMechanisators: 0, needsSecondFactor: false, candidates: [] },
        ]);
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        const mech = (await screen.findByText(`${FARMS}.row:Нива|1`)).closest('li')!;
        const susp = screen.getByText(`${FARMS}.row:Поле|1`).closest('li')!;
        expect(within(mech).getByText(`${FARMS}.mechanisatorNote`)).toBeInTheDocument();
        expect(within(susp).queryByText(`${FARMS}.mechanisatorNote`)).not.toBeInTheDocument();
        // Leaving is still possible, so the person is never stuck.
        expect(within(susp).getByRole('button', { name: `${FARMS}.skip` })).toBeInTheDocument();
        // Others are present and none can take over: said in so many words.
        expect(within(susp).getByText(`${FARMS}.nobodyEligible:Поле`)).toBeInTheDocument();
    });

    it('a farm whose code is owed asks for the code, never says nobody can take over', async () => {
        const user = userEvent.setup();
        serve([
            { tenantSlug: 'kod', farmName: 'Код', otherActiveMembers: 2, excludedMechanisators: 0, needsSecondFactor: true, candidates: [] },
        ]);
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        const row = (await screen.findByText(`${FARMS}.row:Код|2`)).closest('li')!;
        expect(within(row).getByText(`${FARMS}.needsSecondFactor:Код`, { exact: false })).toBeInTheDocument();
        expect(within(row).queryByText(`${FARMS}.nobodyEligible:Код`)).not.toBeInTheDocument();
        // The farm's own code page, coming back to this section.
        expect(within(row).getByRole('link', { name: `${FARMS}.enterCode` })).toHaveAttribute(
            'href',
            '/t/kod/auth/mfa?next=%2Faccount%2Fsecurity%23delete-account',
        );
        // Skipping stays possible.
        expect(within(row).getByRole('button', { name: `${FARMS}.skip` })).toBeInTheDocument();
    });

    it('a failed farms check offers a retry', async () => {
        const user = userEvent.setup();
        let attempts = 0;
        serve([], {
            'GET /api/account/deletion/farms': () => (++attempts === 1 ? respond(503) : respond(200, { farms: [IZGREV] })),
        });
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        expect(await screen.findByText(`${D}.failed.load`)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeDisabled();

        await user.click(screen.getByRole('button', { name: `${D}.retry` }));
        expect(await screen.findByText(`${FARMS}.row:Изгрев|2`)).toBeInTheDocument();
    });

    it('going on without the check opens the confirm step and says the farms were not checked', async () => {
        const user = userEvent.setup();
        serve([], { 'GET /api/account/deletion/farms': () => respond(503) });
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await user.click(await screen.findByRole('button', { name: `${D}.continueWithoutCheck` }));
        expect(screen.getByText(`${D}.checkSkipped`)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
    });

    it.each([
        ['a server failure', 'failed', () => respond(500)],
        ['a 401', 'unknown', () => respond(401)],
        ['a lost answer', 'unknown', () => Promise.reject(new TypeError('network'))],
    ])('after %s the request outcome is “%s”, and nobody is signed out', async (_l, expected, override) => {
        const user = userEvent.setup();
        serve([], { 'POST /api/account/deletion': override as () => Promise<Response> });
        renderIdle();
        await toConfirm(user);
        await user.type(screen.getByRole('textbox'), WORD);
        await user.click(screen.getByRole('button', { name: `${D}.confirmAction` }));
        expect(await screen.findByText(`${D}.requestOutcome.${expected}`)).toBeInTheDocument();
        expect(signOut).not.toHaveBeenCalled();
    });

    it('a recorded request whose sign-out fails is never reported as "not recorded"', async () => {
        const user = userEvent.setup();
        signOut.mockRejectedValue(new Error('purge'));
        serve([]);
        renderIdle();
        await toConfirm(user);
        await user.type(screen.getByRole('textbox'), WORD);
        await user.click(screen.getByRole('button', { name: `${D}.confirmAction` }));
        expect(await screen.findByText(`${D}.requestOutcome.recordedSignOutFailed`)).toBeInTheDocument();
        expect(screen.queryByText(`${D}.requestOutcome.failed`)).not.toBeInTheDocument();
    });

    it('a pending deletion shows its date, the farm rows without skip, and cancels with a status line', async () => {
        const user = userEvent.setup();
        serve([IZGREV]);
        render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} />);

        expect(screen.getByText(new RegExp(`^${D}.pendingTitle:`))).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: `${D}.start` })).not.toBeInTheDocument();
        expect(await screen.findByText(`${FARMS}.row:Изгрев|2`)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${FARMS}.handOver` })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: `${FARMS}.skip` })).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));
        await waitFor(() => expect(calls('DELETE', '/api/account/deletion')).toHaveLength(1));
        expect(await screen.findByText(`${D}.cancelled`)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole('button', { name: `${D}.start` })).toHaveFocus());
    });

    it('a failed cancel says so beside the button and keeps the pending state', async () => {
        const user = userEvent.setup();
        serve([], { 'DELETE /api/account/deletion': () => respond(500) });
        render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} />);
        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));
        expect(await screen.findByText(`${D}.failed.cancel`)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.cancel` })).toBeInTheDocument();
    });

    it('offers no cancel the server would refuse', () => {
        serve([]);
        render(<DeleteAccountSection graceDays={30} initialDeletion={{ ...PENDING, cancellable: false }} />);
        expect(screen.queryByRole('button', { name: `${D}.cancel` })).not.toBeInTheDocument();
    });
});

describe('CancelErasure on /suspended', () => {
    it('shows the date and cancels, saying access stays suspended', async () => {
        const user = userEvent.setup();
        serve([]);
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" />);
        expect(screen.getByText(/^suspended\.erasure\.pending:/)).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        expect(await screen.findByText('suspended.erasure.cancelled')).toBeInTheDocument();
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(1);
    });

    it('a failed cancel says so and keeps the button', async () => {
        const user = userEvent.setup();
        serve([], { 'DELETE /api/account/deletion': () => respond(403) });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        expect(await screen.findByText('suspended.erasure.failed')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'suspended.erasure.cancel' })).toBeInTheDocument();
    });
});

describe('after the request: the login notice and the pending banner', () => {
    it('/login names the date, and drops only the date when it cannot be read', () => {
        const inThirtyDays = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
        const { rerender } = render(<DeletionRequestedNotice deletion="requested" erasesAt={inThirtyDays} />);
        expect(screen.getByText(/^login\.deletionRequested:/)).toBeInTheDocument();
        rerender(<DeletionRequestedNotice deletion="requested" erasesAt="not-a-date" />);
        expect(screen.getByText('login.deletionRequestedNoDate')).toBeInTheDocument();
        rerender(<DeletionRequestedNotice deletion={null} erasesAt={null} />);
        expect(screen.queryByText(/^login\.deletionRequested/)).not.toBeInTheDocument();
    });

    it('accepts erasesAt only as the server writes it, and only inside the grace window', () => {
        // The value comes from the URL, so anybody can craft it. The raw
        // string is never rendered; anything doubtful gets the dateless line.
        const now = Date.parse('2026-12-22T08:00:00.000Z');
        const ok = '2027-01-21T08:00:00.000Z';
        expect(parseErasesAt(ok, now)).toBe(ok);
        for (const bad of [
            '2027',                          // Date.parse accepts it
            'Jan 21 2027',                   // and this
            '2027-01-21',                    // a date without the instant
            '2027-02-31T08:00:00.000Z',      // does not round-trip
            '2027-01-21T08:00:00Z',          // not the server's spelling
            '2099-01-21T08:00:00.000Z',      // far outside the window
            '2026-11-01T08:00:00.000Z',      // already past
            '<b>2027-01-21T08:00:00.000Z',
            null,
            undefined,
        ]) {
            expect({ bad, parsed: parseErasesAt(bad, now) }).toEqual({ bad, parsed: null });
        }
    });

    it('the banner links to the cancel', () => {
        render(<DeletionPendingBanner message="m" linkLabel="cancel it" />);
        expect(screen.getByRole('link', { name: 'cancel it' })).toHaveAttribute('href', '/account/security#delete-account');
    });
});
