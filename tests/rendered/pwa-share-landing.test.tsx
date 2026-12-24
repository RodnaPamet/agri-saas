/**
 * The share-target landing (P11.5) — a photo from Android's share sheet, at
 * both viewports.
 *
 * Pins what the farmer sees and what happens to the photo: it is shown, sent
 * ONLY on their say-so, to the existing photo-hint route; the stash goes once
 * the hint is back and stays when the request failed (so "try again" has a
 * photo to try with); a person with no destination is told so rather than
 * offered a button whose POST would 403; and a share that never arrived says
 * which of the two ways it went missing.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const push = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push, replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/share',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
}));
jest.mock('@/lib/telemetry/usage-client', () => ({ recordUsageEvent: jest.fn() }));
// The one-time AI consent (owner ruling 2026-12-21) is asked before the photo
// leaves; it is covered by tests/rendered/ai-consent-gate.test.tsx. Here the
// person has agreed, so `fetch` sees only the photo-hint POST — unless a test
// holds the check open.
let mockEnsure: () => Promise<boolean> = async () => true;
jest.mock('@/components/ai/ai-consent', () => ({
    useAiConsentGate: () => ({ ensure: () => mockEnsure(), dialog: null }),
}));
jest.mock('@/lib/pwa/share-stash', () => ({
    readSharedPhoto: jest.fn(),
    discardSharedPhoto: jest.fn().mockResolvedValue(undefined),
}));

import { ShareClient } from '@/app/t/[tenantSlug]/(app)/share/ShareClient';
import { discardSharedPhoto, readSharedPhoto } from '@/lib/pwa/share-stash';
import { restoreViewport, setViewport } from './viewport';

const read = readSharedPhoto as jest.Mock;
const discard = discardSharedPhoto as jest.Mock;
const PHOTO = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'leaf.jpg', { type: 'image/jpeg' });
const HINT = {
    verdict: 'hint',
    observations: 'Yellow spots on the lower leaves.',
    possibleCauses: [{ name: 'Powdery mildew', likelihood: 'possible' }],
    checks: [],
    reasonIfCannotTell: null,
    locale: 'en',
    withheld: 0,
};

beforeAll(() => {
    // jsdom implements neither.
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => 'blob:preview';
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;
});

afterEach(() => {
    restoreViewport();
    read.mockReset();
    discard.mockClear();
    push.mockClear();
    mockEnsure = async () => true;
    (global as { fetch?: unknown }).fetch = undefined;
});

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('shows the photo and sends it only when asked, then forgets it', async () => {
        read.mockResolvedValue({ file: PHOTO, sharedAt: Date.now() });
        const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => HINT });
        (global as { fetch?: unknown }).fetch = fetchMock;

        render(<ShareClient tenantSlug="acme" photoHint={{ available: true }} arrival={null} />);
        expect(await screen.findByAltText('The shared photo')).toBeInTheDocument();
        expect(fetchMock).not.toHaveBeenCalled();

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'AI suggestion' }));
        });

        await waitFor(() => expect(screen.getByText(/Powdery mildew/)).toBeInTheDocument());
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toBe('/api/t/acme/photo-hint');
        const body = fetchMock.mock.calls[0][1].body as FormData;
        expect(body.get('photo')).toBeInstanceOf(File);
        expect(discard).toHaveBeenCalled();
    });

    it('keeps the photo when the request fails, and says why', async () => {
        read.mockResolvedValue({ file: PHOTO, sharedAt: Date.now() });
        (global as { fetch?: unknown }).fetch = jest.fn().mockResolvedValue({
            ok: false,
            json: async () => ({ error: { message: 'The farm has used its AI budget.' } }),
        });

        render(<ShareClient tenantSlug="acme" photoHint={{ available: true }} arrival={null} />);
        const ask = await screen.findByRole('button', { name: 'AI suggestion' });
        await act(async () => {
            fireEvent.click(ask);
        });
        expect(await screen.findByRole('alert')).toHaveTextContent('used its AI budget');
        expect(discard).not.toHaveBeenCalled();
    });

    describe('while the consent check waits on the network (#3838)', () => {
        /** Renders the page with the check held open; `answer` lets it go. */
        async function askAndHold() {
            read.mockResolvedValue({ file: PHOTO, sharedAt: Date.now() });
            const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => HINT });
            (global as { fetch?: unknown }).fetch = fetchMock;
            const waiting: ((agreed: boolean) => void)[] = [];
            const ensure = jest.fn(() => new Promise<boolean>((resolve) => waiting.push(resolve)));
            mockEnsure = ensure;
            const view = render(<ShareClient tenantSlug="acme" photoHint={{ available: true }} arrival={null} />);
            const ask = await screen.findByRole('button', { name: 'AI suggestion' });
            // Two taps in ONE frame: neither sees the other's state.
            act(() => {
                ask.click();
                ask.click();
            });
            const answer = (agreed: boolean) => act(async () => waiting.forEach((resolve) => resolve(agreed)));
            return { answer, ensure, fetchMock, view };
        }
        const askButton = () => document.getElementById('share-photo-hint');

        it('shows it is working, and a second tap sends nothing', async () => {
            const { answer, ensure, fetchMock } = await askAndHold();
            expect(askButton()).toBeDisabled();
            expect(ensure).toHaveBeenCalledTimes(1);

            await answer(true);
            await waitFor(() => expect(screen.getByText(/Powdery mildew/)).toBeInTheDocument());
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        it('sends nothing when the person cancelled meanwhile', async () => {
            const { answer, fetchMock } = await askAndHold();
            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
            });
            expect(discard).toHaveBeenCalled();
            expect(push).toHaveBeenCalledWith('/t/acme/dashboard');

            await answer(true);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('sends nothing when the person left the page meanwhile', async () => {
            const { answer, fetchMock, view } = await askAndHold();
            view.unmount();
            await answer(true);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('«not now» puts the page back as it was, and it can be asked again', async () => {
            const { answer, ensure, fetchMock } = await askAndHold();
            await answer(false);
            expect(fetchMock).not.toHaveBeenCalled();
            expect(discard).not.toHaveBeenCalled();
            expect(askButton()).toBeEnabled();

            fireEvent.click(askButton()!);
            expect(ensure).toHaveBeenCalledTimes(2);
            await answer(true);
            await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        });
    });

    it('offers no destination it cannot use', async () => {
        read.mockResolvedValue({ file: PHOTO, sharedAt: Date.now() });
        render(<ShareClient tenantSlug="acme" photoHint={null} arrival={null} />);
        expect(await screen.findByText(/cannot be used here/i)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'AI suggestion' })).not.toBeInTheDocument();

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        });
        expect(discard).toHaveBeenCalled();
        expect(push).toHaveBeenCalledWith('/t/acme/dashboard');
    });

    it('says a share that reached the network could not be kept', async () => {
        read.mockResolvedValue(null);
        render(<ShareClient tenantSlug="acme" photoHint={{ available: true }} arrival="lost" />);
        expect(await screen.findByText(/did not reach Agrent/i)).toBeInTheDocument();
    });

    it('says a refused file (too large, or not a photo) cannot be used — P11.9', async () => {
        read.mockResolvedValue(null);
        render(<ShareClient tenantSlug="acme" photoHint={{ available: true }} arrival="unsupported" />);
        expect(await screen.findByText(/JPEG, PNG or WebP/i)).toBeInTheDocument();
    });

    it('CONTROL: with no stash and no arrival state it reports plain absence', async () => {
        read.mockResolvedValue(null);
        render(<ShareClient tenantSlug="acme" photoHint={{ available: true }} arrival={null} />);
        expect(await screen.findByText(/found no shared photo/i)).toBeInTheDocument();
        expect(screen.queryByText(/did not reach Agrent/i)).not.toBeInTheDocument();
    });
});

describe.each(['mobile', 'desktop'] as const)('flag off, on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('answers politely with a way back, and forgets the stashed photo', async () => {
        const { ShareUnavailable } = await import('@/components/pwa/ShareUnavailable');
        render(<ShareUnavailable backHref="/t/acme/dashboard" />);
        expect(screen.getByText('This feature is not available yet')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Back to Agrent' })).toHaveAttribute('href', '/t/acme/dashboard');
        await waitFor(() => expect(discard).toHaveBeenCalled());
    });
});
