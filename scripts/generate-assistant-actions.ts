#!/usr/bin/env tsx
/**
 * `src/lib/assistant/actions` → `src/generated/assistant-actions.json`.
 *
 *   npm run assistant-actions:generate    # write
 *   npm run assistant-actions:check       # exit 1 on drift
 *
 * The list is TypeScript because it is written by hand and checked by the
 * compiler. The phone cannot read TypeScript, so it copies this JSON into its
 * own repository, as it does with `route-inventory.json`.
 *
 * `--check` is what CI runs. It never writes, so an action somebody added
 * without regenerating is a red step and not a silent diff.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ASSISTANT_ACTIONS } from '../src/lib/assistant/actions';
import { appHandlers } from './lib/app-surface';
import { ROOT } from './lib/page-routes';

const TARGET_REL = 'src/generated/assistant-actions.json';
// Same seam as `generate-page-routes.ts`, and never printed for its reason.
const TARGET = process.env.ASSISTANT_ACTIONS_TARGET
    ? path.resolve(process.env.ASSISTANT_ACTIONS_TARGET)
    : path.join(ROOT, TARGET_REL);

const README = [
    'Everything the app can do, one entry per action. GENERATED: do not edit.',
    'Source: src/lib/assistant/actions. Regenerate: npm run assistant-actions:generate.',
    'What each field means: src/lib/assistant/actions/types.ts.',
    'A key is permanent. It is never renamed and never used again for something else.',
];

if (ASSISTANT_ACTIONS.length === 0) {
    console.error('::error::the action list is empty — refusing to write it.');
    process.exit(1);
}

// The guard explains this at length. Here it only stops a list with a dead
// route in it from being handed to the phone.
const { writes, downloads } = appHandlers();
const served = new Set([...writes, ...downloads].map((h) => h.key));
const dead = ASSISTANT_ACTIONS.flatMap((a) => a.covers.filter((c) => !served.has(c)).map((c) => `${a.key}: ${c}`));
if (dead.length > 0) {
    console.error(`::error::${dead.length} route(s) in the action list are not in src/app:\n${dead.join('\n')}`);
    process.exit(1);
}

// Code-unit order, never `localeCompare`: two machines must write the same
// bytes (see `generate-route-inventory.ts`).
const actions = [...ASSISTANT_ACTIONS].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
const rendered = `${JSON.stringify({ _README: README, actions }, null, 2)}\n`;

if (process.argv.includes('--check')) {
    let current = '';
    try {
        current = readFileSync(TARGET, 'utf8');
    } catch {
        console.error('::error::assistant-actions.json is MISSING. Run `npm run assistant-actions:generate`.');
        process.exit(1);
    }
    if (current !== rendered) {
        console.error(
            '::error::assistant-actions.json is STALE against src/lib/assistant/actions. '
                + 'Run `npm run assistant-actions:generate` and commit the result.',
        );
        process.exit(1);
    }
    console.log(`[assistant-actions] in sync — ${actions.length} action(s)`);
    process.exit(0);
}

writeFileSync(TARGET, rendered, 'utf8');
console.log(
    `[assistant-actions] wrote ${actions.length} action(s) to `
        + (process.env.ASSISTANT_ACTIONS_TARGET ? 'the ASSISTANT_ACTIONS_TARGET override' : TARGET_REL),
);
