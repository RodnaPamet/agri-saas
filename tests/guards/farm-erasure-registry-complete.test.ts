/**
 * Every column that names a farm has a decided end when the farm is erased.
 *
 * The population is the Prisma DMMF, not a list here: a model that gains a farm
 * id fails until somebody writes down what erasure does to it. Unclassified,
 * its rows would outlive the farm and nothing else would notice.
 *
 * `tests/integration/farm-erasure-sweep.test.ts` runs the erasure on Postgres.
 * This file only holds that nothing was forgotten.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

import { Prisma } from '@prisma/client';

import {
    FARM_COLUMN_EXCEPTIONS,
    FARM_DELETE_GROUPS,
    FARM_DELETE_MODELS,
    FARM_ERASURE_KEPT_WITHOUT_FARM_COLUMN,
} from '@/lib/privacy/farm-erasure-registry';
import { FARM_RETENTION_DAYS } from '@/lib/privacy/farm-retention';

import { readCatalogue } from '../helpers/catalogue';
import { parseSchemaModels } from '../helpers/prisma-schema-models';

/** By suffix: the schema spells it at least six ways (`sellerTenantId`, …). */
const FARM_COLUMN = /(^t|T)enantId$/;

type Models = readonly { name: string; fields: readonly { name: string; kind: string }[] }[];

const farmColumns = (models: Models): string[] => models.flatMap((m) => m.fields
    .filter((f) => f.kind === 'scalar' && FARM_COLUMN.test(f.name))
    .map((f) => `${m.name}.${f.name}`));

const classified = [
    ...FARM_DELETE_MODELS.map((m) => `${m}.tenantId`),
    ...FARM_COLUMN_EXCEPTIONS.map((e) => `${e.model}.${e.column}`),
];
const unclassified = (models: Models, known: readonly string[] = classified) =>
    farmColumns(models).filter((c) => !known.includes(c));

const dmmf = Prisma.dmmf.datamodel.models as unknown as Models;
const schema = parseSchemaModels();

describe('the farm-erasure registry', () => {
    it('reports what it covers', () => {
        const columns = farmColumns(dmmf);
        console.log(`[farm-erasure-registry] ${columns.length} farm columns: `
            + `${FARM_DELETE_MODELS.length} deleted, ${FARM_COLUMN_EXCEPTIONS.length} exceptions`);
        expect(columns.length).toBeGreaterThan(100);
    });

    it('classifies every column that names a farm', () => {
        expect(unclassified(dmmf)).toEqual([]);
    });

    it('would notice a new model, a new column on a known one, and a removed entry', () => {
        const scalar = (name: string) => ({ name, kind: 'scalar' });
        expect(unclassified([...dmmf, { name: 'Brand-new', fields: [scalar('tenantId')] }])).toEqual(['Brand-new.tenantId']);
        expect(unclassified([{ name: 'Parcel', fields: [scalar('buyerTenantId')] }])).toEqual(['Parcel.buyerTenantId']);
        expect(unclassified(dmmf, classified.filter((c) => c !== 'AuditLog.tenantId'))).toEqual(['AuditLog.tenantId']);
    });

    it('names nothing twice and nothing that is not there', () => {
        const columns = new Set(farmColumns(dmmf));
        expect(classified.filter((c) => !columns.has(c))).toEqual([]);
        expect(classified.filter((c, i) => classified.indexOf(c) !== i)).toEqual([]);
        const names = new Set(dmmf.map((m) => m.name));
        const kept = Object.keys(FARM_ERASURE_KEPT_WITHOUT_FARM_COLUMN);
        expect(kept.filter((m) => !names.has(m))).toEqual([]);
        // The list says no column ties them to a farm. One that gains a column
        // needs a real decision instead.
        expect(farmColumns(dmmf.filter((m) => kept.includes(m.name)))).toEqual([]);
    });

    it('gives a reason for each', () => {
        const reasons = [
            ...FARM_DELETE_GROUPS.map((g) => g.what),
            ...FARM_COLUMN_EXCEPTIONS.map((e) => e.reason),
            ...Object.values(FARM_ERASURE_KEPT_WITHOUT_FARM_COLUMN),
        ];
        expect(reasons.filter((r) => r.length < 40)).toEqual([]);
    });

    it('clears only columns that may be NULL', () => {
        const required = FARM_COLUMN_EXCEPTIONS.filter((e) => e.action === 'CLEAR').filter((e) => !schema
            .find((m) => m.name === e.model)!.fields.find((f) => f.name === e.column)!.isOptional);
        expect(required).toEqual([]);
    });

    it('no table hangs from a deleted one without naming the farm itself', () => {
        // Such a child would be reached only by a cascade, or block the delete,
        // and the population above cannot see it.
        const deleted = new Set(FARM_DELETE_MODELS);
        const decided = new Set([...deleted, ...FARM_COLUMN_EXCEPTIONS.map((e) => e.model)]);
        // The farm itself only holds the back side of its one-to-one records.
        const children = schema.filter((m) => m.name !== 'Tenant' && !decided.has(m.name)
            && m.fields.some((f) => !f.isList && deleted.has(f.type)));
        expect(children.map((m) => m.name)).toEqual([]);
        // Control: the same question finds children among the deleted ones.
        expect(schema.filter((m) => m.fields.some((f) => !f.isList && deleted.has(f.type))).length).toBeGreaterThan(20);
    });
});

describe('the 30 days are one number', () => {
    it('the database floor is not longer than the constant', () => {
        // Longer, and every farm would be refused by the triggers after its
        // other records had already gone.
        const sql = readFileSync(
            join(__dirname, '../../prisma/migrations/20261223120000_farm_erasure/migration.sql'), 'utf8',
        );
        const days = /"deletedAt" <= [^\n]*INTERVAL '(\d+) days'/.exec(sql);
        expect(Number(days?.[1])).toBeLessThanOrEqual(FARM_RETENTION_DAYS);
        expect(Number(days?.[1])).toBeGreaterThan(0);
    });

    it.each(['en', 'bg'] as const)('the %s texts interpolate it', (locale) => {
        const m = readCatalogue(locale) as unknown as {
            privacy: Record<string, string>; org: { tenants: Record<string, string> };
        };
        expect(m.privacy.keepDeletedFarm).toContain('{farmDays}');
        expect(m.privacy.keepDeletedFarm).toContain('{backupDays}');
        expect(m.org.tenants.removeBody).toContain('{days}');
        // The one exception is told wherever the erasure is.
        for (const text of [m.privacy.keepDeletedFarm, m.org.tenants.removeBody]) {
            // Twice: how far back the kept part goes, and how long it is kept.
            expect(text?.split('{diaryYears}')).toHaveLength(3);
        }
        for (const text of [m.privacy.keepDeletedFarm!, m.org.tenants.removeBody!]) expect(text).not.toMatch(/\d/);
    });
});
