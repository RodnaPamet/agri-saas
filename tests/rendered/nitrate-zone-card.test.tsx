/**
 * The web parcel's nitrate-zone card (#3525) words the server's answer and
 * never improves on it: `outside` is not a pass, `unknown` is not outside, and
 * the farmer's statement appears only where the map cannot answer.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
}));

const mockSWR = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (...args: unknown[]) => mockSWR(...args),
}));

const mockPut = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiPut: (...args: unknown[]) => mockPut(...args),
}));

import { NitrateZoneCard, type NitrateZoneCoverage } from '@/app/t/[tenantSlug]/(app)/parcels/[parcelId]/NitrateZoneCard';

const en = readCatalogue('en');
const COPY = en.ag.parcelHistory.nitrateZone;

function coverage(over: Partial<NitrateZoneCoverage> = {}): NitrateZoneCoverage {
    return {
        status: 'inside',
        unknownReason: null,
        nearBoundary: false,
        outlineRepaired: false,
        insideAreaHa: 3.7,
        insideShare: 1,
        zoneNames: ['Северна Зона'],
        designation: { orderRef: 'РД-900/21.10.2024', validUntil: '2028-10-21T00:00:00.000Z', expired: false },
        declaration: null,
        ...over,
    };
}

const mutate = jest.fn();
function show(data: NitrateZoneCoverage | undefined, error?: Error) {
    // The rules have their own route; unread here unless a test sets them.
    mockSWR.mockImplementation((path: string | null) => (path?.endsWith('/land-rules') ? { data: undefined } : { data, error, mutate }));
    return render(
        <NextIntlClientProvider locale="en" messages={en}>
            <NitrateZoneCard parcelId="p1" />
        </NextIntlClientProvider>,
    );
}

beforeEach(() => {
    mockSWR.mockReset();
    mockPut.mockReset();
    mutate.mockReset();
});

describe('NitrateZoneCard', () => {
    it('reads its answer from the parcel route', () => {
        show(coverage());
        expect(mockSWR).toHaveBeenCalledWith('/agro/parcels/p1/nitrate-zone');
    });

    it('inside: says so, names the zone and cites the order', () => {
        show(coverage());
        expect(screen.getByText(COPY.inside)).toBeTruthy();
        expect(screen.getByText(/Северна Зона/)).toBeTruthy();
        // The order is a source: behind «ⓘ» beside the title.
        expect(screen.getByText(/РД-900\/21\.10\.2024/)).not.toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: `About ${COPY.title}` }));
        expect(screen.getByText(/РД-900\/21\.10\.2024/)).toBeVisible();
    });

    it('outside is not a pass — neutral, and reminds that ДЗЕС still applies', () => {
        const { container } = show(coverage({ status: 'outside', insideShare: 0, zoneNames: [] }));
        expect(screen.getByText(COPY.outside)).toBeTruthy();
        expect(screen.getByText(COPY.outsideNote)).toBeTruthy();
        expect(container.innerHTML).not.toMatch(/success/);
    });

    it('partial: the share and the area inside', () => {
        show(coverage({ status: 'partial', insideShare: 0.4, insideAreaHa: 1.48 }));
        expect(screen.getByText(/40% of this parcel/)).toBeTruthy();
        expect(screen.getByText(/1\.48 ha/)).toBeTruthy();
    });

    it('a sliver says the parcel touches the zone', () => {
        show(coverage({ status: 'outside', nearBoundary: true, insideShare: 0.001 }));
        expect(screen.getByText(COPY.nearBoundary)).toBeTruthy();
    });

    it('unknown says why, never outside, and offers the statement', () => {
        show(coverage({ status: 'unknown', unknownReason: 'no-outline', insideShare: null, zoneNames: [] }));
        expect(screen.getByText(COPY.unknownNoOutline)).toBeTruthy();
        expect(screen.queryByText(COPY.outside)).toBeNull();
        expect(screen.getByRole('button', { name: COPY.declareIn })).toBeTruthy();
        expect(screen.getByRole('button', { name: COPY.declareOut })).toBeTruthy();
    });

    it("the farmer's statement is sent and shown as theirs", async () => {
        const said = coverage({ status: 'unknown', unknownReason: 'no-outline', declaration: { inZone: true, declaredAt: '2026-12-17T00:00:00Z' } });
        mockPut.mockResolvedValue(said);
        show(coverage({ status: 'unknown', unknownReason: 'no-outline' }));
        fireEvent.click(screen.getByRole('button', { name: COPY.declareIn }));
        await waitFor(() => expect(mockPut).toHaveBeenCalledWith('/api/t/acme/agro/parcels/p1/nitrate-zone', { inZone: true }));
        expect(mutate).toHaveBeenCalledWith(said, { revalidate: false });
    });

    it('a statement is not shown where the map answers', () => {
        show(coverage({ status: 'outside', declaration: { inZone: true, declaredAt: '2026-12-17T00:00:00Z' } }));
        expect(screen.queryByText(COPY.declaredIn)).toBeNull();
        expect(screen.queryByRole('button', { name: COPY.declareIn })).toBeNull();
    });

    it('an expired designation is called out', () => {
        show(coverage({ designation: { orderRef: 'РД-900/21.10.2024', validUntil: '2028-10-21T00:00:00.000Z', expired: true } }));
        expect(screen.getByText(/Check whether a new order exists/)).toBeVisible();
        // In the page's language, long form — not the fixed English short one.
        expect(screen.getByText(/21 October 2028/)).toBeTruthy();
    });

    it('a failed read says so rather than guessing', () => {
        show(undefined, new Error('boom'));
        expect(screen.getByText(COPY.loadFailed)).toBeTruthy();
    });
});
