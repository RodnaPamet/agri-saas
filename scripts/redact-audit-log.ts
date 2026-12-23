#!/usr/bin/env tsx
/**
 * Redact personal values out of older audit rows, in the columns that are not
 * part of the hash chain. One-off and safe to repeat.
 *
 *   node dist/redact-audit-log.mjs                 count only, change nothing
 *   node dist/redact-audit-log.mjs --apply         rewrite, then verify chains
 *   node dist/redact-audit-log.mjs --tenant <id>   one farm (either mode)
 *
 * Prints counts, entity and action names and tenant ids; never a value.
 * Exits 1 if a chain verifies differently afterwards or the run fails.
 *
 * The work is in `scripts/audit/clean-stored-values.ts`; the operator steps in
 * `docs/runbooks/audit-log-cleanup.md`. Bundled by `scripts/build-worker.mjs`,
 * because the runtime image has no `tsx` and no `scripts/`.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { cleanStoredAuditValues } from './audit/clean-stored-values';

const USAGE = 'Usage: node dist/redact-audit-log.mjs [--apply] [--tenant <tenantId>]';

async function main(): Promise<number> {
    const args = process.argv.slice(2);
    let apply = false;
    let tenantId: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '--apply') apply = true;
        else if (args[i] === '--tenant' && args[i + 1] && !args[i + 1].startsWith('--')) tenantId = args[(i += 1)];
        else {
            // A mistyped flag must not fall back to a different kind of run.
            console.error(USAGE);
            return 2;
        }
    }

    // The owner connection: the application's role is meant to lose the right
    // to suspend a trigger, and this command should keep working when it does.
    const connectionString = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
    if (!connectionString) {
        console.error('DIRECT_DATABASE_URL is not set.');
        return 2;
    }
    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    try {
        const report = await cleanStoredAuditValues(client, { apply, tenantId });
        console.log(JSON.stringify(report, null, 2));
        if (!apply) console.log('Dry run: nothing was changed. Add --apply to rewrite.');
        if (report.chainsChanged.length > 0) {
            console.error('A chain verifies differently after this run. Stop and investigate.');
            return 1;
        }
        return 0;
    } finally {
        await client.$disconnect();
    }
}

main().then(
    (code) => process.exit(code),
    (err: unknown) => {
        // The error's class and code only: a query error can quote parameters.
        const { name, code } = err as { name?: string; code?: string };
        console.error(`Failed: ${name ?? 'Error'}${code ? ` ${code}` : ''}. Every committed batch stands; run it again.`);
        process.exit(1);
    },
);
