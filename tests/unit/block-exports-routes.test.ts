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
import { GET as farmTerminalGet } from '@/app/api/t/[tenantSlug]/agro/exports/terminal/route';
import { TERMINAL_EXPORT_LIMIT } from '@/lib/security/rate-limit';
import { GET as terminalGet } from '@/app/api/t/[tenantSlug]/agro/locations/[locationId]/exports/terminal/route';

const CTX = { tenantId: 't-1', userId: 'u-1' };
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

describe('the GPS pack has its own hourly budget', () => {
    // `RATE_LIMIT_ENABLED=1` is what arms the limiter under Jest.
    const saved = process.env.RATE_LIMIT_ENABLED;
    beforeEach(() => { process.env.RATE_LIMIT_ENABLED = '1'; });
    afterEach(() => {
        if (saved === undefined) delete process.env.RATE_LIMIT_ENABLED;
        else process.env.RATE_LIMIT_ENABLED = saved;
    });

    it('is shared by the farm route and the block route, and kept per person', async () => {
        terminal.mockResolvedValue({ zip: Buffer.from('PK') });
        getTenantCtxMock.mockResolvedValue({ ...CTX, userId: 'u-busy' });
        for (let i = 0; i < TERMINAL_EXPORT_LIMIT.maxAttempts; i++) {
            expect((await terminalGet(req('terminal'), { params })).status).toBe(200);
        }
        expect((await terminalGet(req('terminal'), { params })).status).toBe(429);
        const farm = () => farmTerminalGet(new NextRequest('http://localhost/api/t/acme/agro/exports/terminal'), {
            params: Promise.resolve({ tenantSlug: 'acme' }),
        });
        expect((await farm()).status).toBe(429);
        expect(terminal).toHaveBeenCalledTimes(TERMINAL_EXPORT_LIMIT.maxAttempts);

        getTenantCtxMock.mockResolvedValue({ ...CTX, userId: 'u-other' });
        expect((await farm()).status).toBe(200);
    });
});
