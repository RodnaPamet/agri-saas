/**
 * The six-step farm wizard (P3.8).
 *
 * These assert the things the API contracts FORCE, because those are the ones
 * a future edit would break without noticing:
 *
 *   * the ЕИК check is a POST — a GET would put a possible ЕГН in a URL that
 *     iOS CFNetwork logs unsuppressably;
 *   * a valid-looking ЕГН blocks the step rather than warning and allowing;
 *   * step 6 never implies the ЕИК was ACCEPTED, because
 *     `identityVerification: 'pending_review'` is returned unconditionally and
 *     a colliding claim is invisible at creation;
 *   * the slug comes from the RESPONSE, since it carries a uniqueness suffix.
 */
import { FARM_NAME_MAX } from '@/lib/schemas/farm-limits';
import { cleanup, render, screen, fireEvent, waitFor, act } from '@testing-library/react';

const mockPush = jest.fn();
let mockQuery = '';
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: mockPush }),
    useSearchParams: () => new URLSearchParams(mockQuery),
}));

/**
 * `useTranslations` returns the KEY, plus any params, so a test can assert on
 * interpolation (`eikValidNamed` carrying the registry name) and not just on
 * which key was chosen.
 *
 * `useLocale` is included deliberately: `next-intl` is a barrel, and a partial
 * mock turns the first component to reach a missing export into
 * "x is not a function" — the hazard this repo has hit across ~55 suites.
 */
jest.mock('next-intl', () => ({
    useLocale: () => 'bg',
    useTranslations: () => {
        const t = (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key;
        // `t.rich` is a PROPERTY of the returned function, and the consent
        // label (P3.1) calls it. A bare function mock has no `.rich`, so the
        // account step would die with "t.rich is not a function" — the same
        // partial-mock hazard as a missing barrel export, one level down.
        // Returning the key keeps this file's key-echo contract; the rendered
        // links are the a11y suite's business, which uses real copy.
        (t as unknown as { rich: (k: string) => string }).rich = (k: string) => k;
        return t;
    },
}));

let mockProviders: Record<string, object> = {};
const mockSignIn = jest.fn(async () => ({ error: undefined }));
/**
 * `getCsrfToken` is mocked alongside `signIn` because #1738 made the wizard
 * re-mint the session after creating a farm. A mock carrying only `signIn`
 * leaves the new import undefined and the create step dies with
 * "getCsrfToken is not a function" — the partial-barrel hazard this file's
 * `next-intl` comment already records, one module over.
 */
jest.mock('next-auth/react', () => ({
    signIn: (...a: unknown[]) => mockSignIn(...(a as [])),
    getCsrfToken: jest.fn(async () => 'csrf-test-token'),
    getProviders: async () => mockProviders,
}));

/** The widget is covered by its own suite; here it must simply not render. */
jest.mock('@/components/auth/TurnstileWidget', () => ({
    TurnstileWidget: () => null,
}));

import LoginPage from '@/app/login/page';
import { FarmWizard } from '@/app/start/FarmWizard';
import { TERMS_VERSION } from '@/lib/legal/terms';

/** Queue of responses, matched by URL substring. */
let routes: Record<string, { ok: boolean; body: unknown }>;

function mockFetch() {
    global.fetch = jest.fn(async (url: unknown, init?: unknown) => {
        const u = String(url);
        const hit = Object.keys(routes).find((k) => u.includes(k));
        const r = hit ? routes[hit] : { ok: true, body: {} };
        calls.push({ url: u, init: init as { method?: string; body?: string } | undefined });
        return { ok: r.ok, status: r.ok ? 200 : 400, json: async () => r.body };
    }) as unknown as typeof fetch;
}

let calls: { url: string; init?: { method?: string; body?: string } }[];

/** Walk from the farm-type step to the ЕИК step. */
function chooseCompany() {
    fireEvent.click(screen.getByText('typeCompany'));
}

beforeEach(() => {
    jest.clearAllMocks();
    mockProviders = { google: {}, credentials: {} };
    calls = [];
    routes = {
        '/api/auth/ui-config': { ok: true, body: { turnstileSitekey: null } },
        '/api/public/eik-check': { ok: true, body: { valid: true, looksLikeEgn: false, registryName: 'ЗК ПОБЕДА' } },
        '/api/me/farms': {
            ok: true,
            body: { farm: { id: 'f1', slug: 'zk-pobeda-mg3k1x', name: 'ЗК ПОБЕДА' }, identityVerification: 'pending_review' },
        },
    };
    mockFetch();
});

describe('the ЕИК check travels in a BODY, never a query string', () => {
    it('calls eik-check with POST and the value in the body', async () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();

        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: '831641791' } });
        await act(async () => {
            jest.advanceTimersByTime?.(500);
            await new Promise((r) => setTimeout(r, 500));
        });

        const check = calls.find((c) => c.url.includes('/api/public/eik-check'));
        expect(check).toBeDefined();
        // The whole point. A GET would put a value that may be an ЕГН into a
        // URL — logged by iOS CFNetwork unsuppressably, plus browser history
        // and Referer. P3.10 added the POST form for this caller.
        expect(check!.init?.method).toBe('POST');
        expect(check!.url).not.toContain('?');
        expect(check!.url).not.toContain('831641791');
        expect(JSON.parse(check!.init!.body as string)).toEqual({ eik: '831641791' });
    });

    it('prefills the farm name from the registry', async () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();
        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: '831641791' } });
        await waitFor(() =>
            expect(screen.getByText(/eikValidNamed/)).toBeInTheDocument(),
        );
        // The interpolated name, so the «Валиден ЕИК — ЗК ПОБЕДА» copy is
        // actually carrying the registry's answer.
        expect(screen.getByText(/ЗК ПОБЕДА/)).toBeInTheDocument();
    });

    /** Types a number, waits for its answer, and reads the name on the next step. */
    async function nameAfter(eik: string, registryName: string | null) {
        routes['/api/public/eik-check'] = { ok: true, body: { valid: true, looksLikeEgn: false, registryName } };
        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: eik } });
        await waitFor(() => expect(screen.getByRole('button', { name: 'eikYesMine' })).not.toBeDisabled());
        fireEvent.click(screen.getByRole('button', { name: 'eikYesMine' }));
        return document.getElementById('w-farm-name') as HTMLInputElement;
    }
    const back = () => fireEvent.click(screen.getByText('back'));

    it('a corrected number takes its own name, or none, never the first one’s', async () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();
        expect((await nameAfter('831641791', 'ГРЕШНА ЕООД')).value).toBe('ГРЕШНА ЕООД');
        back();
        expect((await nameAfter('999000015', 'ВЯРНА ЕООД')).value).toBe('ВЯРНА ЕООД');
        back();
        expect((await nameAfter('999000022', null)).value).toBe('');
    });

    it('the name goes with the number: cleared, or a farm without an ЕИК', async () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();
        await nameAfter('831641791', 'ЧУЖДА ЕООД');
        back();
        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: '' } });
        fireEvent.click(screen.getByRole('button', { name: 'eikSkip' }));
        const field = () => document.getElementById('w-farm-name') as HTMLInputElement;
        expect(field().value).toBe('');
        back();
        await nameAfter('831641791', 'ЧУЖДА ЕООД');
        back();
        back();
        fireEvent.click(screen.getByRole('button', { name: /typeIndividual/ }));
        expect(field().value).toBe('');
    });

    it('a registered name too long for a farm is shown and not filled in', async () => {
        const long = `${'Д'.repeat(FARM_NAME_MAX)} ЕООД`;
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();
        await nameAfter('831641791', 'КРАТКА ЕООД');
        back();
        routes['/api/public/eik-check'] = { ok: true, body: { valid: true, looksLikeEgn: false, registryName: long } };
        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: '999000015' } });
        expect(await screen.findByText(new RegExp(long))).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'eikYesMine' }));
        const field = document.getElementById('w-farm-name') as HTMLInputElement;
        expect(field.value).toBe('');
        expect(field.maxLength).toBe(FARM_NAME_MAX);
    });

    it('keeps what the person wrote even when it is the register’s own words', async () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();
        const field = await nameAfter('831641791', 'МОЯТА ЕООД');
        fireEvent.change(field, { target: { value: 'МОЯТА' } });
        fireEvent.change(field, { target: { value: 'МОЯТА ЕООД' } });
        back();
        expect((await nameAfter('999000015', 'ДРУГА ЕООД')).value).toBe('МОЯТА ЕООД');
    });

    it('never touches a name the person wrote', async () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();
        fireEvent.change(await nameAfter('831641791', 'ОТ РЕГИСТЪРА ЕООД'), { target: { value: 'Моята ферма' } });
        back();
        expect((await nameAfter('999000015', 'ДРУГА ЕООД')).value).toBe('Моята ферма');
    });
});

describe('an ЕГН stops the step dead', () => {
    it('shows the ЕГН warning and leaves the primary action disabled', async () => {
        routes['/api/public/eik-check'] = {
            ok: true,
            body: { valid: false, looksLikeEgn: true, registryName: null },
        };
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();

        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: '7523169263' } });
        await waitFor(() => expect(screen.getByText('eikLooksLikeEgn')).toBeInTheDocument());

        // Warning AND refusal. Allowing it would file a personal identity
        // number as the farm's ЕИК, where it reaches the ДНЕВНИК PDF and the
        // БАБХ register export.
        // `getByRole`, not `getByText`: the latter returns the text node
        // INSIDE the button, which is never disabled — so the assertion
        // passed in both polarities. The control below was passing
        // vacuously until this was fixed, which is exactly what a control
        // is supposed to make impossible.
        expect(screen.getByRole('button', { name: 'eikYesMine' })).toBeDisabled();
    });

    it('an INVALID number is also refused', async () => {
        routes['/api/public/eik-check'] = {
            ok: true,
            body: { valid: false, looksLikeEgn: false, registryName: null },
        };
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();
        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: '123456789' } });
        await waitFor(() => expect(screen.getByText('eikInvalid')).toBeInTheDocument());
        expect(screen.getByRole('button', { name: 'eikYesMine' })).toBeDisabled();
    });

    it('…and a VALID one is allowed — the control', async () => {
        // Without this, a step that disabled the button unconditionally would
        // satisfy both assertions above while breaking the feature.
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();
        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: '831641791' } });
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'eikYesMine' })).not.toBeDisabled(),
        );
    });
});

describe('step 6 never implies the number was accepted', () => {
    const farmBody = () => JSON.parse(calls.find((c) => c.url.includes('/api/me/farms'))!.init!.body as string);

    async function finishAs(identityVerification: string, number: { eik?: string; urn?: string } = {}) {
        routes['/api/me/farms'] = {
            ok: true,
            body: {
                farm: { id: 'f1', slug: 'zk-pobeda-mg3k1x', name: 'ЗК ПОБЕДА' },
                identityVerification,
            },
        };
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        if (number.eik === undefined) {
            fireEvent.click(screen.getByText('typeIndividual'));
        } else {
            chooseCompany();
            fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: number.eik } });
            const next = await screen.findByRole('button', { name: number.eik ? 'eikYesMine' : 'eikSkip' });
            await waitFor(() => expect(next).toBeEnabled());
            fireEvent.click(next);
        }
        if (number.urn) fireEvent.change(screen.getByLabelText('urnLabel'), { target: { value: number.urn } });
        fireEvent.change(screen.getByLabelText('farmNameLabel'), { target: { value: 'Ферма' } });
        fireEvent.click(screen.getByText('finish'));
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());
    }

    it.each([
        ['pending_review', { eik: '831641791' }, 'doneIdentityPending', { eik: '831641791' }],
        ['deferred', { eik: '831641791' }, 'doneIdentityDeferred', { eik: '831641791' }],
        ['pending_review', { urn: '012 3456' }, 'doneUrnPending', { urn: '012 3456' }],
        ['deferred', { urn: '0123456' }, 'doneUrnDeferred', { urn: '0123456' }],
        ['not_requested', {}, 'doneNumberNone', {}],
        ['not_requested', { eik: '' }, 'doneIdentityNone', {}],
        // A firm that has not its ЕИК at hand may give the УРН instead.
        ['pending_review', { eik: '', urn: '0123456' }, 'doneUrnPending', { urn: '0123456' }],
    ])('%s after %j renders %s', async (given, number, expected, sent) => {
        await finishAs(given, number);
        expect(screen.getByText(expected)).toBeInTheDocument();
        expect(farmBody()).toEqual({ name: 'Ферма', ...sent });
    });

    it('asks for a УРН only where there is no ЕИК', async () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        fireEvent.click(screen.getByText('typeIndividual'));
        fireEvent.change(screen.getByLabelText('urnLabel'), { target: { value: '0123456' } });
        // They change their mind: a number typed for the other kind is not sent.
        fireEvent.click(screen.getByText('back'));
        chooseCompany();
        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: '831641791' } });
        await waitFor(() => expect(screen.getByRole('button', { name: 'eikYesMine' })).toBeEnabled());
        fireEvent.click(screen.getByRole('button', { name: 'eikYesMine' }));
        expect(screen.queryByLabelText('urnLabel')).not.toBeInTheDocument();
        fireEvent.click(screen.getByText('finish'));
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());
        expect(farmBody()).toEqual({ name: 'ЗК ПОБЕДА', eik: '831641791' });
    });

    it('an ЕИК typed first does not hide the УРН of somebody who turns out to have none', async () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        chooseCompany();
        fireEvent.change(screen.getByLabelText('eikLabel'), { target: { value: '83164' } });
        fireEvent.click(screen.getByText('back'));
        fireEvent.click(screen.getByText('typeIndividual'));
        fireEvent.change(screen.getByLabelText('farmNameLabel'), { target: { value: 'Ферма' } });
        fireEvent.change(screen.getByLabelText('urnLabel'), { target: { value: '0123456' } });
        fireEvent.click(screen.getByText('finish'));
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());
        expect(farmBody()).toEqual({ name: 'Ферма', urn: '0123456' });
    });

    it.each(['URN_LOOKS_LIKE_EGN', 'URN_INVALID'])('%s is said in the server\'s words, on the same step', async (code) => {
        routes['/api/me/farms'] = { ok: false, body: { error: { code, message: 'Какво да се поправи' } } };
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        fireEvent.click(screen.getByText('typeIndividual'));
        fireEvent.change(screen.getByLabelText('farmNameLabel'), { target: { value: 'Ферма' } });
        fireEvent.change(screen.getByLabelText('urnLabel'), { target: { value: '1' } });
        fireEvent.click(screen.getByText('finish'));
        expect(await screen.findByText('Какво да се поправи')).toBeInTheDocument();
        expect(screen.getByLabelText('urnLabel')).toHaveValue('1');
    });

    it('the headline and the identity line are SEPARATE elements', async () => {
        // «Стопанството Ви е онлайн» is true of the farm. Merged into one
        // sentence with a just-submitted number it would read as "your number
        // was accepted", which is not known and may be false.
        await finishAs('pending_review', { urn: '0123456' });
        const headline = screen.getByText('doneTitle');
        const identity = screen.getByText('doneUrnPending');
        expect(headline).not.toBe(identity);
        expect(headline.textContent).not.toContain('doneUrnPending');
    });
});

describe('the slug comes from the response', () => {
    it('navigates to the server-generated slug, not a derived one', async () => {
        routes['/api/me/farms'] = {
            ok: true,
            body: {
                // Deliberately NOT the transliteration of the typed name: the
                // server appends a uniqueness suffix, so a client-side guess
                // would 404.
                farm: { id: 'f1', slug: 'ferma-slantse-9xk2', name: 'Ферма Слънце' },
                identityVerification: 'not_requested',
            },
        };
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        fireEvent.click(screen.getByText('typeIndividual'));
        fireEvent.change(screen.getByLabelText('farmNameLabel'), { target: { value: 'Ферма Слънце' } });
        fireEvent.click(screen.getByText('finish'));
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());

        fireEvent.click(screen.getByText('doneOpen'));
        expect(mockPush).toHaveBeenCalledWith('/t/ferma-slantse-9xk2');
    });
});

describe('the step counter reflects the path actually taken', () => {
    it('the физическо лице path is shorter than the ЕИК path', () => {
        const { unmount } = render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        fireEvent.click(screen.getByText('typeIndividual'));
        // type → name → done. A fixed "of 6" would promise a step that never
        // arrives on this branch.
        expect(screen.getByText(/"total":3/)).toBeInTheDocument();
        unmount();

        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        fireEvent.click(screen.getByText('typeCompany'));
        // type → eik → name → done
        expect(screen.getByText(/"total":4/)).toBeInTheDocument();
    });

    it('an unauthenticated visitor walks the registration steps too', () => {
        render(<FarmWizard startAtFarmType={false} termsVersion={TERMS_VERSION} />);
        expect(screen.getByText('accountTitle')).toBeInTheDocument();
        // account → code → type → (eik) → name → done
        expect(screen.getByText(/"total":6/)).toBeInTheDocument();
    });
});

describe('consent is required, and the version is the one displayed', () => {
    /** Walk the account step up to the point of submitting. */
    function fillAccount() {
        fireEvent.change(screen.getByLabelText('name'), { target: { value: 'Иван' } });
        fireEvent.change(screen.getByLabelText('email'), { target: { value: 'i@example.bg' } });
        fireEvent.change(screen.getByLabelText('password'), { target: { value: 'a-long-enough-pw' } });
    }

    it('the primary action stays disabled until BOTH boxes are ticked', () => {
        render(<FarmWizard startAtFarmType={false} termsVersion={TERMS_VERSION} />);
        fillAccount();
        // Everything else is filled, so the boxes are the only thing holding it.
        expect(screen.getByRole('button', { name: 'accountSubmit' })).toBeDisabled();

        // The terms alone are not enough: the 18+ declaration (OD33) is its
        // own act and its own box.
        fireEvent.click(screen.getByLabelText('termsConsentLabel'));
        expect(screen.getByRole('button', { name: 'accountSubmit' })).toBeDisabled();

        fireEvent.click(screen.getByLabelText('ageDeclarationLabel'));
        expect(screen.getByRole('button', { name: 'accountSubmit' })).not.toBeDisabled();
    });

    it('the declaration alone is not enough either — the control', () => {
        render(<FarmWizard startAtFarmType={false} termsVersion={TERMS_VERSION} />);
        fillAccount();
        fireEvent.click(screen.getByLabelText('ageDeclarationLabel'));
        expect(screen.getByRole('button', { name: 'accountSubmit' })).toBeDisabled();
    });

    it('sends acceptedTerms and the version it was given', async () => {
        render(<FarmWizard startAtFarmType={false} termsVersion={TERMS_VERSION} />);
        fillAccount();
        for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
        fireEvent.click(screen.getByRole('button', { name: 'accountSubmit' }));

        await waitFor(() =>
            expect(calls.some((c) => c.url.includes('/api/auth/register/start'))).toBe(true),
        );
        const start = calls.find((c) => c.url.includes('/api/auth/register/start'))!;
        const body = JSON.parse(start.init!.body as string);
        expect(body.acceptedTerms).toBe(true);
        // OD33 — register/start refuses without it.
        expect(body.ageConfirmed).toBe(true);
        // The version the PAGE served, not one the client invented — the
        // server refuses any other value, so a mismatch here would mean every
        // registration 400s.
        expect(body.termsVersion).toBe(TERMS_VERSION);
    });

    it('a stale-version refusal says to reload, not "something went wrong"', async () => {
        routes['/api/auth/register/start'] = {
            ok: false,
            body: { error: 'terms_version_stale', currentVersion: 'later-version' },
        };
        render(<FarmWizard startAtFarmType={false} termsVersion={TERMS_VERSION} />);
        fillAccount();
        for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
        fireEvent.click(screen.getByRole('button', { name: 'accountSubmit' }));

        // The one refusal worth naming: the only useful action is to reload and
        // read the new terms, and the generic message would send the person
        // round the same loop.
        await waitFor(() => expect(screen.getByText('consentStale')).toBeInTheDocument());
        expect(screen.queryByText('failed')).not.toBeInTheDocument();
    });

    it('…and any other refusal keeps the single generic message — the control', async () => {
        // Without this, a handler that showed `consentStale` for everything
        // would satisfy the test above while losing every other distinction.
        routes['/api/auth/register/start'] = {
            ok: false,
            body: { error: 'password_breached' },
        };
        render(<FarmWizard startAtFarmType={false} termsVersion={TERMS_VERSION} />);
        fillAccount();
        for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
        fireEvent.click(screen.getByRole('button', { name: 'accountSubmit' }));

        await waitFor(() => expect(screen.getByText('failed')).toBeInTheDocument());
        expect(screen.queryByText('consentStale')).not.toBeInTheDocument();
    });
});

describe('a signed-in visitor is adding a farm, not registering', () => {
    it('starts at the farm-type step', () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        expect(screen.getByText('typeTitle')).toBeInTheDocument();
        expect(screen.queryByText('accountTitle')).not.toBeInTheDocument();
    });

    it('and does not sign in again', async () => {
        render(<FarmWizard startAtFarmType termsVersion={TERMS_VERSION} />);
        fireEvent.click(screen.getByText('typeIndividual'));
        fireEvent.change(screen.getByLabelText('farmNameLabel'), { target: { value: 'Ферма' } });
        fireEvent.click(screen.getByText('finish'));
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());
        expect(mockSignIn).not.toHaveBeenCalled();
    });
});

/** The way to the wizard from the sign-in page (#3843). */
describe('the links on the sign-in page', () => {
    const shown = async (config: { credentialsFormHidden: boolean; registrationOpen: boolean }) => {
        routes = { '/api/auth/ui-config': { ok: true, body: config } };
        mockFetch();
        mockProviders = { google: {}, apple: {}, credentials: {} };
        const { container } = render(<LoginPage />);
        // Rendered once the providers and the configuration have both arrived.
        await screen.findByRole('button', { name: 'continueWithApple' });
        const hrefs = (name: string) => screen.queryAllByRole('link', { name }).map((a) => a.getAttribute('href'));
        return {
            form: container.querySelector('#credentials-form') !== null,
            register: hrefs('registerLink'),
            forgot: hrefs('forgotPassword'),
        };
    };

    it.each([true, false])('offer registration whether or not the password form is hidden (%s)', async (credentialsFormHidden) => {
        expect(await shown({ credentialsFormHidden, registrationOpen: true })).toEqual({
            form: !credentialsFormHidden,
            register: ['/start?signin=1'],
            // A forgotten password is only offered beside a password.
            forgot: credentialsFormHidden ? [] : ['/forgot-password'],
        });
    });

    it('leave registration out while the phone waits for its sign-in, and carry any other destination', async () => {
        const config = { credentialsFormHidden: true, registrationOpen: true };
        try {
            mockQuery = 'callbackUrl=%2Fapi%2Fauth%2Fnative%2Fcomplete';
            expect((await shown(config)).register).toEqual([]);
            cleanup();
            mockQuery = 'next=%2Fshare';
            expect((await shown(config)).register).toEqual(['/start?signin=1&next=%2Fshare']);
        } finally {
            mockQuery = '';
        }
    });

    it.each([true, false])('do not offer a registration that is closed (form hidden: %s)', async (credentialsFormHidden) => {
        expect((await shown({ credentialsFormHidden, registrationOpen: false })).register).toEqual([]);
    });
});

/** Google and Apple only (OD71). */
describe('step 1 where passwords are closed', () => {
    const open = (startAtFarmType = false) =>
        render(<FarmWizard providersOnly startAtFarmType={startAtFarmType} termsVersion={TERMS_VERSION} />);

    it.each(['google', 'apple'])('registers with %s and comes back to the wizard', async (provider) => {
        mockProviders = { google: {}, apple: {} };
        const { container } = open();
        await userClick(provider === 'google' ? 'continueWithGoogle' : 'continueWithApple');
        expect(mockSignIn).toHaveBeenCalledWith(provider, { callbackUrl: '/start?signin=1' });
        // Where a second account gets made: told how to keep the first (#3741).
        expect(screen.getByText('appleExistingAccount')).toBeInTheDocument();
        // No password, e-mail or code anywhere, and nothing was sent to register.
        expect(container.querySelectorAll('input')).toHaveLength(0);
        expect(calls.filter((c) => c.url.includes('/register/'))).toEqual([]);
    });

    it('offers Apple only where the server has it', async () => {
        open();
        await screen.findByRole('button', { name: 'continueWithGoogle' });
        await act(async () => undefined);
        expect(screen.queryByRole('button', { name: 'continueWithApple' })).not.toBeInTheDocument();
        expect(screen.queryByText('appleExistingAccount')).not.toBeInTheDocument();
    });

    it('carries on at the farm step once signed in, counting from there', () => {
        open(true);
        expect(screen.getByText('typeTitle')).toBeInTheDocument();
        expect(screen.getByText('stepOf:{"current":1,"total":4}')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'continueWithGoogle' })).not.toBeInTheDocument();
    });

    it('control: the password form is step 1 everywhere else', () => {
        render(<FarmWizard startAtFarmType={false} termsVersion={TERMS_VERSION} />);
        expect(screen.getByLabelText('password')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'continueWithGoogle' })).not.toBeInTheDocument();
    });
});

async function userClick(name: string) {
    fireEvent.click(await screen.findByRole('button', { name }));
    await act(async () => undefined);
}
