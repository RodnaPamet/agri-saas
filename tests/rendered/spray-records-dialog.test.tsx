/** What is missing is said before the file is taken, and never stops it (#4141). */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SprayRecordsDialog, yearsToOffer } from '@/app/t/[tenantSlug]/(app)/journal/SprayRecordsDialog';
import { setViewport } from './viewport';
import messages from '../../messages/en/app.json';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
const swr = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({ useTenantSWR: (...a: unknown[]) => swr(...a) }));
jest.mock('@/lib/tenant-context-provider', () => ({
    ...jest.requireActual('@/lib/tenant-context-provider'),
    useTenantApiUrl: () => (path: string) => `/api/t/synth${path}`,
}));

const COPY = messages.journal.sprayRecords;
const answer = (over: object) => (path: string) => ({ data: { year: Number(path.slice(-4)), records: 0, incomplete: [], ...over }, error: undefined });
const download = () => screen.getByRole('button', { name: COPY.download });

it('in January the year that ended comes first', () => {
    expect(yearsToOffer(new Date('2027-01-15T10:00:00Z'))).toEqual({ years: [2027, 2026, 2025], first: 2026 });
    expect(yearsToOffer(new Date('2027-02-01T10:00:00Z')).first).toBe(2027);
    // Already the new year on the farm's clock.
    expect(yearsToOffer(new Date('2026-12-31T22:30:00Z')).first).toBe(2026);
});

describe.each(['desktop', 'mobile'] as const)('on %s', (device) => {
    beforeEach(() => setViewport(device));

    it('names what is missing from which, and still gives the file', () => {
        swr.mockImplementation(answer({ records: 5, incomplete: [{ day: '2026-12-11', productName: 'Synthprod', field: 'Block / 1', missing: ['registrationNo', 'crop'] }] }));
        render(<SprayRecordsDialog onClose={jest.fn()} />);
        expect(screen.getByTestId('spray-records-count')).toHaveTextContent('5 records');
        expect(screen.getByText(/Synthprod, Block \/ 1: authorisation number, crop/)).toBeInTheDocument();
        expect(download()).toBeEnabled();
    });

    it('a year with nothing in it has no file, and another year is asked for', async () => {
        swr.mockImplementation(answer({}));
        render(<SprayRecordsDialog onClose={jest.fn()} />);
        expect(screen.getByTestId('spray-records-count')).toHaveTextContent('No spraying was recorded');
        expect(download()).toBeDisabled();
        const years = screen.getAllByRole('radio');
        await userEvent.click(years[2]);
        expect(swr).toHaveBeenLastCalledWith(`/reports/spray-records?year=${years[2].textContent}`);
    });
});
