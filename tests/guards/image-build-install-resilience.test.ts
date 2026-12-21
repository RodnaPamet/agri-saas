/**
 * An image build must not die because one optional native download failed.
 *
 * ## The defect
 *
 * `Dockerfile:25` was a bare `RUN npm ci`, and `onnxruntime-node` was a
 * PRODUCTION dependency whose postinstall downloads a platform binary from the
 * network. So every image build depended on an external host answering first
 * time, with no retry — while `ci.yml` wraps its own installs in 3-attempt
 * loops and even carries a comment about an `npm ci` that stalled ~8 minutes
 * and ate a job budget.
 *
 * Measured 2026-10-01: `Docker Build & Scan` went red on `119366da3` with
 * `AggregateError [ETIMEDOUT] … connect ETIMEDOUT 150.171.109.73:443` inside
 * `npm error path /app/node_modules/onnxruntime-node`. That commit's entire
 * diff was one `scripts` entry in `package.json`.
 *
 * ## Why OPTIONAL rather than a retry loop
 *
 * A retry makes a flaky download slower to fail, not less fatal. Measured
 * instead: the module is loaded only from `onnx-provider.ts`, only through a
 * DYNAMIC `import()`, and `getSession()` throws on a missing
 * `VISION_MODEL_PATH` before either import site runs. Production sets neither
 * `VISION_MODEL_PATH` nor `VISION_BACKEND` — zero entries in
 * `deploy/env.prod.example`, zero on the live VM — so the native binary is
 * downloaded at build time, shipped into the runtime image, and never loaded.
 *
 * `optionalDependencies` says exactly that: still installed, still shipped
 * when the download works, no longer able to fail the build when it does not.
 * It removes the failure mode rather than reducing its probability, and it
 * takes no capability away — which matters because the vision work is
 * groundwork for a roadmap item rather than dead code.
 *
 * ## 2026-12-20 — the package is gone, the lockfile halves stay
 *
 * The P10.8 follow-ups (owner ruling 2026-12-20) removed `ai/vision/` and with
 * it `onnxruntime-node`, its only consumer. The loader assertions that used to
 * live here went with the provider they read, and so did #1392's
 * `optional-deps-do-not-gate-typecheck` guard, whose population was
 * `optionalDependencies` and is now empty. Recover both from history if an
 * optional native package ever returns.
 *
 * What stays is about the LOCKFILE, which still carries ~200 optional entries
 * (platform binaries of `sharp`, `@next/swc-*`, esbuild …) and the `libc`
 * discrimination: those are what a careless regeneration destroys, with or
 * without onnx. And `onnxruntime-node` stays named below, because re-adding it
 * as a REQUIRED dependency is exactly the 2026-10-01 build failure.
 *
 * ## What this guard is for
 *
 * The Dockerfile is the one file with no CI job reading its text, which is
 * precisely why the workflow's retries survived and it never got any. A future
 * "tidy the dependency list" change would move this back without anything
 * noticing. So the property is asserted, not trusted.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const pkg = JSON.parse(read('package.json')) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
};
/**
 * The floors are SHARED with `scripts/check-optional-closure.mjs`, which runs
 * before `npm ci` and is the only one of the two that can fire when the flags
 * are actually missing (this suite never runs — the install dies first). Two
 * copies of a ratchet drift, so both read the same file.
 */
const FLOORS = JSON.parse(read('scripts/optional-closure-floors.json')) as {
    optionalEntries: number;
};

const lock = JSON.parse(read('package-lock.json')) as {
    packages: Record<
        string,
        {
            dependencies?: Record<string, string>;
            optionalDependencies?: Record<string, string>;
            libc?: unknown;
            optional?: boolean;
        }
    >;
};

/**
 * Packages whose install reaches the NETWORK for a platform binary. None is
 * declared today; each must be absent or OPTIONAL, never a required edge.
 */
const NETWORK_POSTINSTALL = ['onnxruntime-node'];

describe('image build survives a failed optional native download', () => {
    it('control: the manifests parsed and carry a real population', () => {
        // The assertions below are about absence from one map and presence in
        // another; an unparsed or empty manifest satisfies several of them.
        expect(Object.keys(pkg.dependencies ?? {}).length).toBeGreaterThan(50);
        expect(Object.keys(pkg.devDependencies ?? {}).length).toBeGreaterThan(20);
        expect(Object.keys(lock.packages).length).toBeGreaterThan(500);
    });

    it.each(NETWORK_POSTINSTALL)(
        '%s is absent, or OPTIONAL — never a required dependency',
        (name) => {
            // A required edge makes every image build depend on an external
            // host answering first time (the 2026-10-01 ETIMEDOUT above).
            expect(pkg.dependencies?.[name]).toBeUndefined();
            expect(lock.packages[''].dependencies?.[name]).toBeUndefined();
            if (pkg.optionalDependencies?.[name] === undefined) {
                // Absent: the lockfile must not carry it either, or `npm ci`
                // would install a package nothing declares.
                expect(lock.packages[`node_modules/${name}`]).toBeUndefined();
                return;
            }
            // Present: npm reads `"optional": true` on the ENTRY, not the root
            // declaration — the first fix set the root and missed the entry,
            // and a production deploy failed on it.
            expect(lock.packages[''].optionalDependencies?.[name]).toBeDefined();
            expect(lock.packages[`node_modules/${name}`]?.optional).toBe(true);
        },
    );

    it('the optional CLOSURE is flagged, not only the named package', () => {
        // npm marks the whole subtree reachable only through an optional edge,
        // and it needs all of it: a dependency of an optional package left
        // unflagged is itself required, so its install failure is fatal and the
        // tolerance is defeated one level down. Measured when it happened —
        // the eight entries the first hand-patch missed were the then-optional
        // `onnxruntime-node` plus its closure (`onnxruntime-common`, `adm-zip`,
        // `global-agent`, `matcher`, `escape-string-regexp`, `serialize-error`,
        // `type-fest`). That package is gone; the platform binaries remain.
        //
        // A FLOOR rather than an exact set: the closure is npm's to compute and
        // a legitimate dependency change moves it. What a floor catches is the
        // case that actually happened — a hand-patch that touched the root and
        // left the entries alone, which drops this count by eight.
        const optionalEntries = Object.values(lock.packages).filter(
            (e) => e && typeof e === 'object' && (e as { optional?: boolean }).optional === true,
        );
        expect(optionalEntries.length).toBeGreaterThanOrEqual(FLOORS.optionalEntries);
    });

    it('the lockfile still carries its platform (`libc`) entries', () => {
        // `npm install --package-lock-only` STRIPS every one of these —
        // measured twice, 26 -> 0 — so a regenerated lock silently drops the
        // musl/glibc discrimination this Alpine image depends on. The fix for
        // this very defect had to be hand-patched for that reason.
        const withLibc = Object.values(lock.packages).filter(
            (p) => p && typeof p === 'object' && 'libc' in p,
        );
        expect(withLibc.length).toBeGreaterThanOrEqual(26);
    });
});
