/**
 * The farm-claim review console — #2963.
 *
 * The properties asserted here are the ones that are invisible when broken:
 *
 *   - **there is no approve-without-typing.** `verifyFarmClaim` takes the ЕИК
 *     the reviewer found in the register and never reads it from the row, so a
 *     one-click approve would let somebody promote a claim without doing the
 *     lookup. The control is a FIELD, and Verify is inert until it has a value.
 *   - **`EIK_MISMATCH` and `DISPUTED_COLLISION` read differently.** The first
 *     is a retryable typo; the second means two farms claim one ЕИК and needs a
 *     decision between them. One "could not verify" message would attach the
 *     wrong remedy to the second.
 *   - **refusing is no harder than approving.** The dispute control exists
 *     (owner ruling 2026-11-10), opens a form rather than acting, and requires
 *     a reason — because both it and the collision case leave `status =
 *     DISPUTED` and the row cannot otherwise say which happened.
 *   - **no ЕИК is displayed anywhere**, because none is held: the claim stores
 *     a blind index, and showing it would turn verification into transcription.
 *
 * Both viewports, because `tests/rendered/setup.ts` answers `matches: false`
 * to every query and the app is a PHONE by default.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FarmIdentityDocumentKind, FarmIdentityNumberKind } from '@prisma/client';
import * as React from 'react';

import { readCatalogue } from '../helpers/catalogue';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () => {
    const t = Object.assign((key: string) => key, { has: () => false });
    return { useTranslations: () => t, useLocale: () => 'bg' };
});

jest.mock('next/navigation', () => ({
    usePathname: () => '/t/platform/admin/farm-claims',
    useRouter: () => ({ push: jest.fn(), prefetch: jest.fn() }),
    useSearchParams: () => new URLSearchParams(),
}));

/**
 * The network, not `api-client`: a refusal carries its result in the BODY of a
 * 4xx, and a double of the client once invented an error shape that delivered it.
 */
const post = jest.fn();
const answer = (status: number, body: object) => post.mockResolvedValue({ status, body });
const realFetch = global.fetch;

// The builder is ONE function, as in the app: a page that loads on `[apiUrl]`
// would otherwise reload on every render.
jest.mock('@/lib/tenant-context-provider', () => {
    const apiUrl = (p: string) => `/api/t/platform${p}`;
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantHref: () => (p: string) => `/t/platform${p}`,
    };
});

const tenantSwr = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (...a: unknown[]) => tenantSwr(...a),
}));

import AdminFarmProfilePage from '@/app/t/[tenantSlug]/(app)/admin/farm-profile/page';
import { FarmClaimsReviewClient, type Outcome } from '@/app/t/[tenantSlug]/(app)/admin/farm-claims/FarmClaimsReviewClient';

function claim(over: Partial<Record<string, unknown>> = {}) {
    return {
        id: 'c-1',
        tenantId: 't-1',
        tenantName: 'Acme Farm',
        tenantSlug: 'acme',
        status: 'PENDING',
        kind: 'EIK',
        documentSeen: null,
        registeredCompany: null,
        claimedByUserId: 'u-1',
        claimant: { name: 'Иван Примеров', email: 'ivan@example.bg' },
        owners: [{ name: 'Иван Примеров', email: 'ivan@example.bg' }],
        createdAt: '2026-10-13T00:00:00.000Z',
        verifiedAt: null,
        disputedAt: null,
        ...over,
    };
}

function mount(claims: unknown[]) {
    const mutate = jest.fn();
    tenantSwr.mockImplementation(() => ({
        data: { claims }, error: undefined, isLoading: false, mutate,
    }));
    return { mutate, ...render(<FarmClaimsReviewClient tenantSlug="platform" />) };
}

beforeEach(() => {
    post.mockReset();
    tenantSwr.mockReset();
    global.fetch = (async (url: string, init: RequestInit) => {
        const { status, body } = await post(url, JSON.parse(String(init.body)));
        return { ok: status < 400, status, headers: new Headers(), json: async () => body };
    }) as unknown as typeof fetch;
});
afterEach(() => {
    global.fetch = realFetch;
    restoreViewport();
});

describe('the name from the register', () => {
    const registeredCompany = { name: 'ПРИМЕР ЕООД', closed: false, asOf: '2026-11-17T00:00:00.000Z' };

    it('stands beside the claim, and the number still has to be typed', () => {
        mount([claim({ registeredCompany })]);
        expect(screen.getByText('ПРИМЕР ЕООД')).toBeInTheDocument();
        expect(screen.queryByText('registeredClosed')).toBeNull();
        expect(screen.getByRole('button', { name: 'verify' })).toBeDisabled();
    });

    it('says when the register closed the company', () => {
        mount([claim({ registeredCompany: { ...registeredCompany, closed: true } })]);
        expect(screen.getByText('registeredClosed')).toBeInTheDocument();
    });

    it('says when there is none, on a waiting ЕИК claim only', () => {
        const { unmount } = mount([claim({ registeredCompany: null })]);
        expect(screen.getByText('registeredNone')).toBeInTheDocument();
        unmount();
        mount([claim({ registeredCompany: null, kind: 'URN' }), claim({ id: 'c-2', status: 'VERIFIED' })]);
        expect(screen.queryByText('registeredNone')).toBeNull();
    });
});

describe('the review console', () => {
    for (const viewport of ['mobile', 'desktop'] as const) {
        it(`${viewport}: a PENDING claim gets an ЕИК field, not an approve button`, () => {
            setViewport(viewport);
            mount([claim()]);
            expect(screen.getByLabelText('eikLabel')).toBeInTheDocument();
            // Inert until the reviewer has typed something. A clickable
            // Verify with an empty field is an approve button wearing a
            // field's clothes.
            expect(screen.getByRole('button', { name: 'verify' })).toBeDisabled();
        });
    }

    it('enables Verify once an ЕИК is typed', async () => {
        setViewport('desktop');
        mount([claim()]);
        // The CONTROL for the case above: if the button were disabled
        // unconditionally, that assertion would pass and the console would be
        // unusable.
        await userEvent.type(screen.getByLabelText('eikLabel'), '831391785');
        expect(screen.getByRole('button', { name: 'verify' })).toBeEnabled();
    });

    it('sends the typed ЕИК and no reviewer name', async () => {
        setViewport('desktop');
        answer(200, { result: 'VERIFIED' });
        mount([claim()]);

        await userEvent.type(screen.getByLabelText('eikLabel'), '831391785');
        await userEvent.click(screen.getByRole('button', { name: 'verify' }));

        await waitFor(() => expect(post).toHaveBeenCalled());
        const [path, body] = post.mock.calls[0]!;
        expect(path).toBe('/api/t/platform/admin/farm-claims/c-1/verify');
        expect(body).toEqual({ eik: '831391785' });
        // Attribution comes from the SESSION server-side. A client that sent a
        // reviewer name would be offering the forgery the keyed door allows.
        expect(Object.keys(body as object)).not.toContain('reviewedBy');
    });

    it('renders EIK_MISMATCH and DISPUTED_COLLISION DIFFERENTLY', async () => {
        setViewport('desktop');
        // The two a reviewer must tell apart. Driven through the error path,
        // because the server answers 422 and 409 — a client that only read
        // successes would show the same "failed" for both.
        answer(422, { result: 'EIK_MISMATCH' });
        const first = mount([claim()]);
        await userEvent.type(screen.getByLabelText('eikLabel'), '111111111');
        await userEvent.click(screen.getByRole('button', { name: 'verify' }));
        await waitFor(() => expect(screen.getByText('outcome.EIK_MISMATCH')).toBeInTheDocument());
        expect(screen.queryByText('outcome.DISPUTED_COLLISION')).not.toBeInTheDocument();
        first.unmount();

        answer(409, { result: 'DISPUTED_COLLISION' });
        mount([claim()]);
        await userEvent.type(screen.getByLabelText('eikLabel'), '222222222');
        await userEvent.click(screen.getByRole('button', { name: 'verify' }));
        await waitFor(() =>
            expect(screen.getByText('outcome.DISPUTED_COLLISION')).toBeInTheDocument(),
        );
        expect(screen.queryByText('outcome.EIK_MISMATCH')).not.toBeInTheDocument();
    });

    it('REVALIDATES after a collision, because the row it shows is now stale', async () => {
        setViewport('desktop');
        answer(409, { result: 'DISPUTED_COLLISION' });
        const { mutate } = mount([claim()]);

        await userEvent.type(screen.getByLabelText('eikLabel'), '222222222');
        await userEvent.click(screen.getByRole('button', { name: 'verify' }));

        // A collision CHANGES this claim's status to DISPUTED. A queue still
        // showing PENDING invites a second attempt that cannot succeed.
        await waitFor(() => expect(mutate).toHaveBeenCalled());
    });

    it('does NOT revalidate after a plain mismatch', async () => {
        setViewport('desktop');
        answer(422, { result: 'EIK_MISMATCH' });
        const { mutate } = mount([claim()]);

        await userEvent.type(screen.getByLabelText('eikLabel'), '111111111');
        await userEvent.click(screen.getByRole('button', { name: 'verify' }));
        await waitFor(() => expect(screen.getByText('outcome.EIK_MISMATCH')).toBeInTheDocument());

        // The CONTROL for the case above: nothing changed server-side, so a
        // refetch would be noise — and if the client revalidated on every
        // refusal, that test would pass while saying nothing about collisions.
        expect(mutate).not.toHaveBeenCalled();
    });

    it('offers DISPUTE, and it opens a form rather than acting', async () => {
        setViewport('desktop');
        mount([claim()]);

        expect(screen.queryByLabelText('reasonLabel')).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'dispute' }));

        expect(screen.getByLabelText('reasonLabel')).toBeInTheDocument();
        // Nothing sent yet. A dispute button that acted on first click would
        // record a verdict with no grounds.
        expect(post).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'confirmDispute' })).toBeDisabled();
    });

    it('sends a dispute with its reason once one is typed', async () => {
        setViewport('desktop');
        answer(200, { result: 'DISPUTED' });
        mount([claim()]);

        await userEvent.click(screen.getByRole('button', { name: 'dispute' }));
        await userEvent.type(screen.getByLabelText('reasonLabel'), 'друго дружество');
        await userEvent.click(screen.getByRole('button', { name: 'confirmDispute' }));

        await waitFor(() => expect(post).toHaveBeenCalled());
        const [path, body] = post.mock.calls[0]!;
        expect(path).toBe('/api/t/platform/admin/farm-claims/c-1/dispute');
        expect(body).toEqual({ reason: 'друго дружество' });
    });

    it('says the reason is not shown to the farm', async () => {
        setViewport('desktop');
        mount([claim()]);
        await userEvent.click(screen.getByRole('button', { name: 'dispute' }));
        // The usecase says it and a reviewer cannot know it. Writing the
        // reason as if the farm will read it would be writing for nobody.
        expect(screen.getByText('reasonNotShown')).toBeInTheDocument();
    });

    it('a resolved claim gets NO controls', () => {
        setViewport('desktop');
        mount([claim({ status: 'VERIFIED', verifiedAt: '2026-11-01T00:00:00.000Z' })]);
        expect(screen.queryByLabelText('eikLabel')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'verify' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'dispute' })).not.toBeInTheDocument();
        // The control: the row IS rendered, so the absences above are
        // absences in a populated row rather than in an empty list.
        expect(screen.getByText('Acme Farm')).toBeInTheDocument();
    });

    it('names a deleted farm instead of rendering a blank', () => {
        setViewport('desktop');
        // A claim outlives its farm — `tenantName` is nullable for exactly
        // that — and a blank row reads as a rendering fault.
        mount([claim({ tenantName: null, tenantSlug: null })]);
        expect(screen.getByText('tenantGone')).toBeInTheDocument();
    });

    it('displays NO ЕИК anywhere, because none is held', () => {
        setViewport('desktop');
        mount([claim()]);
        // The claim stores `hashForLookup(eik, 'eik')` and no endpoint returns
        // a number or the hash. If either ever appeared in the payload, this
        // would be the thing that noticed — a console showing the claimed
        // number would turn the check into transcription.
        const body = document.body.textContent ?? '';
        expect(body).not.toMatch(/\b\d{9}\b/);
        expect(body).not.toMatch(/\b\d{13}\b/);
        // The control: the row rendered, so the absence is in real content.
        expect(screen.getByText('Acme Farm')).toBeInTheDocument();
    });

    it('asks the SERVER for the filtered status, not the client', async () => {
        setViewport('desktop');
        mount([claim()]);
        // A RADIO now, not a button: the filter is a `<ToggleGroup>`, which is
        // a radiogroup — the primitive Epic 60 requires for a segmented filter
        // row, and what `primary-action-budget` pushed this screen toward.
        await userEvent.click(screen.getByRole('radio', { name: 'status.DISPUTED' }));
        // The filter is a QUERY, not an in-memory predicate: the queue is
        // paginated server-side, so filtering a page here would hide rows the
        // next page holds.
        await waitFor(() =>
            expect(tenantSwr).toHaveBeenCalledWith('/admin/farm-claims?status=DISPUTED'),
        );
    });
});

/** OD76 (#3862): a farm may be verified by its УРН instead. */
describe('a claim about a УРН', () => {
    const urnClaim = (over = {}) => claim({ kind: 'URN', ...over });

    beforeEach(() => setViewport('desktop'));

    it('sends the typed УРН and the kind of document, and asks for both', async () => {
        answer(200, { result: 'VERIFIED' });
        mount([urnClaim()]);
        expect(screen.queryByLabelText('eikLabel')).not.toBeInTheDocument();

        await userEvent.type(screen.getByLabelText('urnLabel'), '0123456');
        const verify = screen.getByRole('button', { name: 'verify' });
        expect(verify).toBeDisabled();
        await userEvent.click(screen.getByRole('radio', { name: 'document.REGISTRATION_CARD' }));
        await userEvent.click(verify);

        await waitFor(() => expect(post).toHaveBeenCalledWith(
            '/api/t/platform/admin/farm-claims/c-1/verify',
            { urn: '0123456', documentSeen: 'REGISTRATION_CARD' },
        ));
    });

    it('an ЕИК claim asks for no document', () => {
        mount([claim()]);
        expect(screen.queryByRole('radio', { name: 'document.REGISTRATION_CARD' })).not.toBeInTheDocument();
    });

    it('says which number each claim is about', () => {
        mount([claim(), urnClaim({ id: 'c-2', tenantName: 'Second Farm' })]);
        expect(screen.getByText('kind.EIK')).toBeInTheDocument();
        expect(screen.getByText('kind.URN')).toBeInTheDocument();
    });

    it('a verified one shows which kind of document was seen', () => {
        mount([urnClaim({ status: 'VERIFIED', documentSeen: 'DFZ_DOCUMENT' })]);
        expect(screen.getByText('document.DFZ_DOCUMENT')).toBeInTheDocument();
    });
});

describe('who to write to about a claim', () => {
    beforeEach(() => setViewport('mobile'));
    const link = (email: string) => screen.queryAllByRole('link', { name: email });

    it('names who submitted it, and does not repeat them as the owner', () => {
        mount([claim()]);
        expect(link('ivan@example.bg')).toHaveLength(1);
        expect(link('ivan@example.bg')[0]).toHaveAttribute('href', 'mailto:ivan@example.bg');
    });

    it('names the owners when somebody else submitted it, or that account is gone', () => {
        const owners = [{ name: null, email: 'owner@example.bg' }];
        const first = mount([claim({ owners })]);
        expect(link('ivan@example.bg')).toHaveLength(1);
        expect(link('owner@example.bg')).toHaveLength(1);
        first.unmount();

        mount([claim({ claimant: null, owners })]);
        expect(link('owner@example.bg')).toHaveLength(1);
    });
});

describe('a disputed claim', () => {
    beforeEach(() => setViewport('desktop'));

    it('is reopened with a reason, and only with one', async () => {
        answer(200, { result: 'REOPENED' });
        const { mutate } = mount([claim({ status: 'DISPUTED' })]);
        expect(screen.queryByRole('button', { name: 'verify' })).not.toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', { name: 'reopen' }));
        const confirm = screen.getByRole('button', { name: 'confirmReopen' });
        expect(confirm).toBeDisabled();
        await userEvent.type(screen.getByLabelText('reopenReasonLabel'), 'показа документа');
        await userEvent.click(confirm);

        await waitFor(() => expect(mutate).toHaveBeenCalled());
        expect(post).toHaveBeenCalledWith(
            '/api/t/platform/admin/farm-claims/c-1/reopen',
            { reason: 'показа документа' },
        );
    });

    it.each(['PENDING', 'VERIFIED'])('control: a %s one offers no reopen', (status) => {
        mount([claim({ status })]);
        expect(screen.queryByRole('button', { name: 'reopen' })).not.toBeInTheDocument();
    });

    it('a confirmed УРН is withdrawn the same way, and says first what that does', async () => {
        answer(200, { result: 'WITHDRAWN' });
        mount([claim({ kind: 'URN', status: 'VERIFIED' })]);
        expect(screen.queryByText('withdrawHint')).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'reopen' }));
        expect(screen.getByText('withdrawHint')).toBeInTheDocument();
        await userEvent.type(screen.getByLabelText('reopenReasonLabel'), 'подправен документ');
        await userEvent.click(screen.getByRole('button', { name: 'confirmReopen' }));
        expect(await screen.findByText('outcome.WITHDRAWN')).toBeInTheDocument();
        expect(post).toHaveBeenCalledWith(
            '/api/t/platform/admin/farm-claims/c-1/reopen', { reason: 'подправен документ' },
        );
    });

    it('a reason refused for an ЕГН stays in the field to be corrected', async () => {
        answer(400, { result: 'REASON_LOOKS_LIKE_EGN' });
        const { mutate } = mount([claim({ status: 'DISPUTED' })]);
        await userEvent.click(screen.getByRole('button', { name: 'reopen' }));
        await userEvent.type(screen.getByLabelText('reopenReasonLabel'), 'номер');
        await userEvent.click(screen.getByRole('button', { name: 'confirmReopen' }));
        expect(await screen.findByText('outcome.REASON_LOOKS_LIKE_EGN')).toBeInTheDocument();
        expect(screen.getByLabelText('reopenReasonLabel')).toHaveValue('номер');
        expect(mutate).not.toHaveBeenCalled();
    });
});

describe('the answer to what the reviewer did', () => {
    beforeEach(() => setViewport('desktop'));

    /** The queue after the server has moved the claim out of this filter. */
    function mountThatEmpties() {
        let claims: unknown[] = [claim()];
        const mutate = jest.fn(async () => { claims = []; });
        tenantSwr.mockImplementation(() => ({ data: { claims }, error: undefined, isLoading: false, mutate }));
        render(<FarmClaimsReviewClient tenantSlug="platform" />);
    }

    it('is still on the screen when the claim leaves the list, with the farm it is about', async () => {
        answer(409, { result: 'DISPUTED_COLLISION' });
        mountThatEmpties();
        await userEvent.type(screen.getByLabelText('eikLabel'), '222222222');
        await userEvent.click(screen.getByRole('button', { name: 'verify' }));

        expect(await screen.findByText('empty.PENDING')).toBeInTheDocument();
        expect(screen.getByText(/Acme Farm/)).toHaveTextContent('outcome.DISPUTED_COLLISION');
    });

    it.each([
        ['URN', true],
        ['EIK', false],
    ])('a decision on a %s claim tells staff to delete the emailed document: %s', async (kind, told) => {
        answer(200, { result: 'DISPUTED' });
        let claims: unknown[] = [claim({ kind })];
        tenantSwr.mockImplementation(() => ({
            data: { claims }, error: undefined, isLoading: false, mutate: async () => { claims = []; },
        }));
        render(<FarmClaimsReviewClient tenantSlug="platform" />);
        await userEvent.click(screen.getByRole('button', { name: 'dispute' }));
        await userEvent.type(screen.getByLabelText('reasonLabel'), 'друго име');
        await userEvent.click(screen.getByRole('button', { name: 'confirmDispute' }));
        const notice = await screen.findByText(/outcome\.DISPUTED/);
        expect(notice.textContent!.includes('deleteDocument')).toBe(told);
    });

    it('a request that failed is not "this claim no longer exists"', async () => {
        post.mockRejectedValue(new TypeError('Failed to fetch'));
        mount([claim()]);
        await userEvent.type(screen.getByLabelText('eikLabel'), '222222222');
        await userEvent.click(screen.getByRole('button', { name: 'verify' }));
        expect(await screen.findByText('outcome.FAILED')).toBeInTheDocument();
        expect(screen.queryByText('outcome.NOT_FOUND')).not.toBeInTheDocument();
    });

    /** The screen builds the key from the server's word, so a missing one shows as a key. */
    it('every result the server can answer has words, in both languages', () => {
        // Typed by the server's own answers, so a new one does not compile here.
        const results = Object.keys({
            VERIFIED: 1, ALREADY_VERIFIED: 1, NOT_FOUND: 1, DISPUTED_COLLISION: 1, ALREADY_DISPUTED: 1,
            EIK_MISMATCH: 1, EIK_INVALID: 1, URN_MISMATCH: 1, URN_INVALID: 1, URN_LOOKS_LIKE_EGN: 1,
            WRONG_NUMBER_KIND: 1, DISPUTED: 1, REOPENED: 1, WITHDRAWN: 1, NOT_DISPUTED: 1,
            REASON_LOOKS_LIKE_EGN: 1, FAILED: 1,
        } satisfies Record<Outcome, 1>);
        for (const locale of ['bg', 'en'] as const) {
            const { outcome, kind, document: seen } = (readCatalogue(locale) as unknown as {
                farmClaims: Record<'outcome' | 'kind' | 'document', Record<string, string>>;
            }).farmClaims;
            expect(results.filter((r) => !outcome[r])).toEqual([]);
            expect(Object.keys(kind).sort()).toEqual(Object.values(FarmIdentityNumberKind).sort());
            expect(Object.keys(seen).sort()).toEqual(Object.values(FarmIdentityDocumentKind).sort());
        }
    });
});

/** The other end of the review: where a farm submits its number (#3844). */
describe('the farm profile page', () => {
    const PROFILE = {
        producerName: 'ЗК Победа', eik: null, eikVerification: 'NONE',
        urn: null, urnVerification: 'NONE', farmVerified: false, sizeHa: null, grainProduced: [],
    };
    let requests: { url: string; method: string; body: Record<string, unknown> | null }[];

    async function open(profile: object, answers: Record<string, { status: number; body: object }> = {}) {
        requests = [];
        global.fetch = jest.fn(async (url: unknown, init?: { method?: string; body?: string }) => {
            const method = init?.method ?? 'GET';
            requests.push({ url: String(url), method, body: init?.body ? JSON.parse(init.body) : null });
            const answer = answers[method] ?? { status: 200, body: { ...PROFILE, ...profile } };
            return {
                ok: answer.status < 400, status: answer.status, json: async () => answer.body,
                headers: new Headers({ 'Retry-After': '1500' }),
            };
        }) as unknown as typeof fetch;
        render(<AdminFarmProfilePage />);
        return screen.findByLabelText('fields.eik');
    }
    const sent = (method: string) => requests.filter((r) => r.method === method);

    it('a farm with none submits it, on its own, and is told it is waiting', async () => {
        const field = await open({}, { POST: { status: 201, body: { identityVerification: 'pending_review' } } });
        const button = screen.getByRole('button', { name: 'eikField.submit' });
        expect(button).toBeDisabled();

        await userEvent.type(screen.getByLabelText('fields.address'), 'Плевен');
        await userEvent.type(field, '831641791');
        await userEvent.click(button);

        expect(await screen.findByText('eikField.state.PENDING')).toBeInTheDocument();
        expect(sent('POST')).toEqual([
            { url: '/api/t/platform/admin/farm-profile/eik', method: 'POST', body: { eik: '831641791' } },
        ]);
        // What was typed elsewhere on the form is still there.
        expect(screen.getByLabelText('fields.address')).toHaveValue('Плевен');
    });

    it('an ЕИК that still waits can be corrected, and the page says it was sent', async () => {
        const field = await open({ eikVerification: 'PENDING' }, { POST: { status: 201, body: {} } });
        expect(screen.getByText('eikField.state.PENDING')).toBeInTheDocument();
        expect(screen.queryByText('numberSent')).not.toBeInTheDocument();
        await userEvent.type(field, '175074752');
        await userEvent.click(screen.getByRole('button', { name: 'eikField.resubmit' }));
        expect(await screen.findByText('numberSent')).toBeInTheDocument();
        expect(sent('POST')[0]).toMatchObject({ url: '/api/t/platform/admin/farm-profile/eik', body: { eik: '175074752' } });
        expect(screen.getByRole('button', { name: 'eikField.resubmit' })).toBeDisabled();
    });

    it.each([
        ['eik', 'eikField.submit'],
        ['urn', 'urnField.submit'],
    ])('too many attempts (%s) are said in the reader\'s words, not the limiter\'s', async (field, button) => {
        await open({}, { POST: { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Retry after 1500 seconds.' } } } });
        await userEvent.type(screen.getByLabelText(`fields.${field}`), '0123456');
        await userEvent.click(screen.getByRole('button', { name: button }));
        expect(await screen.findByText('numberTooMany')).toBeInTheDocument();
        expect(screen.queryByText(/Too many requests/)).not.toBeInTheDocument();
    });

    it('a refusal is shown in words, and the number stays to be corrected', async () => {
        const field = await open({}, { POST: { status: 400, body: { error: { code: 'EIK_INVALID', message: 'Невалиден ЕИК' } } } });
        await userEvent.type(field, '123');
        await userEvent.click(screen.getByRole('button', { name: 'eikField.submit' }));
        expect(await screen.findByText('Невалиден ЕИК')).toBeInTheDocument();
        expect(field).toHaveValue('123');
    });

    it.each([
        ['VERIFIED', '831641791'],
        ['PENDING', '831641791'],
        ['DISPUTED', null],
        ['NONE', '831641791'],
    ])('is read-only once one is stored or decided (%s, stored: %s)', async (eikVerification, eik) => {
        const field = await open({ eik, eikVerification });
        expect(field).toHaveAttribute('readonly');
        expect(field).toHaveValue(eik ?? '');
        expect(screen.getByText(`eikField.state.${eikVerification}`)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'eikField.submit' })).not.toBeInTheDocument();
    });

    it('is no part of the form\'s own save, whose refusal is shown in words', async () => {
        await open({}, { PUT: { status: 400, body: { error: { code: 'X', message: 'Причината' } } } });
        await userEvent.type(screen.getByLabelText('fields.address'), 'Плевен');
        await userEvent.click(screen.getByRole('button', { name: 'save' }));

        expect(await screen.findByText('Причината')).toBeInTheDocument();
        expect(sent('PUT')[0].body).toMatchObject({ address: 'Плевен' });
        expect(sent('PUT')[0].body).not.toHaveProperty('eik');
        expect(screen.getByLabelText('fields.address')).toHaveValue('Плевен');
    });

    const URN_URL = '/api/t/platform/admin/farm-profile/urn';
    const urnField = () => screen.getByLabelText('fields.urn');
    const urnButton = (name = 'urnField.submit') => screen.queryByRole('button', { name });

    it('a farm submits its УРН, on its own, and is told what we wait for', async () => {
        await open({}, { POST: { status: 201, body: { identityVerification: 'pending_review' } } });
        expect(screen.getByText('urnField.hint')).toBeInTheDocument();
        expect(urnButton()).toBeDisabled();

        await userEvent.type(urnField(), '0123456');
        await userEvent.click(urnButton()!);

        expect(await screen.findByText('urnField.state.PENDING')).toBeInTheDocument();
        expect(sent('POST')).toEqual([{ url: URN_URL, method: 'POST', body: { urn: '0123456' } }]);
        // The ЕИК is another number: nothing was said about it.
        expect(screen.getByText('eikField.hint')).toBeInTheDocument();
    });

    it('one that still waits can be corrected', async () => {
        await open({ urnVerification: 'PENDING' }, { POST: { status: 201, body: {} } });
        await userEvent.type(urnField(), '0123457');
        await userEvent.click(urnButton('urnField.resubmit')!);
        await waitFor(() => expect(sent('POST')[0]?.body).toEqual({ urn: '0123457' }));
    });

    it('changing a waiting number and pressing «Запис» does not pass for sending it', async () => {
        const answers = {
            POST: { status: 201, body: {} },
            PUT: { status: 200, body: { ...PROFILE, urn: '0123457', urnVerification: 'PENDING' } },
        };
        await open({ urn: '0123456', urnVerification: 'PENDING' }, answers);
        expect(screen.getByText('urnField.state.PENDING')).toBeInTheDocument();

        await userEvent.clear(urnField());
        await userEvent.type(urnField(), '0123457');
        await userEvent.click(screen.getByRole('button', { name: 'save' }));
        expect(await screen.findByText('saved')).toBeInTheDocument();
        expect(sent('POST')).toEqual([]);
        expect(screen.getByText('urnField.state.CHANGED')).toBeInTheDocument();

        await userEvent.click(urnButton('urnField.resubmit')!);
        expect(await screen.findByText('numberSent')).toBeInTheDocument();
        expect(screen.getByText('urnField.state.PENDING')).toBeInTheDocument();
    });

    it('a number that looks like an ЕГН is refused in the server\'s words', async () => {
        await open({}, { POST: { status: 400, body: { error: { code: 'URN_LOOKS_LIKE_EGN', message: 'Това изглежда като ЕГН' } } } });
        await userEvent.type(urnField(), '1');
        await userEvent.click(urnButton()!);
        expect(await screen.findByText('Това изглежда като ЕГН')).toBeInTheDocument();
        // The state's own words give way to an error, so ask the button.
        expect(urnButton()).toBeInTheDocument();
    });

    it('a verified one is read-only, and the farm is called verified', async () => {
        await open({ urn: '0123456', urnVerification: 'VERIFIED', farmVerified: true });
        expect(urnField()).toHaveAttribute('readonly');
        expect(urnField()).toHaveValue('0123456');
        expect(screen.getByText('urnField.state.VERIFIED')).toBeInTheDocument();
        expect(urnButton()).toBeNull();
        expect(urnButton('urnField.resubmit')).toBeNull();
        expect(screen.getByText('farmVerified')).toBeInTheDocument();
        expect(screen.queryByText('howToVerify')).not.toBeInTheDocument();
    });

    it('a typed УРН nobody has checked does not make the farm verified', async () => {
        await open({ urn: '0123456' });
        expect(screen.queryByText('farmVerified')).not.toBeInTheDocument();
        expect(screen.getByText('howToVerify')).toBeInTheDocument();
        expect(urnField()).not.toHaveAttribute('readonly');
    });

    it('a disputed one says so and offers no second submission', async () => {
        await open({ urnVerification: 'DISPUTED' });
        expect(screen.getByText('urnField.state.DISPUTED')).toBeInTheDocument();
        expect(urnButton()).toBeNull();
        expect(urnButton('urnField.resubmit')).toBeNull();
    });

    it.each([
        ['submitting', 'POST', 409, 'FARM_URN_ALREADY_SUBMITTED', () => userEvent.click(urnButton()!)],
        ['saving the form', 'PUT', 400, 'FARM_PROFILE_URN_NOT_EDITABLE', () => userEvent.click(screen.getByRole('button', { name: 'save' }))],
    ])('decided by staff meanwhile, found out by %s: the page shows the decision and keeps the rest', async (_name, method, status, code, act) => {
        const answers: Record<string, { status: number; body: object }> = { [method]: { status, body: { error: { code, message: 'Вече е проверен' } } } };
        await open({}, answers);
        await userEvent.type(screen.getByLabelText('fields.address'), 'Плевен');
        await userEvent.type(urnField(), '0123457');
        answers.GET = { status: 200, body: { ...PROFILE, urn: '0123456', urnVerification: 'VERIFIED', farmVerified: true } };
        await act();

        expect(await screen.findByText('urnField.state.VERIFIED')).toBeInTheDocument();
        expect(urnField()).toHaveValue('0123456');
        expect(screen.getByLabelText('fields.address')).toHaveValue('Плевен');
    });

    it('control: the form still saves a УРН nobody has checked, for the diary', async () => {
        await open({});
        await userEvent.type(urnField(), '0123456');
        await userEvent.click(screen.getByRole('button', { name: 'save' }));
        await waitFor(() => expect(sent('PUT')[0]?.body).toMatchObject({ urn: '0123456' }));
        expect(sent('POST')).toEqual([]);
    });
});
