/**
 * «Документи» in the lot window: a failed read is not an empty list, a deleted
 * file is shown as deleted, taking one off can be undone, and a role that may
 * not see documents is shown nothing at all.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import * as React from 'react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { restoreViewport, setViewport } from './viewport';

let may = { view: true, upload: true, manage: false };
jest.mock('@/lib/tenant-context-provider', () => ({
    usePermissions: () => ({ documents: may }),
    useTenantApiUrl: () => (path: string) => `/api/t/acme${path}`,
}));
let linked: { data?: unknown; error?: unknown };
const asked: string[] = [];
const mutate = jest.fn(async () => undefined);
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => {
        if (key === null) return { mutate };
        asked.push(key);
        if (key === '/documents') return { data: { rows: [{ id: 'd1', name: 'Certificate.pdf', purgedAt: null }, { id: 'd9', name: 'Analysis.pdf', purgedAt: null }, { id: 'd8', name: null, purgedAt: '2026-12-01T00:00:00Z' }], truncated: false }, mutate };
        if (key === '/documents/settings') return { data: { retention: 'P1Y' }, mutate };
        return { ...linked, mutate };
    },
}));
const apiPost = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
}));
const undo = jest.fn();
const toastError = jest.fn();
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => undo,
    useToast: () => ({ error: toastError, success: jest.fn() }),
}));

import { HeldForLot } from '@/app/t/[tenantSlug]/(app)/documents/HeldForLot';
import { LotDocuments } from '@/app/t/[tenantSlug]/(app)/inventory/LotDocuments';

const row = (documentId: string, name: string | null, over = {}) => ({ documentId, name, expiresOn: '2030-01-02', purgedAt: null, state: 'AVAILABLE', ...over });
const show = () => render(<TooltipProvider><LotDocuments lotId="lot-1" farmSlug="acme" onChanged={onChanged} /></TooltipProvider>);
const onChanged = jest.fn();

beforeEach(() => {
    jest.clearAllMocks();
    asked.length = 0;
    may = { view: true, upload: true, manage: false };
    linked = { data: { rows: [row('d1', 'Certificate.pdf'), row('d2', null, { purgedAt: '2026-12-01T00:00:00Z' })], truncated: false } };
    apiPost.mockResolvedValue({});
    apiDelete.mockResolvedValue({ ok: true });
});

describe.each(['mobile', 'desktop'] as const)('the documents of a lot (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(restoreViewport);

    it('lists the files with the day each is kept to, and a deleted one as deleted', async () => {
        const { container } = show();
        const [kept, gone] = screen.getAllByRole('listitem');
        expect(kept).toHaveTextContent(/Certificate\.pdf.*Kept at least until .*2030/);
        expect(gone).toHaveTextContent(/Deleted file.*Deleted on .*2026/);
        expect(within(gone).queryByRole('button', { name: 'Download' })).toBeNull();
        expect(await axe(container)).toHaveNoViolations();
    });

    it('a failed read is said to have failed, and never that nothing is linked', () => {
        linked = { error: new Error('offline') };
        show();
        expect(screen.getByRole('alert')).toHaveTextContent('The documents could not be loaded.');
        expect(screen.queryByText('No documents are linked.')).toBeNull();
    });

    it('offers no download of a file that would be refused, and says why', () => {
        linked = { data: { rows: [row('d1', 'Bad.pdf', { state: 'INFECTED' }), row('d2', 'New.pdf', { state: 'UNCHECKED' })], truncated: false } };
        show();
        const [bad, unchecked] = screen.getAllByRole('listitem');
        expect(bad).toHaveTextContent('Stopped by the virus check. It cannot be opened.');
        expect(unchecked).toHaveTextContent('Not checked for viruses yet.');
        expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
    });

    it('says on removal where the file still is, and until when', () => {
        linked = { data: { rows: [row('d1', 'a.pdf'), row('d2', 'b.pdf', { expiresOn: null }), row('d3', null, { purgedAt: '2026-12-01T00:00:00Z' })], truncated: false } };
        show();
        for (let i = 0; i < 3; i++) fireEvent.click(screen.getAllByRole('button', { name: /^Remove/ })[0]);
        expect(undo.mock.calls.map(([o]) => o.message)).toEqual([
            expect.stringMatching(/The file stays in Documents until .*2030\.$/), 'Removed from the lot. The file stays in Documents with no limit.', 'Removed from the lot.',
        ]);
    });

    it('says when the list is cut', () => {
        linked = { data: { rows: [row('d1', 'Certificate.pdf')], truncated: true } };
        show();
        expect(screen.getByText('The latest 1 are shown. More are linked.')).toBeInTheDocument();
    });

    it('a role that may not see documents gets nothing, and nothing is asked for it', () => {
        may = { view: false, upload: false, manage: false };
        show();
        expect(document.getElementById('lot-documents')).toBeNull();
        expect(asked).toEqual([]);
    });

    it('a role that may only see them can neither link nor take off', () => {
        may = { view: true, upload: false, manage: false };
        show();
        expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Download']);
    });

    it('links a chosen file, offering only files that are there and not linked yet', async () => {
        show();
        fireEvent.click(document.getElementById('lot-document-choose')!);
        const options = await screen.findAllByRole('option');
        expect(options.map((o) => o.textContent)).toEqual(['Analysis.pdf']);
        fireEvent.click(options[0]);
        fireEvent.click(document.getElementById('lot-document-link')!);
        await waitFor(() => expect(apiPost).toHaveBeenCalledWith('/api/t/acme/inventory/lots/lot-1/documents', { documentId: 'd9' }));
        await waitFor(() => expect(onChanged).toHaveBeenCalled());
    });

    it('takes a file off only after the time to undo, and puts it back when undone', () => {
        show();
        fireEvent.click(screen.getByRole('button', { name: 'Remove Certificate.pdf from the lot' }));
        expect(screen.queryByText('Certificate.pdf')).toBeNull();
        expect(apiDelete).not.toHaveBeenCalled();
        const { action, undoAction } = undo.mock.calls[0][0];
        act(() => { undoAction(); });
        expect(screen.getByText('Certificate.pdf')).toBeInTheDocument();
        void action();
        expect(apiDelete).toHaveBeenCalledWith('/api/t/acme/inventory/lots/lot-1/documents?documentId=d1');
    });
});

describe('the library row of a file a lot holds', () => {
    const lots = [{ id: 'lot 1', lotCode: 'SEED-1' }, { id: 'lot-2', lotCode: 'HARV-2' }];
    const row = (held: React.ComponentProps<typeof HeldForLot>['held']) => render(<HeldForLot farmSlug="acme" until="2030-01-02" held={held} />).container;

    it('names each lot with a link to it, and says it has to come off every one', () => {
        const said = row({ lots, truncated: false, unnamed: null });
        expect(said).toHaveTextContent(/cannot be deleted until .*2030, unless it is first removed from every lot that holds it: SEED-1, HARV-2$/);
        expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/t/acme/inventory?lotId=lot%201', '/t/acme/inventory?lotId=lot-2']);
        expect(row({ lots, truncated: true, unnamed: null })).toHaveTextContent(/HARV-2 and more$/);
    });

    it('says only that a lot holds it when the lots may not be named, and what has to be turned on', () => {
        for (const held of [undefined, null, { lots: [], truncated: false, unnamed: 'NO_ACCESS' as const }]) {
            expect(row(held)).toHaveTextContent(/^Linked to a lot\. .* every lot that holds it\.$/);
        }
        expect(row({ lots: [], truncated: false, unnamed: 'MODULE_OFF' })).toHaveTextContent(/an administrator has to turn Inventory on\.$/);
        expect(row({ lots: [], truncated: false, unnamed: 'NOT_IN_PLAN' })).toHaveTextContent(/plan has to include Inventory\.$/);
        expect(screen.queryByRole('link')).toBeNull();
    });
});
