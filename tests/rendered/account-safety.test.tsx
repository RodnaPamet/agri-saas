/**
 * @jest-environment jsdom
 *
 * `/account/safety`: «Моите сигнали» (#3848) and «Блокирани» (#3849).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { SWRConfig } from 'swr';
import type * as React from 'react';

import { TooltipProvider } from '@/components/ui/tooltip';

import { readCatalogue } from '../helpers/catalogue';

const apiGet = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: jest.fn(),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
}));
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), refresh: jest.fn(), back: jest.fn(), replace: jest.fn() }),
    usePathname: () => '/account/safety',
    useSearchParams: () => new URLSearchParams(),
}));

import { BlockedPeople } from '@/app/account/safety/BlockedPeople';
import { MyReports } from '@/app/account/safety/MyReports';

import { restoreViewport, setViewport, type Viewport } from './viewport';

function mount(ui: React.ReactNode) {
    return render(
        <NextIntlClientProvider locale="en" messages={readCatalogue('en')}>
            <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
                <TooltipProvider>{ui}</TooltipProvider>
            </SWRConfig>
        </NextIntlClientProvider>,
    );
}

beforeEach(() => { apiGet.mockReset(); apiDelete.mockReset(); });

describe('«Моите сигнали»', () => {
    const base = {
        createdAt: '2026-12-20T10:00:00.000Z', subjectKind: 'LISTING', subjectId: 'l1',
        reasonCode: 'SCAM_OR_FRAUD', detail: null,
    };

    it('shows each notice with what became of it, from the person-scoped route', async () => {
        apiGet.mockResolvedValue({ reports: [
            { ...base, id: 'cr-a', status: 'ACTIONED', detail: 'Не достави зърното' },
            { ...base, id: 'cr-b', status: 'REJECTED', subjectKind: 'CHANNEL_POST', reasonCode: 'SPAM' },
            { ...base, id: 'cr-c', status: 'RECEIVED' },
        ] });
        mount(<MyReports />);
        const acted = (await screen.findByText('We acted')).closest('li')!;
        expect(within(acted).getByText('Listing: A scam or fraud')).toBeInTheDocument();
        expect(within(acted).getByText('Не достави зърното')).toBeInTheDocument();
        expect(within(acted).getByText(/no\. cr-a/)).toBeInTheDocument();
        expect(screen.getByText('We took no action')).toBeInTheDocument();
        expect(screen.getByText('Received')).toBeInTheDocument();
        expect(apiGet).toHaveBeenCalledWith('/api/social/reports');
    });

    it('a failed load is not shown as «nothing reported»', async () => {
        apiGet.mockRejectedValue(new Error('x'));
        mount(<MyReports />);
        expect(await screen.findByText('Your reports could not be loaded.')).toBeInTheDocument();
        expect(screen.queryByText('You have not reported anything.')).toBeNull();
    });

    it('says so when nothing was reported', async () => {
        apiGet.mockResolvedValue({ reports: [] });
        mount(<MyReports />);
        expect(await screen.findByText('You have not reported anything.')).toBeInTheDocument();
    });
});

// The confirmation is a dialog on desktop and a bottom sheet on a phone.
const VIEWPORTS: Viewport[] = ['mobile', 'desktop'];
describe.each(VIEWPORTS)('«Блокирани» (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(restoreViewport);

    it('lists each person, unblocks the one chosen, and reads the list again', async () => {
        apiGet
            .mockResolvedValueOnce({ blocks: [
                { blockedUserId: 'u-1', createdAt: '2026-12-20T10:00:00.000Z', name: 'Иван Петров' },
                { blockedUserId: 'u-2', createdAt: '2026-12-21T10:00:00.000Z', name: null },
            ] })
            .mockResolvedValue({ blocks: [
                { blockedUserId: 'u-2', createdAt: '2026-12-21T10:00:00.000Z', name: null },
            ] });
        apiDelete.mockResolvedValue(undefined);
        mount(<BlockedPeople />);

        const row = (await screen.findByText('Иван Петров')).closest('li')!;
        // No published name is said plainly, never shown as an id.
        expect(screen.getByText('Someone with no public name')).toBeInTheDocument();
        expect(screen.queryByText(/u-2/)).toBeNull();

        fireEvent.click(within(row).getByRole('button', { name: 'Unblock' }));
        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText('Unblock this person?')).toBeInTheDocument();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Unblock' }));

        await waitFor(() => expect(apiDelete).toHaveBeenCalledTimes(1));
        const [url, init] = apiDelete.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('/api/social/blocks');
        expect(JSON.parse(String(init.body))).toEqual({ blockedUserId: 'u-1' });
        await waitFor(() => expect(screen.queryByText('Иван Петров')).toBeNull());
        expect(screen.getByText('Someone with no public name')).toBeInTheDocument();
    });

    it('a failed load is not shown as «nobody blocked»', async () => {
        apiGet.mockRejectedValue(new Error('x'));
        mount(<BlockedPeople />);
        expect(await screen.findByText('The list could not be loaded.')).toBeInTheDocument();
        expect(screen.queryByText('You have not blocked anyone.')).toBeNull();
    });
});
