/**
 * The parcel's rules, split into the sections they belong to (owner,
 * 2026-12-19: «break it down and keep only what's important as part of other
 * sections»): the strip under «Водни обекти», the ceiling and the winter ban
 * under the zone, ДЗЕС 5 and the zone's slope rule in the slope's details —
 * and what does not bind is not said.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

const mockSWR = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (...args: unknown[]) => mockSWR(...args),
}));

import { RuleLines, useLandRuleLines, type ParcelLandRules } from '@/components/agro/land-rule-lines';

const en = readCatalogue('en');
const COPY = en.ag.parcelHistory.landRules;

function r(over: Partial<ParcelLandRules> = {}): ParcelLandRules {
    return {
        inZone: 'yes',
        zoneBasis: 'map',
        waterStrip: { applies: 'yes', metres: 50, areaHa: 1.04, noSprayMetres: 50, grassedMetres: 5, assumedInZone: false, pending: [], lowConfidenceSlope: false, liquidFraction: null },
        slopeTillage: { applies: 'yes', lowConfidenceSlope: false },
        nitrogenSlope: { applies: 'yes', rule: 'anti-erosion-subsurface' },
        nitrogenCeiling: { applies: 'yes', kgPerDecare: 17 },
        nitrogenSplit: { applies: 'yes', maxKgPerDecare: 8, preSowingShare: 1 / 3 },
        nitrogenWinterBan: {
            applies: 'yes',
            half: 'north',
            south: { from: '11-01', to: '02-20' },
            north: { from: '11-01', to: '02-25' },
            exceptions: [
                { id: 'autumn-crops', from: '11-01', to: '02-05' },
                { id: 'bare-for-sowing', from: '11-01', to: '02-25' },
                { id: 'new-orchards', from: '11-15', to: '02-25' },
            ],
        },
        rulesAsOf: '2026-05-26',
        inputs: { slope: { status: 'measured', unknownReason: null, medianDeg: 7, medianPct: 12, lowConfidence: false } },
        attribution: { osm: false, copernicus: '© DLR … COPERNICUS …' },
        ...over,
    };
}

function Parts() {
    const p = useLandRuleLines('p1');
    if (!p) return <p>none</p>;
    return (
        <>
            <section aria-label="water"><RuleLines lines={p.water} /></section>
            <section aria-label="slope"><RuleLines lines={[p.tillage, p.nitrateSlope].filter((x) => x !== null)} /></section>
            <section aria-label="zone"><RuleLines lines={p.nitrate} footnote={p.asOf} /></section>
        </>
    );
}

function show(data: ParcelLandRules | undefined) {
    mockSWR.mockReturnValue({ data });
    return render(
        <NextIntlClientProvider locale="en" messages={en}>
            <Parts />
        </NextIntlClientProvider>,
    );
}

beforeEach(() => mockSWR.mockReset());

describe('the parcel rules, in their sections', () => {
    it('reads them from the parcel route', () => {
        show(r());
        expect(mockSWR).toHaveBeenCalledWith('/agro/parcels/p1/land-rules');
    });

    it('puts each rule in its section', () => {
        show(r());
        const water = screen.getByRole('region', { name: 'water' });
        expect(water.textContent).toContain('No-fertiliser strip along the water: 50 m (1.04 ha of the parcel).');
        // РД 09-792/2025: of the 50 m, only the first 5 are grass.
        expect(water.textContent).toContain('Only the first 5 m must be grass; the other 45 m may be ploughed and sown');
        const slope = screen.getByRole('region', { name: 'slope' });
        expect(slope.textContent).toContain(COPY.tillageYes);
        expect(slope.textContent).toContain(COPY.nSubsurface);
        const zone = screen.getByRole('region', { name: 'zone' });
        expect(zone.textContent).toContain('At most 17 kg of nitrogen per decare a year.');
        // ЗИУ 2.12: over 10%, mineral nitrogen in two parts.
        expect(zone.textContent).toContain('more than 8 kg of nitrogen per decare from mineral fertiliser goes on in two parts');
        expect(zone.textContent).toMatch(/1 November.*25 February/);
    });

    it('drops an exception with the ban’s own dates, keeps the others', () => {
        show(r());
        const zone = screen.getByRole('region', { name: 'zone' }).textContent ?? '';
        // The bare-land exception, by its own words — «sowing» alone is in the split-nitrogen line too.
        expect(zone).not.toContain(COPY.winterBareForSowing.split(':')[0]);
        expect(zone).toMatch(/autumn/i);
        expect(zone).toMatch(/orchard/i);
    });

    it('says nothing that does not bind', () => {
        show(r({
            inZone: 'no',
            waterStrip: { applies: 'no', metres: null, areaHa: null, noSprayMetres: null, assumedInZone: false, pending: [], lowConfidenceSlope: false, liquidFraction: null },
            slopeTillage: { applies: 'no', lowConfidenceSlope: false },
            nitrogenSlope: { applies: 'no', rule: null },
        }));
        expect(screen.queryByTestId('rule-lines')).toBeNull();
    });
});
