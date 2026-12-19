/**
 * The map sheet's slope line (owner, 2026-12-18): the number the map shows
 * inside the field, and behind its «i» the rest of the measurement. Unknown
 * says which unknown; no outline says nothing.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { TooltipProvider } from '@/components/ui/tooltip';
// The rules the slope sets come from their own route (#3521, 2026-12-19).
let mockRules: unknown = undefined;
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (path: string | null) => ({ data: path?.endsWith('/land-rules') ? mockRules : undefined }),
}));
import { SlopeSheetLine } from '@/components/agro/SlopeSheetLine';
import { slopeMapLabel, type ParcelSlopeView } from '@/components/agro/parcel-slope';

const en = readCatalogue('en');
const COPY = en.ag.parcelSlope;

function s(over: Partial<ParcelSlopeView> = {}): ParcelSlopeView {
    return {
        parcelId: 'p1', status: 'measured', unknownReason: null,
        meanDeg: 7.9, medianDeg: 7.5, p90Deg: 11.2, meanPct: 13.9, medianPct: 13.2,
        bands: {
            degrees: { under3: 0.05, from3to6: 0.2, from6to12: 0.7, over12: 0.05 },
            percent: { upTo5: 0.05, from5to10: 0.15, over10: 0.8 },
        },
        pixels: 412, pixelM: 25.7, lowConfidence: false, attribution: '© DLR … COPERNICUS …',
        labelPoint: { lon: 24.6, lat: 43.4 },
        ...over,
    };
}

function Harness({ slope }: { slope: ParcelSlopeView | null }) {
    const [open, setOpen] = React.useState(false);
    return (
        <NextIntlClientProvider locale="en" messages={en}>
            <TooltipProvider>
                <SlopeSheetLine slope={slope} open={open} onOpenChange={setOpen} />
            </TooltipProvider>
        </NextIntlClientProvider>
    );
}

describe('SlopeSheetLine', () => {
    it('the median, and the details only behind «i»', () => {
        render(<Harness slope={s()} />);
        expect(screen.getByText('Slope: 13.2% (7.5°)')).toBeTruthy();
        expect(screen.queryByText(/A tenth of the parcel/)).toBeNull();

        const info = screen.getByRole('button', { name: COPY.info });
        expect(info.getAttribute('aria-expanded')).toBe('false');
        fireEvent.click(info);
        expect(info.getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByText('A tenth of the parcel is steeper than 11.2°.')).toBeTruthy();
        expect(screen.getByText('over 10%: 80%')).toBeTruthy();
        expect(screen.getByText('6–12°: 70%')).toBeTruthy();
        expect(screen.getByText('Worked out from 412 points about 26 m apart.')).toBeTruthy();
        expect(screen.getByText(/Slope from Copernicus GLO-30/)).toBeTruthy();

        fireEvent.click(info);
        expect(screen.queryByText(/A tenth of the parcel/)).toBeNull();
    });

    it('few points say so in the details', () => {
        render(<Harness slope={s({ lowConfidence: true })} />);
        fireEvent.click(screen.getByRole('button', { name: COPY.info }));
        expect(screen.getByText(COPY.lowConfidence)).toBeTruthy();
    });

    it('a tile still loading says the slope is coming, with no «i»', () => {
        render(<Harness slope={s({ status: 'unknown', unknownReason: 'elevation-pending', medianDeg: null, medianPct: null, bands: null })} />);
        expect(screen.getByText(COPY.pending)).toBeTruthy();
        expect(screen.queryByRole('button', { name: COPY.info })).toBeNull();
    });

    it('no elevation is unknown — never flat', () => {
        render(<Harness slope={s({ status: 'unknown', unknownReason: 'no-elevation', medianDeg: null, medianPct: null, bands: null })} />);
        expect(screen.getByText(COPY.unknown)).toBeTruthy();
    });

    it('no outline says nothing', () => {
        const { container } = render(<Harness slope={s({ status: 'unknown', unknownReason: 'no-outline', labelPoint: null })} />);
        expect(container.textContent).toBe('');
    });
});

describe('slopeMapLabel — what the map draws inside the field', () => {
    it('a measured slope at the label point', () => {
        expect(slopeMapLabel(s())).toEqual({ lon: 24.6, lat: 43.4, pct: 13.2 });
    });

    it('nothing for an unknown slope or a missing point — no guessed label', () => {
        expect(slopeMapLabel(s({ status: 'unknown', medianPct: null }))).toBeNull();
        expect(slopeMapLabel(s({ labelPoint: null }))).toBeNull();
        expect(slopeMapLabel(null)).toBeNull();
    });
});
