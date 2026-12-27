/**
 * «Файл за СЕУ» (#3540): the preview says how many parcels go into the file,
 * names those ДФЗ would refuse, and offers the download only when something
 * would be in it.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

jest.mock('@/lib/tenant-context-provider', () => ({ useTenantApiUrl: () => (p: string) => `/api/t/acme${p}` }));
// The real Modal needs the app router; the dialog's own content is what's under test.
jest.mock('@/components/ui/modal', () => {
    function Modal({ showModal, children }: { showModal: boolean; children: React.ReactNode }) {
        return showModal ? <div data-testid="modal">{children}</div> : null;
    }
    Modal.Header = function Header({ title }: { title: string }) {
        return <h2>{title}</h2>;
    };
    Modal.Body = function Body({ children }: { children: React.ReactNode }) {
        return <div>{children}</div>;
    };
    return { Modal };
});
const mockSWR = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({ useTenantSWR: (...a: unknown[]) => mockSWR(...a) }));

import { SeuExportDialog, type SeuPreview } from '@/components/agro/SeuExportDialog';
import { mobileOnly } from './viewport';

const en = readCatalogue('en');
const COPY = en.ag.seuExport;

function show(data: SeuPreview | undefined, error?: Error, locationId: string | null = 'loc 1') {
    mockSWR.mockReturnValue({ data, error });
    return render(
        <NextIntlClientProvider locale="en" messages={en}>
            <SeuExportDialog open setOpen={jest.fn()} locationId={locationId} />
        </NextIntlClientProvider>,
    );
}

beforeEach(() => {
    // The Modal is mocked away, so no viewport branch is reached: what is
    // under test is the dialog's own text, the same on every device.
    mobileOnly('the Modal is mocked, so the dialog content has no viewport branch');
    mockSWR.mockReset();
});

describe('SeuExportDialog', () => {
    it('reads the block\'s preview and links the zip', () => {
        show({ parcels: 4, records: 3, rejected: [] });
        expect(mockSWR).toHaveBeenCalledWith('/agro/exports/seu/preview?locationId=loc%201');
        expect(screen.getByText('4 of 4 parcels go into the file.')).toBeTruthy();
        const link = screen.getByRole('link', { name: COPY.download });
        expect(link.getAttribute('href')).toBe('/api/t/acme/agro/exports/seu?locationId=loc%201');
        expect(screen.getByText(COPY.projection)).toBeTruthy();
        // The GPS pack (#3540, target 2) beside it, for the same block.
        expect(screen.getByRole('link', { name: COPY.gpsDownload }).getAttribute('href')).toBe('/api/t/acme/agro/exports/terminal?locationId=loc%201');
        // In sight beside the download: the file does not stop the machine (#4021).
        expect(screen.getByText(COPY.gpsNotAutomatic)).toBeTruthy();
    });

    it('says why there is no GPS file for more parcels than it holds', () => {
        show({ parcels: 1001, records: 1001, rejected: [] });
        expect(screen.getByText(/holds up to 1000 parcels and there are 1001 here/)).toBeTruthy();
        expect(screen.queryByRole('link', { name: COPY.gpsDownload })).toBeNull();
        // The СЕУ file has no such limit.
        expect(screen.getByRole('link', { name: COPY.download })).toBeTruthy();
    });

    it('names the parcels SEU would refuse, with the reason', () => {
        show({ parcels: 4, records: 3, rejected: [
            { parcelId: 'a', name: '15655-19', reason: 'invalid-geometry', detail: 'Self-intersection' },
            { parcelId: 'b', name: 'Кръг', reason: 'too-many-points', detail: '5201' },
        ] });
        expect(screen.getByText('2 of 4 parcels go into the file.')).toBeTruthy();
        expect(screen.getByText(COPY.rejectedTitle)).toBeTruthy();
        expect(screen.getByText('15655-19: the outline is invalid (it crosses itself, for example)')).toBeTruthy();
        expect(screen.getByText('Кръг: the outline has more than 5,000 points (5201)')).toBeTruthy();
    });

    it('a parcel too large for SEU still goes into the GPS pack', () => {
        show({ parcels: 1, records: 0, rejected: [{ parcelId: 'b', name: 'Кръг', reason: 'too-many-points', detail: '5201' }] });
        expect(screen.queryByRole('link', { name: COPY.download })).toBeNull();
        expect(screen.getByRole('link', { name: COPY.gpsDownload })).toBeTruthy();
    });

    it('nothing to export: no download', () => {
        show({ parcels: 0, records: 0, rejected: [] });
        expect(screen.getByText(COPY.empty)).toBeTruthy();
        expect(screen.queryByRole('link', { name: COPY.download })).toBeNull();
        expect(screen.queryByRole('link', { name: COPY.gpsDownload })).toBeNull();
    });

    it('the whole farm: no block in either URL', () => {
        show({ parcels: 2, records: 2, rejected: [] }, undefined, null);
        expect(mockSWR).toHaveBeenCalledWith('/agro/exports/seu/preview');
        expect(screen.getByRole('link', { name: COPY.download }).getAttribute('href')).toBe('/api/t/acme/agro/exports/seu');
    });

    it('a failed preview says so', () => {
        show(undefined, new Error('x'));
        expect(screen.getByText(COPY.loadFailed)).toBeTruthy();
    });
});
