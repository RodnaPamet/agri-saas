/**
 * Reads the ready-made list of the public project StephenAbbott/opencheck
 * (`bg_tr.sqlite`, the same register's daily files already replayed) and writes
 * the small file the server imports.
 *
 * What a column means stands in that project's `build_bg_tr_index.py`. Its
 * `data` column names managers, partners and owners, so it is never selected.
 *
 * The list is a stranger's download: nothing from it is run, it is opened for
 * reading only, and no message repeats what is in it.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { isClosedStatus, type CompanyRecord } from '../../src/lib/company-register/format';

import { dayOf, oneSpace, writeCompanies, type WriteReport } from './write';

/** Their number for the layout of the table. Another one means: read their builder again first. */
const SCHEMA_VERSION = '2';

/** The list held 1,035,812 companies on 30 November 2026, and none ever leaves it. */
const FEWEST_COMPANIES = 900_000;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface ConvertReport extends WriteReport {
    /** The day of the last entry in the list. */
    through: string;
    /** How many days ago that was. */
    age: number;
    files: number;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * Converts `list` (`.sqlite` or `.sqlite.gz`) into `out`. A packed list is
 * unpacked into a new folder beside it, which is removed again.
 */
export async function convertList(
    list: string, out: string, { now = new Date(), fewest = FEWEST_COMPANIES } = {},
): Promise<ConvertReport> {
    if (!list.endsWith('.gz')) return convert(list, out, now, fewest);
    const folder = await mkdtemp(join(dirname(list), 'unpacked-'));
    try {
        const unpacked = join(folder, 'list.sqlite');
        await pipeline(createReadStream(list), createGunzip(), createWriteStream(unpacked));
        return await convert(unpacked, out, now, fewest);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
}

async function convert(path: string, out: string, now: Date, fewest: number): Promise<ConvertReport> {
    // Here and not at the top: Node says «experimental» as soon as it is loaded.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        // The file's own schema may not call a function with side effects.
        db.exec('PRAGMA trusted_schema = OFF');
        const meta = new Map(db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, text(row.value)]));
        if (meta.get('schema_version') !== SCHEMA_VERSION) {
            throw new Error(`the list is not in layout ${SCHEMA_VERSION}, the one this was written for`);
        }
        const through = meta.get('cut') ?? '';
        if (!DAY.test(through) || Number.isNaN(Date.parse(through))) throw new Error('the list does not say up to which day it goes');
        const today = dayOf(now);
        if (through > today) throw new Error('the list says it goes up to a day that has not come yet');
        const { n } = db.prepare('SELECT count(*) AS n FROM company').get() as { n: number };
        if (n < fewest) throw new Error(`the list holds only ${n} companies, and at least ${fewest} are expected`);

        const rows = db.prepare('SELECT uic, name, legal_form, deed_status, status_class, last_entry FROM company').iterate();
        function* companies(): Generator<CompanyRecord> {
            for (const row of rows) {
                const status = text(row.deed_status) || null;
                const standing = text(row.status_class);
                if (!['live', 'pending', 'terminal'].includes(standing)) throw new Error('the list has a company in a state this does not know');
                const asOf = text(row.last_entry);
                if (asOf > through) throw new Error('the list has an entry later than the day it says it goes up to');
                yield {
                    eik: text(row.uic),
                    name: oneSpace(text(row.name)),
                    legalForm: text(row.legal_form),
                    // «terminal» is a closed file or a company struck off, and a
                    // struck-off one can still say N or E. C is the register's «closed».
                    status: standing === 'terminal' && !isClosedStatus(status) ? 'C' : status,
                    asOf,
                };
            }
        }
        const files = Number(meta.get('files')) || 0;
        const age = Math.round((Date.parse(today) - Date.parse(through)) / 86_400_000);
        return { through, age, files, ...await writeCompanies(out, { through, files }, companies()) };
    } finally {
        db.close();
    }
}
