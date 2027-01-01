/** «Рента за година» as a file: Bulgarian headings, so written for Bulgarian Excel whoever asks. */
import { NextRequest } from 'next/server';
import { mergeRequestContext } from '@/lib/observability/context';

jest.mock('@/app-layer/context', () => ({
    getTenantCtx: jest.fn(async () => {
        mergeRequestContext({ uiLanguage: 'en' });
        return { tenantId: 't1', userId: 'u1', appPermissions: { reports: { export: true } } };
    }),
}));
jest.mock('@/app-layer/usecases/land-rent', () => ({
    getOwnerRentRoll: jest.fn(async () => ({
        owners: [
            {
                fullName: 'Петров; Иван', deceased: true, lines: [{ cadastralId: '68134.1.1' }, { cadastralId: '68134.1.1' }],
                areaDca: 12.345, rentEur: 100.5, rentKg: 0, rentKgInEur: null, paidEur: 120, paidKg: 0, dueEur: -19.5, dueKg: 0,
            },
        ],
    })),
}));

import { GET } from '@/app/api/t/[tenantSlug]/arenda/rent/route';

it('semicolons, a decimal comma, and a parcel number left alone', async () => {
    const res = await GET(new NextRequest('http://localhost/api/t/farm/arenda/rent?year=2026&format=csv'), {
        params: Promise.resolve({ tenantSlug: 'farm' }),
    });
    expect(res.headers.get('content-disposition')).toContain('renta-2026.csv');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const [head, row, ...rest] = Buffer.from(await res.arrayBuffer()).toString('utf8').split('\r\n');
    expect(head).toMatch(/^\uFEFFСобственик;Починал;Парцели;/);
    expect(row).toBe('"Петров; Иван";да;"=""68134.1.1""";12,345;100,5;0;;120;0;-19,5;0');
    expect(rest).toEqual([]);
});
