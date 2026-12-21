/**
 * The 18+ declaration on both of its hold screens (OD33), at both viewports.
 *
 *   * `/confirm-age` — an account that predates the declaration, held while
 *     `auth.age-confirmation` is on.
 *   * `/accept-terms` — a provider sign-in's first question, where a NEW
 *     account declares whatever the flag says.
 *
 * Neither screen branches on the device, which is exactly why both viewports
 * are asserted rather than inherited: the property is "the button cannot be
 * pressed until the box is ticked, and the request carries the declaration",
 * and a future responsive layout that hid the box on one width would pass a
 * suite that only ever ran as a phone. Each case names its viewport.
 *
 * The control in every block: the button is DISABLED before the tick. Without
 * it, a form that always sent `ageConfirmed: true` would pass the send
 * assertion while letting nobody decline.
 */
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

import { setViewport, restoreViewport, type Viewport } from './viewport';
import { readCatalogue } from '../helpers/catalogue';

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: mockPush, replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
}));

const mockGetSession = jest.fn(async () => ({}));
jest.mock('next-auth/react', () => ({
    getSession: (...a: unknown[]) => mockGetSession(...(a as [])),
}));

const mockSignOut = jest.fn(async () => undefined);
jest.mock('@/lib/auth/sign-out', () => ({
    signOutAndPurge: (...a: unknown[]) => mockSignOut(...(a as [])),
}));

import { ConfirmAgeForm } from '@/app/confirm-age/ConfirmAgeForm';
import { AcceptTermsForm } from '@/app/accept-terms/AcceptTermsForm';

const en = readCatalogue('en');
const LABEL = en.common.ageDeclarationLabel as string;

let calls: { url: string; body: Record<string, unknown> }[];
let respondOk = true;

beforeEach(() => {
    jest.clearAllMocks();
    calls = [];
    respondOk = true;
    global.fetch = jest.fn(async (url: unknown, init?: { body?: string }) => {
        calls.push({ url: String(url), body: JSON.parse(init?.body ?? '{}') });
        return { ok: respondOk, status: respondOk ? 200 : 400, json: async () => ({}) };
    }) as unknown as typeof fetch;
});

afterEach(() => {
    cleanup();
    restoreViewport();
});

const VIEWPORTS: Viewport[] = ['mobile', 'desktop'];

describe.each(VIEWPORTS)('/confirm-age at %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('the label is the ruling\'s sentence, and the box gates the button', () => {
        render(<ConfirmAgeForm next="/tenants" />);
        expect(LABEL).toBe('I confirm that I am 18 or older');
        const submit = screen.getByRole('button', { name: en.confirmAge.submit });
        expect(submit).toBeDisabled();
        fireEvent.click(screen.getByLabelText(LABEL));
        expect(submit).not.toBeDisabled();
    });

    it('sends { ageConfirmed: true }, re-mints the session, then navigates', async () => {
        render(<ConfirmAgeForm next="/t/acme/dashboard" />);
        fireEvent.click(screen.getByLabelText(LABEL));
        fireEvent.click(screen.getByRole('button', { name: en.confirmAge.submit }));
        await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/t/acme/dashboard'));
        expect(calls).toEqual([{ url: '/api/auth/confirm-age', body: { ageConfirmed: true } }]);
        // Before navigating: `agePending` is a JWT claim, and a push on the
        // old token bounces straight back here through the Edge.
        expect(mockGetSession).toHaveBeenCalledTimes(1);
    });

    it('a refusal is said, and nothing navigates', async () => {
        respondOk = false;
        render(<ConfirmAgeForm next="/tenants" />);
        fireEvent.click(screen.getByLabelText(LABEL));
        fireEvent.click(screen.getByRole('button', { name: en.confirmAge.submit }));
        await waitFor(() => expect(screen.getByText(en.confirmAge.failed)).toBeInTheDocument());
        expect(mockPush).not.toHaveBeenCalled();
    });

    it('the way out is always offered', () => {
        render(<ConfirmAgeForm next="/tenants" />);
        fireEvent.click(screen.getByRole('button', { name: en.confirmAge.decline }));
        expect(mockSignOut).toHaveBeenCalledTimes(1);
        expect(calls).toEqual([]);
    });
});

describe.each(VIEWPORTS)('/accept-terms at %s — a new provider account declares here', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('accepting the terms alone does not enable the button', () => {
        render(<AcceptTermsForm termsVersion="v-test" next="/tenants" />);
        const submit = screen.getByRole('button', { name: en.acceptTerms.submit });
        expect(submit).toBeDisabled();
        fireEvent.click(screen.getByRole('checkbox', { name: /terms of use/i }));
        expect(submit).toBeDisabled();
        fireEvent.click(screen.getByLabelText(LABEL));
        expect(submit).not.toBeDisabled();
    });

    it('the request carries the declaration with the consent', async () => {
        render(<AcceptTermsForm termsVersion="v-test" next="/tenants" />);
        fireEvent.click(screen.getByRole('checkbox', { name: /terms of use/i }));
        fireEvent.click(screen.getByLabelText(LABEL));
        fireEvent.click(screen.getByRole('button', { name: en.acceptTerms.submit }));
        await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/tenants'));
        expect(calls).toEqual([
            {
                url: '/api/auth/accept-terms',
                body: { acceptedTerms: true, termsVersion: 'v-test', ageConfirmed: true },
            },
        ]);
    });
});
