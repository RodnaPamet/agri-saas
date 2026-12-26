/**
 * Guard: every path that deletes a journal entry gives its stock back first.
 *
 * Until 2026-12-24 a foreign key said so, badly: a LogEntry with a
 * StockTransaction could not be deleted at all, so a farmer met an error
 * instead of a missing litre. The key had to go (it could not coexist with an
 * append-only ledger), and with it went the only thing that would notice a NEW
 * delete path. An entry deleted without `undoEntryEffects` leaves its stock
 * deducted for ever, with nothing on the farm to say why and no error anywhere.
 *
 * So the rule is held here: in `src/`, a function that deletes LogEntry rows
 * calls `undoEntryEffects` earlier in the same function. The one repository
 * method is held by its callers instead.
 *
 * The same function also re-reads the harvests around the entry AFTER it is gone
 * (`relinkFieldHarvests`): `undoEntryEffects` says which fields, and nobody else
 * would notice that a season had moved.
 */
import * as fs from 'fs';
import * as path from 'path';
import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

const DELETE_RE = /\blogEntry\s*\.\s*delete(Many)?\s*\(|\bJournalRepository\s*\.\s*hardDelete\s*\(/g;
/** Raw SQL would walk past the ORM's name for it. */
const RAW_DELETE_RE = /DELETE\s+FROM\s+"?LogEntry"?/i;
/** The primitive `deleteLogEntry` calls after returning the stock. */
const REPOSITORY = 'src/app-layer/repositories/JournalRepository.ts';

/** Delete calls with no `undoEntryEffects(` between the function's start and them. */
function uncoveredDeletes(source: string): string[] {
    const src = blankNonCode(source);
    const out: string[] = [];
    for (const m of src.matchAll(DELETE_RE)) {
        const before = src.slice(0, m.index);
        const fnStart = Math.max(before.lastIndexOf('\nexport async function '), before.lastIndexOf('\nasync function '), 0);
        // Each delete needs its own call: one that a PREVIOUS delete in the
        // same function already used covers that one, not this.
        const previousDelete = [...before.slice(fnStart).matchAll(DELETE_RE)].pop()?.index ?? 0;
        if (!before.slice(fnStart + previousDelete).includes('undoEntryEffects(')) out.push(m[0]);
    }
    return out;
}

/** Delete calls with no `relinkFieldHarvests(` between them and the next delete or the function's end. */
function deletesWithNoReread(source: string): string[] {
    const src = blankNonCode(source);
    const calls = [...src.matchAll(DELETE_RE)];
    return calls
        .filter((m, i) => {
            const from = m.index + m[0].length;
            const fnEnd = src.indexOf('\n}', from);
            const end = Math.min(calls[i + 1]?.index ?? src.length, fnEnd < 0 ? src.length : fnEnd);
            return !src.slice(from, end).includes('relinkFieldHarvests(');
        })
        .map((m) => m[0]);
}

describe('deleting a LogEntry returns its stock', () => {
    // `skipDirs` is explicit because the default skips `coverage`, and there is
    // a real route directory of that name under src/.
    const files = collectSourceFiles({ roots: ['src'], skipDirs: ['node_modules'], floor: 1000 }).map((f) => ({
        rel: path.relative(REPO_ROOT, f),
        src: fs.readFileSync(f, 'utf8'),
    }));

    it('every delete in src/ is preceded by undoEntryEffects', () => {
        const deleting = files.filter((f) => f.rel !== REPOSITORY && blankNonCode(f.src).match(DELETE_RE));
        // The three known files. Fewer means the scan went blind.
        expect(deleting.map((f) => f.rel).sort()).toEqual([
            'src/app-layer/usecases/diary-treatment.ts',
            'src/app-layer/usecases/farm-activity-correction.ts',
            'src/app-layer/usecases/journal.ts',
        ]);
        expect(deleting.flatMap((f) => uncoveredDeletes(f.src).map((d) => `${f.rel}: ${d}`))).toEqual([]);
        expect(deleting.flatMap((f) => deletesWithNoReread(f.src).map((d) => `${f.rel}: ${d}`))).toEqual([]);
    });

    it('nothing deletes one by raw SQL', () => {
        expect(files.filter((f) => RAW_DELETE_RE.test(f.src)).map((f) => f.rel)).toEqual([]);
    });

    it('the detector fires on a delete with no call, and on a second one that borrows the first', () => {
        const bad = `\nexport async function f() {\n  await db.logEntry.deleteMany({});\n}`;
        const good = `\nexport async function f() {\n  await undoEntryEffects(db, ctx, x);\n  await db.logEntry.deleteMany({});\n}`;
        const elsewhere = `${good}\nexport async function g() {\n  await db.logEntry.delete({});\n}`;
        const second = good.replace('\n}', '\n  await db.logEntry.deleteMany({});\n}');
        const commented = bad.replace('  await', '  // undoEntryEffects(db)\n  await');
        expect(uncoveredDeletes(good)).toEqual([]);
        expect(uncoveredDeletes(bad)).toHaveLength(1);
        expect(uncoveredDeletes(elsewhere)).toHaveLength(1);
        expect(uncoveredDeletes(second)).toHaveLength(1);
        expect(uncoveredDeletes(commented)).toHaveLength(1);

        const reread = good.replace('\n}', '\n  if (s) await relinkFieldHarvests(db, ctx, s);\n}');
        expect(deletesWithNoReread(reread)).toEqual([]);
        expect(deletesWithNoReread(good)).toHaveLength(1);
        // One re-read does not cover a delete that comes after it, nor another function's.
        expect(deletesWithNoReread(reread.replace('\n}', '\n  await db.logEntry.deleteMany({});\n}'))).toHaveLength(1);
        expect(deletesWithNoReread(`${good}${reread}`)).toHaveLength(1);
    });
});

/**
 * The image before 2026-12-24 returns nothing: it relied on the keys to refuse
 * the delete. So rolling the image back needs them back too, and the script
 * that does it is as much part of this rule as the call above.
 */
describe('rolling back past the migration refuses the delete again', () => {
    const NAME = '20261224120000_log_entry_delete_keeps_the_ledger';
    const down = fs.readFileSync(path.join(REPO_ROOT, 'deploy/rollback', `${NAME}.down.sql`), 'utf8');
    const statements = down
        .split('\n')
        .filter((l) => !l.startsWith('--'))
        .join(' ')
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);

    it.each(['StockTransaction', 'LotLink'])('puts the key of %s back without checking the rows already there', (table) => {
        const add = statements.filter((s) => s.startsWith(`ALTER TABLE "${table}" ADD CONSTRAINT`));
        expect(add).toHaveLength(1);
        expect(add[0]).toContain('REFERENCES "LogEntry"("id", "tenantId")');
        // Movements of an entry deleted since the migration name a row that is
        // gone, and can never be corrected: a validating key could not be added.
        expect(add[0]).toMatch(/NOT VALID$/);
    });

    it('is one transaction, and forgets its own migration so it can be applied again', () => {
        expect(statements[0]).toBe('BEGIN');
        expect(statements.at(-1)).toBe('COMMIT');
        expect(statements).toContain(`DELETE FROM "_prisma_migrations" WHERE "migration_name" = '${NAME}'`);
    });
});
