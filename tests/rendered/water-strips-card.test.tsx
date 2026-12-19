/**
 * The parcel page's «Водни обекти» card (#3521): never a width named as the
 * one that applies, never "no water" without what was not checked, and the
 * OSM credit whenever OSM was used.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
}));
const mockSWR = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (...args: unknown[]) => mockSWR(...args),
}));

import { WaterStripsCard, type WaterStrips } from '@/app/t/[tenantSlug]/(app)/parcels/[parcelId]/WaterStripsCard';

const en = readCatalogue('en');
const COPY = en.ag.parcelHistory.waterStrips;

function w(over: Partial<WaterStrips> = {}): WaterStrips {
    return {
        status: 'measured',
        unknownReason: null,
        nearest: [
            { source: 'kkkr', kind: 'river', name: null, distanceM: 3.2 },
            { source: 'osm', kind: 'stream', name: 'Cherna', distanceM: 12.6 },
        ],
        strips: [
            { metres: 5, areaHa: 0.04 },
            { metres: 10, areaHa: 0.16 },
            { metres: 50, areaHa: 1.04 },
        ],
        sources: { cadastre: 'checked', osm: 'checked' },
        osmAttribution: true,
        ...over,
    };
}

function show(data: WaterStrips | undefined, error?: Error) {
    // The rules have their own route; unread here unless a test sets them.
    mockSWR.mockImplementation((path: string | null) => (path?.endsWith('/land-rules') ? { data: undefined } : { data, error }));
    return render(
        <NextIntlClientProvider locale="en" messages={en}>
            <WaterStripsCard parcelId="p1" />
        </NextIntlClientProvider>,
    );
}

beforeEach(() => mockSWR.mockReset());

describe('WaterStripsCard', () => {
    it('reads its answer from the parcel route', () => {
        show(w());
        expect(mockSWR).toHaveBeenCalledWith('/agro/parcels/p1/water-strips');
    });

    it('nearest water with its source and distance, then the next', () => {
        show(w());
        expect(screen.getByText('Nearest: river, per the cadastre, 3 m away.')).toBeTruthy();
        expect(screen.getByText('Also: stream “Cherna”, per OpenStreetMap, 13 m away.')).toBeTruthy();
    });

    it('the three widths, and no width named as the one that applies', () => {
        show(w());
        expect(screen.getByText(/Area within 5 m of the water: 0.04 ha/)).toBeTruthy();
        expect(screen.getByText(/Area within 50 m of the water: 1.04 ha/)).toBeTruthy();
        expect(screen.getByText(COPY.widthPending)).toBeTruthy();
    });

    it('credits OpenStreetMap when OSM was used, and not otherwise', () => {
        show(w());
        expect(screen.getByText(COPY.attribution)).toBeTruthy();
    });

    it('water crossing the parcel', () => {
        show(w({ nearest: [{ source: 'osm', kind: 'irrigation-canal', name: null, distanceM: 0 }], osmAttribution: true }));
        expect(screen.getByText('Nearest: irrigation canal, per OpenStreetMap, crosses or touches the parcel.')).toBeTruthy();
    });

    it('"no water" comes with what was not checked', () => {
        show(w({ nearest: [], osmAttribution: false, sources: { cadastre: 'not-indexed', osm: 'not-loaded' } }));
        expect(screen.getByText(COPY.none)).toBeTruthy();
        expect(screen.getByText(COPY.cadastreNotChecked)).toBeTruthy();
        expect(screen.getByText(COPY.osmNotLoaded)).toBeTruthy();
        expect(screen.queryByText(COPY.attribution)).toBeNull();
        expect(screen.queryByText(COPY.widthPending)).toBeNull();
    });

    it('an unknown kind reads as a water body', () => {
        show(w({ nearest: [{ source: 'kkkr', kind: 'fjord', name: null, distanceM: 7 }], osmAttribution: false }));
        expect(screen.getByText('Nearest: water body, per the cadastre, 7 m away.')).toBeTruthy();
    });

    it('no outline is unknown', () => {
        show(w({ status: 'unknown', unknownReason: 'no-outline', nearest: [], strips: [], osmAttribution: false }));
        expect(screen.getByText(COPY.unknownNoOutline)).toBeTruthy();
    });

    it('a failed read says so', () => {
        show(undefined, new Error('boom'));
        expect(screen.getByText(COPY.loadFailed)).toBeTruthy();
    });
});
