/**
 * The lot trace as a file, called as a route on a real database: who may take
 * it, and that a cut trace and an unknown share say so in the file.
 */
import { NextRequest } from 'next/server';
import type { RequestContext } from '@/app-layer/types';

const mockCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getTenantCtx: () => Promise.resolve(mockCtx()),
}));

import { GET } from '@/app/api/t/[tenantSlug]/inventory/lots/[lotId]/trace/export/route';
import { getEnabledModules, setEnabledModules } from '@/app-layer/usecases/modules';
import { parseContentDispositionFilename } from '@/lib/http/content-disposition';
import { getPermissionsForRole } from '@/lib/permissions';
import { makeRequestContext } from '../helpers/make-context';
import { flat, pdfPageTexts } from '../helpers/pdf-text';
import { cleanUpFarms, consumeOn, ctxOf, describeFn, makeFarm, makeInputLot, makeParcel, prisma, recordHarvest, type Farm } from './harvest-farm';

jest.setTimeout(180_000);

let farm: Farm;
let other: Farm;
let inputLotId = '';
let harvestLotId = '';
let cutLotId = '';

async function call(lotId: string, query: string, as: RequestContext = ctxOf(farm)) {
    mockCtx.mockReturnValue(as);
    const res = await GET(new NextRequest(`http://localhost/api/t/${farm.slug}/inventory/lots/${lotId}/trace/export${query}`), {
        params: Promise.resolve({ tenantSlug: farm.slug, lotId }),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    const text = bytes.toString('utf8');
    return {
        res, bytes, text, status: res.status,
        code: /"code":"([A-Z_]+)"/.exec(text)?.[1] ?? null,
        name: parseContentDispositionFilename(res.headers.get('content-disposition')),
    };
}

beforeAll(async () => {
    [farm, other] = [await makeFarm('file'), await makeFarm('file-other')];
    const field = await makeParcel(farm, 'Долна нива');
    const input = await makeInputLot(farm, 'IN');
    await consumeOn(farm, field, input.itemId, '2026-03-01T08:00:00Z');
    inputLotId = input.lotId;
    harvestLotId = (await recordHarvest(farm, '2026-07-10T00:00:00Z', 'РЕКОЛТА', { parcelId: field })).lotId;
    // A blend from before amounts were kept.
    const lot = (id: string, lotCode: string) => ({ id: `${farm.slug}-${id}`, tenantId: farm.tenantId, itemId: farm.produceItemId, unitId: farm.unitKgId, lotCode, quantityOnHand: 5 });
    await prisma.inventoryLot.create({ data: lot('blend', 'СТАРА-СМЕС') });
    await prisma.lotLink.create({ data: { tenantId: farm.tenantId, parentLotId: harvestLotId, childLotId: `${farm.slug}-blend`, type: 'MERGE' } });
    // Thirteen lots in a row, one past what the walk follows.
    const chain = Array.from({ length: 14 }, (_, i) => lot(`c${i}`, i === 0 ? '=1+1' : `ВЕРИГА-${i}`));
    await prisma.inventoryLot.createMany({ data: chain });
    await prisma.lotLink.createMany({ data: chain.slice(1).map((l, i) => ({ tenantId: farm.tenantId, parentLotId: chain[i].id, childLotId: l.id, type: 'SPLIT' as const })) });
    cutLotId = chain[0].id;
});
afterAll(cleanUpFarms);

describeFn('who may take it', () => {
    it.each(['pdf', 'csv'])('%s: a role without the export switch is refused, and one with it is not', async (format) => {
        const reader = makeRequestContext('READER', { ...ctxOf(farm), role: 'READER', appPermissions: getPermissionsForRole('READER') });
        const grid = structuredClone(getPermissionsForRole('ADMIN'));
        grid.reports.export = false;
        for (const as of [reader, { ...ctxOf(farm), role: 'ADMIN' as const, appPermissions: grid }]) {
            expect(await call(harvestLotId, `?format=${format}`, as)).toMatchObject({ status: 403, code: 'ROLE_PERMISSION_WITHHELD' });
        }
        expect((await call(harvestLotId, `?format=${format}`)).status).toBe(200);
    });

    it('INVENTORY off: refused, and no lot named', async () => {
        const modules = await getEnabledModules(ctxOf(farm));
        await setEnabledModules(ctxOf(farm), modules.filter((m) => m !== 'INVENTORY'));
        try {
            const off = await call(harvestLotId, '?format=csv');
            expect(off).toMatchObject({ status: 403, code: 'MODULE_DISABLED' });
            expect(off.text).not.toContain('РЕКОЛТА');
        } finally {
            await setEnabledModules(ctxOf(farm), modules);
        }
    });

    it('another farm’s lot is not found, in either format', async () => {
        for (const format of ['pdf', 'csv']) {
            expect(await call(harvestLotId, `?format=${format}`, ctxOf(other))).toMatchObject({ status: 404, code: 'LOT_NOT_FOUND' });
        }
    });

    it('asks which format', async () => {
        for (const query of ['', '?format=xlsx']) expect((await call(harvestLotId, query)).status).toBe(400);
    });

    it('a plan without PDF exports gets the CSV and not the PDF', async () => {
        await prisma.billingAccount.create({ data: { tenantId: farm.tenantId, plan: 'FREE', stripeCustomerId: `cus_${farm.slug}` } });
        try {
            expect(await call(harvestLotId, '?format=pdf')).toMatchObject({ status: 403, code: 'PLAN_REQUIRED' });
            expect((await call(harvestLotId, '?format=csv')).status).toBe(200);
        } finally {
            await prisma.billingAccount.deleteMany({ where: { tenantId: farm.tenantId } });
        }
    });
});

describeFn('what it says', () => {
    it('a followed trace, in the reader’s own language, never cached', async () => {
        const csv = await call(harvestLotId, '?format=csv');
        expect(csv.res.headers.get('cache-control')).toBe('private, no-store');
        expect(csv.res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
        expect(csv.name).toMatch(new RegExp(`^trace-РЕКОЛТА-${farm.slug}-\\d{4}-\\d{2}-\\d{2}\\.csv$`));
        expect(csv.bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
        expect(csv.text).toContain('Проследени са всички записани връзки');
        expect(csv.text).toContain(`IN-${farm.slug}`);
        expect(csv.text).toContain('Долна нива');
        expect(csv.text).toContain(`;РЕКОЛТА-${farm.slug};`);

        const pdf = await call(harvestLotId, '?format=pdf');
        expect(pdf.res.headers.get('content-type')).toBe('application/pdf');
        const text = flat((await pdfPageTexts(pdf.bytes)).join(''));
        expect(text).toContain(flat(`Проследяване на РЕКОЛТА-${farm.slug}`));
        expect(text).toContain(flat(farm.tenantId));

        await prisma.user.update({ where: { id: farm.ownerId }, data: { uiLanguage: 'en' } });
        try {
            const english = (await call(harvestLotId, '?format=csv')).text;
            expect(english).toContain('All recorded links were followed');
            expect(english).toContain(`,РЕКОЛТА-${farm.slug},`);
        } finally {
            await prisma.user.update({ where: { id: farm.ownerId }, data: { uiLanguage: 'bg' } });
        }
    });

    it('a blend from before amounts were kept: the share is not known', async () => {
        const row = (await call(harvestLotId, '?format=csv')).text.split('\r\n').find((line) => line.includes(';СТАРА-СМЕС;'))!;
        expect(row).toContain(';не е известно;');
        expect(row).not.toMatch(/\b0\s?%/);
    });

    it('a trace cut by its depth: the file’s name, every row and every page', async () => {
        const csv = await call(cutLotId, '?format=csv');
        expect(csv.name).toMatch(/-incomplete\.csv$/);
        const [, ...rows] = csv.text.split('\r\n');
        expect(rows.length).toBeGreaterThan(12);
        for (const row of rows) expect(row).toMatch(/^"?НЕПЪЛНО ПРОСЛЕДЯВАНЕ\. Не е прочетено докрай: партидите, произведени от нея/);
        expect(csv.text).toContain(";'=1+1;");
        expect(csv.text).not.toContain('ВЕРИГА-13;');

        const pdf = await call(cutLotId, '?format=pdf');
        expect(pdf.name).toMatch(/-incomplete\.pdf$/);
        const pages = await pdfPageTexts(pdf.bytes);
        expect(pages.length).toBeGreaterThan(1);
        for (const page of pages) expect(flat(page)).toContain(flat('НЕПЪЛНО ПРОСЛЕДЯВАНЕ.'));
    });

    it('a lot code that looks like a date is kept as it is', async () => {
        const id = `${farm.slug}-date`;
        await prisma.inventoryLot.create({ data: { id, tenantId: farm.tenantId, itemId: farm.produceItemId, unitId: farm.unitKgId, lotCode: '12-03', quantityOnHand: 5.5 } });
        const { text } = await call(id, '?format=csv');
        expect(text).toMatch(/;"=""12-03""";[^;]+;5,5;/);
    });

    it('a lot code with an emoji where the file’s name is cut', async () => {
        const id = `${farm.slug}-emoji`;
        const lotCode = `${'Л'.repeat(79)}🌾ОЩЕ`;
        await prisma.inventoryLot.create({ data: { id, tenantId: farm.tenantId, itemId: farm.produceItemId, unitId: farm.unitKgId, lotCode, quantityOnHand: 5 } });
        for (const format of ['csv', 'pdf']) {
            const file = await call(id, `?format=${format}`);
            expect(file.status).toBe(200);
            expect(file.name).toMatch(new RegExp(`^trace-Л{79}🌾-\\d{4}-\\d{2}-\\d{2}\\.${format}$`, 'u'));
        }
    });

    it('from the input lot down, the harvest and the blend are both in the file', async () => {
        const { text } = await call(inputLotId, '?format=csv');
        expect(text).toContain(`РЕКОЛТА-${farm.slug}`);
        expect(text).toContain('СТАРА-СМЕС');
    });
});
