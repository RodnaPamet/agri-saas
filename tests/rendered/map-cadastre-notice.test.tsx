/**
 * Rendered test — the cadastre overlay NOTICE (#3325).
 *
 * The sibling suite (`map-cadastre-parcels`) mocks `<Map>` without a ref, so
 * `mapRef.current?.getMap()` is undefined and the viewport fetch never runs:
 * it asserts that the source and layer MOUNT, and is blind to everything the
 * fetch does. That is the shape this repo keeps finding — a green suite about
 * a branch it never executed — and here it matters, because the deliverable of
 * #3325 is what the operator is TOLD when there is nothing to draw.
 *
 * So this suite gives the mocked map a ref with a real `getZoom`/`getBounds`,
 * which makes the effect fetch for an extent and render the notice. What it
 * asserts is the sentence a farmer sees, per state, plus the single retry a
 * `pending` answer schedules.
 *
 * Why it matters: the АГКК upstream answered 403 Forbidden to every query from
 * production and the route reported an empty FeatureCollection, so the overlay
 * silently drew nothing for an unknown period. A test asserting features alone
 * would have stayed green throughout.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import * as React from 'react';

jest.mock('next-intl', () => ({
    useLocale: () => 'en',
    // The key itself, so an assertion names the catalogue entry rather than
    // prose that a copy edit would break.
    useTranslations: () => (key: string) => key,
}));

jest.mock('@/components/ui/hooks', () => ({
    useReducedMotion: () => false,
}));

/** A map whose ref answers, so the viewport effect actually runs. */
const mapStub = {
    getZoom: () => 16,
    getBounds: () => ({
        getWest: () => 25.5,
        getSouth: () => 42.7,
        getEast: () => 25.51,
        getNorth: () => 42.71,
    }),
};

jest.mock('react-map-gl/maplibre', () => {
    const React = require('react');
    const Map = React.forwardRef(
        ({ children }: { children?: React.ReactNode }, ref: React.Ref<unknown>) => {
            React.useImperativeHandle(ref, () => ({ getMap: () => mapStub }));
            return React.createElement('div', { 'data-testid': 'map' }, children);
        },
    );
    // `react/display-name` wants one on a forwardRef component, and a mock is
    // not exempt: the name is what a failing render shows in the tree.
    Map.displayName = 'MockMap';
    return {
        __esModule: true,
        default: Map,
        Map,
        Source: ({ id, children }: { id: string; children?: React.ReactNode }) =>
            React.createElement('div', { 'data-source-id': id }, children),
        Layer: ({ id }: { id: string }) => React.createElement('div', { 'data-layer-id': id }),
        Marker: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
    };
});

import { MapCanvas } from '@/components/ui/map/MapCanvas';
import { mobileOnly, restoreViewport } from './viewport';
import type { CadastreOverlayStatus } from '@/lib/dto/cadastre-overlay.dto';

const PARCELS_URL = '/api/t/acme/cadastre/parcels';

const FEATURE = {
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [[[25.5, 42.7], [25.51, 42.7], [25.51, 42.71], [25.5, 42.7]]] },
    properties: { upi: '12397.10.1', ekatte: '12397', nusetype: '2500' },
};

const DRAWN: CadastreOverlayStatus = {
    configured: true,
    noCoverage: false,
    pending: false,
    unavailable: false,
    capped: false,
    settlementsOmitted: 0,
    retryAfterSeconds: null,
};

function answer(cadastre: Partial<CadastreOverlayStatus>, features: unknown[] = []) {
    return {
        ok: true,
        json: async () => ({ type: 'FeatureCollection', features, cadastre: { ...DRAWN, ...cadastre } }),
    };
}

let fetchMock: jest.Mock;

beforeEach(() => {
    // Stated, not inherited: the notice is one `role="status"` line with no
    // viewport-dependent branch, and a phone is where a farmer meets it — on
    // the Map tab of a location, outdoors, deciding whether the boundaries on
    // screen are all of them.
    mobileOnly('the notice has no viewport branch, and the phone is where an operator reads it');
    fetchMock = jest.fn().mockResolvedValue(answer({}, [FEATURE]));
    global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(restoreViewport);

const notice = () => screen.queryByTestId('map-cadastre-notice');

async function mount() {
    const view = render(<MapCanvas parcels={[]} cadastreParcels={{ url: PARCELS_URL }} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    return view;
}

describe('the overlay says what an empty map means', () => {
    it('asks for the current extent as a bbox', async () => {
        await mount();
        expect(fetchMock.mock.calls[0][0]).toContain('bbox=25.5%2C42.7%2C25.51%2C42.71');
    });

    it('says NOTHING when the parcels are drawn', async () => {
        await mount();
        // A notice on a working overlay is noise on top of a map, and noise is
        // what gets ignored when it matters.
        await waitFor(() => expect(notice()).toBeNull());
    });

    it.each([
        ['unavailable', { unavailable: true }, 'cadastreUnavailable'],
        ['still indexing', { pending: true, retryAfterSeconds: 5 }, 'cadastreIndexing'],
        ['no coverage here', { noCoverage: true }, 'cadastreNoCoverage'],
        ['capped', { capped: true }, 'cadastreCapped'],
    ])('explains %s', async (_label, cadastre, key) => {
        fetchMock.mockResolvedValue(answer(cadastre));
        await mount();
        // A POSITIVE assertion on the key: a suite of "is not null" checks
        // passes while every state shows the same sentence.
        await waitFor(() => expect(notice()).toHaveTextContent(key));
    });

    it('prefers the incomplete-boundaries sentence when a viewport is both pending and unavailable', async () => {
        // Two settlements, one indexing and one refused. `unavailable` is the
        // one that means the boundaries will NOT fill in by waiting.
        fetchMock.mockResolvedValue(answer({ pending: true, unavailable: true, retryAfterSeconds: 5 }));
        await mount();
        await waitFor(() => expect(notice()).toHaveTextContent('cadastreUnavailable'));
    });

    it('says nothing — and hides nothing — when the deployment has no cadastre source', async () => {
        fetchMock.mockResolvedValue(answer({ configured: false }));
        await mount();
        await waitFor(() => expect(notice()).toBeNull());
    });

    it('retries ONCE after the server’s own retryAfterSeconds, then stops', async () => {
        jest.useFakeTimers();
        try {
            fetchMock.mockResolvedValue(answer({ pending: true, retryAfterSeconds: 5 }));
            render(<MapCanvas parcels={[]} cadastreParcels={{ url: PARCELS_URL }} />);
            await act(async () => {});
            expect(fetchMock).toHaveBeenCalledTimes(1);

            // Nothing before the server said to ask again.
            await act(async () => {
                await jest.advanceTimersByTimeAsync(4_000);
            });
            expect(fetchMock).toHaveBeenCalledTimes(1);

            fetchMock.mockResolvedValue(answer({}, [FEATURE]));
            await act(async () => {
                await jest.advanceTimersByTimeAsync(2_000);
            });
            expect(fetchMock).toHaveBeenCalledTimes(2);

            // The second answer is settled, so no third request: a loop would
            // keep asking about an extent nobody is looking at any more.
            await act(async () => {
                await jest.advanceTimersByTimeAsync(60_000);
            });
            expect(fetchMock).toHaveBeenCalledTimes(2);
        } finally {
            jest.useRealTimers();
        }
    });
});
