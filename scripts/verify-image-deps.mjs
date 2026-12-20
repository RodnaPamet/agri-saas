#!/usr/bin/env node
/**
 * Assert the RUNTIME IMAGE does not carry test tooling.
 *
 * Runs INSIDE the built image in CI, beside `verify-image-patches.mjs`, and
 * for the same reason that one exists: a Dockerfile-shape assertion is a
 * proxy for what shipped, and this is not. The failure it guards against
 * already happened once — `Dockerfile`'s prune comment listed `playwright`
 * among the packages it removed, and it had never removed it.
 *
 * WHY THE PRUNE CANNOT DO THIS (#801)
 *
 * `@playwright/test` sits in devDependencies, but `next` declares it as an
 * OPTIONAL peerDependency, so npm resolves the chain through a PRODUCTION
 * edge and marks every node `dev: false`. `npm prune --omit=dev` is then
 * correct to keep it — by the lockfile's graph it IS a production
 * dependency. The removal has to be explicit, and therefore has to be
 * checked, because an explicit `rm` is exactly the kind of line a later
 * refactor drops.
 *
 * WHY A POSITIVE CONTROL IS MANDATORY
 *
 * "Directory absent" is the same observation as "I am looking in the wrong
 * place". A check that resolves the wrong `node_modules` — or an empty one —
 * would report a clean image forever, and it would fail TOWARD green, which
 * is the failure direction this repo keeps finding. So every run also
 * asserts that packages which MUST be present are present. If the controls
 * are missing, the tree is wrong and the absence proves nothing.
 *
 * Usage:  node verify-image-deps.mjs [rootDir]
 *         (rootDir defaults to /app, the image's WORKDIR)
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Test tooling that must never reach the runtime image. */
const BANNED = [
    'playwright',
    'playwright-core',
    '@playwright/test',
    '@axe-core/playwright',
];

/**
 * Packages the runtime genuinely needs. Their presence proves we resolved a
 * real production tree, so a BANNED miss is a real absence rather than an
 * empty directory.
 */
const REQUIRED = ['next', 'react', 'react-dom', '@prisma/client'];

const root = process.argv[2] ?? '/app';
const modules = join(root, 'node_modules');

const fail = (msg) => {
    console.error(`[verify-image-deps] FAIL: ${msg}`);
    process.exitCode = 1;
};

if (!existsSync(modules)) {
    fail(`no node_modules at ${modules} — cannot verify anything`);
    process.exit(1);
}

// ── Positive control first: prove the tree is real. ──────────────────
const missingControls = REQUIRED.filter((p) => !existsSync(join(modules, p)));
if (missingControls.length > 0) {
    fail(
        `positive control missing (${missingControls.join(', ')}) at ${modules}. ` +
            'The tree is wrong, so an absence of banned packages proves nothing.',
    );
    process.exit(1);
}
console.log(
    `[verify-image-deps] control OK — ${REQUIRED.length} required packages present in ${modules}`,
);

// ── The actual assertion. ────────────────────────────────────────────
const present = BANNED.filter((p) => existsSync(join(modules, p)));
if (present.length > 0) {
    fail(
        `test tooling shipped in the runtime image: ${present.join(', ')}.\n` +
            '  The Dockerfile removes these explicitly after `npm prune --omit=dev`,\n' +
            '  because next declares @playwright/test as an optional peerDependency\n' +
            '  and the prune therefore cannot. Restore that `rm -rf` (see #801).',
    );
    process.exit(1);
}

// `@playwright` may survive as an empty scope directory; that is not a
// finding, but a scope with contents is.
const scope = join(modules, '@playwright');
if (existsSync(scope) && readdirSync(scope).length > 0) {
    fail(`@playwright scope is non-empty: ${readdirSync(scope).join(', ')}`);
    process.exit(1);
}

/**
 * #2582 — `onnxruntime-node` carried ~220 MB of darwin/win32 binaries that
 * exhausted the publish runner, and the Dockerfile pruned them. The package
 * itself was removed with `ai/vision/` in the P10.8 follow-ups (owner ruling
 * 2026-12-20), so the prune went too and the property is now stronger: the
 * package is ABSENT. Its return — a stale lockfile, a re-added dependency —
 * would bring the 329 MB back with no prune in front of it, so it fails here
 * rather than on the runner's disk. `REQUIRED` above is the positive control.
 */
if (existsSync(join(modules, 'onnxruntime-node'))) {
    fail(
        'onnxruntime-node is in the image — it was removed with ai/vision/, and the ' +
            'Dockerfile no longer prunes its ~220 MB of darwin/win32 binaries (#2582).',
    );
    process.exit(1);
}

console.log(`[verify-image-deps] OK — none of [${BANNED.join(', ')}] present`);
