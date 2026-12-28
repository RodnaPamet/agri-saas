#!/usr/bin/env tsx
/**
 * Our copy of the Търговски регистър's company names, for the operator
 * (docs/runbooks/company-register.md).
 *
 *   node dist/company-register.mjs status                    what we hold
 *   node dist/company-register.mjs import <file> [--force]   replace it
 *
 * The file is made elsewhere, by `scripts/company-register-extract.ts`. Bundled
 * by `scripts/build-worker.mjs`, because the runtime image has no `tsx` and no
 * `scripts/`.
 */
import 'dotenv/config';

import { companyRegisterStatus, importCompanyRegister } from '@/app-layer/usecases/company-register-import';
import { CompanyFileError } from '@/lib/company-register/format';

const USAGE = 'Usage: node dist/company-register.mjs status | import <companies.ndjson.gz> [--force]';

let imported = false;

async function main(): Promise<number> {
    const [command, file, ...flags] = process.argv.slice(2);
    const importing = command === 'import' && file && !file.startsWith('--') && flags.every((f) => f === '--force');
    if (!importing && !(command === 'status' && file === undefined)) {
        console.error(USAGE);
        return 2;
    }
    if (importing) {
        const r = await importCompanyRegister(file, { force: flags.includes('--force') });
        imported = true;
        console.log(`Imported ${r.companies} companies, up to ${r.through}: ${r.changed} new or changed, ${r.removed} removed.`);
        console.log(`${r.claims} unconfirmed claims matched a company.`);
    }
    const s = await companyRegisterStatus();
    console.log(`We hold ${s.companies} companies, the latest from ${s.latest ?? 'never'}; ${(s.bytes / 1e6).toFixed(0)} MB.`);
    return 0;
}

main().then(
    (code) => process.exit(code),
    (err: unknown) => {
        // A database error can quote a row, so only its class and code.
        const { name, code, message } = err as { name?: string; code?: string; message?: string };
        const why = err instanceof CompanyFileError ? `${code}: ${message}` : `${name ?? 'Error'}${code ? ` ${code}` : ''}`;
        console.error(`Failed: ${why}. ${imported ? 'The import itself was done.' : 'The names we held before are unchanged.'}`);
        process.exit(1);
    },
);
