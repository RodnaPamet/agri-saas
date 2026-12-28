/**
 * Entries about contracts and files name the RECORD by id when stored, and the
 * audit screen puts the name back when it is read (#3812).
 *
 * A counterparty can be a private person trading in their own name, and a file
 * is called whatever the person who uploaded it called it. An audit row cannot
 * be corrected and outlives an erasure. Driven through the real writers:
 *   - no STORED column of any row holds the name, the change diffs included;
 *   - `listAuditLogs` shows the record's current name, also after a deletion;
 *   - an older entry, which holds the text itself, is shown as it is;
 *   - another farm's record is never named.
 */
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import type { RequestContext } from '@/app-layer/types';
import { listAuditLogs, resolveAuditSubjects } from '@/app-layer/usecases/auditLog';
import { createContract, deleteContract, updateContract } from '@/app-layer/usecases/contract';
import { createCostEntry, updateCostEntry } from '@/app-layer/usecases/cost-entry';
import { createGrainDelivery } from '@/app-layer/usecases/grain-delivery';
import { createEvidence, deleteEvidence, downloadEvidenceFile, updateEvidence, uploadEvidenceFile } from '@/app-layer/usecases/evidence';
import { archiveEvidence } from '@/app-layer/usecases/evidence-retention';
import { linkAssetEvidence } from '@/app-layer/usecases/asset';
import { uploadLogEntryPhoto } from '@/app-layer/usecases/journal';
import { linkTaskEvidence } from '@/app-layer/usecases/task';
import { prisma as appPrisma } from '@/lib/prisma';
import { hashForLookup } from '@/lib/security/encryption';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

const RUN = randomUUID().slice(0, 8);
// Distinct words, so a leak of any one of them is found wherever it is.
const BUYER = `Купувач Примеров ${RUN}`;
const BUYER_AFTER = `Нов Купувачев ${RUN}`;
const SUPPLIER = `Доставчик Тестов ${RUN}`;
const SUPPLIER_AFTER = `Друг Доставчиков ${RUN}`;
const FILE_NAME = `Личен документ на Файлов ${RUN}.txt`;
const PHOTO_NAME = `Снимка на Снимков ${RUN}.txt`;
const TITLE = `Бележка за "Заглавиев" ${RUN}`;
const TITLE_AFTER = `Преименувана за Новозаглавиев ${RUN}`;
// An address can hold a file's name, and a shared link opens for whoever reads it.
const LINK = `https://files.example.test/Връзкин-${RUN}.pdf`;
const NAMES = [
    'Връзкин',
    'Примеров', 'Купувачев', 'Тестов', 'Доставчиков', 'Файлов', 'Снимков', 'Заглавиев', 'Новозаглавиев',
];

const textFile = (name: string) =>
    new File([`съдържание ${name}`], name, { type: 'text/plain' });
/** `logEvent` appends a context line; the sentence is the first one. */
const first = (d: string | null | undefined) => (d ?? '').split('\n')[0];

describeFn('entries about contracts and files are stored by id and read by name', () => {
    let prisma: PrismaClient;
    let ctx: RequestContext;
    let tenantId = '';
    let contractId = '';

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
        tenantId = (await prisma.tenant.create({ data: { name: `ALRR ${RUN}`, slug: `alrr-${RUN}` } })).id;
        const email = `alrr-${RUN}@example.test`;
        const user = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
        await prisma.tenantMembership.create({
            data: { tenantId, userId: user.id, role: 'OWNER', status: 'ACTIVE' },
        });
        ctx = makeRequestContext('OWNER', { userId: user.id, tenantId, tenantSlug: `alrr-${RUN}` });
    });

    afterAll(async () => {
        // Rows are left to the per-worker database; only the pool is ours.
        await prisma.$disconnect();
    });

    it('stores no name in any column, and shows the current one', async () => {
        const contract = await createContract(ctx, { counterparty: BUYER, status: 'ACTIVE', volumeTonnes: 10 });
        contractId = contract.id;
        await updateContract(ctx, contract.id, { counterparty: BUYER_AFTER });
        await createGrainDelivery(ctx, { contractId, tonnes: 5, deliveredAt: '2026-08-01' });

        const cost = await createCostEntry(ctx, {
            category: 'OTHER', amount: 10, currency: 'EUR', incurredOn: '2026-08-01', supplier: SUPPLIER,
        } as Parameters<typeof createCostEntry>[1]);
        await updateCostEntry(ctx, cost.id, { supplier: SUPPLIER_AFTER } as Parameters<typeof updateCostEntry>[2]);

        const note = await createEvidence(ctx, { type: 'TEXT', title: TITLE, content: TITLE } as Parameters<typeof createEvidence>[1]);
        await updateEvidence(ctx, note.id, { title: TITLE_AFTER, content: TITLE_AFTER });
        await archiveEvidence(ctx, note.id);

        const uploaded = await uploadEvidenceFile(ctx, textFile(FILE_NAME), {});
        await downloadEvidenceFile(ctx, uploaded.fileRecord.id);

        const entry = await prisma.logEntry.create({
            data: { tenantId, type: 'OBSERVATION', title: 'Обход', occurredAt: new Date() },
            select: { id: true },
        });
        await uploadLogEntryPhoto(ctx, entry.id, textFile(PHOTO_NAME));

        const task = await prisma.task.create({
            data: { tenantId, title: 'Преглед', type: 'TASK', createdByUserId: ctx.userId },
            select: { id: true },
        });
        await linkTaskEvidence(ctx, task.id, { url: LINK });
        const asset = await prisma.asset.create({ data: { tenantId, name: 'Трактор', type: 'OTHER' }, select: { id: true } });
        await linkAssetEvidence(ctx, asset.id, { url: LINK });

        const raw = await prisma.auditLog.findMany({ where: { tenantId } });
        const actions = new Set(raw.map((r) => `${r.entity} ${r.action}`));
        for (const expected of [
            'Contract CREATE', 'Contract UPDATE', 'GrainDelivery CREATE', 'CostEntry UPDATE',
            'Evidence CREATE', 'Evidence UPDATE', 'Evidence EVIDENCE_ARCHIVED',
            'Evidence EVIDENCE_FILE_UPLOADED', 'FileRecord EVIDENCE_DOWNLOADED', 'LogEntry LOG_ENTRY_FILE_ATTACHED',
            'Task TASK_EVIDENCE_LINKED', 'Asset ASSET_EVIDENCE_LINKED',
        ]) expect([...actions]).toContain(expected);
        for (const r of raw) {
            const text = JSON.stringify(r);
            for (const name of NAMES) expect([r.entity, r.action, name, text.includes(name)]).toEqual([r.entity, r.action, name, false]);
        }
        // The change is still on record: which field, not its value.
        expect(JSON.stringify(raw.filter((r) => r.entity === 'Contract' && r.action === 'UPDATE'))).toContain('counterparty');

        const shown = await listAuditLogs(ctx);
        const said = (entity: string, action: string) =>
            shown.filter((r) => r.entity === entity && r.action === action).map((r) => first(r.details));
        expect(said('Contract', 'CREATE')).toContain(`Created sale contract with ${BUYER_AFTER}`);
        expect(said('GrainDelivery', 'CREATE')).toContain(`Recorded 5 t delivered against contract with ${BUYER_AFTER}`);
        expect(said('Evidence', 'CREATE')).toContain(`Created evidence: ${TITLE_AFTER}`);
        expect(said('Evidence', 'EVIDENCE_FILE_UPLOADED')).toEqual([`File uploaded: ${FILE_NAME}`]);
        expect(said('FileRecord', 'EVIDENCE_DOWNLOADED')).toEqual([`Evidence file downloaded: ${FILE_NAME}`]);
        expect(said('LogEntry', 'LOG_ENTRY_FILE_ATTACHED')).toEqual([`Photo attached: ${PHOTO_NAME}`]);
        expect(said('Task', 'TASK_EVIDENCE_LINKED')).toEqual([`Evidence linked: ${LINK}`]);
        expect(said('Asset', 'ASSET_EVIDENCE_LINKED')).toEqual([`Evidence linked: ${LINK}`]);
        expect(JSON.parse(said('Evidence', 'EVIDENCE_ARCHIVED')[0])).toEqual({ title: TITLE_AFTER, reason: 'manual' });
    });

    it('still names a deleted record, and an unknown id stays an id', async () => {
        await deleteContract(ctx, contractId);
        const note = await createEvidence(ctx, { type: 'TEXT', title: TITLE, content: 'x' } as Parameters<typeof createEvidence>[1]);
        await archiveEvidence(ctx, note.id);
        await deleteEvidence(ctx, note.id);

        const shown = await listAuditLogs(ctx);
        expect(shown.map((r) => first(r.details))).toEqual(expect.arrayContaining([
            `Deleted contract with ${BUYER_AFTER}`,
            `Evidence soft-deleted: ${TITLE}`,
        ]));
        // Quotes in a name do not break the entries whose text is JSON.
        const archived = shown.find((r) => r.entityId === note.id && r.action === 'EVIDENCE_ARCHIVED')!;
        expect(JSON.parse(first(archived.details)).title).toBe(TITLE);

        const gone = { entity: 'Contract', details: `Deleted contract c${'0'.repeat(24)}` };
        expect(await resolveAuditSubjects(appPrisma, tenantId, [gone])).toEqual([gone]);
    });

    it('leaves an older entry as it was written', async () => {
        const old = [
            { entity: 'Contract', details: `Created sale contract: ${BUYER}` },
            { entity: 'Evidence', details: `Evidence file downloaded: ${FILE_NAME}` },
        ];
        expect(await resolveAuditSubjects(appPrisma, tenantId, old)).toEqual(old);
    });

    it('never names another farm\'s record', async () => {
        const other = await prisma.tenant.create({ data: { name: `Other ${RUN}`, slug: `alrr-other-${RUN}` } });
        const row = { entity: 'Contract', details: `Deleted contract ${contractId}` };
        expect(await resolveAuditSubjects(appPrisma, other.id, [row])).toEqual([row]);
        // Control: the same entry is named for the farm whose contract it is.
        expect((await resolveAuditSubjects(appPrisma, tenantId, [row]))[0].details).toBe(`Deleted contract with ${BUYER_AFTER}`);
    });
});
