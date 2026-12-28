#!/usr/bin/env tsx
/**
 * After a restore: apply again the deletions made after the recovery point.
 *
 *   node dist/reapply-deletions.mjs --dir <folder> --since <instant> [--until <instant>] [--write [--worker-is-stopped]]
 *
 * `--dir` is a copy of the ledger bucket's `deletions/` folder: the application's
 * own key cannot read the bucket, so the operator downloads it. Without
 * `--write` nothing changes. The step is in docs/backup-restore.md; bundled by
 * `scripts/build-worker.mjs`, because the runtime image has no `tsx`.
 *
 * It is for a restored copy that nobody uses yet. On the live database it could
 * put back a request the person has withdrawn since, so `--write` refuses while
 * the worker's heartbeat is fresh or cannot be read. `--worker-is-stopped` is
 * the operator's word that it is stopped.
 *
 * Exit: 0 done, 1 something was not applied, not readable or needs a person to
 * look at it, 2 refused: wrong arguments, a folder
 * with no records in it, or a worker that may be running.
 */
import 'dotenv/config';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { workerHeartbeatCapability } from '@/app-layer/jobs/worker-heartbeat-capability';
import { WORKER_HEARTBEAT_TTL_SECONDS } from '@/app-layer/jobs/worker-heartbeat';
import { applyReapplyStep, findUnconfirmedFarms, findUnconfirmedRequests, planReapply } from '@/app-layer/usecases/deletion-reapply';
import { parseLedgerEvent, TAKES_BACK, type DeletionLedgerEvent } from '@/lib/privacy/deletion-ledger';
import { getRedis } from '@/lib/redis';
import { env } from '@/env';

const USAGE = 'Usage: node dist/reapply-deletions.mjs --dir <folder> --since <2026-12-21T09:30:00Z> [--until <instant>] [--write [--worker-is-stopped]]';

/**
 * A deletion is dated inside its transaction and committed a moment later, so
 * one dated just before the recovery point can be missing from the copy.
 */
const COMMIT_LAG_MS = 2 * 60_000;

/** With its zone: a time without one would be read in the container's. */
function instant(text: string | undefined): Date | null {
    if (!text || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(text)) return null;
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? null : d;
}

function usage(message: string): number {
    console.error(`${message}\n${USAGE}`);
    return 2;
}

function options() {
    try {
        return parseArgs({
            options: {
                dir: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' },
                write: { type: 'boolean', default: false },
                'worker-is-stopped': { type: 'boolean', default: false },
            },
        }).values;
    } catch {
        return null;
    }
}

/** Host and name only: the address also carries the password. */
function databaseName(): string {
    try {
        const u = new URL(env.DATABASE_URL ?? '');
        return `${u.host}${u.pathname}`;
    } catch {
        return 'unknown';
    }
}

/** Why `--write` may not run now, or null. */
async function whyNotNow(): Promise<string | null> {
    const beat = await workerHeartbeatCapability(getRedis());
    if (beat.state === 'stale') return null;
    const minutes = WORKER_HEARTBEAT_TTL_SECONDS / 60;
    return (beat.state === 'beating'
        ? `The worker finished a job ${beat.ageSeconds} s ago, so this may be the live database.`
        : 'Redis did not say whether the worker is running.')
        + ` Stop app and worker, and run this once the worker has been stopped for ${minutes} minutes.`
        + ' If you know that it is stopped, add --worker-is-stopped.';
}

async function main(): Promise<number> {
    console.log(`Database: ${databaseName()}`);
    const values = options();
    if (!values) return usage('Unknown or incomplete option.');
    const since = instant(values.since);
    const until = values.until === undefined ? null : instant(values.until);
    if (!values.dir || !since || (values.until !== undefined && !until)) {
        return usage('--dir and --since are required, and a time needs its zone.');
    }
    if (!statSync(values.dir, { throwIfNoEntry: false })?.isDirectory()) return usage(`Not a folder: ${values.dir}`);

    if (values.write && !values['worker-is-stopped']) {
        const reason = await whyNotNow();
        if (reason) {
            console.error(`REFUSED, nothing was changed. ${reason}`);
            return 2;
        }
    }

    const files = readdirSync(values.dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json'));
    const all: DeletionLedgerEvent[] = [];
    let unreadable = 0;
    for (const f of files) {
        const event = parseLedgerEvent(readFileSync(path.join(values.dir, f), 'utf8'));
        if (event) all.push(event);
        else {
            unreadable += 1;
            console.error(`NOT READABLE\t${f}`);
        }
    }
    // An empty folder is a wrong path far more often than a quiet month.
    if (all.length === 0) return usage(`No deletion records in ${values.dir}.`);

    const newest = new Date(Math.max(...all.map((e) => e.at.getTime())));
    const from = since.getTime() - COMMIT_LAG_MS;
    // Whatever its time: a farm given back is dated by its row's last change,
    // which an operator writes by hand, and a window that ends between a deletion
    // and its taking back would apply only the first.
    const events = all.filter((e) => TAKES_BACK.includes(e.kind) || (e.at.getTime() > from && (!until || e.at <= until)));
    console.log(`${all.length} records, the newest from ${newest.toISOString()}; ${events.length} in the window`);

    const plan = await planReapply(events);
    let failed = 0;
    for (const step of plan.steps) {
        if (!values.write) {
            console.log(`would ${step.do}\t${step.id}`);
            continue;
        }
        try {
            await applyReapplyStep(step);
            console.log(`${step.do}\t${step.id}`);
        } catch (err) {
            failed += 1;
            // The error's kind only: a query error can quote a row.
            const { name, code, reason } = err as { name?: string; code?: string; reason?: string };
            console.error(`FAILED ${step.do}\t${step.id}\t${[name ?? 'Error', code, reason].filter(Boolean).join(' ')}`);
        }
    }
    // After the steps, and without the accounts they are about.
    const planned = new Set(plan.steps.map((s) => s.id));
    const people = (await findUnconfirmedRequests(all)).filter((id) => !planned.has(id));
    const farms = (await findUnconfirmedFarms(all)).filter((id) => !planned.has(id));
    for (const id of people) console.log(`CHECK pending request the record does not know\t${id}`);
    for (const id of farms) console.log(`CHECK deleted farm the record does not know\t${id}`);
    const toCheck = people.length + farms.length;

    console.log(
        `${values.write ? 'applied' : 'to apply'}: ${plan.steps.length - failed}, failed: ${failed}, `
        + `already done: ${plan.alreadyDone}, not in this database: ${plan.notThere}, unreadable: ${unreadable}, `
        + `to check by hand: ${toCheck}`,
    );
    if (!values.write) console.log('DRY RUN: nothing was changed. Add --write to apply.');
    return failed > 0 || unreadable > 0 || toCheck > 0 ? 1 : 0;
}

main().then(
    (code) => process.exit(code),
    (err: unknown) => {
        const { name, code } = err as { name?: string; code?: string };
        console.error(`Failed: ${name ?? 'Error'}${code ? ` ${code}` : ''}`);
        process.exit(1);
    },
);
