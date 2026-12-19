/**
 * The per-block export routes (agrent-ios #782): the block comes from the
 * PATH and reaches the same pack builders as the farm-wide routes' query.
 */
const getTenantCtxMock = jest.fn();
jest.mock('@/app-layer/context', () => ({ getTenantCtx: (...a: unknown[]) => getTenantCtxMock(...a) }));
const preview = jest.fn();
const seu = jest.fn();
jest.mock('@/app-layer/usecases/seu-export', () => ({
    previewSeuExport: (...a: unknown[]) => preview(...a),
    buildSeuExport: (...a: unknown[]) => seu(...a),
}));
const terminal = jest.fn();
jest.mock('@/app-layer/usecases/terminal-export', () => ({ buildTerminalExport: (...a: unknown[]) => terminal(...a) }));

import { NextRequest } from 'next/server';
import { GET as previewGet } from '@/app/api/t/[tenantSlug]/agro/locations/[locationId]/exports/seu/preview/route';
import { GET as seuGet } from '@/app/api/t/[tenantSlug]/agro/locations/[locationId]/exports/seu/route';
import { GET as terminalGet } from '@/app/api/t/[tenantSlug]/agro/locations/[locationId]/exports/terminal/route';

const CTX = { tenantId: 't-1' };
const params = Promise.resolve({ tenantSlug: 'acme', locationId: 'loc-1' });
const req = (path: string) => new NextRequest(`http://localhost/api/t/acme/agro/locations/loc-1/exports/${path}`);

beforeEach(() => {
    jest.clearAllMocks();
    getTenantCtxMock.mockResolvedValue(CTX);
});

it('the preview reads the block from the path', async () => {
    preview.mockResolvedValue({ parcels: 2, records: 2, rejected: [] });
    const res = await previewGet(req('seu/preview'), { params });
    expect(await res.json()).toEqual({ parcels: 2, records: 2, rejected: [] });
    expect(preview).toHaveBeenCalledWith(CTX, 'loc-1');
});

it('the СЕУ zip and the GPS zip are the block one', async () => {
    seu.mockResolvedValue({ zip: Buffer.from('PK'), preview: { rejected: [] } });
    terminal.mockResolvedValue({ zip: Buffer.from('PK') });
    const a = await seuGet(req('seu'), { params });
    const b = await terminalGet(req('terminal'), { params });
    expect(a.headers.get('content-type')).toBe('application/zip');
    expect(b.headers.get('content-disposition')).toMatch(/agrent-gps-\d{8}\.zip/);
    expect(seu).toHaveBeenCalledWith(CTX, 'loc-1');
    expect(terminal).toHaveBeenCalledWith(CTX, 'loc-1');
});
