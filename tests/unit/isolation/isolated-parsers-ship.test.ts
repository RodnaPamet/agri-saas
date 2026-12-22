/**
 * The isolated parsers work in the shape that ships, not only under jest.
 *
 * Their programs are strings, so no bundler sees the packages they load. Two
 * things can therefore break in production alone: a package drops out of the
 * runtime `node_modules`, or a bundle mangles the program. Both are checked
 * here: the first on `package.json`, the second by bundling the module exactly
 * as `scripts/build-worker.mjs` does and running the result in plain node.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { build } from 'esbuild';

import { blankNonCode } from '../../helpers/blank-non-code';
import { minimalPdf } from '../../helpers/minimal-pdf';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

/** Every module that runs a program, and so every place a package is named. */
const PROGRAM_FILES = ['src/lib/files/strip-pdf-metadata.ts', 'src/lib/spatial/parse.ts'];

function loadedPackages(source: string): string[] {
    return [...source.matchAll(/\bload\('((?:@[^/']+\/)?[^/']+)/g)].map((m) => m[1]);
}

describe('isolated parsers ship', () => {
    it('every package a program loads is a production dependency', () => {
        const pkg = JSON.parse(read('package.json')) as { dependencies: Record<string, string> };
        const loaded = PROGRAM_FILES.flatMap((f) => loadedPackages(blankNonCode(read(f))));
        // The control: the matcher finds what we know is there.
        expect(loaded).toEqual(expect.arrayContaining(['pdf-lib', '@xmldom/xmldom', '@tmcw/togeojson']));
        for (const name of loaded) expect(Object.keys(pkg.dependencies)).toContain(name);
    });

    it('a minified bundle of the PDF rewrite still rewrites', async () => {
        // Inside the repo so the bundle resolves `node_modules`, as `dist/` does.
        // A fresh `npm ci` leaves no `.cache`, so it is made here.
        const cache = path.join(ROOT, 'node_modules/.cache');
        mkdirSync(cache, { recursive: true });
        const dir = mkdtempSync(path.join(cache, 'isolated-'));
        try {
            const outfile = path.join(dir, 'probe.mjs');
            await build({
                stdin: {
                    contents: `
                        import { stripPdfMetadata } from '@/lib/files/strip-pdf-metadata';
                        const chunks = [];
                        for await (const c of process.stdin) chunks.push(c);
                        const r = await stripPdfMetadata(Buffer.concat(chunks), 'application/pdf', { component: 'probe' });
                        process.stderr.write('stripped=' + r.stripped + ' head=' + r.bytes.subarray(0, 5));`,
                    resolveDir: ROOT,
                    loader: 'ts',
                },
                outfile,
                bundle: true,
                minify: true,
                platform: 'node',
                target: 'node22',
                format: 'esm',
                packages: 'external',
                tsconfig: path.join(ROOT, 'tsconfig.json'),
                banner: {
                    js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);",
                },
                logLevel: 'silent',
            });
            const out = execFileSync('sh', ['-c', `"${process.execPath}" "${outfile}" 2>&1 >/dev/null`], {
                cwd: ROOT,
                input: minimalPdf(),
                env: { ...process.env, SKIP_ENV_VALIDATION: '1' },
            }).toString();
            expect(out).toContain('stripped=true head=%PDF-');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);
});
