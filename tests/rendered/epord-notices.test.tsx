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
const apiPost = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiPatch: (...a: unknown[]) => apiPatch(...a),
    apiGet: jest.fn(),
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiDelete: jest.fn(),
}));

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (path: string | null) => ({
        data: path === '/parcels/by-crop'
            ? { crops: [{ cropType: 'Wheat', parcelCount: 2 }] }
            : path
              ? { parcels: [{ id: 'p1', name: 'SYNTH-1' }, { id: 'p2', name: 'SYNTH-2' }] }
              : undefined,
        isLoading: false,
    }),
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

describe('preparing a notice', () => {
    const preview = (over: Record<string, unknown>) => ({
        window: NOTICE.window,
        timeProblem: null,
        blocks: NOTICE.blocks,
        unplaced: [],
        outsideBlocks: [],
        blocksUnavailable: false,
        products: NOTICE.products,
        ...over,
    });

    async function prepare() {
        const user = userEvent.setup();
        mount();
        await user.click(screen.getByRole('button', { name: COPY.notice }));
        await user.type(document.getElementById('epord-product-0')!, 'Synthprod');
        await user.type(document.getElementById('epord-dose-0')!, '7.5');
        await user.click(document.getElementById('epord-crop')!);
        await user.click(await screen.findByRole('option', { name: 'Wheat' }));
        for (const name of ['SYNTH-1', 'SYNTH-2']) await user.click(await screen.findByText(name));
        await user.click(document.getElementById('epord-submit')!);
        await waitFor(() => expect(document.getElementById('epord-preview')).not.toBeNull());
        return user;
    }

    it('says the rule for insecticides outside their hours, and blocks nothing (#4120)', async () => {
        apiPost.mockReset().mockResolvedValueOnce(preview({ insecticideHours: { sunset: '16:52' } })).mockResolvedValueOnce(preview({ insecticideHours: null }));
        const user = await prepare();
        expect(screen.getByTestId('insecticide-note')).toHaveTextContent('between 10:00 and sunset (16:52)');
        expect(document.getElementById('epord-submit')).toBeEnabled();
        await user.click(screen.getByRole('button', { name: COPY.back }));
        await user.click(document.getElementById('epord-submit')!);
        await waitFor(() => expect(document.getElementById('epord-preview')).not.toBeNull());
        expect(screen.queryByTestId('insecticide-note')).toBeNull();
    });

    it('says when sunset was not verified for a field with no outline', async () => {
        apiPost.mockReset().mockResolvedValueOnce(preview({ insecticideHours: { sunset: '17:22', unverified: true } }));
        await prepare();
        expect(screen.getByTestId('insecticide-note')).toHaveTextContent(/within 3 km.*not verified for the fields with no outline.*17:22 at the latest/);
        expect(document.getElementById('epord-submit')).toBeEnabled();
    });

    it('says what is banned when a crop bees go to is in flower, and nothing of wheat (#4110)', async () => {
        apiPost.mockReset()
            .mockResolvedValueOnce(preview({ blocks: [{ ...NOTICE.blocks[0], crops: ['Рапица', 'Wheat'] }, { ...NOTICE.blocks[0], blockId: '00000-13-2', crops: ['Рапица'] }] }))
            .mockResolvedValueOnce(preview({}));
        const user = await prepare();
        expect(screen.getByTestId('flowering-note')).toHaveTextContent('(Рапица), spraying is banned');
        expect(document.getElementById('epord-submit')).toBeEnabled();
        await user.click(screen.getByRole('button', { name: COPY.back }));
        await user.click(document.getElementById('epord-submit')!);
        await waitFor(() => expect(document.getElementById('epord-preview')).not.toBeNull());
        expect(screen.queryByTestId('flowering-note')).toBeNull();
    });

    it('does not offer to save while МЗХ answered for only some fields, and asks again', async () => {
        apiPost.mockReset()
            .mockResolvedValueOnce(preview({ blocksUnavailable: true }))
            .mockResolvedValueOnce(preview({}));
        const user = await prepare();
        // One card came back, so without the sentence this looks complete.
        expect(document.getElementById('epord-block-00000-13-1')).not.toBeNull();
        expect(screen.getByRole('alert')).toHaveTextContent(COPY.blocksIncomplete);
        const submit = document.getElementById('epord-submit')!;
        expect(submit).toHaveTextContent(COPY.retry);

        await user.click(submit);
        await waitFor(() => expect(document.getElementById('epord-submit')).toHaveTextContent(COPY.save));
        expect(apiPost.mock.calls.map(([path]) => path)).toEqual([
            '/api/t/acme/agro/epord-notices/preview',
            '/api/t/acme/agro/epord-notices/preview',
        ]);
        expect(screen.queryByText(COPY.blocksIncomplete)).toBeNull();
    });

    it('names a field that lies in no physical block, and still saves the others', async () => {
        apiPost.mockReset().mockResolvedValueOnce(preview({ outsideBlocks: [{ id: 'p2', name: 'SYNTH-2' }] }));
        await prepare();
        expect(screen.getByText(COPY.outsideBlocks.replace('{names}', 'SYNTH-2'))).toBeInTheDocument();
        expect(document.getElementById('epord-submit')).toHaveTextContent(COPY.save);
        expect(document.getElementById('epord-submit')).toBeEnabled();
    });
});
