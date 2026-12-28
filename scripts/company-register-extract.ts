/**
 * Make the company-name file the server imports (docs/runbooks/company-register.md),
 * from the ready-made list or from a folder of the register's own daily files:
 *
 *     npx tsx scripts/company-register-extract.ts bg_tr.sqlite.gz companies.ndjson.gz
 *     npx tsx scripts/company-register-extract.ts <folder with .xml or .xml.gz> companies.ndjson.gz
 *
 * Run it on your own computer, not on the server: both sources are large and
 * list people. The file it writes holds companies only.
 */
import { stat } from 'node:fs/promises';

import { convertList } from './company-register/convert-list';
import { extractCompanies } from './company-register/extract';
import type { WriteReport } from './company-register/write';

async function fromFolder(dir: string, out: string): Promise<WriteReport> {
    const r = await extractCompanies(dir, out);
    console.log(`${r.files} files, ${r.from} to ${r.through}${r.repeated ? ` (${r.repeated} repeated, skipped)` : ''}`);
    if (r.ignored.length > 0) console.log(`${r.ignored.length} files were not read, only .xml and .xml.gz are: ${r.ignored.slice(0, 5).join(', ')}`);
    for (const [a, b] of r.gaps) console.log(`No file between ${a} and ${b}: check that none is missing`);
    return r;
}

async function fromList(list: string, out: string): Promise<WriteReport> {
    const r = await convertList(list, out);
    console.log(`The list goes up to ${r.through}, ${r.age} days ago, from ${r.files} of the register's files`);
    return r;
}

async function main(): Promise<number> {
    const [from, out, ...rest] = process.argv.slice(2);
    if (!from || !out || rest.length > 0) {
        console.error('Usage: npx tsx scripts/company-register-extract.ts <bg_tr.sqlite.gz | folder> <companies.ndjson.gz>');
        return 2;
    }
    const r = await ((await stat(from)).isDirectory() ? fromFolder : fromList)(from, out);
    console.log(`${r.companies} companies written, ${r.leftOut} left out (sole traders, partnerships and others)`);
    if (r.leftOut > 0) console.log(`Left out by legal form: ${r.leftOutByForm.map(([form, n]) => `${form} ${n}`).join(', ')}`);
    console.log(`${out}: ${(r.bytes / 1e6).toFixed(1)} MB`);
    return 0;
}

main().then(
    (code) => process.exit(code),
    (err: unknown) => {
        console.error(`Failed: ${err instanceof Error ? err.message : 'error'}. Nothing was written.`);
        process.exit(1);
    },
);
