#!/usr/bin/env tsx
/**
 * The saved plant-protection diaries of erased farms, for the operator.
 *
 *   node dist/farm-diary.mjs                       list them
 *   node dist/farm-diary.mjs --write <id> <file>   write one out as a PDF
 *
 * Writing one is recorded in the platform audit chain. Whom it may be given to
 * is in docs/runbooks/farm-restore.md. Bundled by `scripts/build-worker.mjs`,
 * because the runtime image has no `tsx` and no `scripts/`.
 */
import 'dotenv/config';
import { writeFileSync } from 'node:fs';

import { listFarmDiaries, openFarmDiary } from '@/app-layer/usecases/farm-diary-archive';

const USAGE = 'Usage: node dist/farm-diary.mjs [--write <id> <file.pdf>]';
const day = (d: Date): string => d.toISOString().slice(0, 10);

async function main(): Promise<number> {
    const [flag, id, file, ...rest] = process.argv.slice(2);
    if (flag === undefined) {
        const diaries = await listFarmDiaries();
        for (const d of diaries) {
            console.log([
                d.id, d.farmName, `farm ${d.erasedFarmId}`, `deleted ${day(d.farmDeletedAt)}`, `kept until ${day(d.keepUntil)}`,
                `${d.treatmentCount} treatments`, `${d.fertilizingCount} fertilizings`,
                `${d.observationCount} observations`,
            ].join('\t'));
        }
        console.log(`${diaries.length} saved`);
        return 0;
    }
    if (flag !== '--write' || !id || !file || rest.length > 0) {
        console.error(USAGE);
        return 2;
    }
    const { pdf } = await openFarmDiary(id);
    // Refuses to replace a file, and leaves this one readable by its owner only.
    writeFileSync(file, pdf, { flag: 'wx', mode: 0o600 });
    console.log(`Wrote ${file} (${pdf.length} bytes)`);
    return 0;
}

main().then(
    (code) => process.exit(code),
    (err: unknown) => {
        // The error's class and code only: a query error can quote parameters.
        const { name, code } = err as { name?: string; code?: string };
        console.error(`Failed: ${name ?? 'Error'}${code ? ` ${code}` : ''}`);
        process.exit(1);
    },
);
