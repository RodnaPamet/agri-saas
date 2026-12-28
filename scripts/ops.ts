#!/usr/bin/env tsx
/**
 * Read-only lookups for the operator, shipped in the runtime image (#3832).
 *
 *   node dist/ops.mjs lookup-suspended --email <address>
 *
 * Prints the account id and the reason of the latest suspension, and nothing
 * else: never the address, and never an error's text, which can quote one.
 * Exit code 0 when both were found, 1 when they were not, 2 for a wrong call.
 *
 * Used by docs/runbooks/suspended-erasure-cancel.md. Bundled by
 * `scripts/build-ops.mjs`, because the runtime image has no `tsx` and no
 * `scripts/`.
 */
import { config as loadEnvFile } from 'dotenv';

// Quiet: dotenv would otherwise announce itself on stdout.
loadEnvFile({ quiet: true });

const SUBCOMMANDS = ['lookup-suspended'] as const;
const USAGE = 'Usage: node dist/ops.mjs lookup-suspended --email <address>';

async function lookupSuspended(args: string[]): Promise<number> {
    const [flag, email, ...rest] = args;
    if (flag !== '--email' || !email?.includes('@') || rest.length > 0) {
        console.error(USAGE);
        return 2;
    }
    const { lookupSuspendedAccount } = await import('@/app-layer/usecases/suspended-account-lookup');
    const result = await lookupSuspendedAccount(email);
    if (result.found === 'no-account') {
        console.error('No account is registered with this address.');
        return 1;
    }
    if (result.found === 'not-suspended') {
        console.error('This account is not suspended.');
        return 1;
    }
    console.log(`account: ${result.userId}`);
    if (result.reason === null) {
        console.error('No readable reason is recorded for this suspension.');
        return 1;
    }
    console.log(`reason: ${result.reason}`);
    return 0;
}

async function main(): Promise<number> {
    const [command, ...args] = process.argv.slice(2);
    if (!(SUBCOMMANDS as readonly string[]).includes(command)) {
        console.error(USAGE);
        return 2;
    }
    // The app's logger writes to stdout. Set before anything that builds it is
    // loaded, which is why the lookup above is imported when it is needed.
    process.env.LOG_LEVEL = 'silent';
    return lookupSuspended(args);
}

main().then(
    (code) => process.exit(code),
    (err: unknown) => {
        const { name, code } = err as { name?: string; code?: string };
        console.error(`Failed: ${name ?? 'Error'}${code ? ` ${code}` : ''}`);
        process.exit(1);
    },
);
