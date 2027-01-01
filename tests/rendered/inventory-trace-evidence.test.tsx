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
import { fireEvent, render, screen, within } from '@testing-library/react';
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
const requestedOptions: unknown[] = [];

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null, options?: unknown) => {
        requestedKeys.push(key);
        requestedOptions.push(options);
        return { data: traceData, error: traceError, isLoading: traceLoading, mutate: jest.fn() };
    },
}));

let mayExport = true;
let plan: string | null = null;
jest.mock('@/lib/tenant-context-provider', () => ({
    usePermissions: () => ({ reports: { export: mayExport } }),
    useTenantContext: () => ({ plan }),
    useTenantHref: () => (path: string) => `/t/acme${path}`,
    useTenantApiUrl: () => (path: string) => `/api/t/acme${path}`,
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
    mayExport = true;
    plan = null;
    requestedKeys.length = 0;
    requestedOptions.length = 0;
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

    it('says only that every recorded link was followed — and adds no cut note', async () => {
        traceData = witnessTrace(COMPLETE);
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(status('upstream')).toHaveTextContent(
            'Upstream: every recorded link to the lots this one comes from was followed.',
        );
        expect(status('downstream')).toHaveTextContent(
            'Downstream: every recorded link to the lots made from this one was followed.',
        );
        // What was never linked is not claimed to have been read.
        expect(screen.queryByText(/complete/i)).toBeNull();
        expect(document.getElementById('trace-links-explained')).toHaveTextContent(
            // Both ways, because the page lists a lot «named by a person» too.
            /taken from a stock lot and the harvest was recorded with its field, or when a person named the lot on the harvest\./,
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

    it('labels a harvest with no earlier one on record, and a link its season no longer holds', async () => {
        // Break: «season-bounded» for a field whose whole history was linked.
        const data = witnessTrace(COMPLETE);
        const steps = (data.ancestors[1] as unknown as { witness: { steps: Any[] } }).witness.steps;
        Object.assign(steps[0], { seasonState: 'NO_EARLIER_HARVEST', seasonBounded: true });
        Object.assign(steps[1], { seasonState: 'OUTSIDE_SEASON', seasonBounded: false });
        Object.assign(data.ancestors[1], { withdrawnAt: '2026-08-05T00:00:00.000Z' });
        traceData = data;
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        const path = within(screen.getByRole('list', { name: 'Path from this lot to SEED-1' }));
        expect(path.getByText('No earlier harvest')).toBeInTheDocument();
        expect(path.getByText('Outside the season')).toBeInTheDocument();
        expect(document.getElementById('trace-no-earlier-harvest-explained')).not.toBeNull();
        expect(document.getElementById('trace-outside-season-explained')).not.toBeNull();
        expect(document.getElementById('trace-not-season-bounded-explained')).toBeNull();
        expect(screen.getByText('Withdrawn')).toBeInTheDocument();
    });

    it('says a harvest had more source lots than it links', async () => {
        traceData = witnessTrace({
            upstream: { status: 'TRUNCATED', reasons: ['DERIVATION'] },
            downstream: { status: 'COMPLETE', reasons: [] },
        });
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(status('upstream')).toHaveTextContent('One harvest had more source lots than are recorded for it');
    });

    it('says a witness is one path, not the only one', async () => {
        traceData = witnessTrace(COMPLETE);
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(document.getElementById('trace-witness-one-path')).toHaveTextContent(
            '“How it got here” shows one path to each lot, not every path. A lot may also be reached another way.',
        );
    });

    it('names the files of each lot, and says which are gone or may not be seen', async () => {
        const file = (lotId: string, name: string | null, deletedAt: string | null = null) => ({ lotId, documentId: `${lotId}-${name}`, name, deletedAt, state: 'AVAILABLE' });
        const page = () => document.querySelector('main')!;
        traceData = {
            ...witnessTrace(COMPLETE), documentsTruncated: false, documentsWithheld: false,
            documents: [file('n-root', 'Lease Petrov.pdf'), file('n-s1', 'Certificate.pdf'), file('n-h1', null, '2026-12-01T00:00:00Z')],
        };
        const { unmount } = renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(page()).toHaveTextContent('BATCH-A: Lease Petrov.pdf');
        expect(page()).toHaveTextContent('SEED-1: Certificate.pdf');
        expect(page()).toHaveTextContent('HARV-OLD — deleted files: 1');
        unmount();

        traceData = { ...witnessTrace(COMPLETE), documentsWithheld: true };
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(page()).toHaveTextContent('Documents were not checked: the person who opened this trace has no access to them.');
        expect(page()).not.toHaveTextContent('No documents are linked');
        // Nothing to name, so nothing is offered.
        expect(document.getElementById('trace-export-names')).toBeNull();
    });

    it('puts file names in the PDF and CSV only when the person ticks the box, off by default', async () => {
        traceData = {
            ...witnessTrace(COMPLETE), documentsTruncated: false, documentsWithheld: false,
            documents: [{ lotId: 'n-root', documentId: 'd', name: 'Lease Petrov.pdf', deletedAt: null, state: 'AVAILABLE' }],
        };
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        const box = screen.getByRole('checkbox', { name: /Include file names/ });
        const links = () => ['pdf', 'csv'].map((f) => document.getElementById(`trace-export-${f}`)!.getAttribute('href')!);
        expect(box).not.toBeChecked();
        for (const href of links()) expect(href).not.toContain('documents=');
        fireEvent.click(box);
        for (const href of links()) expect(href).toContain('&documents=names');
        fireEvent.click(box);
        for (const href of links()) expect(href).not.toContain('documents=');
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
        expect(screen.queryByText(/every recorded link/)).toBeNull();
    });

    it('lists the fields each lot touched, and says when that list is short', async () => {
        // Break: the page a recall is worked from never said which fields were affected.
        const data = witnessTrace(COMPLETE);
        Object.assign(data.root, { fields: [{ id: 'f1', name: 'Dolna niva' }] });
        Object.assign(data.ancestors[1], { fields: [{ id: 'f2', name: '20688.13' }, { id: 'f3', name: '15655-19' }] });
        traceData = { ...data, fieldsTruncated: true };
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(screen.getByText('Dolna niva')).toBeInTheDocument();
        expect(screen.getByText('20688.13, 15655-19')).toBeInTheDocument();
        expect(document.getElementById('trace-fields-cut')).toHaveTextContent('The list of fields is incomplete');
    });

    it('says the inputs are unknown for a harvest recorded without a field', async () => {
        // Break: an empty source list reading as «no seed or input lots were involved».
        traceData = { root: node({}), ancestors: [], descendants: [], edges: [], completeness: COMPLETE };
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(document.getElementById('trace-harvest-without-field')).toHaveTextContent(
            'Harvested with no field recorded: BATCH-A. Which seed, fertiliser and products were used is not known.',
        );
    });

    it('does not say it for a harvest whose field is recorded', async () => {
        traceData = {
            root: node({ fields: [{ id: 'f1', name: 'Dolna niva' }], harvestFieldRecorded: true }),
            ancestors: [],
            descendants: [],
            edges: [],
            completeness: COMPLETE,
        };
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(document.getElementById('trace-harvest-without-field')).toBeNull();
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

// SEED fed two harvests, H1 and H2, and both went into BLEND. The blend's one
// path names H1; nothing but its links says it also holds H2.
const link = (linkId: string, type: string, parentLotId: string, childLotId: string, origin: string | null = null) => ({
    linkId,
    type,
    parentLotId,
    childLotId,
    seasonBounded: type === 'DERIVATION' ? true : null,
    seasonState: type === 'DERIVATION' ? 'BOUNDED' : null,
    origin,
});
const L1 = link('l1', 'DERIVATION', 'n-root', 'n-h1', 'FIELD');
const L2 = link('l2', 'DERIVATION', 'n-root', 'n-h2', 'NAMED');
const L3 = link('l3', 'MERGE', 'n-h1', 'n-blend');
const L4 = link('l4', 'MERGE', 'n-h2', 'n-blend');
const diamond = () => ({
    root: node({ lotCode: 'SEED' }),
    ancestors: [],
    descendants: [
        node({ id: 'n-h1', lotCode: 'H1', depth: 1, witness: { lotIds: ['n-root', 'n-h1'], steps: [L1] } }),
        node({ id: 'n-h2', lotCode: 'H2', depth: 1, witness: { lotIds: ['n-root', 'n-h2'], steps: [L2] } }),
        node({ id: 'n-blend', lotCode: 'BLEND', depth: 2, witness: { lotIds: ['n-root', 'n-h1', 'n-blend'], steps: [L1, L3] } }),
    ],
    edges: [L1, L2, L3, L4],
    completeness: COMPLETE,
});

describe.each<[Viewport]>([['desktop'], ['mobile']])('trace evidence view — links and gaps (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('says a blend also holds the harvest its path does not name', async () => {
        // Break: the path shows H1, and a recall of H2 never reaches the blend.
        traceData = diamond();
        renderPage();
        await screen.findByText('Trace of SEED');
        const blend = screen.getByRole('list', { name: 'Other links of BLEND' });
        expect(within(blend).getAllByRole('listitem')).toHaveLength(1);
        expect(blend).toHaveTextContent('Made from');
        expect(within(blend).getByRole('link', { name: 'H2' })).toHaveAttribute('href', '/t/acme/inventory/lots/n-h2/trace');
        // From the other side: each harvest says what it went into.
        expect(screen.getByRole('list', { name: 'Other links of H2' })).toHaveTextContent('Went into');
    });

    it('opens each listed lot on its own trace', async () => {
        traceData = diamond();
        renderPage();
        await screen.findByText('Trace of SEED');
        for (const [code, id] of [['H1', 'n-h1'], ['BLEND', 'n-blend']]) {
            expect(screen.getAllByRole('link', { name: code })[0]).toHaveAttribute('href', `/t/acme/inventory/lots/${id}/trace`);
        }
    });

    it('shows eight other links, and the rest on demand', async () => {
        const kids = Array.from({ length: 10 }, (_, i) => `k${i}`);
        const top = link('top', 'SPLIT', 'n-root', 'hub');
        const spokes = kids.map((k) => link(k, 'SPLIT', 'hub', k));
        traceData = {
            root: node({ lotCode: 'ROOT' }),
            ancestors: [],
            descendants: [
                node({ id: 'hub', lotCode: 'HUB', depth: 1, witness: { lotIds: ['n-root', 'hub'], steps: [top] } }),
                ...kids.map((k, i) =>
                    node({ id: k, lotCode: k, depth: 2, witness: { lotIds: ['n-root', 'hub', k], steps: [top, spokes[i]] } }),
                ),
            ],
            edges: [top, ...spokes],
            completeness: COMPLETE,
        };
        renderPage();
        await screen.findByText('Trace of ROOT');
        const items = () => within(screen.getByRole('list', { name: 'Other links of HUB' })).getAllByRole('listitem');
        expect(items()).toHaveLength(8);
        fireEvent.click(screen.getByRole('button', { name: 'Show all 10 links' }));
        expect(items()).toHaveLength(10);
    });

    it('marks an input a person named apart from one found by field, and an old link as neither', async () => {
        const data = diamond();
        const old = { ...L1, origin: 'NOT_RECORDED' };
        Object.assign(data.descendants[2], { witness: { lotIds: ['n-root', 'n-h1', 'n-blend'], steps: [old, L3] } });
        traceData = data;
        renderPage();
        await screen.findByText('Trace of SEED');
        const path = (code: string) => screen.getByRole('list', { name: `Path from this lot to ${code}` });
        expect(path('H1')).toHaveTextContent('Derivation · by field');
        expect(path('H2')).toHaveTextContent('Derivation · named by a person');
        expect(path('BLEND')).toHaveTextContent('Derivation · not recorded which');
        expect(path('BLEND')).not.toHaveTextContent('Merge ·');
        expect(document.getElementById('trace-origin-explained')).toHaveTextContent(
            'A harvest’s inputs come from the work recorded on its field.',
        );
    });

    it('explains no origin for a server that sends none', async () => {
        traceData = witnessTrace(COMPLETE);
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(document.getElementById('trace-origin-explained')).toBeNull();
    });

    it('says it is not known whether there are documents, for a server that does not say', async () => {
        traceData = witnessTrace(COMPLETE);
        renderPage();
        await screen.findByText('Trace of BATCH-A');
        expect(document.getElementById('trace-documents-unknown')).toHaveTextContent('Unknown: the server did not say whether documents are linked');
        expect(document.getElementById('trace-documents-none')).toBeNull();
    });

    it('lists stock used where no linked harvest holds it, and stock used with the journal off', async () => {
        // Break: «no lots were produced» reads as «this seed went nowhere».
        traceData = {
            root: node({ lotCode: 'SEED', fields: [{ id: 'f1', name: 'Dolna niva', usedWithoutJournalEntry: true }] }),
            ancestors: [],
            descendants: [],
            edges: [],
            completeness: COMPLETE,
            unharvestedUses: [
                { lotId: 'n-root', field: { id: 'f1', name: 'Dolna niva' }, lastUsedAt: '2026-04-10T09:00:00.000Z', harvestedSince: false },
                { lotId: 'n-root', field: { id: 'f2', name: 'Gorna niva' }, lastUsedAt: '2026-04-11T09:00:00.000Z', harvestedSince: true },
                { lotId: 'n-root', field: { id: 'f3', name: 'Sredna niva' }, lastUsedAt: '2026-07-10T15:00:00.000Z', harvestedSince: false, harvestedSameDay: true },
            ],
            unharvestedUsesTruncated: true,
        };
        renderPage();
        await screen.findByText('Trace of SEED');
        const uses = document.getElementById('trace-unharvested-uses');
        // Only what was checked: a yield or a plain diary entry may still record a harvest.
        expect(uses).toHaveTextContent(
            /SEED was used on Dolna niva, last on .*10.*\. No harvest from that field has gone into stock since\. One may still be recorded under Yield or in the journal\./,
        );
        expect(uses).not.toHaveTextContent('No harvest is recorded');
        expect(uses).toHaveTextContent(/SEED was used on Gorna niva, .*that harvest is not linked to this lot\./);
        expect(uses).toHaveTextContent(/SEED was used on Sredna niva on .*10.*, the day the field was harvested\. If a crop was sown there after/);
        expect(uses).toHaveTextContent('There are more such uses than the trace lists.');
        expect(document.getElementById('trace-unharvested-unknown')).toBeNull();
        expect(document.getElementById('trace-used-without-journal')).toHaveTextContent('SEED on Dolna niva');
    });

    it('says unknown, not nothing, when the server does not say which uses are open', async () => {
        // Break: a page open across a rollback lists the harvests and is silent about the fields.
        traceData = diamond();
        const { unmount } = renderPage();
        await screen.findByText('Trace of SEED');
        expect(document.getElementById('trace-unharvested-unknown')).toHaveTextContent(
            'Unknown: the server did not say whether stock was used on fields whose harvest is not listed here.',
        );
        unmount();
        // Asked and none found: nothing to say.
        traceData = { ...diamond(), unharvestedUses: [] };
        renderPage();
        await screen.findByText('Trace of SEED');
        expect(document.getElementById('trace-unharvested-unknown')).toBeNull();
        expect(document.getElementById('trace-unharvested-uses')).toBeNull();
    });

    it('names a lot whose record was not found, on the path and in the cut', async () => {
        const data = diamond();
        data.descendants.splice(0, 1);
        traceData = {
            ...data,
            completeness: { upstream: COMPLETE.upstream, downstream: { status: 'TRUNCATED', reasons: ['MISSING_LOT'] } },
        };
        renderPage();
        await screen.findByText('Trace of SEED');
        expect(status('downstream')).toHaveTextContent(
            'A recorded link leads to a lot whose own record was not found, so that lot is not listed.',
        );
        expect(screen.getByRole('list', { name: 'Path from this lot to BLEND' })).toHaveTextContent('lot record not found');
    });
});

describe('trace evidence view — more lots than a windowed table starts at', () => {
    it('keeps every row, whole, on a desktop', async () => {
        // Break: past 1,000 rows <DataTable> windows, each row one 44 px line that
        // cuts the path and all but the first of the other links.
        setViewport('desktop');
        const far = Array.from({ length: 1_001 }, (_, i) => `d${i}`);
        const steps = far.map((id) => link(`l-${id}`, 'SPLIT', 'n-root', id));
        const cross = [1, 2, 3].map((i) => link(`x${i}`, 'MERGE', `d${i}`, 'd0'));
        traceData = {
            root: node({ lotCode: 'ROOT' }),
            ancestors: [],
            descendants: far.map((id, i) => node({ id, lotCode: id, depth: 1, witness: { lotIds: ['n-root', id], steps: [steps[i]] } })),
            edges: [...steps, ...cross],
            completeness: COMPLETE,
            unharvestedUses: [],
        };
        renderPage();
        await screen.findByText('Trace of ROOT');
        expect(document.querySelector('[data-virtual-row-index]')).toBeNull();
        expect(document.querySelectorAll('#trace-descendants-table tbody tr')).toHaveLength(1_001);
        const others = document.querySelector('[aria-label="Other links of d0"]') as HTMLElement;
        expect(others.querySelectorAll('li')).toHaveLength(3);
    }, 60_000);
});

describe('trace evidence view — one lot to the next', () => {
    it('never shows the previous lot’s trace under the next lot', async () => {
        // The page keeps nothing while the next trace loads, or after it fails.
        traceData = diamond();
        const { rerender } = renderPage();
        await screen.findByText('Trace of SEED');
        expect(requestedOptions.at(-1)).toEqual({ keepPreviousData: false });

        traceData = undefined;
        traceLoading = true;
        const page = () => (
            <TooltipProvider>
                <main>
                    <TraceEvidenceClient tenantSlug="acme" lotId="n-h2" />
                </main>
            </TooltipProvider>
        );
        rerender(page());
        expect(requestedKeys.at(-1)).toBe('/inventory/lots/n-h2/trace');
        expect(screen.queryByText(/SEED|BLEND/)).toBeNull();

        traceLoading = false;
        traceError = new ApiClientError('boom', 'INTERNAL', 500);
        rerender(page());
        expect(await screen.findByText('The trace could not be loaded.')).toBeInTheDocument();
        expect(screen.queryByText(/SEED|BLEND/)).toBeNull();
    });
});

describe('trace evidence view — the trace as a file', () => {
    const link = (format: 'pdf' | 'csv') => document.getElementById(`trace-export-${format}`);

    it('offers a PDF and a CSV of the lot on the page', () => {
        traceData = witnessTrace(COMPLETE);
        renderPage();
        for (const format of ['pdf', 'csv'] as const) {
            expect(link(format)).toHaveAttribute('href', `/api/t/acme/inventory/lots/n-root/trace/export?format=${format}`);
            expect(link(format)).toHaveAccessibleName(`${format.toUpperCase()} file`);
        }
        // The buttons go under one another on a narrow phone rather than past its edge.
        expect(document.getElementById('trace-files')).toHaveClass('flex-wrap');
    });

    it('offers neither to a person who may not take the farm’s data out', () => {
        mayExport = false;
        traceData = witnessTrace(COMPLETE);
        renderPage();
        expect(screen.getByText('Trace of BATCH-A')).toBeInTheDocument();
        expect(document.getElementById('trace-files')).toBeNull();
        expect(link('csv')).toBeNull();
    });

    it('asks for the plan on the PDF alone', () => {
        plan = 'FREE';
        traceData = witnessTrace(COMPLETE);
        renderPage();
        expect(link('pdf')!.closest('.pointer-events-none')).not.toBeNull();
        expect(link('csv')!.closest('.pointer-events-none')).toBeNull();
        expect(screen.getByRole('link', { name: /requires TRIAL plan/ })).toBeInTheDocument();
    });
});

describe('trace evidence view — an empty list', () => {
    const empty = (upstream: Any) => ({ ...witnessTrace({ ...COMPLETE, upstream }), ancestors: [] });

    it('says none is recorded only when that direction was read to its end', () => {
        traceData = empty({ status: 'TRUNCATED', reasons: ['EDGE_CAP'] });
        const { unmount } = renderPage();
        expect(screen.getByText('No lot is listed. This does not mean that there is none.')).toBeInTheDocument();
        unmount();

        traceData = empty({ status: 'COMPLETE', reasons: [] });
        renderPage();
        expect(screen.queryByText('No lot is listed. This does not mean that there is none.')).toBeNull();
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

describe.each<[Viewport]>([['desktop'], ['mobile']])('trace evidence view — how much (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(() => restoreViewport());

    const shown = (amount: Any | undefined, over: Any = {}) => {
        traceData = {
            root: node({}), ancestors: [], edges: [],
            descendants: [node({ id: 'n-d', lotCode: 'BLEND-9', quantityOnHand: 50, depth: 1, ...(amount ? { amount } : {}), ...over })],
        };
        renderPage();
        return screen.getByTestId('trace-descendants-table').textContent!.replace(/\s+/g, ' ');
    };

    it('says the share and what of the lot on hand it is', () => {
        const text = shown({ share: 0.3, overHarvest: true, atLeast: false });
        expect(text).toContain('30%');
        expect(text).toContain('grown with it');
        expect(text).toContain('affected of what is on hand: 15 t');
    });

    it('a cut trace is a least, and an unknown share is said and never a zero', () => {
        expect(shown({ share: 0.3, overHarvest: false, atLeast: true })).toContain('at least 30%');
        document.body.innerHTML = '';
        const unknown = shown({ share: null, overHarvest: false, atLeast: false });
        expect(unknown).toContain('not known');
        expect(unknown).not.toMatch(/\d%/);
    });

    it('an older server that sends no share: not known, as in the file', () => {
        const text = shown(undefined);
        expect(text).toContain('not known');
        expect(text).not.toContain('%');
    });
});

describe.each<[Viewport]>([['desktop'], ['mobile']])('trace evidence view — harvested too early (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(() => restoreViewport());

    it('says which harvest, its field and from when it could be', () => {
        traceData = {
            root: node({}), ancestors: [node({ id: 'n-e', lotCode: 'HARV-7', depth: 1 })], descendants: [], edges: [],
            earlyHarvests: [{ lotId: 'n-e', parcel: 'South 1', harvestedOn: '2026-07-10', from: '2026-07-22', periodUnknown: false, because: [{ kind: 'SPRAY', entryId: null, product: 'Product A', day: '2026-07-01', periodDays: 21, parcels: ['South 1'] }] }],
        };
        renderPage();
        const note = document.getElementById('trace-early-harvests')!;
        expect(note).toHaveTextContent(/HARV-7 from South 1, harvested on .*2026.* After Product A it could be from .*2026/);
    });

    it('a period nobody recorded is said, beside a known one and alone (#4060)', () => {
        const spray = (product: string, periodDays: number | null) => ({ kind: 'SPRAY', entryId: null, product, day: '2026-07-01', periodDays, parcels: ['South 1'] });
        traceData = {
            root: node({}), ancestors: [node({ id: 'n-e', lotCode: 'HARV-7', depth: 1 }), node({ id: 'n-f', lotCode: 'HARV-8', depth: 1 })], descendants: [], edges: [],
            earlyHarvests: [
                { lotId: 'n-e', parcel: 'South 1', harvestedOn: '2026-07-10', from: '2026-07-22', periodUnknown: true, because: [spray('Product A', 21), spray('Product B', null)] },
            ],
            unclearHarvests: [{ lotId: 'n-f', parcel: 'South 1', harvestedOn: '2026-07-10', because: [spray('Product B', null)] }],
        };
        renderPage();
        const note = document.getElementById('trace-early-harvests')!;
        expect(note).toHaveTextContent(/HARV-7 .* After Product A not before .*2026, and Product B has no period recorded/);
        expect(note).toHaveTextContent(/HARV-8 .* Product B has no waiting period recorded, so it is not known/);
    });

    it('says nothing when none was, or on an older server', () => {
        traceData = { root: node({}), ancestors: [], descendants: [], edges: [], earlyHarvests: [] };
        renderPage();
        expect(document.getElementById('trace-early-harvests')).toBeNull();
    });
});
