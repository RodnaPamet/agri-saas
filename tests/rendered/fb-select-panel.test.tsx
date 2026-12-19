/** @jest-environment jsdom */
/**
 * The web ФБ select panel (#3630): a ФБ number search adds a block, a parcel
 * search adds the ФБ under it, and «Изтегли за СЕУ» previews, then downloads
 * the zip with the selection in the body.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { FbSelectPanel } from '@/components/agro/FbSelectPanel';

const en = readCatalogue('en');
const square = (x: number, y: number, d: number) => ({ type: 'Polygon' as const, coordinates: [[[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]] });
const fb = (id: string, x = 24.4) => ({ type: 'Feature', properties: { id }, geometry: square(x, 43.2, 0.01) });

let calls: Array<{ url: string; init?: RequestInit }> = [];
beforeEach(() => {
    calls = [];
    // Plain answers: jsdom has no `Response`.
    const answer = (body: unknown, headers: Record<string, string> = {}) => ({
        ok: true,
        status: 200,
        json: async () => body,
        blob: async () => body,
        headers: { get: (k: string) => headers[k] ?? null },
    });
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url.includes('/ortho/blocks/search')) return answer({ type: 'FeatureCollection', features: [fb('56722-1346')] });
        if (url.includes('/ortho/blocks?bbox')) return answer({ type: 'FeatureCollection', features: [fb('56722-9', 24.4)] });
        if (url.endsWith('/agro/exports/seu/blocks/preview')) return answer({ parcels: 1, records: 1, rejected: [] });
        if (url.endsWith('/agro/exports/seu/blocks')) {
            return answer('PK', { 'Content-Disposition': 'attachment; filename="agrent-seu-fb-20261219.zip"' });
        }
        return { ...answer({}), ok: false, status: 404 };
    }) as unknown as typeof fetch;
    URL.createObjectURL = jest.fn(() => 'blob:x');
    URL.revokeObjectURL = jest.fn();
});

function show(selection: Array<{ id: string; geometry: ReturnType<typeof square> }>, onAdd = jest.fn()) {
    render(
        <NextIntlClientProvider locale="en" messages={en}>
            <FbSelectPanel
                selection={selection}
                parcels={[{ id: 'p1', name: '56722.10.5', nickname: 'Долната нива', geometry: square(24.402, 43.202, 0.002) }]}
                buildUrl={(p) => `/api/t/acme${p}`}
                onAdd={onAdd}
                onClear={jest.fn()}
                onDone={jest.fn()}
            />
        </NextIntlClientProvider>,
    );
    return onAdd;
}

describe('FbSelectPanel', () => {
    it('a ФБ number search adds the block found', async () => {
        const onAdd = show([]);
        fireEvent.change(screen.getByLabelText('Search for a block to select'), { target: { value: '56722-13' } });
        fireEvent.submit(screen.getByRole('search'));
        fireEvent.click(await screen.findByText('Add 56722-1346'));
        await waitFor(() => expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: '56722-1346' })));
    });

    it('a parcel search adds the ФБ under its middle', async () => {
        const onAdd = show([]);
        fireEvent.change(screen.getByLabelText('Search for a block to select'), { target: { value: 'долната' } });
        fireEvent.submit(screen.getByRole('search'));
        fireEvent.click(await screen.findByText('Add Долната нива (56722.10.5)'));
        await waitFor(() => expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: '56722-9' })));
        expect(calls.some((c) => c.url.includes('/ortho/blocks?bbox='))).toBe(true);
    });

    it('previews, then downloads with the selection in the body', async () => {
        show([{ id: '56722-1346', geometry: square(24.4, 43.2, 0.01) }]);
        expect(screen.getByText('1 ФБ selected')).toBeTruthy();
        fireEvent.click(screen.getByText('Download for СЕУ'));
        expect(await screen.findByText('1 of 1 blocks go into the СЕУ file.')).toBeTruthy();
        fireEvent.click(screen.getByText('Download the file'));
        await waitFor(() => expect(calls.some((c) => c.url.endsWith('/agro/exports/seu/blocks'))).toBe(true));
        const sent = calls.find((c) => c.url.endsWith('/agro/exports/seu/blocks'))!;
        expect(sent.init?.method).toBe('POST');
        expect(JSON.parse(String(sent.init?.body)).blocks[0].id).toBe('56722-1346');
    });
});
