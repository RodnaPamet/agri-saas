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
        waterStrip: { applies: 'yes', metres: 10, areaHa: 0.16, noSprayMetres: 10, assumedInZone: false, pending: [], lowConfidenceSlope: false, liquidFraction: null },
        slopeTillage: { applies: 'no', lowConfidenceSlope: false },
        nitrogenSlope: { applies: 'yes', rule: 'anti-erosion' },
        nitrogenCeiling: { applies: 'yes', kgPerDecare: 17 },
        nitrogenWinterBan: {
            applies: 'yes',
            half: 'south',
            south: { from: '11-01', to: '02-20' },
            north: { from: '11-01', to: '02-25' },
            exceptions: [
                { id: 'autumn-crops', from: '11-01', to: '02-05' },
                { id: 'bare-for-sowing', from: '11-01', to: '02-25' },
                { id: 'new-orchards', from: '11-15', to: '02-25' },
            ],
        },
        rulesAsOf: '2026-05-26',
        inputs: { slope: { status: 'measured', unknownReason: null, medianDeg: 4.6, medianPct: 8, lowConfidence: false } },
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

    it("the slope's number is on the map now, not in this card", () => {
        show(r());
        expect(screen.queryByText(/^Slope: \d/)).toBeNull();
    });

    it('over 12° is a scheme, not a ban', () => {
        show(r({ nitrogenSlope: { applies: 'yes', rule: 'specialist-scheme' } }));
        expect(screen.getByText(COPY.nSpecialist)).toBeTruthy();
    });

    it('unknown slope: the strip and ДЗЕС 5 wait on it, never "does not apply"', () => {
        show(r({
            waterStrip: { applies: 'unknown', metres: null, areaHa: null, noSprayMetres: null, assumedInZone: false, pending: ['slope'], lowConfidenceSlope: false, liquidFraction: null },
            slopeTillage: { applies: 'unknown', lowConfidenceSlope: false },
            inputs: { slope: { status: 'unknown', unknownReason: 'no-elevation', medianDeg: null, medianPct: null, lowConfidence: false } },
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
        show(r({ waterStrip: { applies: 'no', metres: null, areaHa: null, noSprayMetres: null, assumedInZone: false, pending: [], lowConfidenceSlope: false, liquidFraction: null } }));
        expect(screen.getByText(COPY.stripNo)).toBeTruthy();
    });

    it('over 10%: ДЗЕС 5 tillage', () => {
        show(r({ slopeTillage: { applies: 'yes', lowConfidenceSlope: false } }));
        expect(screen.getByText(COPY.tillageYes)).toBeTruthy();
    });

    it('flat ground: the liquid-manure width, as a condition', () => {
        show(r({ waterStrip: { ...r().waterStrip, metres: 5, areaHa: 0.04, noSprayMetres: 5, liquidFraction: { metres: 10, areaHa: 0.16 } } }));
        expect(screen.getByText('No-fertiliser strip along the water: 5 m (0.04 ha of the parcel).')).toBeTruthy();
        expect(screen.getByText('If you fertilise with the liquid fraction of manure: 10 m (0.16 ha), with no plant protection products in it either.')).toBeTruthy();
    });

    it('no liquid-manure line where the strip is already as wide', () => {
        show(r());
        expect(screen.queryByText(/liquid fraction/)).toBeNull();
    });

    it("the winter ban: the half's dates and the three exceptions", () => {
        show(r());
        expect(screen.getByText('No nitrogen fertilisers from 1 November to 20 February (Southern Bulgaria).')).toBeTruthy();
        expect(screen.getByText('Autumn-sown annual crops: from 1 November to 5 February.')).toBeTruthy();
        expect(screen.getByText('Bare land being prepared for sowing: from 1 November to 25 February.')).toBeTruthy();
        expect(screen.getByText('Planting a new orchard: from 15 November to 25 February.')).toBeTruthy();
    });

    it('an unknown half gives both dates rather than picking one', () => {
        show(r({ nitrogenWinterBan: { ...r().nitrogenWinterBan, half: null } }));
        expect(screen.getByText('No nitrogen fertilisers from 1 November to 20 February in Southern Bulgaria, to 25 February in Northern.')).toBeTruthy();
    });

    it('outside a zone there is no winter ban line', () => {
        show(r({ inZone: 'no', nitrogenWinterBan: { ...r().nitrogenWinterBan, applies: 'no', half: null } }));
        expect(screen.queryByText(/No nitrogen fertilisers/)).toBeNull();
    });

    it('an elevation tile still loading says the slope is coming', () => {
        show(r({
            slopeTillage: { applies: 'unknown', lowConfidenceSlope: false },
            inputs: { slope: { status: 'unknown', unknownReason: 'elevation-pending', medianDeg: null, medianPct: null, lowConfidence: false } },
        }));
        expect(screen.getByText(COPY.tillagePending)).toBeTruthy();
        expect(screen.queryByText(COPY.tillageUnknown)).toBeNull();
    });

    it('a failed read says so', () => {
        show(undefined, new Error('boom'));
        expect(screen.getByText(COPY.loadFailed)).toBeTruthy();
    });
});
