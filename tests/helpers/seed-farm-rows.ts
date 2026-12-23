/**
 * One row in each of the given tables for one farm, built from the database's
 * own catalogue rather than from a fixture per model.
 *
 * Every foreign key is filled, the optional ones included, so a farm seeded
 * here is as tangled as the schema allows: a deletion in the wrong order fails
 * on it. A model added later is seeded with no edit, unless a CHECK refuses the
 * generic values, and then the error names the table to add to `OVERRIDES`.
 */
import { randomUUID } from 'crypto';

import type { PrismaClient } from '@prisma/client';

import { orderForDeletion, type TableEdge } from '@/lib/privacy/farm-erasure-registry';

/** A tenantless row created on the way, for the caller to remove. */
export interface SeededRow { table: string; id: string }

interface Column {
    t: string; c: string; udt: string; kind: string;
    required: boolean; hasDefault: boolean; label: string | null;
}
interface Fk { t: string; cols: string[]; ref: string; refCols: string[]; soft: boolean }

/** Values a CHECK insists on. */
const OVERRIDES: Record<string, Record<string, unknown>> = {
    // The dose is all three or none.
    OperationParcel: { doseValue: 1 },
    // Money, nothing converted.
    OwnerRentPayout: { amountEur: 1, amountKg: 0, convertedKg: 0, convertedEur: 0, pricePerTonneEur: null },
    // Not purged, so nobody purged it.
    FarmDocument: { purgedByUserId: null },
    PushSubscription: { endpoint: 'https://push.invalid/x', p256dh: 'x', auth: 'x' },
};
/** A CHECK wants the row's two parents to be different rows. */
const TWO_PARENTS = new Set(['LandOwnerHeir']);

function generic(col: Column): unknown {
    if (col.kind === 'e') return col.label;
    if (col.udt.startsWith('_')) return '{}';
    switch (col.udt) {
        case 'bool': return false;
        case 'int2': case 'int4': case 'int8': case 'float4': case 'float8': case 'numeric': return 1;
        case 'json': case 'jsonb': return '{}';
        case 'timestamp': case 'timestamptz': case 'date': return '2026-06-01';
        default: return `seed-${randomUUID()}`;
    }
}

export async function seedFarmRows(
    db: PrismaClient,
    tables: readonly string[],
    ids: { tenantId: string; userId: string },
): Promise<SeededRow[]> {
    const columns = await db.$queryRawUnsafe<Column[]>(`
        SELECT c.relname::text AS t, a.attname::text AS c, ty.typname::text AS udt, ty.typtype::text AS kind,
               a.attnotnull AS required, (a.atthasdef OR a.attidentity <> '') AS "hasDefault",
               (SELECT enumlabel::text FROM pg_enum WHERE enumtypid = ty.oid ORDER BY enumsortorder LIMIT 1) AS label
          FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_type ty ON ty.oid = a.atttypid
          JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = current_schema()
         WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND c.relkind = 'r'`);
    const fks = await db.$queryRawUnsafe<Fk[]>(`
        SELECT c.relname::text AS t, p.relname::text AS ref, (k.confdeltype::text = 'n') AS soft,
               ARRAY(SELECT attname::text FROM unnest(k.conkey) WITH ORDINALITY u(n, i)
                       JOIN pg_attribute ON attrelid = k.conrelid AND attnum = u.n ORDER BY u.i) AS cols,
               ARRAY(SELECT attname::text FROM unnest(k.confkey) WITH ORDINALITY u(n, i)
                       JOIN pg_attribute ON attrelid = k.confrelid AND attnum = u.n ORDER BY u.i) AS "refCols"
          FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
         WHERE k.contype = 'f'`);
    const edges: TableEdge[] = fks.map((f) => ({ child: f.t, parent: f.ref, soft: f.soft }));

    const rows = new Map<string, Record<string, unknown>>([
        ['Tenant', { id: ids.tenantId }],
        ['User', { id: ids.userId }],
    ]);
    const shared: SeededRow[] = [];

    async function insert(table: string): Promise<void> {
        const own = columns.filter((x) => x.t === table);
        const row: Record<string, unknown> = {};
        for (const col of own) {
            if (col.required && !col.hasDefault) row[col.c] = generic(col);
        }
        const used = new Set<string>();
        for (const fk of fks.filter((f) => f.t === table)) {
            if (TWO_PARENTS.has(table) && used.has(fk.ref) && tables.includes(fk.ref)) await insert(fk.ref);
            used.add(fk.ref);
            const needed = fk.cols.some((c) => own.find((x) => x.c === c)!.required);
            // A catalogue row the farm must point at, a unit of measure say.
            if (!rows.has(fk.ref) && needed) {
                await insert(fk.ref);
                shared.push({ table: fk.ref, id: String(rows.get(fk.ref)!.id) });
            }
            const parent = rows.get(fk.ref);
            if (parent) fk.cols.forEach((c, i) => { row[c] = parent[fk.refCols[i]!]; });
        }
        if (tables.includes(table)) row.tenantId = ids.tenantId;
        Object.assign(row, OVERRIDES[table]);
        const names = Object.keys(row);
        const udt = (n: string) => own.find((x) => x.c === n)!.udt;
        const [stored] = await db.$queryRawUnsafe<{ r: Record<string, unknown> }[]>(
            `INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')})
             VALUES (${names.map((n, i) => `$${i + 1}::text::"${udt(n)}"`).join(', ')})
             RETURNING row_to_json("${table}") AS r`,
            ...names.map((n) => (row[n] == null ? null : String(row[n]))),
        ).catch((err: Error) => { throw new Error(`seeding ${table}: ${err.message}`); });
        rows.set(table, stored!.r);
    }

    for (const table of orderForDeletion(tables, edges).reverse()) await insert(table);
    return shared;
}
