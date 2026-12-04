/**
 * #1076 / #1700 — a list page must not rewrite its own URL after loading.
 *
 * The filter dropdown forwards its (empty) search on mount and the toolbar
 * debounces it by 250ms into `setSearch`, which called `router.replace` with
 * the SAME list URL. A row double-click inside that quarter-second started
 * `router.push(detail)` and the late replace superseded it — the navigation
 * was lost with no error. An unchanged search now writes nothing; a changed
 * one still does (the control).
 *
 * Run on BOTH viewports. The decision lives in `setSearch`, which is a hook
 * and branches on nothing — but the suite drives it through `FilterToolbar`,
 * whose presentation DOES switch on the media query, so the mount-time
 * forward could in principle differ between the drawer and the popover. It
 * does not, and parametrising is what says so: under jsdom's project-wide
 * `matchMedia` stub the default is phone, silently, so a single pass would
 * have left the desktop path unexercised and `rendered-viewport-switchers` is
 * right to refuse that.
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

import { restoreViewport, setViewport } from './viewport';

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
afterEach(restoreViewport);

describe.each(['mobile', 'desktop'] as const)(
    'a list page does not rewrite its URL after loading — %s (#1076, #1700)',
    (viewport) => {
        beforeEach(() => setViewport(viewport));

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
    },
);
