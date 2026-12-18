/**
 * `<TraceEvidenceClient>` — the read-only trace evidence page (A3).
 *
 * The page exists for recall work, so what it must never do is present a
 * partial trace as a whole one. Every `it()` names the label it holds, and
 * each is run on BOTH branches of `<DataTable mobileFallback="card">`: on a
 * phone the table becomes cards, which keep only the columns tagged
 * `meta.mobileCard`, so a label that lives in an untagged column would
 * silently vanish from the device the farmer actually carries.
 */
import { render, screen, within } from '@testing-library/react';
import * as React from 'react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';
import { restoreViewport, setViewport, type Viewport } from './viewport';

jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(),
        replace: jest.fn(),
        back: jest.fn(),
        forward: jest.fn(),
        refresh: jest.fn(),
        prefetch: jest.fn(),
    }),
    usePathname: () => '/t/acme/inventory/lots/n-root/trace',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme', lotId: 'n-root' }),
}));

type Any = Record<string, unknown>;
let traceData: Any | undefined;
let traceError: unknown;
let traceLoading = false;
const requestedKeys: (string | null)[] = [];

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => {
        requestedKeys.push(key);
        return { data: traceData, error: traceError, isLoading: traceLoading, mutate: jest.fn() };
    },
}));

import { TraceEvidenceClient } from '@/app/t/[tenantSlug]/(app)/inventory/lots/[lotId]/trace/TraceEvidenceClient';

const node = (over: Any) => ({
    id: 'n-root',
    lotCode: 'BATCH-A',
    item: { id: 'item-1', name: 'Wheat', category: 'HARVESTED_PRODUCE' },
    unitSymbol: 't',
    quantityOnHand: 40,
    fields: [],
    ...over,
});

// R (the traced harvest) ← H1 (a harvest recorded through the season
// window) ← S1 (a seed whose step into H1 predates the window, so it is NOT
// season-bounded), and R → BLEND through a MERGE.
const witnessTrace = (completeness?: Any) => ({
    root: node({ id: 'n-root', lotCode: 'BATCH-A' }),
    ancestors: [
        node({
            id: 'n-h1',
            lotCode: 'HARV-OLD',
            item: { id: 'i-h', name: 'Barley', category: 'HARVESTED_PRODUCE' },
            depth: 1,
            witness: {
                lotIds: ['n-root', 'n-h1'],
                steps: [{ linkId: 'l1', type: 'DERIVATION', parentLotId: 'n-h1', childLotId: 'n-root', seasonBounded: true }],
            },
        }),
        node({
            id: 'n-s1',
            lotCode: 'SEED-1',
            item: { id: 'i-s', name: 'Barley seed', category: 'SEED' },
            depth: 2,
            witness: {
                lotIds: ['n-root', 'n-h1', 'n-s1'],
                steps: [
                    { linkId: 'l1', type: 'DERIVATION', parentLotId: 'n-h1', childLotId: 'n-root', seasonBounded: true },
                    { linkId: 'l2', type: 'DERIVATION', parentLotId: 'n-s1', childLotId: 'n-h1', seasonBounded: false },
                ],
            },
        }),
    ],
    descendants: [
        node({
            id: 'n-blend',
            lotCode: 'BLEND-1',
            item: { id: 'i-b', name: 'Feed blend', category: 'HARVESTED_PRODUCE' },
            depth: 1,
            witness: {
                lotIds: ['n-root', 'n-blend'],
                steps: [{ linkId: 'l3', type: 'MERGE', parentLotId: 'n-root', childLotId: 'n-blend', seasonBounded: null }],
            },
        }),
    ],
    edges: [],
    ...(completeness === undefined ? {} : { completeness }),
});

const COMPLETE = {
    upstream: { status: 'COMPLETE', reasons: [] },
    downstream: { status: 'COMPLETE', reasons: [] },
};

function renderPage() {
    return render(
        <TooltipProvider>
            <main>
                <TraceEvidenceClient tenantSlug="acme" lotId="n-root" />
            </main>
        </TooltipProvider>,
    );
}

const status = (dir: 'upstream' | 'downstream') => document.getElementById(`trace-status-${dir}`);

beforeEach(() => {
    traceData = undefined;
    traceError = undefined;
    traceLoading = false;
    requestedKeys.length = 0;
});
afterEach(restoreViewport);

describe.each<[Viewport]>([['desktop'], ['mobile']])('trace evidence view (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('reads the existing trace endpoint, and names the lot', async () => {
        traceData = witnessTrace(COMPLETE);
        renderPage();
        expect(requestedKeys).toContain('/inventory/lots/n-root/trace');
        expect(await screen.findByText('Trace of BATCH-A')).toBeInTheDocument();
    });

    it('lays the lots out as a table on a desktop and as cards on a phone', async () => {
        traceData = witnessTrace(COMPLETE);
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        if (viewport === 'desktop') {
            expect(screen.getAllByRole('table')).toHaveLength(2);
        } else {
            expect(screen.queryByRole('table')).toBeNull();
        }
        for (const code of ['HARV-OLD', 'SEED-1', 'BLEND-1']) {
            expect(screen.getAllByText(code).length).toBeGreaterThan(0);
        }
    });

    it('says each complete direction is complete — and adds no cut note', async () => {
        traceData = witnessTrace(COMPLETE);
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(status('upstream')).toHaveTextContent(
            'Upstream: complete — every lot this one derives from was read.',
        );
        expect(status('downstream')).toHaveTextContent(
            'Downstream: complete — every lot produced from this one was read.',
        );
        expect(screen.queryByText('Lots past the bound were not reached, so they are not listed here.')).toBeNull();
    });

    it('labels only the DERIVATION step that is not season-bounded, on that path', async () => {
        // Break: no label (an older harvest's parents read as season-bounded),
        // or a label on every step / on a MERGE (the one that matters drowns).
        traceData = witnessTrace(COMPLETE);
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        const labels = screen.getAllByText('Not season-bounded');
        expect(labels).toHaveLength(1);
        const seedPath = screen.getByRole('list', { name: 'Path from this lot to SEED-1' });
        expect(within(seedPath).getByText('Not season-bounded')).toBeInTheDocument();
        expect(
            within(screen.getByRole('list', { name: 'Path from this lot to HARV-OLD' })).queryByText('Not season-bounded'),
        ).toBeNull();
        expect(
            within(screen.getByRole('list', { name: 'Path from this lot to BLEND-1' })).queryByText('Not season-bounded'),
        ).toBeNull();
        expect(document.getElementById('trace-not-season-bounded-explained')).toHaveTextContent(
            'A harvest marked “Not season-bounded” was recorded before harvests were limited to their own season',
        );
    });

    it('says a witness is one path, not the only one', async () => {
        traceData = witnessTrace(COMPLETE);
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(document.getElementById('trace-witness-one-path')).toHaveTextContent(
            '“How it got here” shows one path to each lot, not every path. A lot may also be reached another way.',
        );
    });

    it('names a cut direction, the bound that cut it, and that lots past it were not reached', async () => {
        // Break: a cut recall drawn like a whole one.
        traceData = witnessTrace({
            upstream: { status: 'TRUNCATED', reasons: ['DEPTH'] },
            downstream: { status: 'TRUNCATED', reasons: ['WIDTH'] },
        });
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(status('upstream')).toHaveTextContent(
            'Upstream: cut — not every lot this one derives from was read. The chain is longer than the trace follows.',
        );
        expect(status('downstream')).toHaveTextContent(
            'Downstream: cut — not every lot produced from this one was read. One step has more links than the trace reads.',
        );
        expect(document.getElementById('trace-upstream-not-reached')).toHaveTextContent(
            'Lots past the bound were not reached, so they are not listed here.',
        );
        expect(document.getElementById('trace-downstream-not-reached')).not.toBeNull();
    });

    it('puts the not-reached line only under the direction that was cut', async () => {
        traceData = witnessTrace({
            upstream: { status: 'COMPLETE', reasons: [] },
            downstream: { status: 'TRUNCATED', reasons: ['DEPTH', 'WIDTH'] },
        });
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(document.getElementById('trace-upstream-not-reached')).toBeNull();
        expect(document.getElementById('trace-downstream-not-reached')).not.toBeNull();
        expect(status('downstream')).toHaveTextContent(
            'The chain is longer than the trace follows. One step has more links than the trace reads.',
        );
    });

    it('reads an absent completeness field as UNKNOWN, never as complete', async () => {
        // Break: an older server's silence rendered as "complete".
        traceData = witnessTrace(undefined);
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(status('upstream')).toHaveTextContent(
            'Upstream: unknown — the server did not say whether every lot this one derives from was read.',
        );
        expect(status('downstream')).toHaveTextContent(
            'Downstream: unknown — the server did not say whether every lot produced from this one was read.',
        );
        expect(screen.queryByText(/complete —/)).toBeNull();
    });

    it('offers no path and no one-path line for a server that sends no witness', async () => {
        traceData = {
            root: node({ id: 'n-root', lotCode: 'BATCH-A' }),
            ancestors: [node({ id: 'n-anc', lotCode: 'SEED-1' })],
            descendants: [],
            completeness: COMPLETE,
        };
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(screen.getByText('No path recorded')).toBeInTheDocument();
        expect(document.getElementById('trace-witness-one-path')).toBeNull();
        expect(screen.queryByText('Not season-bounded')).toBeNull();
    });
});

describe('trace evidence view — loading and failure', () => {
    it('says the lot was not found on a 404', async () => {
        traceError = new ApiClientError('That lot was not found.', 'LOT_NOT_FOUND', 404);
        renderPage();
        expect(await screen.findByText('That lot was not found.')).toBeInTheDocument();
    });

    it('says the trace could not be loaded on any other failure', async () => {
        traceError = new ApiClientError('boom', 'INTERNAL', 500);
        renderPage();
        expect(await screen.findByText('The trace could not be loaded.')).toBeInTheDocument();
    });
});
