/**
 * What an audit writer hashes is what it stores.
 *
 * The three writers hashed the payload as the caller passed it and stored
 * `JSON.stringify` of it. A Date (`{}` to the hash, its ISO string in the row),
 * a Decimal and a Buffer therefore wrote a row that could never verify, and the
 * chain reported tampering for good: closing a machine's maintenance record did
 * it on every use. Each case goes through a real writer with a client that
 * records the INSERT, and the hash is recomputed from the stored text.
 */
import { Prisma } from '@prisma/client';

import { appendAuditEntry } from '@/lib/audit/audit-writer';
import { appendOrgAuditEntry } from '@/lib/audit/org-audit-writer';
import { appendPlatformAuditEntry, appendPlatformAuditEntryOnTx } from '@/lib/audit/platform-audit-writer';
import { canonicalJsonStringify, computeEntryHash, toStoredJson } from '@/lib/audit/canonical-hash';
import { computeOrgEntryHash } from '@/lib/audit/org-canonical-hash';
import { computePlatformEntryHash } from '@/lib/audit/platform-canonical-hash';

const PREVIOUS = 'p'.repeat(64);

/** A client that records the INSERT and answers with one earlier entry. */
function recorder() {
    let insert: unknown[] = [];
    const tx = {
        $executeRawUnsafe: async (sql: string, ...values: unknown[]) => {
            if (/INSERT INTO/.test(sql)) insert = values;
            return 1;
        },
        $queryRawUnsafe: async <T,>() => [{ entryHash: PREVIOUS, at: '2026-01-01T00:00:00.000Z' }] as unknown as T,
    };
    const client = { ...tx, $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) };
    return { client: client as never, tx: tx as never, row: () => insert };
}

/** Each writer, returning the hash it stored and the one its stored row gives. */
const WRITERS: Record<string, (detailsJson: unknown) => Promise<{ stored: unknown; hash: string; recomputed: string }>> = {
    tenant: async (detailsJson) => {
        const r = recorder();
        const { entryHash } = await appendAuditEntry(
            { tenantId: 't1', userId: 'u1', entity: 'AssetMaintenance', entityId: 'm1', action: 'UPDATE', detailsJson },
            r.client,
        );
        const stored = JSON.parse(r.row()[8] as string);
        return {
            stored,
            hash: entryHash,
            recomputed: computeEntryHash({
                tenantId: 't1', actorType: 'USER', actorUserId: 'u1', eventType: 'UPDATE',
                entityType: 'AssetMaintenance', entityId: 'm1', occurredAt: r.row()[16] as string,
                detailsJson: stored, previousHash: PREVIOUS, version: 1,
            }),
        };
    },
    org: async (detailsJson) => {
        const r = recorder();
        const { entryHash } = await appendOrgAuditEntry(
            { organizationId: 'o1', actorUserId: 'u1', action: 'ORG_MEMBER_ADDED', detailsJson },
            r.client,
        );
        const stored = JSON.parse(r.row()[6] as string);
        return {
            stored,
            hash: entryHash,
            recomputed: computeOrgEntryHash({
                organizationId: 'o1', actorType: 'USER', actorUserId: 'u1', action: 'ORG_MEMBER_ADDED',
                targetUserId: null, occurredAt: r.row()[8] as string,
                detailsJson: stored, previousHash: PREVIOUS, version: 1,
            }),
        };
    },
    platform: (detailsJson) => platform(detailsJson, (r, input) => appendPlatformAuditEntry(input, r.client)),
    'platform, on the caller\'s transaction': (detailsJson) =>
        platform(detailsJson, (r, input) => appendPlatformAuditEntryOnTx(r.tx, input)),
};

async function platform(
    detailsJson: unknown,
    append: (
        r: ReturnType<typeof recorder>,
        input: Parameters<typeof appendPlatformAuditEntry>[0],
    ) => ReturnType<typeof appendPlatformAuditEntry>,
) {
    const r = recorder();
    const { entryHash } = await append(r, { scope: 'launch', action: 'LAUNCH_OPENED', detailsJson });
    const stored = JSON.parse(r.row()[5] as string);
    return {
        stored,
        hash: entryHash,
        recomputed: computePlatformEntryHash({
            scope: 'launch', actorType: 'PLATFORM_ADMIN', actorUserId: null, action: 'LAUNCH_OPENED',
            occurredAt: r.row()[7] as string, detailsJson: stored, previousHash: PREVIOUS, version: 1,
        }),
    };
}

const AT = new Date('2026-12-24T09:30:00.125Z');

const VALUES: Array<[name: string, value: unknown, stored: unknown]> = [
    ['a Date', AT, '2026-12-24T09:30:00.125Z'],
    ['a Decimal', new Prisma.Decimal('40.50'), '40.5'],
    ['a nested value with its own toJSON', { deep: [{ toJSON: () => ({ at: AT }) }] }, { deep: [{ at: AT.toISOString() }] }],
    ['a Buffer', Buffer.from('ab'), { type: 'Buffer', data: [97, 98] }],
];

/**
 * Payloads that were already plain JSON, with the hashes the writers gave them
 * BEFORE they normalised anything (computed on 9d2f95e09). A change here
 * breaks verification of rows already stored, which nobody can repair.
 */
const PLAIN: Array<[name: string, payload: unknown, hash: string]> = [
    ['a lifecycle entry', {
        category: 'entity_lifecycle', entityName: 'Location', operation: 'updated',
        changedFields: ['name', 'notes'], before: { name: 'Нива 1', areaHa: 12.5 },
        after: { name: 'Блок «Юг»', areaHa: 1e21, closedAt: null }, summary: 'Обновен блок',
    }, '0bf7799d675afb1882dab8fadd0b68eb6d1fd044589ce47abee7eaa45ea255f6'],
    ['nesting, unsorted keys and every primitive', {
        z: [3, 1, { b: false, a: [] }], category: 'custom', a: { 10: 'x', 9: 'y', '': 0 }, t: true, s: '"\\\n\u2028', n: -0.1,
    }, 'aee4c99d07270f990b8e46815f00627cf97a9b896dbeb3791506459fdd149b1f'],
    ['an undefined member and undefined in an array', { category: 'custom', gone: undefined, list: [undefined, 1] }, 'dc9203c206196c30c3ade406a4bf075ae8704ccad4072079db8fc99a33499206'],
    ['no details at all', undefined, 'c7431475cf4b27662b4e0da96ffbd3f96d23390ec0463bf36e1db9cd8ee34ea5'],
];

describe('an audit row hashes as it is stored', () => {
    for (const [writer, append] of Object.entries(WRITERS)) {
        it.each(VALUES)(`${writer}: %s`, async (_name, value, expected) => {
            const { stored, hash, recomputed } = await append({ category: 'custom', after: { value } });
            expect(stored).toEqual({ category: 'custom', after: { value: expected } });
            expect(recomputed).toBe(hash);
        });
    }

    describe('a payload that was already plain JSON', () => {
        beforeEach(() => jest.useFakeTimers({ now: AT }));
        afterEach(() => jest.useRealTimers());

        it.each(PLAIN)('%s: the same hash as before, to the byte', async (_name, payload, hash) => {
            expect((await WRITERS.tenant(payload)).hash).toBe(hash);
            // The same through every canonical form, not only this chain's.
            expect(canonicalJsonStringify(toStoredJson(payload))).toBe(canonicalJsonStringify(payload));
        });
    });

    it('redaction reaches inside a value that had its own toJSON', async () => {
        const r = recorder();
        class Patch {
            constructor(private readonly lessor: string) {}
            toJSON() { return { lessorName: this.lessor }; }
        }
        const patch = new Patch('Иван Петров');
        await appendAuditEntry(
            {
                tenantId: 't1', userId: 'u1', entity: 'ParcelLease', entityId: 'l1', action: 'UPDATE',
                detailsJson: { category: 'custom', patch }, metadataJson: { patch }, diffJson: { patch },
            },
            r.client,
        );
        const row = JSON.stringify(r.row());
        expect(row).toContain('lessorName');
        expect(row).not.toContain('Иван Петров');
    });
});
