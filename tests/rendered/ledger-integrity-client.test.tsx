/**
 * The stock-ledger integrity page says the same thing as the alarm.
 *
 * A lot below zero means a product was used before its delivery was entered.
 * The metric calls that run a success and the audit row says "passed", but the
 * page answered the same press with a red «балансите се разминаха» and an amber
 * drift hero, with «0 несъответствия» written inside it. An admin could not
 * tell a farm that is behind on its deliveries from a ledger somebody edited.
 *
 * So each state is asserted for what it says AND for what it must not say: the
 * drift wording has to survive for a real drift.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const toast = { success: jest.fn(), info: jest.fn(), warning: jest.fn(), error: jest.fn(), dismiss: jest.fn() };
jest.mock('@/components/ui/hooks/use-toast', () => ({ useToast: () => toast }));
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/admin/ledger-integrity',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
}));

import { LedgerIntegrityClient } from '@/app/t/[tenantSlug]/(app)/admin/ledger-integrity/LedgerIntegrityClient';
import { readCatalogue } from '../helpers/catalogue';
import { restoreViewport, setViewport } from './viewport';

const COPY = readCatalogue('en').admin.ledgerIntegrity;

type Counts = { balanceHealthy: boolean | null; driftCount: number | null; negativeCount: number | null };
const HEALTHY: Counts = { balanceHealthy: true, driftCount: 0, negativeCount: 0 };
const BELOW_ZERO: Counts = { balanceHealthy: false, driftCount: 0, negativeCount: 2 };
const DRIFTED: Counts = { balanceHealthy: false, driftCount: 1, negativeCount: 0 };
const BOTH: Counts = { balanceHealthy: false, driftCount: 1, negativeCount: 2 };

function run(counts: Counts, valid = true) {
    return {
        id: 'run-1',
        runAt: '2026-12-24T08:00:00.000Z',
        valid,
        totalEntries: 12,
        firstBreakAt: valid ? null : 3,
        firstBreakId: valid ? null : 'tx-3',
        lotsChecked: 4,
        runBy: null,
        ...counts,
    };
}

async function press(counts: Counts, valid = true) {
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => run(counts, valid) })) as unknown as typeof fetch;
    render(<LedgerIntegrityClient history={[]} />);
    fireEvent.click(screen.getByRole('button', { name: COPY.runReconciliation }));
    await waitFor(() =>
        expect([toast.success, toast.info, toast.warning, toast.error].flatMap((f) => f.mock.calls)).toHaveLength(1),
    );
}

beforeEach(() => {
    jest.clearAllMocks();
    setViewport('desktop');
});
afterEach(() => restoreViewport());

describe('pressing the button', () => {
    it('lots below zero are news, not an error', async () => {
        await press(BELOW_ZERO);
        expect(toast.error).not.toHaveBeenCalled();
        expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/2 lots.*delivery/i));
    });

    it.each([['a cache that disagrees', DRIFTED], ['a drift beside lots below zero', BOTH]])(
        '%s stays an error',
        async (_name, counts) => {
            await press(counts);
            expect(toast.error).toHaveBeenCalledWith(COPY.toastBalanceDrift);
        },
    );

    it('a broken chain outranks lots below zero', async () => {
        await press(BELOW_ZERO, false);
        expect(toast.error).toHaveBeenCalledWith(COPY.foundBreak);
    });

    it('a clean run is a success', async () => {
        await press(HEALTHY);
        expect(toast.success).toHaveBeenCalled();
    });
});

describe('the verdict on the page', () => {
    it('lots below zero: says what to do, and does not say the balances drifted', () => {
        render(<LedgerIntegrityClient history={[run(BELOW_ZERO)]} />);
        expect(screen.getByText(COPY.belowZeroTitle)).toBeVisible();
        expect(screen.getByText(/2 lots.*Enter the missing delivery/)).toBeVisible();
        expect(screen.queryByText(COPY.balanceDriftTitle)).not.toBeInTheDocument();
        expect(screen.getByText('2 negative')).toBeVisible();
    });

    it('a drift keeps its own words, in the list as well, when lots are below zero too', () => {
        render(<LedgerIntegrityClient history={[run(BOTH)]} />);
        expect(screen.getByText(COPY.balanceDriftTitle)).toBeVisible();
        expect(screen.queryByText(COPY.belowZeroTitle)).not.toBeInTheDocument();
        // The list used to name only the lots below zero here, which hid the
        // half that is an alarm.
        expect(screen.getByText('1 cache drift')).toBeVisible();
    });

    it('a run without its counts is still shown as a drift', () => {
        render(<LedgerIntegrityClient history={[run({ balanceHealthy: false, driftCount: null, negativeCount: null })]} />);
        expect(screen.getByText(COPY.balanceDriftTitle)).toBeVisible();
    });
});
