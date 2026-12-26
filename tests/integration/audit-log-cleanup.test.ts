/**
 * Older audit rows lose the values they hold outside the hash, and nothing else
 * changes: the hashed columns are byte-identical, the chain verifies, and the
 * append-only trigger refuses an ordinary write before, during and after.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { computeEntryHash } from '@/lib/audit/canonical-hash';
import { cleanStoredAuditValues } from '../../scripts/audit/clean-stored-values';
import { verifyTenantChain } from '@/lib/audit/verify';

const raw = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `acl-${randomUUID().slice(0, 8)}`;
const MARKER = `value-${randomUUID()}`;
const EMAIL = `${TAG}@example.test`;

interface Seed {
    entity: string;
    action: string;
    details?: string;
    detailsJson?: unknown;
    diffJson?: unknown;
    metadataJson?: unknown;
}

const SEEDS: Seed[] = [
    {
        entity: 'ParcelLease', action: 'UPDATE',
        detailsJson: { category: 'custom', after: { lessorName: MARKER } },
        diffJson: { changedFields: ['lessorName'], after: { lessorName: MARKER, documentRef: 'REF-1' } },
    },
    {
        entity: 'LogEntry', action: 'UPDATE',
        // A nested object: the entity's own list does not name this field.
        diffJson: { changedFields: ['conditionsJson'], after: { conditionsJson: { operatorCertNo: MARKER, windMs: 2 } } },
    },
    {
        entity: 'Task', action: 'TASK_UPDATED',
        details: `Updated\n\nContext: ${JSON.stringify({ requestId: 'r-1', description: MARKER, priority: 'P1' })}`,
        metadataJson: { description: MARKER, priority: 'P1' },
    },
    { entity: 'TenantMembership', action: 'MEMBER_REMOVED', details: `Removed member: ${EMAIL} (bulk)\n\nContext: {"requestId":"r-2"}` },
    { entity: 'Evidence', action: 'STATUS_CHANGE', details: `Evidence APPROVED: ${MARKER}\nsecond line\n\nContext: {}` },
    { entity: 'LeasePayment', action: 'LEASE_PAYMENT_RECORDED', details: `Recorded rent payment to ${MARKER} for season 2025` },
    { entity: 'Task', action: 'TASK_CREATED', details: 'Nothing to redact here' },
];

const all = () =>
    raw.$queryRawUnsafe<Array<Record<string, string | null>>>(
        `SELECT "id", "details", "diffJson"::text AS diff, "metadataJson"::text AS meta,
                concat_ws('|', "tenantId","userId","actorType","entity","entityId","action","detailsJson"::text,
                          "previousHash","entryHash","version","createdAt"::text,"requestId","recordIds"::text) AS rest
         FROM "AuditLog" WHERE "tenantId" = $1 ORDER BY "createdAt"`,
        TAG,
    );

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await raw.tenant.create({ data: { id: TAG, name: TAG, slug: TAG } });
    let previousHash: string | null = null;
    for (const [i, s] of SEEDS.entries()) {
        const occurredAt = new Date(Date.UTC(2026, 9, 1, 8, i)).toISOString();
        const detailsJson = s.detailsJson ?? { category: 'custom', legacyText: null };
        const hash: string = computeEntryHash({
            tenantId: TAG, actorType: 'SYSTEM', actorUserId: null, eventType: s.action,
            entityType: s.entity, entityId: `e-${i}`, occurredAt, detailsJson, previousHash, version: 1,
        });
        await raw.$executeRawUnsafe(
            `INSERT INTO "AuditLog" ("id","tenantId","actorType","entity","entityId","action","details","detailsJson","diffJson","metadataJson","previousHash","entryHash","version","createdAt")
             VALUES ($1,$2,'SYSTEM',$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,1,$12::timestamp)`,
            `${TAG}-${i}`, TAG, s.entity, `e-${i}`, s.action, s.details ?? null, JSON.stringify(detailsJson),
            s.diffJson ? JSON.stringify(s.diffJson) : null, s.metadataJson ? JSON.stringify(s.metadataJson) : null,
            previousHash, hash, occurredAt,
        );
        previousHash = hash;
    }
});

afterAll(async () => {
    // The tenant stays: its audit rows are append-only and reference it.
    await raw.$disconnect();
});

const refused = async () => {
    await expect(raw.$executeRawUnsafe(`UPDATE "AuditLog" SET "details" = 'x' WHERE "tenantId" = $1`, TAG)).rejects.toThrow(/IMMUTABLE_AUDIT_LOG/);
    await expect(raw.$executeRawUnsafe(`DELETE FROM "AuditLog" WHERE "tenantId" = $1`, TAG)).rejects.toThrow(/IMMUTABLE_AUDIT_LOG/);
};

describeFn('redacting older audit rows', () => {
    // A batch smaller than the set, so more than one transaction runs.
    const run = (apply: boolean) => cleanStoredAuditValues(raw, { apply, tenantId: TAG, batchSize: 2 });

    it('a dry run counts and changes nothing', async () => {
        const before = await all();
        const report = await run(false);
        expect(report).toMatchObject({
            applied: false, rowsRead: 7, rowsToClean: 6, tenantsTouched: 1,
            byColumn: { details: 4, diffJson: 2, metadataJson: 1 },
            hashedRowsStillHolding: 1,
            sentencesNotDecided: { 'Task TASK_CREATED': 1, 'Task TASK_UPDATED': 1 },
        });
        expect(JSON.stringify(report)).not.toContain(MARKER);
        expect(await all()).toEqual(before);
    });

    it('apply redacts the unhashed columns, and only those', async () => {
        const before = await all();
        const report = await run(true);
        expect(report).toMatchObject({ rowsToClean: 6, chainsChanged: [], chainsBrokenBefore: [] });

        const after = await all();
        expect(after.map((r) => [r.id, r.rest])).toEqual(before.map((r) => [r.id, r.rest]));
        const open = JSON.stringify(after.map(({ details, diff, meta }) => [details, diff, meta]));
        expect(open).not.toContain(MARKER);
        expect(open).not.toContain(EMAIL);

        // What is not personal is still readable.
        expect(JSON.parse(after[0].diff!)).toEqual({
            changedFields: ['lessorName'], after: { lessorName: '[REDACTED]', documentRef: 'REF-1' },
        });
        expect(JSON.parse(after[1].diff!).after.conditionsJson).toEqual({ operatorCertNo: '[REDACTED]', windMs: 2 });
        expect(after.slice(2).map((r) => r.details)).toEqual([
            'Updated\n\nContext: {"requestId":"r-1","description":"[REDACTED]","priority":"P1"}',
            'Removed member: [REDACTED] (bulk)\n\nContext: {"requestId":"r-2"}',
            'Evidence APPROVED: [REDACTED]\n\nContext: {}',
            'Recorded rent payment to [REDACTED] for season 2025',
            'Nothing to redact here',
        ]);
        expect(await verifyTenantChain(TAG, { client: raw })).toMatchObject({ valid: true, totalEntries: 7 });
    });

    it('the trigger still refuses an ordinary UPDATE and DELETE', refused);

    it('a second run finds nothing', async () => {
        const before = await all();
        expect(await run(true)).toMatchObject({ rowsToClean: 0, tenantsTouched: 0, chainsChanged: [] });
        expect(await all()).toEqual(before);
    });

    it('a role that is not a superuser is refused before it writes', async () => {
        await expect(
            raw.$transaction(async (tx) => {
                await tx.$executeRawUnsafe(`SET LOCAL ROLE app_user`);
                await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
            }),
        ).rejects.toThrow(/permission denied/);
        await refused();
    });
});
