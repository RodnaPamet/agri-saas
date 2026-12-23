/**
 * #1738 — creating a farm re-mints the session before offering to open it.
 *
 * ## The defect, measured on production
 *
 * `memberships` is a JWT CLAIM and the Edge gate reads it, not the database —
 * there is none on the Edge. A token minted before the farm existed does not
 * carry the new membership, so `checkTenantAccess` returns `no_tenant_access`
 * (first farm) or `cross_tenant` (any later one), and the OWNER who just
 * created it lands on `/no-tenant` — a page that tells them to ask an
 * administrator for an invite.
 *
 * Verified against the live database at the time: the tenant row was present,
 * live, with exactly one `OWNER:ACTIVE` membership. Only the token was stale.
 *
 * ## Why it went unnoticed
 *
 * The SIGN-UP walk ends in `signIn('credentials', …)`, which mints a token
 * AFTER the membership exists — so a brand-new user is fine. Only the
 * signed-in walk (`startAtFarmType`) is affected, which is the path every
 * existing user takes to create a second farm.
 *
 * ## What is asserted, and why it is the POST and not a mock
 *
 * The app mounts no `<SessionProvider>` by design, so `useSession().update()`
 * is unavailable. The wizard therefore replicates what next-auth 4.24.15's
 * `update()` does — `getCsrfToken()` then a JSON POST to
 * `/api/auth/session`, which is the request that makes the `jwt` callback run
 * with `trigger === 'update'`.
 *
 * These assert that exact request shape, because it is a contract with a
 * dependency rather than with our own code: if an upgrade changes how an
 * update is signalled, nothing else in this repo would notice, and the
 * production symptom is silent.
 */
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: mockPush }),
}));

jest.mock('next-intl', () => ({
    useLocale: () => 'bg',
    useTranslations: () => {
        const t = (key: string) => key;
        (t as unknown as { rich: (k: string) => string }).rich = (k: string) => k;
        return t;
    },
}));

const mockGetCsrfToken = jest.fn(async (): Promise<string | undefined> => 'csrf-test-token');
jest.mock('next-auth/react', () => ({
    signIn: jest.fn(async () => ({ error: undefined })),
    getCsrfToken: () => mockGetCsrfToken(),
}));

jest.mock('@/components/auth/TurnstileWidget', () => ({
    TurnstileWidget: () => null,
}));

import { OpenAccepted } from '@/app/invite/accepted/OpenAccepted';
import { FarmWizard } from '@/app/start/FarmWizard';
import { TERMS_VERSION } from '@/lib/legal/terms';

let calls: { url: string; init?: { method?: string; body?: string } }[];
let farmsOk: boolean;

beforeEach(() => {
    jest.clearAllMocks();
    calls = [];
    farmsOk = true;
    mockGetCsrfToken.mockResolvedValue('csrf-test-token');
    global.fetch = jest.fn(async (url: unknown, init?: unknown) => {
        const u = String(url);
        calls.push({ url: u, init: init as { method?: string; body?: string } | undefined });
        if (u.includes('/api/me/farms')) {
            return {
                ok: farmsOk,
                status: farmsOk ? 200 : 400,
                json: async () => ({
                    farm: { id: 'f1', slug: 'agrent-platform-83605c04', name: 'Agrent Platform' },
                    identityVerification: 'not_requested',
                }),
            };
        }
        return { ok: true, status: 200, json: async () => ({ turnstileSitekey: null }) };
    }) as unknown as typeof fetch;
});

/** The signed-in walk: type → name → finish. */
async function createFarm() {
    render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
    fireEvent.click(screen.getByText('typeIndividual'));
    fireEvent.change(screen.getByLabelText('farmNameLabel'), { target: { value: 'Agrent Platform' } });
    fireEvent.click(screen.getByText('finish'));
}

const sessionPost = () =>
    calls.find((c) => c.url.includes('/api/auth/session') && c.init?.method === 'POST');

describe('the session is re-minted after the farm is created', () => {
    it('POSTs to /api/auth/session — the request that sets trigger=update', async () => {
        await createFarm();
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());

        // THE MUTATION TARGET. Without this the OWNER is sent to /no-tenant.
        expect(sessionPost()).toBeDefined();
    });

    it('sends the csrf token as JSON, matching next-auth 4.24.15 update()', async () => {
        await createFarm();
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());

        const post = sessionPost()!;
        // `fetchData` sets `Content-Type: application/json`, JSON-stringifies
        // the body and switches to POST when a body is present
        // (`client/_utils.ts`). A form-encoded body or a missing csrf token is
        // rejected by the session route and the re-mint silently does nothing.
        expect(JSON.parse(post.init!.body as string)).toEqual({
            csrfToken: 'csrf-test-token',
            data: {},
        });
        expect(mockGetCsrfToken).toHaveBeenCalled();
    });

    it('refreshes AFTER the farm exists, not before', async () => {
        await createFarm();
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());

        const farmsAt = calls.findIndex((c) => c.url.includes('/api/me/farms'));
        const sessionAt = calls.findIndex(
            (c) => c.url.includes('/api/auth/session') && c.init?.method === 'POST',
        );
        // Order is the whole point: re-minting before the membership exists
        // returns the same stale claims and the bug survives.
        expect(farmsAt).toBeGreaterThanOrEqual(0);
        expect(sessionAt).toBeGreaterThan(farmsAt);
    });

    it('does NOT refresh when creation FAILED', async () => {
        farmsOk = false;
        await createFarm();
        await waitFor(() => expect(screen.getByText('failed')).toBeInTheDocument());

        // No membership was gained, so there is nothing to re-mint — and a
        // refresh here would spend a request to confirm the claims it already
        // has.
        expect(sessionPost()).toBeUndefined();
    });

    it('still reaches the done step when the refresh THROWS', async () => {
        // The farm is created by this point. A refresh failure must not
        // present as a creation failure — the fallback is the one the user
        // already has, signing out and back in.
        mockGetCsrfToken.mockRejectedValue(new Error('offline'));

        await createFarm();

        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());
    });

    it('offers the farm by the slug the SERVER returned', async () => {
        // Paired with the refresh because the two fail together: the button
        // navigates into the tenant the Edge has just been taught about, and a
        // client-guessed slug would 404 past a correct token.
        await createFarm();
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());

        fireEvent.click(screen.getByText('doneOpen'));
        expect(mockPush).toHaveBeenCalledWith('/t/agrent-platform-83605c04');
    });
});

/** The hold is a claim in the cookie, and it can be older than being let in (#3847). */
describe('a farm refused for an access key', () => {
    const refusedKey = { ok: false, status: 403, json: async () => ({ error: { code: 'ACCESS_KEY_REQUIRED' } }) };

    function farmsAnswer(...answers: object[]) {
        const next = [...answers];
        const base = global.fetch as unknown as (u: unknown, i?: unknown) => Promise<object>;
        global.fetch = jest.fn(async (url: unknown, init?: unknown) => {
            const normal = await base(url, init);
            return String(url).includes('/api/me/farms') ? (next.shift() ?? normal) : normal;
        }) as unknown as typeof fetch;
    }
    const farmPosts = () => calls.filter((c) => c.url.includes('/api/me/farms'));

    it('is asked again after a refresh, so the filled-in form is not lost', async () => {
        farmsAnswer(refusedKey);
        await createFarm();
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());

        expect(farmPosts()).toHaveLength(2);
        expect(farmPosts()[1].init?.body).toBe(farmPosts()[0].init?.body);
        const order = calls.map((c) => c.url).filter((u) => /me\/farms|auth\/session/.test(u));
        expect(order.slice(0, 3)).toEqual(['/api/me/farms', '/api/auth/session', '/api/me/farms']);
    });

    it('is asked again once only: somebody still held gets no farm', async () => {
        farmsAnswer(refusedKey, refusedKey);
        await createFarm();
        await waitFor(() => expect(farmPosts()).toHaveLength(2));
        expect(screen.queryByText('doneTitle')).not.toBeInTheDocument();
    });

    const keyOf = (post: (typeof calls)[number]) =>
        (post.init as unknown as { headers: Record<string, string> }).headers['Idempotency-Key'];

    it('sends one key for every attempt, so a lost answer cannot make a second farm', async () => {
        const base = global.fetch as unknown as (u: unknown, i?: unknown) => Promise<object>;
        let lost = false;
        global.fetch = jest.fn(async (url: unknown, init?: unknown) => {
            const answer = await base(url, init);
            if (String(url).includes('/api/me/farms') && !lost) {
                lost = true;
                throw new Error('connection lost');
            }
            return answer;
        }) as unknown as typeof fetch;
        await createFarm();
        expect(await screen.findByText('failed')).toBeInTheDocument();
        fireEvent.click(screen.getByText('finish'));
        expect(await screen.findByText('doneTitle')).toBeInTheDocument();
        expect(farmPosts()).toHaveLength(2);
        expect(keyOf(farmPosts()[0])).toBeTruthy();
        expect(keyOf(farmPosts()[1])).toBe(keyOf(farmPosts()[0]));
    });

    const refusal = (error: object) => ({ ok: false, status: 403, json: async () => ({ error }) });

    it('says what to do when a farm still owes its code', async () => {
        farmsAnswer(refusal({ code: 'MFA_REQUIRED', params: { tenantSlug: 'my-farm' } }));
        await createFarm();
        const link = await screen.findByRole('link', { name: 'link' });
        expect(link.getAttribute('href')).toMatch(/^\/t\/my-farm\/auth\/mfa\?next=/);
        expect(screen.queryByText('failed')).not.toBeInTheDocument();
    });

    it("shows the server's sentence while the account is waiting to be deleted", async () => {
        farmsAnswer(refusal({ code: 'ACCOUNT_DELETION_PENDING', message: 'asked to be deleted' }));
        await createFarm();
        expect(await screen.findByText('asked to be deleted')).toBeInTheDocument();
        expect(screen.queryByText('failed')).not.toBeInTheDocument();
    });

    it('control: any other refusal keeps the general message', async () => {
        farmsAnswer(refusal({ code: 'SOMETHING_ELSE', message: 'internal words' }));
        await createFarm();
        expect(await screen.findByText('failed')).toBeInTheDocument();
        expect(screen.queryByText('internal words')).not.toBeInTheDocument();
    });
});

/** The accepted-invitation step: the session is refreshed first, then the farm opens. */
describe('an accepted invitation (`/invite/accepted`)', () => {
    const labels = { opening: 'opening', failed: 'failed', retry: 'retry' };
    const navigate = jest.fn();
    const fetchMock = jest.fn();
    const show = () => render(<OpenAccepted destination="/t/farm/dashboard" labels={labels} navigate={navigate} />);

    beforeEach(() => {
        navigate.mockReset();
        fetchMock.mockReset();
        mockGetCsrfToken.mockReset().mockResolvedValue('csrf');
        global.fetch = fetchMock as unknown as typeof fetch;
    });

    it('opens the farm only once the refresh has finished', async () => {
        let finish!: (r: { ok: boolean }) => void;
        fetchMock.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
        show();

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('/api/auth/session');
        expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } });
        expect(JSON.parse(init.body)).toEqual({ csrfToken: 'csrf', data: {} });
        expect(navigate).not.toHaveBeenCalled();

        finish({ ok: true });
        await waitFor(() => expect(navigate).toHaveBeenCalledWith('/t/farm/dashboard'));
        expect(navigate).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['a refused refresh', () => fetchMock.mockResolvedValueOnce({ ok: false })],
        ['no connection', () => fetchMock.mockRejectedValueOnce(new Error('offline'))],
        ['no CSRF token', () => mockGetCsrfToken.mockResolvedValueOnce(undefined)],
    ])('%s says so and offers another try', async (_name, fail) => {
        fail();
        show();
        expect(await screen.findByText('failed')).toBeInTheDocument();
        expect(navigate).not.toHaveBeenCalled();

        fetchMock.mockResolvedValue({ ok: true });
        fireEvent.click(screen.getByRole('button', { name: 'retry' }));
        await waitFor(() => expect(navigate).toHaveBeenCalledWith('/t/farm/dashboard'));
    });

    it.each([
        ['the first request', () => mockGetCsrfToken.mockReturnValue(new Promise(() => {})), 0],
        ['the refresh itself', () => fetchMock.mockReturnValue(new Promise(() => {})), 1],
    ])('%s never answering ends in another try', async (_name, stall, posts) => {
        jest.useFakeTimers();
        try {
            stall();
            show();
            await act(async () => { await jest.advanceTimersByTimeAsync(19_000); });
            expect(screen.getByText('opening')).toBeInTheDocument();

            await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
            expect(screen.getByRole('button', { name: 'retry' })).toBeInTheDocument();
            expect(navigate).not.toHaveBeenCalled();
            expect(fetchMock).toHaveBeenCalledTimes(posts);
        } finally {
            jest.useRealTimers();
        }
    });

    it('a first request that answers after the limit starts nothing', async () => {
        jest.useFakeTimers();
        try {
            let answer!: (token: string) => void;
            mockGetCsrfToken.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
            show();
            await act(async () => { await jest.advanceTimersByTimeAsync(21_000); });
            await act(async () => { answer('csrf'); });
            expect(fetchMock).not.toHaveBeenCalled();
            expect(navigate).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });
});
