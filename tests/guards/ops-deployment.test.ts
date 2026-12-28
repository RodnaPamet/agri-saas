/**
 * The operator's lookup command reaches the runtime image (#3832).
 *
 * The same three links `seed-deployment` holds for `dist/seed.mjs`: esbuild
 * bundles the entrypoint, the Dockerfile does it before the prune removes
 * esbuild, and `dist/` is copied into the runner. Lose any one and the runbook
 * tells an operator, during somebody's 30-day countdown, to run a file that is
 * not there.
 *
 * Reads source only. That the command works is executed by
 * `tests/integration/ops-lookup-suspended.test.ts`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** What is missing between the source and the image; empty when it ships. */
function missingLinks(src: { ops: string; build: string; pkg: string; dockerfile: string; runbook: string }): string[] {
    const missing: string[] = [];
    if (!/const SUBCOMMANDS = \[[^\]]*'lookup-suspended'/.test(src.ops)) missing.push('subcommand');
    if (!/entryPoints:\s*\[\s*'scripts\/ops\.ts'\s*\]/.test(src.build)) missing.push('entrypoint');
    if (!/outfile:\s*'dist\/ops\.mjs'/.test(src.build)) missing.push('outfile');
    if (!/packages:\s*'external'/.test(src.build)) missing.push('external packages');
    if (JSON.parse(src.pkg).scripts?.['build:ops'] !== 'node scripts/build-ops.mjs') missing.push('npm script');
    const run = src.dockerfile.search(/^RUN npm run build:ops$/m);
    const prune = src.dockerfile.search(/^RUN .*npm prune/m);
    if (run < 0 || prune < 0 || run > prune) missing.push('Dockerfile build before the prune');
    if (!/^COPY --from=builder (?:--chown=\S+ )?\/app\/dist \.\/dist$/m.test(src.dockerfile)) missing.push('Dockerfile COPY');
    if (!src.runbook.includes('node dist/ops.mjs lookup-suspended --email')) missing.push('runbook');
    return missing;
}

const REAL = {
    ops: read('scripts/ops.ts'),
    build: read('scripts/build-ops.mjs'),
    pkg: read('package.json'),
    dockerfile: read('Dockerfile'),
    runbook: read('docs/runbooks/suspended-erasure-cancel.md'),
};

describe('dist/ops.mjs ships in the runtime image', () => {
    it('every link is in place', () => {
        // The control: the files were read, and the Dockerfile still prunes.
        expect(REAL.dockerfile).toMatch(/npm prune/);
        expect(missingLinks(REAL)).toEqual([]);
    });

    it.each<[string, Partial<typeof REAL>]>([
        ['subcommand', { ops: REAL.ops.replace("['lookup-suspended']", '[]') }],
        ['entrypoint', { build: REAL.build.replace("['scripts/ops.ts']", '[]') }],
        ['npm script', { pkg: REAL.pkg.replace('scripts/build-ops.mjs', 'scripts/gone.mjs') }],
        ['Dockerfile build before the prune', { dockerfile: REAL.dockerfile.replace('RUN npm run build:ops\n', '') }],
        [
            'Dockerfile build before the prune',
            { dockerfile: `${REAL.dockerfile.replace('RUN npm run build:ops\n', '')}\nRUN npm run build:ops\n` },
        ],
        ['Dockerfile COPY', { dockerfile: REAL.dockerfile.replace(/^COPY --from=builder .*\/app\/dist .*$/m, '') }],
        ['runbook', { runbook: '' }],
    ])('mutation proof: losing the %s is seen', (link, change) => {
        expect(missingLinks({ ...REAL, ...change })).toEqual([link]);
    });
});
