/**
 * The map sheet's nitrate-zone line (#3529): the answer in the card's words,
 * and the legend only when the map draws the inside part.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { NitrateZoneSheetLine } from '@/components/agro/NitrateZoneSheetLine';
import type { NitrateZoneCoverage } from '@/components/agro/nitrate-zone';

const en = readCatalogue('en');
const COPY = en.ag.parcelHistory.nitrateZone;
const square = { type: 'Polygon' as const, coordinates: [[[25, 42], [25.001, 42], [25.001, 42.001], [25, 42]]] };

function c(over: Partial<NitrateZoneCoverage> = {}): NitrateZoneCoverage {
    return {
        status: 'partial', unknownReason: null, nearBoundary: false, outlineRepaired: false,
        insideAreaHa: 1.48, insideShare: 0.4, zoneNames: [], insideGeometry: square,
        designation: null, declaration: null, ...over,
    };
}

function show(coverage: NitrateZoneCoverage | null) {
    return render(
        <NextIntlClientProvider locale="en" messages={en}>
            <NitrateZoneSheetLine coverage={coverage} />
        </NextIntlClientProvider>,
    );
}

describe('NitrateZoneSheetLine', () => {
    it('a partial parcel: the share, and the legend for the drawn part', () => {
        show(c());
        expect(screen.getByText(/40% of this parcel/)).toBeTruthy();
        expect(screen.getByText(COPY.mapLegend)).toBeTruthy();
    });

    it('wholly inside: the answer, and no legend because nothing extra is drawn', () => {
        show(c({ status: 'inside', insideShare: 1, insideGeometry: null }));
        expect(screen.getByText(COPY.inside)).toBeTruthy();
        expect(screen.queryByText(COPY.mapLegend)).toBeNull();
    });

    it('outside is muted, never a pass', () => {
        const { container } = show(c({ status: 'outside', insideShare: 0, insideGeometry: null }));
        expect(screen.getByText(COPY.outside)).toBeTruthy();
        expect(container.innerHTML).not.toMatch(/success/);
    });

    it('no answer yet: nothing at all', () => {
        const { container } = show(null);
        expect(container.innerHTML).toBe('');
    });
});
