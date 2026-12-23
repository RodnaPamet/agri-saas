/**
 * «Предположение на ИИ» — the web entry point (P10.8, OD28).
 *
 * Pins what a farmer SEES: the result always sits under the AI label with the
 * not-a-diagnosis line, an absent answer reads as "cannot tell" rather than an
 * empty success, a deployment with no vision backend says so before any photo
 * is taken, and the two counters fire around the request — with nothing about
 * the photo in them. Run at BOTH viewports: on a phone the modal is a drawer.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
}));
// The modal reads the router (its drawer presentation listens for navigation).
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/journal',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/telemetry/usage-client', () => ({ recordUsageEvent: jest.fn() }));

import { PhotoHintDialog, HintCard, type PhotoHintView } from '@/components/ag/photo-hint-dialog';
import { AI_CONSENT_TEXT_VERSION, AI_CONSENT_URL, forgetAiConsentThisPage } from '@/components/ai/ai-consent';
import { recordUsageEvent } from '@/lib/telemetry/usage-client';
import { restoreViewport, setViewport } from './viewport';
import bg from '../../messages/bg/app.json';
import en from '../../messages/en/app.json';

const record = recordUsageEvent as jest.Mock;

const HINT: PhotoHintView = {
    verdict: 'hint',
    observations: 'Yellow spots on the lower leaves.',
    possibleCauses: [{ name: 'Powdery mildew', likelihood: 'possible' }],
    checks: ['Look under the leaves.'],
    reasonIfCannotTell: null,
    locale: 'en',
    withheld: 1,
};

afterEach(() => {
    restoreViewport();
    record.mockReset();
    (global as { fetch?: unknown }).fetch = undefined;
});

it('carries the exact Bulgarian label the owner ruled', () => {
    expect(bg.photoHint.label).toBe('Предположение на ИИ');
});

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('labels the result as an AI suggestion and says it is not a diagnosis', () => {
        render(<HintCard hint={HINT} />);
        expect(screen.getByText('AI suggestion')).toBeInTheDocument();
        expect(screen.getByText(/not a diagnosis or a prescription/i)).toBeInTheDocument();
        expect(screen.getByText(/Powdery mildew/)).toBeInTheDocument();
        expect(screen.getByText(/A hint never recommends a dose/i)).toBeInTheDocument();
    });

    it('reads an empty answer as "cannot tell", never as a blank success', () => {
        render(<HintCard hint={{ ...HINT, verdict: 'cannot_tell', possibleCauses: [], checks: [], observations: '', withheld: 0 }} />);
        expect(screen.getByText(/not enough to tell/i)).toBeInTheDocument();
        expect(screen.queryByText(/Possible causes/i)).not.toBeInTheDocument();
        // The label and the disclaimer stay on every verdict.
        expect(screen.getByText('AI suggestion')).toBeInTheDocument();
        expect(screen.getByText(/not a diagnosis/i)).toBeInTheDocument();
    });

    it('says hints are not set up, and offers no camera, when no backend is configured', async () => {
        render(<PhotoHintDialog tenantSlug="acme" available={false} />);
        fireEvent.click(screen.getByRole('button', { name: /photo hint/i }));
        expect(await screen.findByText(/not set up on this server/i)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /take photo/i })).not.toBeInTheDocument();
    });

    it('sends one photo, shows the hint, and counts requested then shown', async () => {
        const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => HINT });
        (global as { fetch?: unknown }).fetch = fetchMock;
        const { container } = render(<PhotoHintDialog tenantSlug="acme" available />);
        fireEvent.click(screen.getByRole('button', { name: /photo hint/i }));
        await screen.findByRole('button', { name: /take photo/i });

        const input = document.getElementById('photo-hint-picker') as HTMLInputElement;
        const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'leaf.jpg', { type: 'image/jpeg' });
        await act(async () => {
            fireEvent.change(input, { target: { files: [file] } });
        });

        await waitFor(() => expect(screen.getByText(/Powdery mildew/)).toBeInTheDocument());
        expect(fetchMock).toHaveBeenCalledWith('/api/t/acme/photo-hint', expect.objectContaining({ method: 'POST' }));
        expect(record.mock.calls).toEqual([
            ['acme', 'photo_hint_requested'],
            ['acme', 'photo_hint_shown'],
        ]);
        expect(container).toBeTruthy();
    });

    it('shows the server\'s localised refusal and does NOT count it as shown', async () => {
        (global as { fetch?: unknown }).fetch = jest.fn().mockResolvedValue({
            ok: false,
            json: async () => ({ error: { code: 'AI_BUDGET_REQUIRES_VERIFIED_FARM', message: 'Verify your farm first.' } }),
        });
        render(<PhotoHintDialog tenantSlug="acme" available />);
        fireEvent.click(screen.getByRole('button', { name: /photo hint/i }));
        await screen.findByRole('button', { name: /take photo/i });
        const input = document.getElementById('photo-hint-picker') as HTMLInputElement;
        await act(async () => {
            fireEvent.change(input, { target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] } });
        });
        expect(await screen.findByText('Verify your farm first.')).toBeInTheDocument();
        expect(record.mock.calls).toEqual([['acme', 'photo_hint_requested']]);
    });

    describe('while the consent check waits on the network', () => {
        let agreed: boolean;
        let sent: number;
        /** Set once the dialog is open: the next consent read waits for it. */
        let answerConsent: (() => void) | null;
        let holdConsent: boolean;

        beforeEach(() => {
            agreed = true;
            sent = 0;
            answerConsent = null;
            holdConsent = false;
            forgetAiConsentThisPage();
            (global as { fetch?: unknown }).fetch = jest.fn(async (url: string, init?: RequestInit) => {
                const ok = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });
                if (url !== AI_CONSENT_URL) {
                    sent += 1;
                    return ok(HINT);
                }
                if (init?.method === 'POST') agreed = true;
                else if (holdConsent) await new Promise<void>((r) => { answerConsent = r; });
                return ok({
                    consentedAt: null, version: null, currentVersion: AI_CONSENT_TEXT_VERSION, provider: 'Anthropic',
                    required: !agreed, extraData: { enabled: false, consentedAt: null, version: null },
                });
            });
        });
        afterEach(() => forgetAiConsentThisPage());

        const pick = () =>
            act(async () => {
                fireEvent.change(document.getElementById('photo-hint-picker')!, {
                    target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] },
                });
            });
        const answer = () => act(async () => answerConsent!());

        /** Open, then pick a photo whose consent check does not come back yet. */
        async function openAndPick() {
            render(<PhotoHintDialog tenantSlug="acme" available />);
            fireEvent.click(screen.getByRole('button', { name: /photo hint/i }));
            await screen.findByRole('button', { name: /take photo/i });
            forgetAiConsentThisPage();
            holdConsent = true;
            await pick();
            expect(answerConsent).not.toBeNull();
        }

        it('shows it is working, and a second pick sends nothing', async () => {
            await openAndPick();
            expect(screen.getByRole('status')).toHaveTextContent(en.photoHint.analysing);
            expect(document.getElementById('photo-hint-pick')).toBeDisabled();
            expect(document.getElementById('photo-hint-take')).toBeDisabled();

            const first = answerConsent;
            await pick();
            expect(answerConsent).toBe(first);
            await answer();
            expect(await screen.findByText(/Powdery mildew/)).toBeInTheDocument();
            expect(sent).toBe(1);
        });

        it('sends nothing when the dialog was closed meanwhile, and opens afresh', async () => {
            await openAndPick();
            fireEvent.click(screen.getByText(en.photoHint.close));
            holdConsent = false;
            await answer();
            expect(sent).toBe(0);

            fireEvent.click(screen.getByRole('button', { name: /photo hint/i }));
            await screen.findByRole('button', { name: /take photo/i });
            await pick();
            expect(await screen.findByText(/Powdery mildew/)).toBeInTheDocument();
            expect(sent).toBe(1);
        });

        it('«not now» puts the dialog back as it was, ready for another photo', async () => {
            await openAndPick();
            agreed = false;
            await answer();
            fireEvent.click(await screen.findByText(en.aiConsent.dialog.notNow));
            await waitFor(() => expect(document.getElementById('photo-hint-pick')).toBeEnabled());
            expect(screen.queryByRole('status')).not.toBeInTheDocument();
            expect(sent).toBe(0);
        });

        // Real pointer events: agreeing in the question that opens over this
        // dialog must not count as closing it, or the photo would never go.
        it('agreeing in the question over the dialog sends the photo', async () => {
            const user = userEvent.setup();
            await openAndPick();
            agreed = false;
            await answer();
            await user.click(await screen.findByRole('switch', { name: en.aiConsent.dialog.aiSwitch }));
            await user.click(screen.getByText(en.aiConsent.dialog.save));
            expect(await screen.findByText(/Powdery mildew/)).toBeInTheDocument();
            expect(sent).toBe(1);
        });
    });
});
