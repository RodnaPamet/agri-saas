/**
 * P10.10 — the one-off farm-work budget report EXECUTES against the real
 * schema (owner ruling 2026-12-22).
 *
 * `docs/runbooks/farm-work-budget.sql` is read once, by a person, 30 days
 * after launch. A query nobody runs until then is exactly the one whose column
 * name went stale in the meantime, and the person running it finds out on the
 * day the owner is waiting for the number. So this runs every statement in it
 * against the migrated test database, with the psql variable substituted, and
 * checks the shape of what comes back.
 *
 * It does not grade the farmers' numbers — there are none here. The verdict's
 * `no_baseline` arm is asserted because a zero BEFORE window must never print
 * a pass.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SQL_PATH = resolve(__dirname, '../../docs/runbooks/farm-work-budget.sql');
// Far in the future, so every window is empty and the verdict has no baseline.
const LAUNCH = '2099-01-01 00:00:00';

/** The statements psql would run, with its meta-commands and transaction
 *  wrapper removed and `:'launch'` substituted. */
function statements(): string[] {
    const body = readFileSync(SQL_PATH, 'utf8')
        .split('\n')
        .filter((l) => !l.trimStart().startsWith('--') && !l.trimStart().startsWith('\\'))
        .join('\n')
        .replace(/:'launch'/g, `'${LAUNCH}'`);
    return body
        .split(/;\s*\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !/^(BEGIN READ ONLY|ROLLBACK)$/i.test(s));
}

type Row = { section: string; item: string; value: string | null };

describeFn('farm-work-budget.sql runs against the real schema', () => {
    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('substitutes every psql variable and keeps the read-only wrapper', () => {
        const raw = readFileSync(SQL_PATH, 'utf8');
        expect(raw).toMatch(/^BEGIN READ ONLY;$/m);
        expect(raw).toMatch(/^ROLLBACK;$/m);
        for (const s of statements()) expect(s).not.toMatch(/:'[a-z_]+'/);
    });

    it('every statement executes and returns (section, item, value) rows', async () => {
        const all: Row[] = [];
        const stmts = statements();
        // A floor, so a parser that silently produced nothing cannot pass.
        expect(stmts.length).toBeGreaterThanOrEqual(6);
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
            for (const s of stmts) {
                const rows = (await tx.$queryRawUnsafe(s)) as Row[];
                for (const r of rows) {
                    expect(Object.keys(r).sort()).toEqual(['item', 'section', 'value']);
                    all.push(r);
                }
            }
        });

        const items = new Set(all.map((r) => r.item));
        for (const expected of [
            'rls_bypassed',
            'after_window_complete',
            'usage_events_before_window_retained',
            'cohort_farms_deleted_since_launch',
            'cohort_farms',
            'journal_entries_before',
            'journal_entries_after',
            'farm_tasks_before',
            'farm_tasks_after',
            'journal_within_budget',
            'tasks_within_budget',
        ]) {
            expect({ expected, present: items.has(expected) }).toEqual({ expected, present: true });
        }

        // Launch in 2099: the AFTER window cannot be complete, and with no rows
        // in either window the verdict has no baseline rather than passing.
        expect(all.find((r) => r.item === 'after_window_complete')?.value).toBe('false');
        expect(all.find((r) => r.item === 'usage_events_before_window_retained')?.value).toBe('true');
        expect(all.find((r) => r.item === 'journal_within_budget')?.value).toBe('no_baseline');
        expect(all.find((r) => r.item === 'tasks_within_budget')?.value).toBe('no_baseline');
    }, 60_000);
});
