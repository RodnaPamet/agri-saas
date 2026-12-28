/**
 * Build the operator's lookup command, `dist/ops.mjs` (npm script: `build:ops`).
 *
 * The same shape as `scripts/build-seed.mjs`, for the same reason: the runtime
 * image ships no `tsx` and no `scripts/`. node_modules stay external, so every
 * package the bundle imports must be a production dependency.
 */
import { build } from 'esbuild';

await build({
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    packages: 'external',
    // Resolves the `@/*` path alias.
    tsconfig: 'tsconfig.json',
    logLevel: 'info',
    banner: {
        js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);",
    },
    entryPoints: ['scripts/ops.ts'],
    outfile: 'dist/ops.mjs',
});

console.log('✓ built dist/ops.mjs');
