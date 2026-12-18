/**
 * GET /api/public/index-tiles/{token}/{z}/{x}/{y} (#3595): anonymous at the
 * Edge, authenticated here by the signed token. A bad token is a 404 and
 * reads nothing; a tile off the fields is a 204; a tile on them a PNG.
 */
const indexTileMock = jest.fn();
jest.mock('@/app-layer/usecases/index-tiles', () => ({
    indexTile: (...a: unknown[]) => indexTileMock(...a),
}));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/public/index-tiles/[token]/[z]/[x]/[y]/route';
import { signTileToken } from '@/lib/imagery/tile-token';

const claims = { t: 'tenant-1', l: 'loc-1', i: 'ndvi' as const, d: '2026-12-18', e: Math.floor(Date.now() / 1000) + 3600 };

function call(token: string, z: string, x: string, y: string) {
    const req = new NextRequest(`http://localhost/api/public/index-tiles/${token}/${z}/${x}/${y}`);
    return GET(req, { params: Promise.resolve({ token, z, x, y }) });
}

beforeEach(() => indexTileMock.mockReset());

it('serves the PNG for a valid token, with the claims it carries', async () => {
    indexTileMock.mockResolvedValue(Buffer.from('\x89PNG...'));
    const res = await call(signTileToken(claims), '15', '18841', '11984');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(indexTileMock).toHaveBeenCalledWith(claims, 15, 18841, 11984);
});

it('accepts a .png suffix on y', async () => {
    indexTileMock.mockResolvedValue(Buffer.from('png'));
    expect((await call(signTileToken(claims), '15', '1', '2.png')).status).toBe(200);
    expect(indexTileMock.mock.calls[0].slice(1)).toEqual([15, 1, 2]);
});

it('is a 204 off the fields', async () => {
    indexTileMock.mockResolvedValue(null);
    expect((await call(signTileToken(claims), '15', '0', '0')).status).toBe(204);
});

it('is a 404 for a forged or expired token, and reads nothing', async () => {
    expect((await call('forged.token', '15', '1', '2')).status).toBe(404);
    expect((await call(signTileToken({ ...claims, e: 1 }), '15', '1', '2')).status).toBe(404);
    expect(indexTileMock).not.toHaveBeenCalled();
});

it('is a 404 for coordinates that are not a tile', async () => {
    for (const [z, x, y] of [['-1', '0', '0'], ['23', '0', '0'], ['15', 'a', '0'], ['15', '1.5', '0'], ['2', '4', '0'], ['2', '0', '4']]) {
        expect((await call(signTileToken(claims), z!, x!, y!)).status).toBe(404);
    }
    expect(indexTileMock).not.toHaveBeenCalled();
});
