/**
 * Make the company-name file the server imports, from the Търговски регистър's
 * daily files (docs/runbooks/company-register.md):
 *
 *     npx tsx scripts/company-register-extract.ts <folder with .xml or .xml.gz> companies.ndjson.gz
 *
 * Run it on your own computer, not on the server: the register's files are large
 * and list people. The file it writes holds companies only.
 */
import { extractCompanies } from './company-register/extract';

async function main(): Promise<number> {
    const [dir, out, ...rest] = process.argv.slice(2);
    if (!dir || !out || rest.length > 0) {
        console.error('Usage: npx tsx scripts/company-register-extract.ts <folder> <companies.ndjson.gz>');
        return 2;
    }
    const r = await extractCompanies(dir, out);
    console.log(`${r.files} files, ${r.from} to ${r.through}${r.repeated ? ` (${r.repeated} repeated, skipped)` : ''}`);
    console.log(`${r.companies} companies written, ${r.leftOut} left out (sole traders, partnerships and others)`);
    if (r.leftOut > 0) console.log(`Left out by legal form: ${r.leftOutByForm.map(([form, n]) => `${form} ${n}`).join(', ')}`);
    if (r.ignored.length > 0) console.log(`${r.ignored.length} files were not read, only .xml and .xml.gz are: ${r.ignored.slice(0, 5).join(', ')}`);
    for (const [a, b] of r.gaps) console.log(`No file between ${a} and ${b}: check that none is missing`);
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
