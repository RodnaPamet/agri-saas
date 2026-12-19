/**
 * The map sheet's ДЗЕС 8 landscape features (#3576): suggestions are said to
 * be suggestions with their imagery year, confirm writes CONFIRMED, delete
 * hides at once and commits through the undo toast, a multi-part feature
 * cannot be redrawn, and the ДЗЕС 8 rules ride along.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

const mockPatch = jest.fn();
jest.mock('@/lib/api-client', () => ({ apiPatch: (...a: unknown[]) => mockPatch(...a) }));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
}));
const mockUndo = jest.fn();
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => mockUndo,
}));

import { mobileOnly } from './viewport';
import { LandscapeFeaturesSection } from '@/components/agro/LandscapeFeaturesSection';
import type { LandscapeFeatureView, ParcelLandscapeFeatures } from '@/components/agro/landscape-features';

const en = readCatalogue('en');
const COPY = en.ag.landscape;
const ring = [[24.6, 43.4], [24.601, 43.4], [24.601, 43.401], [24.6, 43.4]];

function feat(over: Partial<LandscapeFeatureView> = {}): LandscapeFeatureView {
    return {
        id: 'f1', kind: 'SINGLE_TREE', status: 'SUGGESTED', geometry: { type: 'MultiPolygon', coordinates: [[ring]] },
        areaM2: 80, lengthM: 10, widthM: 9, maxHeightM: 12, imageryDate: '2020-02-18', source: 'meta-chm-v1', ...over,
    };
}
function data(over: Partial<ParcelLandscapeFeatures> = {}): ParcelLandscapeFeatures {
    return {
        parcelId: 'p1', scannedAt: '2026-12-18T04:20:00Z', scanPending: false, features: [feat()],
        woodlandM2: 51_440, noCutting: { from: '03-01', to: '07-31' }, attribution: 'x', ...over,
    };
}

function Harness(props: {
    d: ParcelLandscapeFeatures;
    onRedraw?: (id: string) => void;
    redrawingId?: string | null;
    adding?: React.ComponentProps<typeof LandscapeFeaturesSection>['adding'];
    onAddStart?: () => void;
}) {
    const [hidden, setHidden] = React.useState<Set<string>>(new Set());
    return (
        <NextIntlClientProvider locale="en" messages={en}>
            <LandscapeFeaturesSection
                data={props.d}
                hidden={hidden}
                onHide={(id, hide) => setHidden((s) => { const n = new Set(s); if (hide) n.add(id); else n.delete(id); return n; })}
                onChanged={jest.fn()}
                redrawingId={props.redrawingId ?? null}
                onRedraw={props.onRedraw ?? jest.fn()}
                onRedrawSave={jest.fn()}
                onRedrawCancel={jest.fn()}
                redrawSaving={false}
                redrawFailed={false}
                adding={props.adding ?? null}
                onAddStart={props.onAddStart}
                onAddKind={jest.fn()}
                onAddSave={jest.fn()}
                onAddCancel={jest.fn()}
            />
        </NextIntlClientProvider>
    );
}

beforeEach(() => {
    // The «Вид» picker (#3619) is a popover; the section's own controls and
    // words are the same on every device, which is what is under test.
    mobileOnly('the section is the same on every device; the picker popover is not under test');
    mockPatch.mockReset().mockResolvedValue({});
    mockUndo.mockReset();
});

describe('LandscapeFeaturesSection', () => {
    it('a suggestion says so, with its size, height and imagery year, and the ДЗЕС 8 rules', () => {
        render(<Harness d={data()} />);
        // The row's title, and the kind picker beside it (#3619), both say it.
        expect(screen.getAllByText(COPY.kindSingleTree).length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText(COPY.suggested)).toBeTruthy();
        expect(screen.getByText(/10 × 9 m, up to 12 m tall · imagery from 2020/)).toBeTruthy();
        expect(screen.getByText(COPY.checkOnSite)).toBeTruthy();
        expect(screen.getByText(COPY.keep)).toBeTruthy();
        expect(screen.getByText('No cutting hedges or trees from 1 March to 31 July (GAEC 8c).')).toBeTruthy();
        expect(screen.getByText(/Woodland over 0\.3 ha nearby: 5/)).toBeTruthy();
        expect(screen.getByText(COPY.credit)).toBeTruthy();
    });

    it('low scrub (#3584) reads as an area to check: no height, no imagery year, not a feature to keep', () => {
        render(<Harness d={data({ features: [feat({ kind: 'LOW_SCRUB', lengthM: 42, widthM: 38, maxHeightM: 0, imageryDate: null, source: 'sentinel2-ndvi-v1' })] })} />);
        expect(screen.getByText(COPY.kindLowScrub)).toBeTruthy();
        expect(screen.getByText('42 × 38 m, green while the field is bare')).toBeTruthy();
        expect(screen.getByText(COPY.scrubNote)).toBeTruthy();
        expect(screen.queryByText(/tall/)).toBeNull();
        // Confirmed or deleted like any suggestion.
        expect(screen.getByRole('button', { name: COPY.confirm })).toBeTruthy();
    });

    it('a green part of the field (over 1 ha) is said by its area, as what it may be', () => {
        render(<Harness d={data({ features: [feat({ kind: 'GREEN_PART', areaM2: 64_538, lengthM: 1064, widthM: 263, maxHeightM: 0, imageryDate: null, source: 'sentinel2-ndvi-v1' })] })} />);
        expect(screen.getByText(COPY.kindGreenPart)).toBeTruthy();
        expect(screen.getByText('6.5 ha, green while the rest of the field is bare')).toBeTruthy();
        expect(screen.getByText(COPY.greenPartNote)).toBeTruthy();
    });

    it('marking a feature (#3619): «Add» starts it; while drawing, Save waits for a shape', () => {
        const start = jest.fn();
        const { rerender } = render(<Harness d={data()} onAddStart={start} />);
        fireEvent.click(screen.getByRole('button', { name: COPY.add }));
        expect(start).toHaveBeenCalled();
        rerender(<Harness d={data()} onAddStart={start} adding={{ kind: 'TREE_GROUP', hasShape: false, saving: false, failed: null }} />);
        expect(screen.getByText(COPY.addHint)).toBeTruthy();
        expect(screen.getByRole('button', { name: COPY.save })).toHaveProperty('disabled', true);
        rerender(<Harness d={data()} onAddStart={start} adding={{ kind: 'TREE_GROUP', hasShape: true, saving: false, failed: 'off-parcel' }} />);
        expect(screen.getByRole('button', { name: COPY.save })).toHaveProperty('disabled', false);
        expect(screen.getByText(COPY.addOffParcel)).toBeTruthy();
    });

    it('a drawn feature says its size only, never «up to 0 m tall»', () => {
        render(<Harness d={data({ features: [feat({ source: 'farmer', maxHeightM: 0, imageryDate: null, status: 'CONFIRMED' })] })} />);
        expect(screen.getByText('10 × 9 m')).toBeTruthy();
        expect(screen.queryByText(/tall/)).toBeNull();
    });

    it('confirm writes CONFIRMED', async () => {
        render(<Harness d={data()} />);
        fireEvent.click(screen.getByRole('button', { name: COPY.confirm }));
        await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/t/acme/agro/landscape-features/f1', { status: 'CONFIRMED' }));
    });

    it('delete hides the feature at once and commits through the undo toast', async () => {
        render(<Harness d={data()} />);
        fireEvent.click(screen.getByRole('button', { name: COPY.delete }));
        expect(screen.queryByText(COPY.kindSingleTree)).toBeNull();
        expect(mockUndo).toHaveBeenCalledWith(expect.objectContaining({ message: COPY.deleted }));
        // Not written until the undo window passes.
        expect(mockPatch).not.toHaveBeenCalled();
        await mockUndo.mock.calls[0]![0].action();
        expect(mockPatch).toHaveBeenCalledWith('/api/t/acme/agro/landscape-features/f1', { status: 'DELETED' });
    });

    it('a confirmed feature offers no confirm; a multi-part one cannot be redrawn', () => {
        render(<Harness d={data({ features: [
            feat({ id: 'a', status: 'CONFIRMED' }),
            feat({ id: 'b', kind: 'TREE_ROW', geometry: { type: 'MultiPolygon', coordinates: [[ring], [ring]] } }),
        ] })} />);
        expect(screen.getAllByRole('button', { name: COPY.confirm })).toHaveLength(1);
        expect(screen.getAllByRole('button', { name: COPY.redraw })).toHaveLength(1);
    });

    it('redraw asks the page for the feature; while on, save and cancel replace the actions', () => {
        const onRedraw = jest.fn();
        const { rerender } = render(<Harness d={data()} onRedraw={onRedraw} />);
        fireEvent.click(screen.getByRole('button', { name: COPY.redraw }));
        expect(onRedraw).toHaveBeenCalledWith('f1');
        rerender(<Harness d={data()} onRedraw={onRedraw} redrawingId="f1" />);
        expect(screen.getByText(COPY.redrawHint)).toBeTruthy();
        expect(screen.getByRole('button', { name: COPY.save })).toBeTruthy();
        expect(screen.queryByRole('button', { name: COPY.delete })).toBeNull();
    });

    it('the satellite check: cleared is a prompt to look; too small and present are said quietly', () => {
        render(<Harness d={data({ features: [
            feat({ id: 'a', satelliteCheck: 'CLEARED_SUSPECT' }),
            feat({ id: 'b', satelliteCheck: 'TOO_SMALL' }),
            feat({ id: 'c', satelliteCheck: 'PRESENT' }),
            feat({ id: 'd', satelliteCheck: null }),
        ] })} />);
        expect(screen.getByText(COPY.clearedSuspect)).toBeTruthy();
        expect(screen.getByText(COPY.satelliteTooSmall)).toBeTruthy();
        expect(screen.getByText(COPY.satellitePresent)).toBeTruthy();
    });

    it('a parcel being scanned says so; one scanned with nothing found says that', () => {
        const { rerender } = render(<Harness d={data({ scannedAt: null, scanPending: true, features: [] })} />);
        expect(screen.getByText(COPY.scanning)).toBeTruthy();
        rerender(<Harness d={data({ features: [] })} />);
        expect(screen.getByText(COPY.none)).toBeTruthy();
    });
});
