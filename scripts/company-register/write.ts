/**
 * The writing half that both sources share: the companies that may be kept go
 * into the file the server imports, and the rest are counted.
 */
import { createWriteStream } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

import {
    companyLine, headerLine, lastLine, mayKeepCompany, type CompanyRecord,
} from '../../src/lib/company-register/format';

export const oneSpace = (text: string): string => text.trim().replace(/\s+/g, ' ');

/** The Bulgarian day, as YYYY-MM-DD. */
export const dayOf = (at: Date): string => at.toLocaleDateString('sv-SE', { timeZone: 'Europe/Sofia' });

/** Only what looks like one of the register's codes is repeated: anything else could be a name. */
const codeOf = (legalForm: string): string =>
    legalForm === '' ? '(none)' : /^[A-Za-z_]{1,12}$/.test(legalForm) ? legalForm : '(not a code)';

export interface WriteReport {
    companies: number;
    leftOut: number;
    /** How many of those by the register's code for the legal form, most first. */
    leftOutByForm: [string, number][];
    bytes: number;
}

/** Writes `out` whole or not at all: whatever was there before survives a failure. */
export async function writeCompanies(
    out: string, header: { through: string; files: number }, companies: Iterable<CompanyRecord>,
): Promise<WriteReport> {
    let kept = 0;
    let leftOut = 0;
    const byForm = new Map<string, number>();
    function* lines(): Generator<string> {
        yield `${headerLine(header)}\n`;
        for (const company of companies) {
            if (!mayKeepCompany(company)) {
                const code = codeOf(company.legalForm);
                byForm.set(code, (byForm.get(code) ?? 0) + 1);
                leftOut += 1;
                continue;
            }
            kept += 1;
            yield `${companyLine(company)}\n`;
        }
        yield `${lastLine(kept)}\n`;
    }
    const partial = `${out}.partial`;
    try {
        await pipeline(Readable.from(lines()), createGzip({ level: 9 }), createWriteStream(partial));
        await rename(partial, out);
    } finally {
        await rm(partial, { force: true });
    }
    return {
        companies: kept, leftOut, leftOutByForm: [...byForm].sort((a, b) => b[1] - a[1]), bytes: (await stat(out)).size,
    };
}
