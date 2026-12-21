/**
 * The task library (#3656; owner, 2026-12-21): «Празна задача» ABOVE
 * everything, the farm's own templates next, the standard tasks in their
 * ranked order, a search over both, choosing one handing it to the new-task
 * form, and a farm template deleted behind the undo toast.
 *
 * Copy comes from the REAL `messages/en.json` via the project-wide next-intl
 * mock in `tests/rendered/setup.ts`.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mobileOnly, restoreViewport } from './viewport';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/farm-tasks',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

const STANDARD = [
    { key: 'SPRAY', rank: 1, farmTaskType: 'PEST_CONTROL', operationType: 'SPRAY', title: { bg: 'Пръскане', en: 'Spraying' }, description: { bg: 'П', en: 'Product, dose.' } },
    { key: 'SPRAYER_WASH', rank: 2, farmTaskType: 'CLEANING', operationType: null, title: { bg: 'Измиване на пръскачката', en: 'Washing the sprayer' }, description: { bg: 'И', en: 'Triple-rinse.' } },
    { key: 'HARVEST', rank: 9, farmTaskType: 'HARVESTING', operationType: null, title: { bg: 'Жътва', en: 'Harvest' }, description: { bg: 'Ж', en: 'Crop, combine.' } },
];

const OWN = [
    { id: 'tt1', farmTaskType: 'PEST_CONTROL', operationType: 'SPRAY', title: 'Пръскане на рапица', description: 'Инсектицид, 0,25 л/дка', createdAt: '2026-12-21T00:00:00.000Z' },
];
const mutate = jest.fn();
const triggerUndoToast = jest.fn();

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => ({
        data: key === '/task-templates' ? { standard: STANDARD, own: OWN } : undefined,
        error: undefined,
        isLoading: false,
        mutate,
    }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
}));
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => triggerUndoToast,
}));

import { TaskLibraryModal } from '@/components/tasks/TaskLibraryModal';
import { TooltipProvider } from '@/components/ui/tooltip';

const COPY = readCatalogue('en').taskLibrary;

beforeEach(() => {
    mobileOnly('the library has no viewport branch; the modal is opened only to read its list');
});
afterEach(restoreViewport);

function mount(onChoose = jest.fn()) {
    render(<TooltipProvider><TaskLibraryModal open setOpen={jest.fn()} onChoose={onChoose} /></TooltipProvider>);
    return onChoose;
}

describe('the task library', () => {
    it('puts «Празна задача» above the standard tasks, which keep their rank', () => {
        mount();
        const blank = screen.getByText(COPY.empty);
        const list = document.getElementById('task-library-list')!;
        const titles = within(list).getAllByRole('button').map((b) => b.getAttribute('data-key'));
        expect(titles).toEqual(['SPRAY', 'SPRAYER_WASH', 'HARVEST']);
        // Above, in document order: the blank task comes before the list.
        expect(blank.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('puts the farm\'s own templates between «Празна задача» and the standard tasks', () => {
        mount();
        const blank = screen.getByText(COPY.empty);
        const own = document.getElementById('task-library-own')!;
        const standard = document.getElementById('task-library-list')!;
        expect(within(own).getByText('Пръскане на рапица')).toBeTruthy();
        expect(blank.compareDocumentPosition(own) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(own.compareDocumentPosition(standard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('hands the chosen task to the form in the reader\'s language, and null for a blank one', async () => {
        const onChoose = mount();
        await userEvent.click(screen.getByText('Washing the sprayer'));
        expect(onChoose).toHaveBeenLastCalledWith({ title: 'Washing the sprayer', farmTaskType: 'CLEANING', description: 'Triple-rinse.' });
        await userEvent.click(screen.getByText('Пръскане на рапица'));
        expect(onChoose).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Пръскане на рапица', farmTaskType: 'PEST_CONTROL', description: 'Инсектицид, 0,25 л/дка' }));
        await userEvent.click(screen.getByText(COPY.empty));
        expect(onChoose).toHaveBeenLastCalledWith(null);
    });

    it('searches the titles in the reader\'s language', async () => {
        mount();
        await userEvent.type(screen.getByPlaceholderText(COPY.search), 'spray');
        const list = document.getElementById('task-library-list')!;
        expect(within(list).getAllByRole('button').map((b) => b.getAttribute('data-key'))).toEqual(['SPRAY', 'SPRAYER_WASH']);
        // A farm template whose name does not match is filtered out too.
        expect(document.getElementById('task-library-own')).toBeNull();
    });

    it('deletes a farm template behind the undo toast, removing it at once and restoring it on undo', async () => {
        mutate.mockClear();
        triggerUndoToast.mockClear();
        mount();
        await userEvent.click(screen.getByRole('button', { name: COPY.ownDelete.replace('{title}', 'Пръскане на рапица') }));
        expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ own: [] }), { revalidate: false });
        expect(triggerUndoToast).toHaveBeenCalledTimes(1);
        const input = triggerUndoToast.mock.calls[0][0];
        // Nothing is deleted until the toast's window closes.
        const fetchSpy = jest.fn().mockResolvedValue({ ok: true });
        const realFetch = global.fetch;
        global.fetch = fetchSpy as unknown as typeof fetch;
        expect(fetchSpy).not.toHaveBeenCalled();
        await input.action();
        expect(fetchSpy).toHaveBeenCalledWith('/api/t/acme/task-templates/tt1', { method: 'DELETE' });
        input.undoAction();
        expect(mutate).toHaveBeenLastCalledWith(expect.objectContaining({ own: OWN }), { revalidate: false });
        global.fetch = realFetch;
    });
});
