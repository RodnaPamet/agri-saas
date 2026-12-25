/**
 * Forms drawn straight on a page say themselves that they are unsaved (#3903),
 * so that an answer of the assistant does not leave them. Those with a suite of
 * their own are checked there: the season's price, a decision on a notice and a
 * shape drawn on the map.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/admin',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));
// The same function every time, as the real ones: the pages load again for a new one.
const mockApiUrl = (path: string) => `/api/t/acme${path}`;
const mockHref = (path: string) => `/t/acme${path}`;
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => mockApiUrl,
    useTenantHref: () => mockHref,
    useTenantContext: () => ({ tenantSlug: 'acme', permissions: { canAdmin: true } }),
}));

import RolesPage from '@/app/t/[tenantSlug]/(app)/admin/roles/page';
import OnboardingWizard from '@/components/onboarding/OnboardingWizard';
import { TooltipProvider } from '@/components/ui/tooltip';
import { hasUnsavedChanges } from '@/lib/unsaved/registry';
import { restoreViewport, setViewport } from './viewport';

const realFetch = global.fetch;
const serve = (body: unknown) => {
    global.fetch = (async () => ({ ok: true, status: 200, json: async () => body })) as unknown as typeof fetch;
};
// Both are filled in on a computer, and neither has a branch for a phone.
beforeEach(() => setViewport('desktop'));
afterEach(() => {
    restoreViewport();
    global.fetch = realFetch;
});

it('the first settings of a farm, until a step is saved', async () => {
    serve({ status: 'IN_PROGRESS', currentStep: 'COMPANY_PROFILE', completedSteps: [], stepData: {} });
    render(<OnboardingWizard />);
    const name = await screen.findByTestId('company-name');
    expect(hasUnsavedChanges()).toBe(false);
    fireEvent.change(name, { target: { value: 'Synthetic farm' } });
    expect(hasUnsavedChanges()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /^Continue/ }));
    await waitFor(() => expect(hasUnsavedChanges()).toBe(false));
});

it('a role, by its name or by one permission, until it is given up', async () => {
    serve([]);
    render(
        <TooltipProvider>
            <RolesPage />
        </TooltipProvider>,
    );
    await waitFor(() => expect(document.getElementById('create-role-btn')).not.toBeNull());
    const start = () => fireEvent.click(document.getElementById('create-role-btn') as HTMLElement);
    start();
    expect(hasUnsavedChanges()).toBe(false);
    fireEvent.change(document.getElementById('role-name-input') as HTMLElement, { target: { value: 'Agronomist' } });
    expect(hasUnsavedChanges()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(hasUnsavedChanges()).toBe(false);

    start();
    fireEvent.click(document.getElementById('toggle-permissions-btn') as HTMLElement);
    fireEvent.click(document.getElementById('perm-evidence-edit') as HTMLElement);
    expect(hasUnsavedChanges()).toBe(true);
});
