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
import { recordUsageEvent } from '@/lib/telemetry/usage-client';
import { restoreViewport, setViewport } from './viewport';
import bg from '../../messages/bg/app.json';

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
});
