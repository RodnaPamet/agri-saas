/**
 * From the ready-made list (`bg_tr.sqlite`) to the file our server imports
 * (OD21, #3862). The columns are as that project's `build_bg_tr_index.py` makes
 * them; every company, number and person here is made up.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { isClosedStatus, readHeader, readLine } from '@/lib/company-register/format';
import { convertList } from '../../scripts/company-register/convert-list';
import { madeUpEiks } from '../helpers/eik';

const [A, B, C, D, E, F] = madeUpEiks(6);
const PERSON = 'ИМЕНКО ИЗМИСЛЕНОВ';
const NOW = new Date('2026-12-28T12:00:00Z');

let dir: string;
let list: string;
let out: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'company-list-'));
    mkdirSync(join(dir, 'raw'));
    list = join(dir, 'raw', 'bg_tr.sqlite');
    out = join(dir, 'companies.ndjson.gz');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Row = [uic: string, form: string | null, name: string, deed?: string | null, standing?: string, last?: string];
function make(rows: Row[], meta: Record<string, string> = {}) {
    const db = new DatabaseSync(list);
    db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE company (uic TEXT PRIMARY KEY, name TEXT, transliteration TEXT, legal_form TEXT,
            deed_status TEXT, status_class TEXT, last_entry TEXT, data TEXT NOT NULL)`);
    for (const [key, value] of Object.entries({ schema_version: '2', cut: '2026-11-30', files: '1779', ...meta })) {
        if (value !== '') db.prepare('INSERT INTO meta VALUES (?, ?)').run(key, value);
    }
    const add = db.prepare('INSERT INTO company VALUES (?, ?, NULL, ?, ?, ?, ?, ?)');
    for (const [uic, form, name, deed = 'N', standing = 'live', last = '2026-11-02'] of rows) {
        add.run(uic, name, form, deed, standing, last, `{"Managers":"${PERSON}"}`);
    }
    db.close();
}
const convert = (path = list, fewest = 1) => convertList(path, out, { now: NOW, fewest });
const lines = () => gunzipSync(readFileSync(out)).toString('utf8').trimEnd().split('\n');
const companies = (): Record<string, unknown[]> => Object.fromEntries(lines().slice(1, -1).map((l) => JSON.parse(l)).map(([eik, ...rest]) => [eik, rest]));

it('writes what the server reads: number, name, form, status and date, and no person', async () => {
    make([
        [A, 'EOOD', ' "ПРИМЕР \n  АГРО"\u00a0& КО '],
        [B, 'ET', PERSON],
        [C, 'SD', `${PERSON} И СИЕ`],
        [D, null, PERSON],
        [E, 'OOD', `ЕТ "${PERSON}"`],
        [F, 'K', 'ЗК ПРИМЕР', null],
    ]);
    const report = await convert();

    expect(companies()).toEqual({
        [A]: ['"ПРИМЕР АГРО" & КО', 'EOOD', 'N', '2026-11-02'],
        [F]: ['ЗК ПРИМЕР', 'K', null, '2026-11-02'],
    });
    expect(report).toMatchObject({ through: '2026-11-30', age: 28, files: 1779, companies: 2, leftOut: 4 });
    expect(Object.fromEntries(report.leftOutByForm)).toEqual({ ET: 1, SD: 1, '(none)': 1, OOD: 1 });
    expect(lines().join()).not.toContain('ИЗМИСЛЕНОВ');
    // The server's own reader takes every line.
    expect(readHeader(lines()[0])).toEqual({ through: '2026-11-30' });
    expect(lines().slice(1).map((l, i) => readLine(l, i + 2)).at(-1)).toEqual({ companies: 2 });
});

it('keeps a closed company recognisable, also one struck off while its file says N or E', async () => {
    make([
        [A, 'EOOD', 'ЕДНО', 'C', 'terminal'], [B, 'EOOD', 'ДВЕ', 'L', 'terminal'],
        [C, 'EOOD', 'ТРИ', 'N', 'terminal'], [D, 'EOOD', 'ЧЕТИРИ', 'E', 'terminal'],
        [E, 'EOOD', 'ПЕТ', 'N', 'pending'], [F, 'EOOD', 'ШЕСТ', 'E', 'live'],
    ]);
    await convert();
    const status = Object.fromEntries(Object.entries(companies()).map(([eik, [, , s]]) => [eik, s]));
    expect(status).toEqual({ [A]: 'C', [B]: 'L', [C]: 'C', [D]: 'C', [E]: 'N', [F]: 'E' });
    expect(Object.values(status).filter((s) => isClosedStatus(s as string))).toHaveLength(4);
});

it('takes the list packed, and leaves no unpacked copy behind', async () => {
    make([[A, 'EOOD', 'ФИРМА']]);
    const packed = `${list}.gz`;
    writeFileSync(packed, gzipSync(readFileSync(list)));
    rmSync(list);
    await convert(packed);
    expect(Object.keys(companies())).toEqual([A]);

    await expect(convert(packed, 2)).rejects.toThrow('only 1 companies');
    // Nothing else is there: only an empty folder can be removed like this.
    rmSync(packed);
    expect(() => rmdirSync(join(dir, 'raw'))).not.toThrow();
});

describe('refuses, and the earlier result stays', () => {
    it.each<[string, Record<string, string>, Row[], string]>([
        ['another layout', { schema_version: '3' }, [], 'not in layout 2'],
        ['no layout', { schema_version: '' }, [], 'not in layout 2'],
        ['no last day', { cut: '' }, [], 'up to which day'],
        ['a last day that is not one', { cut: PERSON }, [], 'up to which day'],
        ['a last day still to come', { cut: '2026-12-29' }, [], 'has not come yet'],
        ['an entry after the last day', {}, [[B, 'EOOD', 'ФИРМА', 'N', 'live', '2026-12-01']], 'later than the day'],
        ['a state nobody has seen', {}, [[B, 'EOOD', PERSON, 'N', PERSON]], 'does not know'],
    ])('%s', async (_what, meta, more, why) => {
        make([[A, 'EOOD', 'ФИРМА'], ...more], meta);
        writeFileSync(out, 'earlier');
        const failure = await convert().catch((err: Error) => err) as Error;
        expect(failure.message).toContain(why);
        expect(failure.message).not.toContain('ИЗМИСЛЕНОВ');
        expect(readFileSync(out, 'utf8')).toBe('earlier');
        expect(existsSync(`${out}.partial`)).toBe(false);
    });

    it('far too few companies, by the limit an operator gets', async () => {
        make([[A, 'EOOD', 'ФИРМА']]);
        await expect(convertList(list, out, { now: NOW })).rejects.toThrow('at least 900000');
        expect(existsSync(out)).toBe(false);
    });

    it('a file that is not a list at all', async () => {
        writeFileSync(list, `<html>${PERSON}</html>`.repeat(100));
        await expect(convert()).rejects.toThrow(/^file is not a database$/);
        expect(existsSync(out)).toBe(false);
    });
});
