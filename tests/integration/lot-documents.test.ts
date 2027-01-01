/**
 * Files linked to a lot, on a real database: who may link, that a linked file is
 * kept at least three years whoever or whatever would delete it, and that a
 * trace never lets a missing, deleted or withheld file read as «none».
 */
import { NextRequest } from 'next/server';
import type { RequestContext } from '@/app-layer/types';

const mockCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getTenantCtx: () => Promise.resolve(mockCtx()),
}));

import { GET as exportTrace } from '@/app/api/t/[tenantSlug]/inventory/lots/[lotId]/trace/export/route';
import { DELETE as deleteDocument } from '@/app/api/t/[tenantSlug]/documents/[documentId]/route';
import * as route from '@/app/api/t/[tenantSlug]/inventory/lots/[lotId]/documents/route';
import { runDocumentRetentionSweep } from '@/app-layer/jobs/document-retention-sweep';
import { deleteFarmDocument, listFarmDocuments } from '@/app-layer/usecases/farm-documents';
import { traceLot } from '@/app-layer/usecases/inventory';
import { attachLotDocument, detachLotDocument, listLotDocuments, TRACE_DOCUMENT_CAP } from '@/app-layer/usecases/lot-documents';
import { HOLDING_LOTS_SHOWN } from '@/app-layer/usecases/document-lot-holds';
import { getEnabledModules, setEnabledModules } from '@/app-layer/usecases/modules';
import { farmToday } from '@/lib/calendar-day-key';
import { addMonthsToDay } from '@/lib/documents/day-arithmetic';
import { lotHoldUntil } from '@/lib/documents/lot-hold';
import { getPermissionsForRole } from '@/lib/permissions';
import { prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { cleanUpFarms, consumeOn, ctxOf, describeFn, makeFarm, makeInputLot, makeParcel, prisma, recordHarvest, type Farm } from './harvest-farm';

jest.setTimeout(180_000);

const db = prismaTestClient();
let farm: Farm;
let other: Farm;
let inputLotId = '';
let harvestLotId = '';
let foreignLotId = '';
let n = 0;

const NEXT_YEAR = addMonthsToDay(farmToday(), 12);
const HELD_UNTIL = lotHoldUntil(new Date());

async function makeFile(f: Farm, name: string, expiresOn: string | null = NEXT_YEAR): Promise<string> {
    const file = await db.fileRecord.create({
        data: { tenantId: f.tenantId, pathKey: `tenants/${f.tenantId}/documents/${++n}.pdf`, originalName: 'x.pdf', mimeType: 'application/pdf', sizeBytes: 5, sha256: `s${n}`, status: 'STORED', scanStatus: 'CLEAN', uploadedByUserId: f.ownerId },
    });
    const doc = await db.farmDocument.create({
        data: { tenantId: f.tenantId, name, fileRecordId: file.id, uploadedByUserId: f.ownerId, retention: expiresOn ? 'P1Y' : 'NONE', expiresOn },
    });
    return doc.id;
}
const stored = (id: string) => prisma.farmDocument.findUniqueOrThrow({ where: { id }, include: { lots: true, fileRecord: true } });

const inLibrary = async (id: string, as = ctxOf(farm)) => (await listFarmDocuments(as)).rows.find((r) => r.id === id);
/** What a person who tries to delete it is told, through the route. */
async function refusal(id: string) {
    mockCtx.mockReturnValue(ctxOf(farm));
    const res = await deleteDocument(new NextRequest(`http://localhost/api/t/${farm.slug}/documents/${id}`, { method: 'DELETE' }), {
        params: Promise.resolve({ tenantSlug: farm.slug, documentId: id }),
    });
    const { error } = await res.json();
    return { status: res.status, message: error.message, details: error.details };
}

function roleWithout(...keys: ('view' | 'upload')[]): RequestContext {
    const grid = structuredClone(getPermissionsForRole('ADMIN'));
    for (const key of keys) grid.documents[key] = false;
    return { ...ctxOf(farm), role: 'ADMIN', appPermissions: grid };
}
async function call(method: 'GET' | 'POST' | 'DELETE', lotId: string, documentId?: string, as: RequestContext = ctxOf(farm)) {
    mockCtx.mockReturnValue(as);
    const url = `http://localhost/api/t/${farm.slug}/inventory/lots/${lotId}/documents${method === 'DELETE' ? `?documentId=${documentId}` : ''}`;
    const res = await route[method](new NextRequest(url, { method, ...(method === 'POST' ? { body: JSON.stringify({ documentId }) } : {}) }), {
        params: Promise.resolve({ tenantSlug: farm.slug, lotId }),
    });
    const body = await res.json();
    return { status: res.status, code: body?.error?.code ?? null, body };
}

beforeAll(async () => {
    [farm, other] = [await makeFarm('docs'), await makeFarm('docs-other')];
    const field = await makeParcel(farm, 'Долна нива');
    const input = await makeInputLot(farm, 'IN');
    await consumeOn(farm, field, input.itemId, '2026-03-01T08:00:00Z');
    inputLotId = input.lotId;
    harvestLotId = (await recordHarvest(farm, '2026-07-10T00:00:00Z', 'РЕКОЛТА', { parcelId: field })).lotId;
    foreignLotId = (await makeInputLot(other, 'IN')).lotId;
});
afterEach(async () => {
    await prisma.lotDocument.deleteMany({ where: { tenantId: farm.tenantId } });
});
afterAll(async () => {
    await cleanUpFarms();
    await db.$disconnect();
});

describeFn('linking', () => {
    it('one pair is one link: again, or many at once, answers the same and writes nothing more', async () => {
        const id = await makeFile(farm, 'Договор Иванов.pdf');
        const first = await call('POST', harvestLotId, id);
        expect(first).toMatchObject({ status: 200, body: { documentId: id, name: 'Договор Иванов.pdf', expiresOn: HELD_UNTIL, heldUntil: HELD_UNTIL, purgedAt: null } });
        const again = await Promise.all(Array.from({ length: 6 }, () => call('POST', harvestLotId, id)));
        for (const answer of again) expect(answer).toEqual(first);
        expect((await stored(id)).lots).toHaveLength(1);

        const rows = await prisma.auditLog.findMany({ where: { tenantId: farm.tenantId, entityId: harvestLotId, action: 'LOT_DOCUMENT_LINKED' } });
        expect(rows).toHaveLength(1);
        expect(rows[0].detailsJson).toMatchObject({ targetId: id });
        expect(JSON.stringify(await prisma.auditLog.findMany({ where: { tenantId: farm.tenantId } }))).not.toContain('Иванов');
    });

    it('many first calls at once make one link', async () => {
        const id = await makeFile(farm, 'a.pdf');
        const answers = await Promise.all(Array.from({ length: 6 }, () => attachLotDocument(ctxOf(farm), harvestLotId, id)));
        expect(new Set(answers.map((a) => a.linkedAt)).size).toBe(1);
        expect((await stored(id)).lots).toHaveLength(1);
    });

    it('another farm’s lot or document is not found, in every method', async () => {
        const [mine, theirs] = [await makeFile(farm, 'a.pdf'), await makeFile(other, 'Чужд.pdf')];
        for (const method of ['GET', 'POST', 'DELETE'] as const) {
            expect(await call(method, foreignLotId, mine)).toMatchObject({ status: 404, code: 'LOT_NOT_FOUND' });
        }
        const refused = await call('POST', harvestLotId, theirs);
        expect(refused).toMatchObject({ status: 404, code: 'DOCUMENT_NOT_FOUND' });
        expect(await call('POST', harvestLotId, 'made-up')).toMatchObject({ status: 404, code: 'DOCUMENT_NOT_FOUND' });
        // The database refuses it too, whatever the code does.
        await expect(prisma.lotDocument.create({ data: { tenantId: farm.tenantId, lotId: harvestLotId, documentId: theirs, createdByUserId: farm.ownerId } })).rejects.toThrow();
    });

    it('asks for the library’s own permissions and for the write level', async () => {
        const id = await makeFile(farm, 'a.pdf');
        await attachLotDocument(ctxOf(farm), harvestLotId, id);
        const reader = makeRequestContext('READER', { ...ctxOf(farm), role: 'READER', appPermissions: getPermissionsForRole('READER') });
        expect((await call('GET', harvestLotId, undefined, reader)).body.rows).toHaveLength(1);
        expect((await call('GET', harvestLotId, undefined, roleWithout('view'))).status).toBe(403);
        for (const method of ['POST', 'DELETE'] as const) {
            for (const as of [reader, roleWithout('upload'), roleWithout('view')]) expect((await call(method, harvestLotId, id, as)).status).toBe(403);
        }
        expect((await stored(id)).lots).toHaveLength(1);
    });

    it('INVENTORY off: nothing is listed or linked, but a file still comes off, and the way out is said', async () => {
        const id = await makeFile(farm, 'a.pdf');
        await attachLotDocument(ctxOf(farm), harvestLotId, id);
        const modules = await getEnabledModules(ctxOf(farm));
        await setEnabledModules(ctxOf(farm), modules.filter((m) => m !== 'INVENTORY'));
        try {
            for (const method of ['GET', 'POST'] as const) expect(await call(method, harvestLotId, id)).toMatchObject({ status: 403, code: 'MODULE_DISABLED' });
            expect((await inLibrary(id))?.heldByLots).toEqual({ lots: [], truncated: false, unnamed: 'MODULE_OFF' });
            expect(await refusal(id)).toMatchObject({ status: 409, message: expect.stringContaining('Складът е изключен') });
            expect(await call('DELETE', harvestLotId, id)).toMatchObject({ status: 200, body: { ok: true } });
            await deleteFarmDocument(ctxOf(farm), id);
        } finally {
            await setEnabledModules(ctxOf(farm), modules);
        }
        expect((await stored(id)).purgeReason).toBe('DELETED');
    });

    it('taking it off keeps the file and its date, and again answers the same', async () => {
        const id = await makeFile(farm, 'a.pdf');
        await attachLotDocument(ctxOf(farm), harvestLotId, id);
        for (let i = 0; i < 2; i++) expect(await call('DELETE', harvestLotId, id)).toMatchObject({ status: 200, body: { ok: true } });
        expect(await stored(id)).toMatchObject({ lots: [], purgedAt: null, expiresOn: HELD_UNTIL });
        expect(await prisma.auditLog.count({ where: { tenantId: farm.tenantId, action: 'LOT_DOCUMENT_UNLINKED', detailsJson: { path: ['targetId'], equals: id } } })).toBe(1);
    });
});

describeFn('kept at least three years', () => {
    it('the nightly deletion passes a linked file on its own date and takes it after the three years', async () => {
        const [linked, control] = [await makeFile(farm, 'a.pdf'), await makeFile(farm, 'b.pdf')];
        await attachLotDocument(ctxOf(farm), harvestLotId, linked);

        await runDocumentRetentionSweep({ today: NEXT_YEAR });
        expect((await stored(control)).purgeReason).toBe('EXPIRED');
        expect(await stored(linked)).toMatchObject({ purgedAt: null, fileRecord: { status: 'STORED' } });
        await runDocumentRetentionSweep({ today: addMonthsToDay(farmToday(), 36) });
        expect((await stored(linked)).purgedAt).toBeNull();

        await runDocumentRetentionSweep({ today: HELD_UNTIL });
        expect((await stored(linked)).purgeReason).toBe('EXPIRED');
        expect((await listLotDocuments(ctxOf(farm), harvestLotId)).rows).toMatchObject([{ documentId: linked, purgeReason: 'EXPIRED', heldUntil: null }]);
    });

    it('a longer setting still applies, and so does no limit at all', async () => {
        const later = addMonthsToDay(farmToday(), 60);
        for (const expiresOn of [later, null]) {
            const id = await makeFile(farm, 'a.pdf', expiresOn);
            await attachLotDocument(ctxOf(farm), harvestLotId, id);
            expect((await stored(id)).expiresOn).toBe(expiresOn);
        }
    });

    it('nobody deletes it by hand while it is linked; taken off the lot, they can', async () => {
        const id = await makeFile(farm, 'a.pdf');
        await attachLotDocument(ctxOf(farm), harvestLotId, id);
        expect(await inLibrary(id)).toMatchObject({ mayDelete: false, heldForLotUntil: HELD_UNTIL });
        await expect(deleteFarmDocument(ctxOf(farm), id)).rejects.toMatchObject({ status: 409, code: 'DOCUMENT_HELD_BY_LOT', params: { until: HELD_UNTIL } });
        expect(await stored(id)).toMatchObject({ purgedAt: null, fileRecord: { status: 'STORED' } });

        await detachLotDocument(ctxOf(farm), harvestLotId, id);
        expect(await inLibrary(id)).toMatchObject({ mayDelete: true, heldForLotUntil: null, heldByLots: null });
        await deleteFarmDocument(ctxOf(farm), id);
        expect((await stored(id)).purgeReason).toBe('DELETED');
        await expect(attachLotDocument(ctxOf(farm), harvestLotId, id)).rejects.toMatchObject({ code: 'DOCUMENT_PURGED' });
    });

    it('names every lot it has to come off, and lets go only after the last', async () => {
        const id = await makeFile(farm, 'a.pdf');
        for (const lotId of [harvestLotId, inputLotId]) await attachLotDocument(ctxOf(farm), lotId, id);
        const codes = await prisma.inventoryLot.findMany({ where: { id: { in: [harvestLotId, inputLotId] } }, select: { id: true, lotCode: true } });
        const code = (lotId: string) => codes.find((c) => c.id === lotId)!.lotCode;

        const both = { lots: [{ id: inputLotId, lotCode: code(inputLotId) }, { id: harvestLotId, lotCode: code(harvestLotId) }], truncated: false, unnamed: null };
        expect((await inLibrary(id))?.heldByLots).toEqual(both);
        const told = await refusal(id);
        expect(told).toMatchObject({ status: 409, details: { heldByLots: both } });
        expect(told.message).toContain(`${code(inputLotId)}, ${code(harvestLotId)}`);
        expect(told.message).toContain('от всяка изброена партида');

        await detachLotDocument(ctxOf(farm), inputLotId, id);
        expect(await refusal(id)).toMatchObject({ status: 409, details: { heldByLots: { lots: [{ id: harvestLotId }] } } });
        // A caller that may not see the stock learns only that a lot holds it.
        const key: RequestContext = { ...ctxOf(farm), apiKeyId: 'k', apiKeyScopes: ['tasks:read'] };
        expect((await inLibrary(id, key))?.heldByLots).toEqual({ lots: [], truncated: false, unnamed: 'NO_ACCESS' });
        await detachLotDocument(ctxOf(farm), harvestLotId, id);
        await deleteFarmDocument(ctxOf(farm), id);
    });

    it('says that there are more lots than it names, and a deleted lot holds nothing', async () => {
        const id = await makeFile(farm, 'a.pdf');
        const { itemId, unitId } = await prisma.inventoryLot.findUniqueOrThrow({ where: { id: inputLotId } });
        const lots = Array.from({ length: HOLDING_LOTS_SHOWN + 1 }, (_, i) => ({ id: `${farm.slug}-hold-${i}`, tenantId: farm.tenantId, itemId, unitId, lotCode: `HOLD-${i}`, quantityOnHand: 0 }));
        await prisma.inventoryLot.createMany({ data: lots });
        try {
            for (const lot of lots) await attachLotDocument(ctxOf(farm), lot.id, id);
            const held = (await inLibrary(id))!.heldByLots!;
            expect([held.lots.length, held.truncated]).toEqual([HOLDING_LOTS_SHOWN, true]);
            expect((await refusal(id)).message).toContain('и още други');
            // Nobody can open a deleted lot, so it must not lock the file.
            await prisma.inventoryLot.updateMany({ where: { id: { in: lots.map((l) => l.id) } }, data: { deletedAt: new Date() } });
            expect(await inLibrary(id)).toMatchObject({ mayDelete: true, heldByLots: null });
            await deleteFarmDocument(ctxOf(farm), id);
        } finally {
            await prisma.inventoryLot.deleteMany({ where: { id: { in: lots.map((l) => l.id) } } });
        }
    });

    it('an editor can take their own file off and then delete it, and both acts are on record', async () => {
        const id = await makeFile(farm, 'a.pdf');
        const editor = makeRequestContext('EDITOR', { ...ctxOf(farm), role: 'EDITOR', appPermissions: getPermissionsForRole('EDITOR') });
        await attachLotDocument(editor, harvestLotId, id);
        await expect(deleteFarmDocument(editor, id)).rejects.toMatchObject({ code: 'DOCUMENT_HELD_BY_LOT' });
        await detachLotDocument(editor, harvestLotId, id);
        await deleteFarmDocument(editor, id);
        const rows = await prisma.auditLog.findMany({ where: { tenantId: farm.tenantId, OR: [{ entityId: id }, { detailsJson: { path: ['targetId'], equals: id } }] } });
        expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['LOT_DOCUMENT_LINKED', 'LOT_DOCUMENT_UNLINKED', 'FARM_DOCUMENT_DELETED']));
    });

    it('erasing the document’s row takes the link: the version before this one erases documents before lots', async () => {
        const id = await makeFile(farm, 'a.pdf');
        await attachLotDocument(ctxOf(farm), harvestLotId, id);
        await prisma.farmDocument.deleteMany({ where: { tenantId: farm.tenantId } });
        expect(await prisma.lotDocument.count({ where: { tenantId: farm.tenantId } })).toBe(0);
        expect(await prisma.inventoryLot.count({ where: { id: harvestLotId } })).toBe(1);
    });

    it('a link made more than three years ago holds nothing', async () => {
        const id = await makeFile(farm, 'a.pdf');
        await prisma.lotDocument.create({ data: { tenantId: farm.tenantId, lotId: harvestLotId, documentId: id, createdByUserId: farm.ownerId, createdAt: new Date('2022-01-01') } });
        await deleteFarmDocument(ctxOf(farm), id);
        expect((await stored(id)).purgeReason).toBe('DELETED');
    });

    it('linked and deleted at the same moment: one of the two, never a held file that is gone', async () => {
        for (let i = 0; i < 12; i++) {
            const id = await makeFile(farm, 'a.pdf');
            const acts = [() => attachLotDocument(ctxOf(farm), harvestLotId, id), () => deleteFarmDocument(ctxOf(farm), id)];
            const outcomes = await Promise.allSettled((i % 2 ? acts : acts.reverse()).map((act) => act()));
            const { lots, purgedAt } = await stored(id);
            expect(lots.length === 1).toBe(purgedAt === null);
            expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
        }
    });
});

describeFn('the nightly deletion and a link at the same moment', () => {
    it('a file linked after the job read its list, and before it deleted, is kept', async () => {
        const id = await makeFile(farm, 'a.pdf', farmToday());
        let sweep: Promise<unknown> = Promise.resolve();
        await prisma.$transaction(async (tx) => {
            // The date a link gives, not committed yet: the job still reads the old one.
            await tx.farmDocument.update({ where: { id }, data: { expiresOn: HELD_UNTIL } });
            sweep = runDocumentRetentionSweep();
            for (let waiting = 0; waiting === 0; await new Promise((r) => setTimeout(r, 20))) {
                [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`
                    SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            }
        });
        await sweep;
        expect(await stored(id)).toMatchObject({ purgedAt: null, expiresOn: HELD_UNTIL, fileRecord: { status: 'STORED' } });
    });
});

describeFn('in a trace', () => {
    it('lists the files of every lot, and a deleted one as deleted', async () => {
        const [own, above, gone] = [await makeFile(farm, 'Анализ.pdf'), await makeFile(farm, 'Сертификат.pdf'), await makeFile(farm, 'Стар.pdf')];
        await attachLotDocument(ctxOf(farm), harvestLotId, own);
        await attachLotDocument(ctxOf(farm), inputLotId, above);
        await attachLotDocument(ctxOf(farm), inputLotId, gone);
        await runDocumentRetentionSweep({ today: NEXT_YEAR });
        await prisma.farmDocument.update({ where: { id: gone }, data: { purgedAt: new Date(), purgeReason: 'EXPIRED' } });

        const trace = await traceLot(ctxOf(farm), harvestLotId);
        expect(trace).toMatchObject({ documentsWithheld: false, documentsTruncated: false });
        expect(trace.documentsWithheld ? [] : trace.documents).toEqual([
            { lotId: harvestLotId, documentId: own, name: 'Анализ.pdf', deletedAt: null, state: 'AVAILABLE' },
            { lotId: inputLotId, documentId: gone, name: 'Стар.pdf', deletedAt: expect.any(String), state: 'AVAILABLE' },
            { lotId: inputLotId, documentId: above, name: 'Сертификат.pdf', deletedAt: null, state: 'AVAILABLE' },
        ]);
    });

    it('says that a file stopped by the virus check cannot be opened, in the lot and in the trace', async () => {
        const [fine, bad] = [await makeFile(farm, 'ok.pdf'), await makeFile(farm, 'bad.pdf')];
        for (const id of [fine, bad]) {
            await attachLotDocument(ctxOf(farm), harvestLotId, id);
            await prisma.fileRecord.update({ where: { id: (await stored(id)).fileRecordId }, data: { scanStatus: id === bad ? 'INFECTED' : 'CLEAN' } });
        }
        const state = Object.fromEntries((await listLotDocuments(ctxOf(farm), harvestLotId)).rows.map((r) => [r.documentId, r.state]));
        expect(state).toEqual({ [fine]: 'AVAILABLE', [bad]: 'INFECTED' });
        const trace = await traceLot(ctxOf(farm), harvestLotId);
        expect(trace.documentsWithheld ? [] : trace.documents.map((d) => [d.documentId, d.state]).sort()).toEqual([[fine, 'AVAILABLE'], [bad, 'INFECTED']].sort());
    });

    it('tells a role that may not see documents only that, whether or not there are any', async () => {
        const id = await makeFile(farm, 'Договор Иванов.pdf');
        const seen = [];
        for (const linked of [false, true]) {
            if (linked) await attachLotDocument(ctxOf(farm), harvestLotId, id);
            seen.push(await traceLot(roleWithout('view'), harvestLotId));
        }
        expect(seen[0]).toMatchObject({ documentsWithheld: true });
        expect(seen[0]).not.toHaveProperty('documents');
        expect(seen[1]).toEqual(seen[0]);
    });

    it('says that a list was cut, and never cuts the traced lot’s own files for another’s', async () => {
        const { fileRecordId } = await stored(await makeFile(farm, 'x'));
        const ids = Array.from({ length: TRACE_DOCUMENT_CAP + 1 }, (_, i) => `${farm.slug}-many-${i}`);
        await prisma.farmDocument.createMany({ data: ids.map((id) => ({ id, tenantId: farm.tenantId, fileRecordId, uploadedByUserId: farm.ownerId, retention: 'NONE' as const })) });
        const link = (lotId: string, documentId: string, createdAt: Date) => ({ tenantId: farm.tenantId, lotId, documentId, createdAt, createdByUserId: farm.ownerId });
        await prisma.lotDocument.createMany({ data: [...ids.slice(1).map((id) => link(inputLotId, id, new Date())), link(harvestLotId, ids[0], new Date('2020-01-01'))] });

        const trace = await traceLot(ctxOf(farm), harvestLotId);
        if (trace.documentsWithheld) throw new Error('withheld');
        expect(trace.documentsTruncated).toBe(true);
        expect(trace.documents).toHaveLength(TRACE_DOCUMENT_CAP);
        expect(trace.documents[0]).toMatchObject({ lotId: harvestLotId, documentId: ids[0] });
        await prisma.lotDocument.deleteMany({ where: { tenantId: farm.tenantId, documentId: ids[1] } });
        expect(await traceLot(ctxOf(farm), harvestLotId)).toMatchObject({ documentsTruncated: false });
        expect(await listLotDocuments(ctxOf(farm), inputLotId)).toMatchObject({ truncated: true });
    });

    it('a file has names only when asked, and never for a role that may not see them', async () => {
        await attachLotDocument(ctxOf(farm), harvestLotId, await makeFile(farm, 'Договор Иванов.pdf'));
        const csv = async (query: string, as = ctxOf(farm)) => {
            mockCtx.mockReturnValue(as);
            const res = await exportTrace(new NextRequest(`http://localhost/x?format=csv${query}`), { params: Promise.resolve({ tenantSlug: farm.slug, lotId: harvestLotId }) });
            return { status: res.status, text: await res.text() };
        };
        const [counted, named, blind] = [await csv(''), await csv('&documents=names'), await csv('&documents=names', roleWithout('view'))];
        expect(counted.text).toContain('документи: 1');
        expect(counted.text).not.toContain('Иванов');
        expect(named.text).toContain('Договор Иванов.pdf');
        expect(blind.text).toContain('Документите не са проверени');
        expect(blind.text).not.toContain('Иванов');
        expect((await csv('&documents=all')).status).toBe(400);
    });
});
