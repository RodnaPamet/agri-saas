/**
 * The task library (#3656; owner, 2026-12-21): «Празна задача» ABOVE the
 * standard tasks, the standard tasks in their ranked order, a search over
 * them, and choosing one handing it to the new-task form.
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

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => ({
        data: key === '/task-templates' ? { standard: STANDARD, own: [] } : undefined,
        error: undefined,
        isLoading: false,
        mutate: jest.fn(),
    }),
}));

import { TaskLibraryModal } from '@/components/tasks/TaskLibraryModal';

const COPY = readCatalogue('en').taskLibrary;

beforeEach(() => {
    mobileOnly('the library has no viewport branch; the modal is opened only to read its list');
});
afterEach(restoreViewport);

function mount(onChoose = jest.fn()) {
    render(<TaskLibraryModal open setOpen={jest.fn()} onChoose={onChoose} />);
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

    it('hands the chosen task to the form, and null for a blank one', async () => {
        const onChoose = mount();
        await userEvent.click(screen.getByText('Washing the sprayer'));
        expect(onChoose).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'SPRAYER_WASH', farmTaskType: 'CLEANING' }));
        await userEvent.click(screen.getByText(COPY.empty));
        expect(onChoose).toHaveBeenLastCalledWith(null);
    });

    it('searches the titles in the reader\'s language', async () => {
        mount();
        await userEvent.type(screen.getByPlaceholderText(COPY.search), 'spray');
        const list = document.getElementById('task-library-list')!;
        expect(within(list).getAllByRole('button').map((b) => b.getAttribute('data-key'))).toEqual(['SPRAY', 'SPRAYER_WASH']);
    });
});
