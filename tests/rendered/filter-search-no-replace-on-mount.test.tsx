/**
 * #1076 / #1700 — a list page must not rewrite its own URL after loading.
 *
 * The filter dropdown forwards its (empty) search on mount and the toolbar
 * debounces it by 250ms into `setSearch`, which called `router.replace` with
 * the SAME list URL. A row double-click inside that quarter-second started
 * `router.push(detail)` and the late replace superseded it — the navigation
 * was lost with no error. An unchanged search now writes nothing; a changed
 * one still does (the control).
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import * as React from 'react';

const replace = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(),
        replace,
        back: jest.fn(),
        forward: jest.fn(),
        refresh: jest.fn(),
        prefetch: jest.fn(),
    }),
    usePathname: () => '/t/acme/farm-tasks',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { CheckCircle } from 'lucide-react';

import { FilterToolbar } from '@/components/filters/FilterToolbar';
import { createFilterDefs, FilterProvider, useFilterContext } from '@/components/ui/filter';

const { filters: defs, filterKeys } = createFilterDefs({
    status: { label: 'Status', icon: CheckCircle, options: [{ value: 'A', label: 'A' }] },
});

function Shell() {
    const ctx = useFilterContext(defs, filterKeys);
    return (
        <FilterProvider value={ctx}>
            <FilterToolbar filters={defs} searchId="probe-search" searchPlaceholder="Search…" />
        </FilterProvider>
    );
}

beforeEach(() => replace.mockReset());

describe('a list page does not rewrite its URL after loading (#1076, #1700)', () => {
    it('the mount-time empty search calls no router.replace, even after the debounce', async () => {
        render(<Shell />);
        // Past the toolbar's 250ms debounce, with room to spare.
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 400));
        });
        expect(replace).not.toHaveBeenCalled();
    });

    it('control: a typed search still writes the URL', async () => {
        render(<Shell />);
        fireEvent.click(document.querySelector('[data-filter-trigger]') as HTMLElement);
        await waitFor(() => expect(document.querySelector('#probe-search input')).not.toBeNull());
        fireEvent.change(document.querySelector('#probe-search input') as HTMLInputElement, {
            target: { value: 'aphid' },
        });
        await waitFor(() => expect(replace).toHaveBeenCalledWith('/t/acme/farm-tasks?q=aphid', { scroll: false }));
        expect(replace).toHaveBeenCalledTimes(1);
    });
});
