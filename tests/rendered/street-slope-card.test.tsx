/**
 * «Наклон на улица» (#3597): searches on submit (never per keystroke), lets
 * the user pick a street, shows the grade in % and degrees with the
 * surface-model caveat, and says when the search is busy or there is no
 * elevation data.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { mobileOnly } from './viewport';

// The map is maplibre; what is under test is the card around it.
jest.mock('next/dynamic', () => () => function MapStub(props: { routeOverlay?: { lines: unknown[]; highlight?: unknown[] | null } }) {
    return <div data-testid="map" data-lines={props.routeOverlay?.lines.length} data-highlight={props.routeOverlay?.highlight?.length ?? 0} />;
});
const mockSWR = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({ useTenantSWR: (key: string | null) => mockSWR(key) }));

import { StreetSlopeCard, type StreetSearchResponse, type StreetSlopeResponse } from '@/components/agro/StreetSlopeCard';

const en = readCatalogue('en');
const COPY = en.ag.streetSlope;

const SEARCH: StreetSearchResponse = {
    streets: [
        { osmId: 'W101935356', name: 'Baldwin Street', place: 'Baldwin Street, Dunedin, New Zealand', center: [170.53, -45.85] },
        { osmId: 'W2', name: 'Baldwin Street', place: 'Baldwin Street, Elsewhere', center: [0, 0] },
    ],
    attribution: '© OpenStreetMap contributors (ODbL)',
};
const SLOPE: StreetSlopeResponse = {
    osmId: 'W101935356',
    name: 'Baldwin Street',
    place: 'Baldwin Street, Dunedin, New Zealand',
    lines: [[[170.53, -45.85], [170.532, -45.849]]],
    stretchM: 100,
    available: true,
    lengthM: 189,
    startElevationM: 52,
    endElevationM: 106,
    climbM: 54,
    descentM: 0,
    overall: { percent: 28.8, degrees: 16.1, uphillFromStart: true },
    steepest: { percent: 32.8, degrees: 18.2, fromM: 80, toM: 180, line: [[170.531, -45.85], [170.532, -45.849]] },
};

function answer(map: Record<string, { data?: unknown; error?: unknown }>) {
    mockSWR.mockImplementation((key: string | null) => {
        if (!key) return { data: undefined, error: undefined, isLoading: false };
        const hit = Object.entries(map).find(([k]) => key.startsWith(k));
        return { isLoading: false, ...(hit?.[1] ?? {}) };
    });
}

function show() {
    return render(
        <NextIntlClientProvider locale="en" messages={en}>
            <StreetSlopeCard />
        </NextIntlClientProvider>,
    );
}

function search(text: string) {
    fireEvent.change(screen.getByLabelText(COPY.placeholder), { target: { value: text } });
    fireEvent.submit(screen.getByLabelText(COPY.placeholder).closest('form')!);
}

beforeEach(() => {
    mobileOnly('the card has no viewport branch; the map inside it is stubbed');
    mockSWR.mockReset();
});

describe('StreetSlopeCard', () => {
    it('does not search while typing — only on submit', () => {
        answer({});
        show();
        fireEvent.change(screen.getByLabelText(COPY.placeholder), { target: { value: 'Baldwin Street' } });
        expect(mockSWR.mock.calls.every(([k]) => k === null)).toBe(true);
        search('Baldwin Street');
        expect(mockSWR).toHaveBeenCalledWith('/terrain/streets?q=Baldwin%20Street&lang=en');
    });

    it('lists the streets, and a pick reads its slope: % and degrees, with the caveat', () => {
        answer({ '/terrain/streets?': { data: SEARCH }, '/terrain/streets/W101935356/slope': { data: SLOPE } });
        show();
        search('Baldwin Street');
        expect(screen.getByText(COPY.pick)).toBeTruthy();
        fireEvent.click(screen.getByText('Baldwin Street, Dunedin, New Zealand'));
        expect(mockSWR).toHaveBeenCalledWith('/terrain/streets/W101935356/slope?lang=en');
        expect(screen.getByText('28.8 % (16.1°)')).toBeTruthy();
        expect(screen.getByText('32.8 % (18.2°)')).toBeTruthy();
        expect(screen.getByText('Steepest 100 m (orange on the map)')).toBeTruthy();
        expect(screen.getByText('from 52 m to 106 m above sea level')).toBeTruthy();
        expect(screen.getByText(COPY.approximate)).toBeTruthy();
        const map = screen.getByTestId('map');
        expect(map.getAttribute('data-lines')).toBe('1');
        expect(map.getAttribute('data-highlight')).toBe('2');
        expect(screen.getByRole('link', { name: COPY.openOsm }).getAttribute('href')).toBe('https://www.openstreetmap.org/way/101935356');
    });

    it('says when there is no elevation data, still with the street on the map', () => {
        answer({
            '/terrain/streets?': { data: SEARCH },
            '/terrain/streets/W101935356/slope': { data: { ...SLOPE, available: false, reason: 'no-elevation' } as StreetSlopeResponse },
        });
        show();
        search('Baldwin Street');
        fireEvent.click(screen.getByText('Baldwin Street, Dunedin, New Zealand'));
        expect(screen.getByText(COPY.elevationMissing)).toBeTruthy();
        expect(screen.queryByText('28.8 % (16.1°)')).toBeNull();
        expect(screen.getByTestId('map').getAttribute('data-highlight')).toBe('0');
    });

    it('a busy search says to wait; nothing found says so', () => {
        answer({ '/terrain/streets?': { error: Object.assign(new Error('busy'), { code: 'GEOCODER_BUSY' }) } });
        const { unmount } = show();
        search('Baldwin Street');
        expect(screen.getByText(COPY.busy)).toBeTruthy();
        unmount();
        answer({ '/terrain/streets?': { data: { streets: [], attribution: '' } } });
        show();
        search('Nowhere Lane');
        expect(screen.getByText(COPY.nothingFound)).toBeTruthy();
    });
});
