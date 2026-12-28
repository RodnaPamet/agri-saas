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

/** `router.refresh()` — the test decides what the server re-render does. */
const mockRefresh = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: mockRefresh, back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() }),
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
jest.mock('next-auth/react', () => ({ getCsrfToken: async () => 'csrf' }));
jest.mock('@/lib/auth/sign-out', () => ({ signOutAndPurge: (...a: unknown[]) => signOut(...a) }));

import { DeleteAccountSection } from '@/app/account/security/DeleteAccountSection';
import { CancelErasure } from '@/app/suspended/CancelErasure';
import { DeletionRequestedNotice, parseErasesAt } from '@/app/login/DeletionRequestedNotice';
import { DeletionPendingBanner } from '@/components/account/DeletionPendingBanner';
import { setCurrentUserId } from '@/lib/offline/current-user';
import { enqueue, getOutboxStore } from '@/lib/offline/outbox';
import { recordLostWork } from '@/lib/offline/durability';
import { __resetOutboxStateForTests } from '@/lib/offline/outbox-state';
import bgMessages from '../../messages/bg/app.json';
import enMessages from '../../messages/en/app.json';
import bgAuth from '../../messages/bg/auth.json';
import enAuth from '../../messages/en/auth.json';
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
    mockRefresh.mockReset();
    signOut.mockReset();
    signOut.mockResolvedValue(undefined);
    global.fetch = fetchMock as unknown as typeof fetch;
    // Where a code page's `next` comes back to: the page the section is on.
    window.history.replaceState({}, '', '/account/security');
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

    it('tells everybody to remove the link at Apple too, before they start', () => {
        renderIdle();
        expect(screen.getByText(`${D}.appleRemoval`)).toBeInTheDocument();
    });

    describe('where Apple can end the link itself (#3881)', () => {
        const erasesAt = '2027-01-21T10:00:00.000Z';
        async function remove(answer: Record<string, unknown>) {
            const user = userEvent.setup();
            serve([], { 'POST /api/account/deletion': () => respond(200, { requested: true, erasesAt, ...answer }) });
            render(<DeleteAccountSection graceDays={30} initialDeletion={null} appleConfirm />);
            await toConfirm(user);
            await user.type(screen.getByRole('textbox'), WORD);
            await user.click(screen.getByRole('button', { name: `${D}.confirmAction` }));
            await waitFor(() => expect(signOut).toHaveBeenCalled());
        }

        it('says Apple will ask once more, asks for that step, and goes on to it after signing out', async () => {
            await remove({ appleLink: 'by_hand', appleConfirmUrl: '/api/auth/connect/launch?ticket=t' });
            const [, init] = calls('POST', '/api/account/deletion')[0];
            expect(JSON.parse(String((init as RequestInit).body))).toEqual({ appleConfirmOnWeb: true });
            expect(screen.getByText(`${D}.appleConfirm`)).toBeInTheDocument();
            expect(screen.queryByText(`${D}.appleRemoval`)).toBeNull();
            expect(signOut).toHaveBeenCalledWith({ callbackUrl: '/api/auth/connect/launch?ticket=t' });
        });

        // They were told Apple would ask. When it cannot, the sign-in page has to
        // say the link is still theirs to remove.
        it.each([
            ['the step could not be made', { appleLink: 'by_hand', appleConfirmUrl: null }, 'by_hand'],
            ['an answer without it', {}, 'by_hand'],
            ['Apple was disconnected meanwhile', { appleLink: 'not_connected', appleConfirmUrl: null }, 'not_connected'],
        ])('ends at the sign-in page, which says what is left: %s', async (_name, answer, apple) => {
            await remove(answer);
            expect(signOut).toHaveBeenCalledWith({
                callbackUrl: `/login?deletion=requested&erasesAt=${encodeURIComponent(erasesAt)}&apple=${apple}`,
            });
        });

        it('elsewhere nothing is asked for, and the instructions stay', async () => {
            const user = userEvent.setup();
            serve([]);
            renderIdle();
            await toConfirm(user);
            await user.type(screen.getByRole('textbox'), WORD);
            await user.click(screen.getByRole('button', { name: `${D}.confirmAction` }));
            await waitFor(() => expect(signOut).toHaveBeenCalled());
            expect((calls('POST', '/api/account/deletion')[0][1] as RequestInit).body).toBeUndefined();
            expect(screen.getByText(`${D}.appleRemoval`)).toBeInTheDocument();
            expect(screen.queryByText(`${D}.appleConfirm`)).toBeNull();
        });

        it('a person who signed back in with Apple is told the link is active again', () => {
            serve([]);
            render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} appleConfirm />);
            expect(screen.getByText(`${D}.pendingApple`)).toBeInTheDocument();
        });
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

    it('the confirm step suggests downloading the data first, linking to the export above', async () => {
        const user = userEvent.setup();
        serve([]);
        renderIdle();
        // Not before the confirm step: it is the last moment the advice is useful.
        expect(screen.queryByRole('link', { name: `${D}.exportFirstLink` })).toBeNull();
        await toConfirm(user);

        const link = screen.getByRole('link', { name: `${D}.exportFirstLink` });
        expect(link).toHaveAttribute('href', '#download-data');
        expect(link.closest('p')).toHaveTextContent(`${D}.exportFirst`);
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
        // The title names the person AND the farm — the person by name, not
        // with the role the picker shows; the body says it is permanent.
        expect((await screen.findAllByText(`${FARMS}.confirmTitle:Мария|Изгрев`)).length).toBeGreaterThan(0);
        expect(screen.getAllByText(`${FARMS}.confirmBody`).length).toBeGreaterThan(0);
        await confirmInDialog(user, `${FARMS}.handOver`);

        expect(await screen.findByText(`${FARMS}.done:Мария|Изгрев`)).toBeInTheDocument();
        const [, init] = calls('POST', '/api/account/deletion/handover')[0];
        expect(JSON.parse((init as RequestInit).body as string)).toEqual({ tenantSlug: 'izgrev', newOwnerUserId: 'u-2' });
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
    });

    describe('an organisation the person alone administers (#3797)', () => {
        const ORGS = 'account.security.deletion.organizations';
        const GRUPA = {
            orgSlug: 'izgrev', // the same slug as the farm: the two must not answer for each other
            orgName: 'Група',
            otherMembers: 1,
            needsSecondFactor: false,
            candidates: [{ userId: 'u-3', name: 'Иван', email: 'ivan@example.com' }],
        };
        const listing = (farms: Farm[], organizations: object[]) => () => respond(200, { farms, organizations });

        async function makeIvanAdministrator(user: ReturnType<typeof userEvent.setup>) {
            await user.click(await screen.findByRole('combobox', { name: `${ORGS}.picker` }));
            await user.click(await screen.findByRole('option', { name: 'Иван' }));
            await user.click(screen.getByRole('button', { name: `${ORGS}.handOver` }));
            await screen.findAllByText(`${ORGS}.confirmTitle:Иван|Група`);
            await confirmInDialog(user, `${ORGS}.handOver`);
        }

        it('is asked for beside the farms, and each needs its own decision', async () => {
            const user = userEvent.setup();
            serve([], {
                'GET /api/account/deletion/farms': listing([IZGREV], [GRUPA]),
                'POST /api/account/deletion/org-handover': () => respond(200, {}),
            });
            renderIdle();
            await user.click(screen.getByRole('button', { name: `${D}.start` }));
            await user.click(await screen.findByRole('button', { name: `${FARMS}.skip` }));
            expect(screen.getByRole('button', { name: `${D}.continue` })).toBeDisabled();

            await makeIvanAdministrator(user);
            expect(await screen.findByText(`${ORGS}.done:Иван|Група`)).toBeInTheDocument();
            const [, init] = calls('POST', '/api/account/deletion/org-handover')[0];
            expect(JSON.parse((init as RequestInit).body as string)).toEqual({ orgSlug: 'izgrev', newAdminUserId: 'u-3' });
            expect(calls('POST', '/api/account/deletion/handover')).toHaveLength(0);
            expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
        });

        it('may be left without one, like a farm', async () => {
            const user = userEvent.setup();
            serve([], { 'GET /api/account/deletion/farms': listing([], [GRUPA]) });
            renderIdle();
            await user.click(screen.getByRole('button', { name: `${D}.start` }));
            await user.click(await screen.findByRole('button', { name: `${ORGS}.skip` }));
            expect(screen.getByText(`${ORGS}.skipWarning:Група`)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
        });

        it.each([
            ['still listed: it did not happen', [GRUPA], `${ORGS}.handoverFailed`],
            ['no longer listed: it did', [], `${ORGS}.done:Иван|Група`],
        ])('a lost answer is settled by the ORGANISATIONS list — %s', async (_l, after, text) => {
            const user = userEvent.setup();
            let reads = 0;
            serve([], {
                'GET /api/account/deletion/farms': () => listing(reads === 0 ? [] : [IZGREV], reads++ === 0 ? [GRUPA] : after)(),
                'POST /api/account/deletion/org-handover': () => respond(502),
            });
            renderIdle();
            await user.click(screen.getByRole('button', { name: `${D}.start` }));
            await makeIvanAdministrator(user);
            expect(await screen.findByText(text)).toBeInTheDocument();
        });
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
        // The rows report "all decided" from an effect after they mount, so
        // wait for that state rather than for the microtask it happens to land in.
        await waitFor(() => expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled());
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

    it('a 401 on the farms check offers signing in again, not a retry', async () => {
        const user = userEvent.setup();
        serve([], { 'GET /api/account/deletion/farms': () => respond(401) });
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        expect(await screen.findByText(new RegExp(`${D}.failed.signedOut`))).toBeInTheDocument();
        expect(screen.getByRole('link', { name: `${D}.signInAgain` })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: `${D}.retry` })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.continue` })).toBeDisabled();
    });

    it('the continue button is never enabled, even for one render, while a farm is undecided', async () => {
        // An empty list reports "every farm decided"; mounted while the check
        // was failing or loading, it left that verdict behind for the first
        // render of the real list.
        const user = userEvent.setup();
        let attempts = 0;
        serve([], {
            'GET /api/account/deletion/farms': () => (++attempts === 1 ? respond(503) : respond(200, { farms: [IZGREV] })),
        });
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await screen.findByText(`${D}.failed.load`);
        const button = screen.getByRole('button', { name: `${D}.continue` });
        expect(button).toBeDisabled();

        const enabledAt: string[] = [];
        const observer = new MutationObserver((records) => {
            for (const r of records) if (r.attributeName === 'disabled' && !(r.target as HTMLButtonElement).disabled) enabledAt.push('x');
            for (const r of records) if (r.attributeName === 'disabled' && r.oldValue !== null) enabledAt.push('was-disabled');
        });
        observer.observe(button, { attributes: true, attributeOldValue: true });
        await user.click(screen.getByRole('button', { name: `${D}.retry` }));
        await screen.findByText(`${FARMS}.row:Изгрев|2`);
        await new Promise((r) => setTimeout(r, 0));
        observer.disconnect();

        expect(enabledAt).toEqual([]);
        expect(button).toBeDisabled();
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
        // A 5xx can come after the write committed, so it is not "failed".
        ['a server failure', 'unknown', () => respond(500)],
        ['a refusal', 'failed', () => respond(409, { error: { code: 'ACCOUNT_DELETION_PENDING' } })],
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

    describe('a handover whose answer is lost is unknown, and the list settles it', () => {
        const lost: [string, () => Promise<Response>][] = [
            ['a lost answer', () => Promise.reject(new TypeError('network'))],
            ['a 401', () => respond(401)],
            ['a 5xx', () => respond(502)],
            ['FARM_NOT_OWNED', () => respond(404, { error: { code: 'FARM_NOT_OWNED' } })],
        ];
        /** After these the farm went to the person sent; after FARM_NOT_OWNED, to nobody this tab can name. */
        const namesSent = (label: string) => label !== 'FARM_NOT_OWNED';

        async function handOverIzgrev(user: ReturnType<typeof userEvent.setup>) {
            await user.click(screen.getByRole('button', { name: `${D}.start` }));
            await pickMaria(user);
            await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));
            await confirmInDialog(user, `${FARMS}.handOver`);
        }

        it.each(lost)('after %s, a farm no longer listed was handed over', async (_l, answer) => {
            const user = userEvent.setup();
            let farmsReads = 0;
            serve([IZGREV], {
                'POST /api/account/deletion/handover': answer,
                // First read lists the farm; the re-read after the lost answer does not.
                'GET /api/account/deletion/farms': () => respond(200, { farms: farmsReads++ === 0 ? [IZGREV] : [] }),
            });
            renderIdle();
            await handOverIzgrev(user);

            if (namesSent(_l)) {
                expect(await screen.findByText(`${FARMS}.done:Мария|Изгрев`)).toBeInTheDocument();
            } else {
                expect(await screen.findByText(`${FARMS}.ownerUnknown`)).toBeInTheDocument();
                expect(screen.queryByText(/\.done:/)).not.toBeInTheDocument();
            }
            expect(farmsReads).toBe(2);
            expect(screen.queryByText(`${FARMS}.handoverFailed`)).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
        });

        it.each(lost)('after %s, a farm still listed was NOT handed over — and only then is that said', async (_l, answer) => {
            const user = userEvent.setup();
            serve([IZGREV], { 'POST /api/account/deletion/handover': answer });
            renderIdle();
            await handOverIzgrev(user);

            expect(await screen.findByText(`${FARMS}.handoverFailed`)).toBeInTheDocument();
            expect(calls('GET', '/api/account/deletion/farms')).toHaveLength(2);
            expect(screen.getByRole('button', { name: `${D}.continue` })).toBeDisabled();
        });

        it('if the re-read fails too, the row says it does not know and offers to check again', async () => {
            const user = userEvent.setup();
            let farmsReads = 0;
            serve([IZGREV], {
                'POST /api/account/deletion/handover': () => respond(503),
                'GET /api/account/deletion/farms': () => {
                    farmsReads += 1;
                    if (farmsReads === 1) return respond(200, { farms: [IZGREV] });
                    if (farmsReads === 2) return respond(500);
                    return respond(200, { farms: [] });
                },
            });
            renderIdle();
            await handOverIzgrev(user);

            expect(await screen.findByText(`${FARMS}.handoverUnknownStill:Изгрев`)).toBeInTheDocument();
            expect(screen.queryByText(`${FARMS}.handoverFailed`)).not.toBeInTheDocument();
            await user.click(screen.getByRole('button', { name: `${FARMS}.checkAgain` }));
            expect(await screen.findByText(`${FARMS}.done:Мария|Изгрев`)).toBeInTheDocument();
        });

        const TWO: Farm = {
            ...IZGREV,
            candidates: [
                { userId: 'u-2', name: 'Мария', email: 'maria@example.com', role: 'EDITOR' },
                { userId: 'u-3', name: 'Иван', email: 'ivan@example.com', role: 'ADMIN' },
            ],
        };
        async function pick(user: ReturnType<typeof userEvent.setup>, label: string) {
            await user.click(await screen.findByRole('combobox', { name: `${FARMS}.picker` }));
            await user.click(await screen.findByRole('option', { name: label }));
        }

        it('(A) the row names the person SENT, not whoever the picker shows when it settles', async () => {
            const user = userEvent.setup();
            let farmsReads = 0;
            serve([TWO], {
                // The hand-over to Мария commits, but its answer is lost …
                'POST /api/account/deletion/handover': () => respond(503),
                'GET /api/account/deletion/farms': () => {
                    farmsReads += 1;
                    if (farmsReads === 1) return respond(200, { farms: [TWO] });
                    if (farmsReads === 2) return respond(500); // … and so is the re-read.
                    return respond(200, { farms: [] });
                },
            });
            renderIdle();
            await user.click(screen.getByRole('button', { name: `${D}.start` }));
            await pick(user, `Мария — ${ROLE('EDITOR')}`);
            await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));
            await confirmInDialog(user, `${FARMS}.handOver`);
            expect(await screen.findByText(`${FARMS}.handoverUnknownStill:Изгрев`)).toBeInTheDocument();

            // The person moves the picker before checking again.
            await pick(user, `Иван — ${ROLE('ADMIN')}`);
            await user.click(screen.getByRole('button', { name: `${FARMS}.checkAgain` }));

            expect(await screen.findByText(`${FARMS}.done:Мария|Изгрев`)).toBeInTheDocument();
            expect(screen.queryByText(`${FARMS}.done:Иван|Изгрев`)).not.toBeInTheDocument();
        });

        it('(A2) a second attempt for someone else before the first settled names nobody', async () => {
            const user = userEvent.setup();
            let farmsReads = 0;
            const sent: string[] = [];
            fetchMock.mockImplementation((url: string, init?: RequestInit) => {
                const key = `${init?.method ?? 'GET'} ${url}`;
                if (key === 'POST /api/account/deletion/handover') {
                    sent.push(JSON.parse(String(init?.body)).newOwnerUserId);
                    return Promise.reject(new TypeError('network'));
                }
                if (key === 'GET /api/account/deletion/farms') {
                    farmsReads += 1;
                    if (farmsReads === 1) return respond(200, { farms: [TWO] });
                    if (farmsReads === 2) return respond(500);
                    return respond(200, { farms: [] });
                }
                throw new Error(`unexpected ${key}`);
            });
            renderIdle();
            await user.click(screen.getByRole('button', { name: `${D}.start` }));
            await pick(user, `Мария — ${ROLE('EDITOR')}`);
            await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));
            await confirmInDialog(user, `${FARMS}.handOver`);
            expect(await screen.findByText(`${FARMS}.handoverUnknownStill:Изгрев`)).toBeInTheDocument();

            await pick(user, `Иван — ${ROLE('ADMIN')}`);
            await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));
            await confirmInDialog(user, `${FARMS}.handOver`);

            expect(sent).toEqual(['u-2', 'u-3']);
            expect(await screen.findByText(`${FARMS}.ownerUnknown`)).toBeInTheDocument();
            expect(screen.queryByText(/\.done:/)).not.toBeInTheDocument();
        });

        it('(B) already handed over elsewhere: FARM_NOT_OWNED for Иван names nobody', async () => {
            const user = userEvent.setup();
            let farmsReads = 0;
            serve([TWO], {
                'POST /api/account/deletion/handover': () => respond(404, { error: { code: 'FARM_NOT_OWNED' } }),
                'GET /api/account/deletion/farms': () => respond(200, { farms: farmsReads++ === 0 ? [TWO] : [] }),
            });
            renderIdle();
            await user.click(screen.getByRole('button', { name: `${D}.start` }));
            await pick(user, `Иван — ${ROLE('ADMIN')}`);
            await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));
            await confirmInDialog(user, `${FARMS}.handOver`);

            expect(await screen.findByText(`${FARMS}.ownerUnknown`)).toBeInTheDocument();
            expect(screen.queryByText(`${FARMS}.done:Иван|Изгрев`)).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: `${D}.continue` })).toBeEnabled();
        });

        it('a 401 on the re-check offers signing in again, not checking again', async () => {
            const user = userEvent.setup();
            let farmsReads = 0;
            serve([IZGREV], {
                'POST /api/account/deletion/handover': () => respond(401),
                'GET /api/account/deletion/farms': () =>
                    farmsReads++ === 0 ? respond(200, { farms: [IZGREV] }) : respond(401),
            });
            renderIdle();
            await handOverIzgrev(user);

            expect(await screen.findByText(new RegExp(`${FARMS}.handoverSignedOut:Изгрев`))).toBeInTheDocument();
            expect(screen.getByRole('link', { name: `${D}.signInAgain` })).toHaveAttribute(
                'href',
                '/login?next=%2Faccount%2Fsecurity',
            );
            expect(screen.queryByRole('button', { name: `${FARMS}.checkAgain` })).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: `${FARMS}.handOver` })).toBeDisabled();
        });

        it('a definite refusal is still a refusal, with no re-read', async () => {
            const user = userEvent.setup();
            serve([IZGREV], {
                'POST /api/account/deletion/handover': () =>
                    respond(409, { error: { code: 'HANDOVER_CANDIDATE_INELIGIBLE' } }),
            });
            renderIdle();
            await handOverIzgrev(user);
            expect(await screen.findByText('errors.HANDOVER_CANDIDATE_INELIGIBLE')).toBeInTheDocument();
            expect(calls('GET', '/api/account/deletion/farms')).toHaveLength(1);
        });
    });

    describe('focus follows the step', () => {
        it('«Назад» returns focus to the button that opened the flow', async () => {
            const user = userEvent.setup();
            serve([]);
            renderIdle();
            await toConfirm(user);
            const backs = screen.getAllByRole('button', { name: `${D}.back` });
            await user.click(backs[backs.length - 1]);
            await waitFor(() => expect(screen.getByRole('button', { name: `${D}.start` })).toHaveFocus());
        });

        it('after a skip, focus is on what the skip means for the farm', async () => {
            const user = userEvent.setup();
            serve([IZGREV]);
            renderIdle();
            await user.click(screen.getByRole('button', { name: `${D}.start` }));
            await user.click(await screen.findByRole('button', { name: `${FARMS}.skip` }));
            await waitFor(() => expect(screen.getByText(`${FARMS}.skipWarning:Изгрев`)).toHaveFocus());
        });

        it('after a handover, focus is on the line saying who owns the farm now', async () => {
            const user = userEvent.setup();
            serve([IZGREV]);
            renderIdle();
            await user.click(screen.getByRole('button', { name: `${D}.start` }));
            await pickMaria(user);
            await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));
            await confirmInDialog(user, `${FARMS}.handOver`);
            await waitFor(() => expect(screen.getByText(`${FARMS}.done:Мария|Изгрев`)).toHaveFocus());
        });
    });

    it('the confirm dialog names an ambiguous person with their email, and never with the role', async () => {
        const user = userEvent.setup();
        const twins: Farm = {
            ...IZGREV,
            candidates: [
                { userId: 'u-a', name: 'Иван', email: 'ivan1@example.com', role: 'EDITOR' },
                { userId: 'u-b', name: 'Иван', email: 'ivan2@example.com', role: 'ADMIN' },
            ],
        };
        serve([twins]);
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await user.click(await screen.findByRole('combobox', { name: `${FARMS}.picker` }));
        await user.click(await screen.findByRole('option', { name: `Иван (ivan2@example.com) — ${ROLE('ADMIN')}` }));
        await user.click(screen.getByRole('button', { name: `${FARMS}.handOver` }));
        expect(
            (await screen.findAllByText(`${FARMS}.confirmTitle:Иван (ivan2@example.com)|Изгрев`)).length,
        ).toBeGreaterThan(0);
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

    it('while the deletion is pending, the machine-operator note says to cancel first', async () => {
        serve([{ tenantSlug: 'mech', farmName: 'Нива', otherActiveMembers: 1, excludedMechanisators: 1, needsSecondFactor: false, candidates: [] }]);
        render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} />);
        const row = (await screen.findByText(`${FARMS}.row:Нива|1`)).closest('li')!;
        // The role change the plain note asks for is refused by the freeze.
        expect(within(row).getByText(`${FARMS}.mechanisatorNotePending`)).toBeInTheDocument();
        expect(within(row).queryByText(`${FARMS}.mechanisatorNote`)).not.toBeInTheDocument();
    });

    it('a pending deletion shows its date, the farm rows without skip, and cancels with a status line', async () => {
        const user = userEvent.setup();
        serve([IZGREV]);
        render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} />);

        expect(screen.getByText(new RegExp(`^${D}.pendingTitle:`))).toBeInTheDocument();
        // Cancelling does not republish a farm page the request took down (#3802).
        expect(screen.getByText(`${D}.pendingPublicPage`)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: `${D}.start` })).not.toBeInTheDocument();
        expect(await screen.findByText(`${FARMS}.row:Изгрев|2`)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${FARMS}.handOver` })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: `${FARMS}.skip` })).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));
        await waitFor(() => expect(calls('DELETE', '/api/account/deletion')).toHaveLength(1));
        expect(await screen.findByText(`${D}.cancelled`)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole('button', { name: `${D}.start` })).toHaveFocus());
    });

    it('after a cancel the page is refreshed: the banner goes with the pending box, and focus stays on the way back in', async () => {
        // The banner is server-rendered from the pending deletion; the section
        // is a client island that keeps its state across the refresh. The
        // harness plays the server: `refresh()` re-renders without it.
        let serverRerender: (() => void) | null = null;
        mockRefresh.mockImplementation(() => serverRerender?.());
        function Page() {
            const [pending, setPending] = React.useState(true);
            React.useEffect(() => {
                serverRerender = () => setPending(false);
            }, []);
            return (
                <>
                    {pending ? <DeletionPendingBanner message="banner" linkLabel="cancel it" /> : null}
                    <DeleteAccountSection graceDays={30} initialDeletion={pending ? PENDING : null} />
                </>
            );
        }
        const user = userEvent.setup();
        serve([]);
        render(<Page />);
        expect(screen.getByText('banner')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));

        expect(await screen.findByText(`${D}.cancelled`)).toBeInTheDocument();
        expect(mockRefresh).toHaveBeenCalledTimes(1);
        // Banner and section agree.
        expect(screen.queryByText('banner')).not.toBeInTheDocument();
        expect(screen.queryByText(`${D}.pendingTitle:`, { exact: false })).not.toBeInTheDocument();
        const start = screen.getByRole('button', { name: `${D}.start` });
        await waitFor(() => expect(start).toHaveFocus());
    });

    it('a failed cancel refreshes nothing', async () => {
        const user = userEvent.setup();
        serve([], { 'DELETE /api/account/deletion': () => respond(500) });
        render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} />);
        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));
        expect(await screen.findByText(`${D}.failed.cancel`)).toBeInTheDocument();
        expect(mockRefresh).not.toHaveBeenCalled();
    });

    it('a failed cancel says so beside the button and keeps the pending state', async () => {
        const user = userEvent.setup();
        serve([], { 'DELETE /api/account/deletion': () => respond(500) });
        render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} />);
        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));
        expect(await screen.findByText(`${D}.failed.cancel`)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${D}.cancel` })).toBeInTheDocument();
    });

    it('a 401 on the cancel offers signing in again', async () => {
        const user = userEvent.setup();
        serve([], { 'DELETE /api/account/deletion': () => respond(401) });
        render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} />);
        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));
        expect(await screen.findByText(new RegExp(`${D}.failed.signedOut`))).toBeInTheDocument();
        expect(screen.getByRole('link', { name: `${D}.signInAgain` })).toBeInTheDocument();
        expect(screen.queryByText(`${D}.failed.cancel`)).not.toBeInTheDocument();
        expect(mockRefresh).not.toHaveBeenCalled();
    });

    it('offers no cancel the server would refuse', () => {
        serve([]);
        render(<DeleteAccountSection graceDays={30} initialDeletion={{ ...PENDING, cancellable: false }} />);
        expect(screen.queryByRole('button', { name: `${D}.cancel` })).not.toBeInTheDocument();
    });
});

describe('a farm owes its code first: MFA_REQUIRED on the account routes', () => {
    const OWED = 'account.security.secondFactorOwed';
    const owed = (tenantSlug?: string) => () =>
        respond(403, {
            error: { code: 'MFA_REQUIRED', message: 'MFA verification required', ...(tenantSlug ? { params: { tenantSlug } } : {}) },
        });

    it('the farms check on a hold page links to that farm’s code page and comes back to the same page', async () => {
        const user = userEvent.setup();
        window.history.replaceState({}, '', '/accept-terms?next=%2Ft%2Fkod%2Fdashboard');
        serve([], { 'GET /api/account/deletion/farms': owed('kod') });
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));

        const link = await screen.findByRole('link', { name: `${OWED}.link` });
        expect(link).toHaveAttribute(
            'href',
            `/t/kod/auth/mfa?next=${encodeURIComponent('/accept-terms?next=%2Ft%2Fkod%2Fdashboard#delete-account')}`,
        );
        expect(link.closest('p')).toHaveTextContent(`${OWED}.body`);
        // Not a failure to retry: retrying cannot succeed until the code is in.
        expect(screen.queryByText(`${D}.failed.load`)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: `${D}.retry` })).not.toBeInTheDocument();
    });

    it('a request refused for a code says so, records nothing and does not sign out', async () => {
        const user = userEvent.setup();
        serve([], { 'POST /api/account/deletion': owed('kod') });
        renderIdle();
        await toConfirm(user);
        await user.type(screen.getByRole('textbox'), WORD);
        await user.click(screen.getByRole('button', { name: `${D}.confirmAction` }));

        const link = await screen.findByRole('link', { name: `${OWED}.link` });
        expect(link).toHaveAttribute('href', `/t/kod/auth/mfa?next=${encodeURIComponent('/account/security#delete-account')}`);
        expect(screen.queryByText(`${D}.requestOutcome.failed`, { exact: false })).not.toBeInTheDocument();
        expect(signOut).not.toHaveBeenCalled();
    });

    it('a cancel refused for a code says so instead of «try again»; with no farm named there is no link', async () => {
        const user = userEvent.setup();
        serve([IZGREV], { 'DELETE /api/account/deletion': owed() });
        render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} />);
        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));

        expect(await screen.findByText(`${OWED}.body`, { exact: false })).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: `${OWED}.link` })).not.toBeInTheDocument();
        expect(screen.queryByText(`${D}.failed.cancel`)).not.toBeInTheDocument();
        // Still pending: nothing was cancelled.
        expect(screen.getByText(new RegExp(`^${D}.pendingTitle:`))).toBeInTheDocument();
    });

    it('control: another 403 is still a failure, not a code to enter', async () => {
        const user = userEvent.setup();
        serve([IZGREV], { 'DELETE /api/account/deletion': () => respond(403, { error: { code: 'FORBIDDEN' } }) });
        render(<DeleteAccountSection graceDays={30} initialDeletion={PENDING} />);
        await user.click(screen.getByRole('button', { name: `${D}.cancel` }));

        expect(await screen.findByText(`${D}.failed.cancel`)).toBeInTheDocument();
        expect(screen.queryByText(`${OWED}.body`, { exact: false })).not.toBeInTheDocument();
    });
});

describe('CancelErasure on /suspended', () => {
    const STRICT = { tenantId: 't-strict', slug: 'strict', name: 'Строго', canPresent: true };
    const OTHER = { tenantId: 't-other', slug: 'other', name: 'Друго', canPresent: true };
    const VERIFY = (slug: string) => `POST /api/t/${slug}/security/mfa/challenge/verify`;
    /** The re-mint answers with whatever the test says is still owed. */
    const remintOwing = (owed: string[]) => () => respond(200, { user: { mfaPendingTenantIds: owed } });

    it('a farm that asks for a code: the code first, then the cancel', async () => {
        const user = userEvent.setup();
        serve([], {
            [VERIFY('strict')]: () => respond(200, { success: true }),
            'POST /api/auth/session': remintOwing([]),
        });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[STRICT]} contactEmail={null} />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        // Nothing is cancelled before the code is in.
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(0);
        expect(screen.getByText('suspended.erasure.codeNeeded:Строго')).toBeInTheDocument();
        await user.type(screen.getByLabelText('suspended.erasure.codeLabel'), '123456');
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.codeSubmit' }));
        expect(await screen.findByText('suspended.erasure.cancelled')).toBeInTheDocument();
        expect(calls('POST', '/api/t/strict/security/mfa/challenge/verify')).toHaveLength(1);
        expect(calls('POST', '/api/auth/session')).toHaveLength(1);
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(1);
    });

    it('several farms: one code after another, then the cancel', async () => {
        const user = userEvent.setup();
        let owed = ['t-other'];
        serve([], {
            [VERIFY('strict')]: () => respond(200, { success: true }),
            [VERIFY('other')]: () => respond(200, { success: true }),
            'POST /api/auth/session': () => {
                const answer = respond(200, { user: { mfaPendingTenantIds: owed } });
                owed = [];
                return answer;
            },
        });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[STRICT, OTHER]} contactEmail={null} />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        await user.type(screen.getByLabelText('suspended.erasure.codeLabel'), '111111');
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.codeSubmit' }));
        expect(await screen.findByText('suspended.erasure.codeNeeded:Друго')).toBeInTheDocument();
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(0);
        await user.type(screen.getByLabelText('suspended.erasure.codeLabel'), '222222');
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.codeSubmit' }));
        expect(await screen.findByText('suspended.erasure.cancelled')).toBeInTheDocument();
        expect(calls('POST', '/api/t/other/security/mfa/challenge/verify')).toHaveLength(1);
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(1);
    });

    it('a wrong code says so and cancels nothing', async () => {
        const user = userEvent.setup();
        serve([], { [VERIFY('strict')]: () => respond(200, { success: false }) });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[STRICT]} contactEmail={null} />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        await user.type(screen.getByLabelText('suspended.erasure.codeLabel'), '000000');
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.codeSubmit' }));
        expect(await screen.findByText('suspended.erasure.codeWrong')).toBeInTheDocument();
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(0);
    });

    it('the code step takes focus, announces itself, submits on Enter, and moves focus to the next farm', async () => {
        const user = userEvent.setup();
        let owed = ['t-other'];
        serve([], {
            [VERIFY('strict')]: () => respond(200, { success: true }),
            [VERIFY('other')]: () => respond(200, { success: true }),
            'POST /api/auth/session': () => {
                const answer = respond(200, { user: { mfaPendingTenantIds: owed } });
                owed = [];
                return answer;
            },
        });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[STRICT, OTHER]} contactEmail={null} />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        const field = screen.getByLabelText('suspended.erasure.codeLabel');
        await waitFor(() => expect(field).toHaveFocus());
        expect(screen.getByText('suspended.erasure.codeNeeded:Строго')).toHaveAttribute('role', 'status');
        // Enter, not a click.
        await user.keyboard('111111{Enter}');
        expect(await screen.findByText('suspended.erasure.codeNeeded:Друго')).toHaveAttribute('role', 'status');
        await waitFor(() => expect(screen.getByLabelText('suspended.erasure.codeLabel')).toHaveFocus());
        await user.keyboard('222222{Enter}');
        expect(await screen.findByText('suspended.erasure.cancelled')).toBeInTheDocument();
        expect(calls('POST', '/api/t/strict/security/mfa/challenge/verify')).toHaveLength(1);
        expect(calls('POST', '/api/t/other/security/mfa/challenge/verify')).toHaveLength(1);
    });

    it('a farm with no code set up after all names the contact rather than "wrong code"', async () => {
        const user = userEvent.setup();
        serve([], {
            [VERIFY('strict')]: () => respond(400, { error: { code: 'MFA_NOT_CONFIGURED', message: 'MFA not configured.' } }),
        });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[STRICT]} contactEmail="privacy@example.test" />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        await user.type(screen.getByLabelText('suspended.erasure.codeLabel'), '123456');
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.codeSubmit' }));
        expect(await screen.findByText(/suspended\.erasure\.codeNotSetUp:Строго/)).toBeInTheDocument();
        expect(screen.queryByText('suspended.erasure.codeWrong')).not.toBeInTheDocument();
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(0);
    });

    it('too many attempts says how long to wait, not to try again', async () => {
        const user = userEvent.setup();
        serve([], { [VERIFY('strict')]: () => respond(429, { success: false, retryAfterMs: 42_500 }) });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[STRICT]} contactEmail={null} />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        await user.type(screen.getByLabelText('suspended.erasure.codeLabel'), '123456');
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.codeSubmit' }));
        expect(await screen.findByText('suspended.erasure.codeWait:43')).toBeInTheDocument();
        expect(screen.queryByText('suspended.erasure.codeWrong')).not.toBeInTheDocument();
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(0);
    });

    it('a cancel refused on a stale cookie re-mints and retries once', async () => {
        const user = userEvent.setup();
        let refusals = 1;
        serve([], {
            'DELETE /api/account/deletion': () => (refusals-- > 0
                ? respond(403, { error: { code: 'MFA_REQUIRED' } })
                : respond(200, { requested: false, wasRequested: true })),
            'POST /api/auth/session': remintOwing([]),
        });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[]} contactEmail={null} />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        expect(await screen.findByText('suspended.erasure.cancelled')).toBeInTheDocument();
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(2);
    });

    it('a refusal that keeps coming back after a re-mint says so rather than looping', async () => {
        const user = userEvent.setup();
        serve([], {
            'DELETE /api/account/deletion': () => respond(403, { error: { code: 'MFA_REQUIRED' } }),
            'POST /api/auth/session': remintOwing([]),
        });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[]} contactEmail={null} />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        expect(await screen.findByText('suspended.erasure.failed')).toBeInTheDocument();
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(2);
    });

    it('a farm whose code was never set up names the contact, with no cancel button', () => {
        serve([]);
        const { rerender } = render(
            <CancelErasure
                erasesAt="2026-12-31T10:00:00Z"
                owing={[{ ...STRICT, canPresent: false }]}
                contactEmail="privacy@example.test"
            />,
        );
        expect(screen.getByText(/suspended\.erasure\.codeNotSetUp:Строго/)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'privacy@example.test' })).toHaveAttribute('href', 'mailto:privacy@example.test');
        expect(screen.queryByRole('button', { name: 'suspended.erasure.cancel' })).not.toBeInTheDocument();
        rerender(
            <CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[{ ...STRICT, canPresent: false }]} contactEmail={null} />,
        );
        expect(screen.getByRole('link', { name: 'suspended.erasure.privacyLink' })).toHaveAttribute('href', '/privacy');
    });

    it('shows the date and cancels, saying access stays suspended', async () => {
        const user = userEvent.setup();
        serve([]);
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[]} contactEmail={null} />);
        expect(screen.getByText(/^suspended\.erasure\.pending:/)).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        expect(await screen.findByText('suspended.erasure.cancelled')).toBeInTheDocument();
        expect(calls('DELETE', '/api/account/deletion')).toHaveLength(1);
    });

    it('a failed cancel says so and keeps the button', async () => {
        const user = userEvent.setup();
        serve([], { 'DELETE /api/account/deletion': () => respond(403) });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[]} contactEmail={null} />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        expect(await screen.findByText('suspended.erasure.failed')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'suspended.erasure.cancel' })).toBeInTheDocument();
    });

    it('a 401 offers signing in again, back to /suspended', async () => {
        const user = userEvent.setup();
        serve([], { 'DELETE /api/account/deletion': () => respond(401) });
        render(<CancelErasure erasesAt="2026-12-31T10:00:00Z" owing={[]} contactEmail={null} />);
        await user.click(screen.getByRole('button', { name: 'suspended.erasure.cancel' }));
        expect(await screen.findByText(/suspended\.erasure\.signedOut/)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'suspended.erasure.signInAgain' })).toHaveAttribute(
            'href',
            '/login?next=%2Fsuspended',
        );
        expect(screen.queryByText('suspended.erasure.failed')).not.toBeInTheDocument();
    });
});

describe('after the request: the login notice and the pending banner', () => {
    it('/login names the date, and drops only the date when it cannot be read', () => {
        const inThirtyDays = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
        const { rerender } = render(<DeletionRequestedNotice deletion="requested" erasesAt={inThirtyDays} />);
        expect(screen.getByText(/^login\.deletionRequested:/)).toBeInTheDocument();
        rerender(<DeletionRequestedNotice deletion="requested" erasesAt="not-a-date" />);
        expect(screen.getByText('login.deletionRequestedNoDate:30')).toBeInTheDocument();
        rerender(<DeletionRequestedNotice deletion={null} erasesAt={null} />);
        expect(screen.queryByText(/^login\.deletionRequested/)).not.toBeInTheDocument();
    });

    it.each(['ended', 'retrying', 'by_hand'])('says how the link at Apple ended: %s (#3881)', (apple) => {
        render(<DeletionRequestedNotice deletion="requested" erasesAt={null} apple={apple} />);
        expect(screen.getByText(`login.deletionApple.${apple}`)).toBeInTheDocument();
        expect(screen.getAllByText(/^login\.deletionApple/)).toHaveLength(1);
        // Every outcome has its words in both languages, and only the one that
        // worked asks for nothing.
        for (const [auth, settings] of [[bgAuth, '«Настройки»'], [enAuth, 'Settings →']] as const) {
            const line = (auth.login.deletionApple as Record<string, string>)[apple];
            expect(line.includes(settings)).toBe(apple !== 'ended');
        }
    });

    it.each([null, 'not_connected', '<b>x</b>', 'toString'])('adds nothing about Apple for %s', (apple) => {
        render(<DeletionRequestedNotice deletion="requested" erasesAt={null} apple={apple} />);
        expect(screen.getByText('login.deletionRequestedNoDate:30')).toBeInTheDocument();
        expect(screen.queryByText(/deletionApple/)).toBeNull();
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

/**
 * The deletion request ends every session, so work queued on this device can
 * no longer be sent from it (#3796). A courtesy, never a gate: a store the
 * phone emptied reads as an empty one.
 *
 * The queue is the REAL one; only the network is faked.
 */
describe('DeleteAccountSection — unsent work on this device', () => {
    const U = `${D}.unsent`;
    const write = (farm: string, n: number) => ({ url: `/api/t/${farm}/journal/${n}`, method: 'PATCH' as const, body: { n }, label: `Запис ${n}` });
    /** Queue writes for the given farms, as `userId`. */
    async function queue(farms: string[], userId = 'me') {
        setCurrentUserId(userId);
        const items = [];
        for (const [n, farm] of farms.entries()) items.push(await enqueue(getOutboxStore(), write(farm, n)));
        setCurrentUserId('me');
        return items;
    }

    beforeEach(async () => {
        __resetOutboxStateForTests();
        // The queue, its manifest and any lost-work record of an earlier test.
        localStorage.clear();
        setCurrentUserId('me');
    });
    afterEach(() => setCurrentUserId(null));

    const start = async (user: ReturnType<typeof userEvent.setup>) => {
        renderIdle();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));
        await screen.findByRole('button', { name: `${D}.continue` });
    };
    const continueButton = () => screen.getByRole('button', { name: `${D}.continue` });

    it('says nothing when nothing is waiting', async () => {
        const user = userEvent.setup();
        serve([]);
        await start(user);
        await waitFor(() => expect(continueButton()).toBeEnabled());
        expect(screen.queryByText(new RegExp(`^${U}`))).toBeNull();
        expect(screen.queryByRole('button', { name: `${U}.sync` })).toBeNull();
    });

    it('counts what waits for EVERY farm before the confirm step, and does not hold the deletion', async () => {
        const user = userEvent.setup();
        await queue(['izgrev', 'zalez', 'zalez']);
        serve([]);
        renderIdle();
        // Not before the person starts: the screen is for other things too.
        expect(screen.queryByText(`${U}.waiting:3`)).toBeNull();
        await user.click(screen.getByRole('button', { name: `${D}.start` }));

        expect(await screen.findByText(`${U}.waiting:3`)).toBeInTheDocument();
        await user.click(continueButton());
        // Still in view beside the word.
        expect(screen.getByText(`${U}.waiting:3`)).toBeInTheDocument();
        await user.type(screen.getByRole('textbox'), WORD);
        await user.click(screen.getByRole('button', { name: `${D}.confirmAction` }));
        await waitFor(() => expect(calls('POST', '/api/account/deletion')).toHaveLength(1));
        // Nothing was sent, or thrown away, without being asked for.
        expect(await getOutboxStore().all()).toHaveLength(3);
    });

    it('says how many of them cannot be sent, a parked conflict included', async () => {
        const user = userEvent.setup();
        const [refused, conflicted] = await queue(['izgrev', 'izgrev', 'izgrev']);
        await getOutboxStore().update({ ...refused, blocked: 'refused', refusedStatus: 400 });
        await getOutboxStore().update({ ...conflicted, conflict: { status: 409 } });
        serve([]);
        await start(user);
        expect(await screen.findByText(`${U}.waitingSomeStuck:3|2`)).toBeInTheDocument();
        await waitFor(() => expect(continueButton()).toBeEnabled());
    });

    it('does not call another person’s queued work yours', async () => {
        const user = userEvent.setup();
        const [, theirs] = await queue(['izgrev', 'izgrev'], 'somebody-else');
        await getOutboxStore().update({ ...theirs, conflict: { status: 409 } });
        await queue(['izgrev']);
        serve([]);
        await start(user);
        expect(await screen.findByText(`${U}.waiting:1`)).toBeInTheDocument();
    });

    it('syncs first when asked, and says everything was sent', async () => {
        const user = userEvent.setup();
        await queue(['izgrev', 'zalez']);
        serve([], {
            'PATCH /api/t/izgrev/journal/0': () => respond(200),
            'PATCH /api/t/zalez/journal/1': () => respond(200),
        });
        await start(user);
        await user.click(await screen.findByRole('button', { name: `${U}.sync` }));

        expect(await screen.findByText(`${U}.allSent`)).toBeInTheDocument();
        expect(screen.queryByText(new RegExp(`^${U}.waiting`))).toBeNull();
        expect(calls('PATCH', '/api/t/izgrev/journal/0')).toHaveLength(1);
        expect(calls('PATCH', '/api/t/zalez/journal/1')).toHaveLength(1);
        expect(await getOutboxStore().all()).toHaveLength(0);
    });

    it('never says everything was sent when the sync left a conflict or a refusal behind', async () => {
        const user = userEvent.setup();
        await queue(['izgrev', 'zalez']);
        serve([], {
            'PATCH /api/t/izgrev/journal/0': () => respond(409, { error: { code: 'STALE_DATA' } }),
            'PATCH /api/t/zalez/journal/1': () => respond(400, { error: { code: 'BAD_REQUEST' } }),
        });
        await start(user);
        await user.click(await screen.findByRole('button', { name: `${U}.sync` }));

        expect(await screen.findByText(`${U}.notAllSent`)).toBeInTheDocument();
        expect(screen.getByText(`${U}.notAllSent`).closest('[role="status"]')).toHaveFocus();
        expect(screen.getByText(`${U}.waitingSomeStuck:2|2`)).toBeInTheDocument();
        expect(screen.queryByText(`${U}.allSent`)).toBeNull();
        expect(continueButton()).toBeEnabled();
    });

    /** One waiting write whose PATCH stays open until the test answers it. */
    async function holdOne() {
        await queue(['izgrev']);
        let answer!: (r: Response) => void;
        const held = new Promise<Response>((resolve) => (answer = resolve));
        serve([], { 'PATCH /api/t/izgrev/journal/0': () => held });
        const sent = () => calls('PATCH', '/api/t/izgrev/journal/0');
        return { sent, answer: async (status: number) => answer(await respond(status)) };
    }
    const syncButton = () => screen.findByRole('button', { name: `${U}.sync` });

    it('a sync that ends late does not take the cursor out of the confirmation word', async () => {
        const user = userEvent.setup();
        const { answer } = await holdOne();
        await start(user);
        await user.click(await syncButton());
        await waitFor(() => expect(continueButton()).toBeEnabled());
        await user.click(continueButton());
        await user.type(screen.getByRole('textbox'), WORD.slice(0, 6));

        await answer(200);
        expect(await screen.findByText(`${U}.allSent`)).toBeInTheDocument();
        expect(screen.getByRole('textbox')).toHaveFocus();
        await user.keyboard(WORD.slice(6));
        expect(screen.getByRole('button', { name: `${D}.confirmAction` })).toBeEnabled();
    });

    it('takes the reader to the answer when the button they pressed is gone', async () => {
        const user = userEvent.setup();
        const { answer } = await holdOne();
        await start(user);
        await user.click(await syncButton());
        await answer(200);
        const said = await screen.findByText(`${U}.allSent`);
        await waitFor(() => expect(said.closest('[role="status"]')).toHaveFocus());
    });

    it('waits for a sync that is already running instead of calling it failed', async () => {
        const user = userEvent.setup();
        const { sent, answer } = await holdOne();
        await start(user);
        const button = await syncButton();
        // Coming back to the app starts a flush of its own.
        window.dispatchEvent(new Event('pageshow'));
        await waitFor(() => expect(sent()).toHaveLength(1));

        await user.click(button);
        // Long enough for a flush that returned at once to have been believed.
        await new Promise((r) => setTimeout(r, 50));
        expect(screen.queryByText(`${U}.notAllSent`)).toBeNull();
        expect(button).toBeDisabled();

        await answer(200);
        expect(await screen.findByText(`${U}.allSent`)).toBeInTheDocument();
        expect(sent()).toHaveLength(1);
    });

    it('answers a sync that sent everything, whatever was lost here before it', async () => {
        const user = userEvent.setup();
        recordLostWork([{ id: 'old', label: 'Запис', createdAt: 1 }], 'storage-evicted');
        const { answer } = await holdOne();
        await start(user);
        await user.click(await syncButton());
        await answer(200);
        expect(await screen.findByText(`${U}.allSent`)).toBeInTheDocument();
    });

    it('does not call work the phone lost DURING the sync sent', async () => {
        const user = userEvent.setup();
        const { answer } = await holdOne();
        await start(user);
        await user.click(await syncButton());
        recordLostWork([{ id: 'new', label: 'Запис', createdAt: 1 }], 'storage-evicted');
        await answer(200);
        await waitFor(() => expect(screen.queryByRole('button', { name: `${U}.sync` })).toBeNull());
        expect(screen.queryByText(`${U}.allSent`)).toBeNull();
    });

    it('claims only the person’s own work, since somebody else’s may still wait here', async () => {
        const user = userEvent.setup();
        await queue(['zalez'], 'somebody-else');
        const { answer } = await holdOne();
        await start(user);
        await user.click(await syncButton());
        await answer(200);
        expect(await screen.findByText(`${U}.allSent`)).toBeInTheDocument();
        expect(await getOutboxStore().all()).toHaveLength(1);
        expect(bgMessages.account.security.deletion.unsent.allSent).toMatch(/^Вашата работа/);
        expect(enMessages.account.security.deletion.unsent.allSent).toMatch(/^Your work/);
    });
});
