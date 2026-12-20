/**
 * «Пчелари (ЕПОРД)» on the web (#3620): each ФБ's values beside a copy button,
 * in the order ЕПОРД asks for them, and «Подадено в ЕПОРД» recorded per block.
 * Agrent never posts to ЕПОРД, so nothing here may call anything but our own
 * API.
 *
 * Copy comes from the REAL `messages/en.json` via the project-wide next-intl
 * mock in `tests/rendered/setup.ts`.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/journal/epord',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantName: 'Acme', tenantSlug: 'acme' }),
}));

const apiPatch = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiPatch: (...a: unknown[]) => apiPatch(...a),
    apiGet: jest.fn(),
    apiPost: jest.fn(),
    apiDelete: jest.fn(),
}));

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({ data: undefined, isLoading: false }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { mobileOnly, restoreViewport } from './viewport';
import { EpordClient, type EpordNotice } from '@/app/t/[tenantSlug]/(app)/journal/epord/EpordClient';

const COPY = readCatalogue('en').journal.epord;

const NOTICE: EpordNotice = {
    id: 'n1',
    startAt: '2026-12-24T05:00:00.000Z',
    endAt: '2026-12-24T10:00:00.000Z',
    window: { state: 'open', opensAt: '2026-12-09T05:00:00.000Z', closesAt: '2026-12-21T05:00:00.000Z' },
    products: [{ productName: 'Synthprod 10 EC', dosePerDka: 7.5, doseUnit: 'ml' }],
    blocks: [
        { blockId: '00000-13-1', areaDka: 107.91, crops: ['Wheat'], parcels: [{ id: 'p1', name: 'SYNTH-1' }], submittedAt: null },
    ],
    createdAt: '2026-12-20T10:00:00.000Z',
};

function mount(canWrite = true) {
    return render(
        <TooltipProvider delayDuration={0}>
            <EpordClient initialNotices={[NOTICE]} canWrite={canWrite} />
        </TooltipProvider>,
    );
}

beforeEach(() => {
    // Stated, not inherited: the page has no viewport branch of its own, and
    // the phone is where a farmer copies these values into ЕПОРД.
    mobileOnly('the notice page has no viewport branch; its confirm modal is not under test here');
    apiPatch.mockReset().mockResolvedValue({
        ...NOTICE,
        blocks: [{ ...NOTICE.blocks[0], submittedAt: '2026-12-20T11:00:00.000Z' }],
    });
});

afterEach(restoreViewport);

describe('a prepared notice', () => {
    it("shows each ФБ value in ЕПОРД's format, each with its own copy button", () => {
        mount();
        const block = document.getElementById('epord-block-00000-13-1')!;
        expect(block).not.toBeNull();
        for (const value of ['00000-13-1', '24.12.2026 07:00', '24.12.2026 12:00', '107.91', 'Wheat', 'Synthprod 10 EC', '7.5']) {
            expect(within(block).getByText(value)).toBeInTheDocument();
        }
        // Positive control on the copy wiring: one button per value shown.
        expect(within(block).getAllByRole('button', { name: /^Copy: / })).toHaveLength(7);
    });

    it('records «Submitted in EPORD» for that block through our own API only', async () => {
        mount();
        await userEvent.click(screen.getByRole('checkbox', { name: /00000-13-1/ }));
        await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1));
        expect(apiPatch).toHaveBeenCalledWith('/api/t/acme/agro/epord-notices/n1/blocks/00000-13-1', { submitted: true });
        await waitFor(() => expect(screen.getByText(COPY.submittedCount.replace('{done}', '1').replace('{all}', '1'))).toBeInTheDocument());
    });

    it('offers no new notice, no delete and no tick to a reader', () => {
        mount(false);
        expect(screen.queryByRole('button', { name: COPY.notice })).toBeNull();
        expect(screen.queryByRole('button', { name: COPY.deleteNotice })).toBeNull();
        expect(screen.getByRole('checkbox', { name: /00000-13-1/ })).toBeDisabled();
    });
});
