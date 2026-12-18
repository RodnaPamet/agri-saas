/**
 * «Какво важи за парцела» (#3521): the rules as the server worked them out —
 * unknown never reads as "does not apply", an assumed zone says so, over 12°
 * is a condition, and the farmer's statement is worded as theirs.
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

import { LandRulesCard, type ParcelLandRules } from '@/app/t/[tenantSlug]/(app)/parcels/[parcelId]/LandRulesCard';

const en = readCatalogue('en');
const COPY = en.ag.parcelHistory.landRules;

function r(over: Partial<ParcelLandRules> = {}): ParcelLandRules {
    return {
        inZone: 'yes',
        zoneBasis: 'map',
        waterStrip: { applies: 'yes', metres: 10, areaHa: 0.16, noSprayMetres: 10, assumedInZone: false, pending: [], lowConfidenceSlope: false },
        slopeTillage: { applies: 'no', lowConfidenceSlope: false },
        nitrogenSlope: { applies: 'yes', rule: 'anti-erosion' },
        nitrogenCeiling: { applies: 'yes', kgPerDecare: 17 },
        rulesAsOf: '2026-05-26',
        inputs: { slope: { status: 'measured', medianDeg: 4.6, medianPct: 8, lowConfidence: false } },
        attribution: { osm: false, copernicus: '© DLR … COPERNICUS …' },
        ...over,
    };
}

function show(data: ParcelLandRules | undefined, error?: Error) {
    mockSWR.mockReturnValue({ data, error });
    return render(
        <NextIntlClientProvider locale="en" messages={en}>
            <LandRulesCard parcelId="p1" />
        </NextIntlClientProvider>,
    );
}

beforeEach(() => mockSWR.mockReset());

describe('LandRulesCard', () => {
    it('reads its answer from the parcel route', () => {
        show(r());
        expect(mockSWR).toHaveBeenCalledWith('/agro/parcels/p1/land-rules');
    });

    it('the strip, the spray ban in it, the zone rules and the ceiling', () => {
        show(r());
        expect(screen.getByText('No-fertiliser strip along the water: 10 m (0.16 ha of the parcel).')).toBeTruthy();
        expect(screen.getByText('Within these 10 m, no plant protection products either (GAEC 4).')).toBeTruthy();
        expect(screen.getByText(COPY.zoneYes)).toBeTruthy();
        expect(screen.getByText(COPY.nAntiErosion)).toBeTruthy();
        expect(screen.getByText('At most 17 kg of nitrogen per decare a year.')).toBeTruthy();
        expect(screen.getByText(/Copernicus GLO-30/)).toBeTruthy();
    });

    it('over 12° is a scheme, not a ban', () => {
        show(r({ nitrogenSlope: { applies: 'yes', rule: 'specialist-scheme' } }));
        expect(screen.getByText(COPY.nSpecialist)).toBeTruthy();
    });

    it('unknown slope: the strip and ДЗЕС 5 wait on it, never "does not apply"', () => {
        show(r({
            waterStrip: { applies: 'unknown', metres: null, areaHa: null, noSprayMetres: null, assumedInZone: false, pending: ['slope'], lowConfidenceSlope: false },
            slopeTillage: { applies: 'unknown', lowConfidenceSlope: false },
            inputs: { slope: { status: 'unknown', medianDeg: null, medianPct: null, lowConfidence: false } },
            attribution: { osm: false, copernicus: null },
        }));
        expect(screen.getByText(COPY.stripPendingSlope)).toBeTruthy();
        expect(screen.getByText(COPY.tillageUnknown)).toBeTruthy();
        expect(screen.queryByText(COPY.stripNo)).toBeNull();
        expect(screen.queryByText(COPY.tillageNo)).toBeNull();
    });

    it('an assumed zone says so', () => {
        show(r({ inZone: 'unknown', zoneBasis: 'unknown', waterStrip: { ...r().waterStrip, assumedInZone: true } }));
        expect(screen.getByText(COPY.stripAssumedZone)).toBeTruthy();
        expect(screen.getByText(COPY.zoneUnknown)).toBeTruthy();
        expect(screen.queryByText(/kg of nitrogen/)).toBeNull();
    });

    it("the farmer's statement is worded as theirs", () => {
        show(r({ inZone: 'no', zoneBasis: 'statement' }));
        expect(screen.getByText(COPY.zoneNoStatement)).toBeTruthy();
    });

    it('no water near: no strip required', () => {
        show(r({ waterStrip: { applies: 'no', metres: null, areaHa: null, noSprayMetres: null, assumedInZone: false, pending: [], lowConfidenceSlope: false } }));
        expect(screen.getByText(COPY.stripNo)).toBeTruthy();
    });

    it('over 10%: ДЗЕС 5 tillage', () => {
        show(r({ slopeTillage: { applies: 'yes', lowConfidenceSlope: false } }));
        expect(screen.getByText(COPY.tillageYes)).toBeTruthy();
    });

    it('a failed read says so', () => {
        show(undefined, new Error('boom'));
        expect(screen.getByText(COPY.loadFailed)).toBeTruthy();
    });
});
