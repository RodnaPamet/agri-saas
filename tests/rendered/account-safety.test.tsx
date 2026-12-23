/**
 * @jest-environment jsdom
 *
 * `/account/safety`: «Моите сигнали» (#3848).
 */
import { render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { SWRConfig } from 'swr';
import type * as React from 'react';

import { TooltipProvider } from '@/components/ui/tooltip';

import { readCatalogue } from '../helpers/catalogue';

const apiGet = jest.fn();
jest.mock('@/lib/api-client', () => ({ apiGet: (...a: unknown[]) => apiGet(...a) }));

import { MyReports } from '@/app/account/safety/MyReports';

function mount(ui: React.ReactNode) {
    return render(
        <NextIntlClientProvider locale="en" messages={readCatalogue('en')}>
            <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
                <TooltipProvider>{ui}</TooltipProvider>
            </SWRConfig>
        </NextIntlClientProvider>,
    );
}

beforeEach(() => { apiGet.mockReset(); });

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
