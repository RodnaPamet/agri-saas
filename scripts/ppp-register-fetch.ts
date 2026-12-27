/**
 * Get the БАБХ register of authorised plant protection products as a file to look
 * at and then upload (#4037):
 *
 *     npx tsx scripts/ppp-register-fetch.ts register.csv
 *
 * From БАБХ's own public register (bfsa.egov.bg → Регистри → Продукти за
 * растителна защита), with the public login its link carries. Run by hand: a
 * register is replaced deliberately, on a known day, and never by a schedule
 * (owner, 2026-10-20). It writes a file and nothing else.
 *
 * If it stops at «unable to verify the first certificate»: on 2026-12-27 their
 * server sent the wrong intermediate certificate. Get the one its own certificate
 * names under «CA Issuers», check it with `openssl verify` against the usual
 * roots, and pass it in NODE_EXTRA_CA_CERTS. Never turn the check off.
 *
 * The export cuts long cells, and a crop named after the cut would read as one the
 * product is not for. The register's crop filter reads the whole text, so each of
 * our crops is asked for once and written beside the use it was found in.
 */
import { writeFileSync } from 'fs';

import { CROPS_COLUMN, isUseRow, rowKey } from '../src/lib/agro/ppp-register-bfsa';
import { splitDelimited } from '../src/lib/agro/ppp-register-parse';
import { cropsOfUse, readsApart, registerCrop } from '../src/lib/agro/register-crops';

const SERVER = 'https://public-iisr.bfsa.bg/jasperserver';
const REPORT = '/public/pest/register_1_a';
/** One request at a time, with a rest between them: it is somebody else's server. */
const REST_MS = 1500;

async function main(): Promise<void> {
    const out = process.argv[2];
    if (!out) throw new Error('Usage: npx tsx scripts/ppp-register-fetch.ts <file.csv>');
    const login = await fetch(`${SERVER}/rest_v2/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'j_username=public&j_password=public',
    });
    const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const get = async (path: string): Promise<string> => {
        const res = await fetch(`${SERVER}${path}`, { headers: { cookie, accept: 'application/json, text/csv, */*' } });
        if (!res.ok) throw new Error(`${path}: ${res.status}`);
        return res.text();
    };
    const table = async (crop?: string) => {
        const query = new URLSearchParams({ userLocale: 'bg_BG', ignorePagination: 'true', year: '~NOTHING~', ...(crop ? { kultura: crop } : {}) });
        return splitDelimited(await get(`/rest_v2/reports${REPORT}.csv?${query.toString()}`), ',');
    };

    const all = await table();
    const uses = all.filter(isUseRow).length;
    const controls = JSON.parse(await get(`/rest_v2/reports${REPORT}/inputControls`)) as {
        inputControl: { id: string; state: { options?: { value: string }[] } }[];
    };
    const listed = (controls.inputControl.find((c) => c.id === 'kultura')?.state.options ?? []).map((o) => o.value)
        .filter((name) => registerCrop(name) !== null);
    console.log(`${uses} uses; asking for ${listed.length} of the register's crop names`);

    const found = new Map<string, Set<string>>();
    for (const name of listed) {
        await new Promise((resolve) => setTimeout(resolve, REST_MS));
        const rows = (await table(name)).filter(isUseRow);
        // A name the filter does not know returns everything.
        if (rows.length >= uses) throw new Error(`The filter ignored «${name}»: nothing it says can be trusted.`);
        const crop = registerCrop(name)!;
        for (const row of rows) {
            // It searches letters, not words: «ръж» finds the rust as well.
            if (!readsApart(crop) && !cropsOfUse(rowKey(row).text).named.includes(crop)) continue;
            const key = rowKey(row).key;
            found.set(key, (found.get(key) ?? new Set()).add(crop));
        }
        console.log(`${name}: ${rows.length}`);
    }
    const quote = (cell: string) => (/[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell);
    const lines = all.map((row) => [...row, isUseRow(row) ? [...(found.get(rowKey(row).key) ?? [])].join('; ') || '-' : CROPS_COLUMN]);
    writeFileSync(out, lines.map((row) => row.map(quote).join(',')).join('\n'));
    console.log(`Written: ${out}. Look at it, then upload it from the platform's admin.`);
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error, error instanceof Error && error.cause ? error.cause : '');
    process.exitCode = 1;
});
