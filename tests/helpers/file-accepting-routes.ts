/**
 * The API routes that accept a FILE, derived from the filesystem.
 *
 * Shared rather than copied (#3316). `upload-route-scan-reachability` built
 * this population first, and its docblock carries the reasoning that makes it
 * correct: every path in this repo that ingests client bytes begins at an API
 * route reading `formData()` and pulling a `File` out of it, and that is
 * enumerable from the filesystem rather than from anybody's memory of "the
 * upload routes" — the list that has failed twice, once for two importers
 * (#543) and once for the avatar (#3316's sibling defect).
 *
 * Two guards now range over it: one asks whether each route can reach a
 * scanner, the other whether each refuses a body the proxy would truncate.
 * A second hand-rolled copy of the derivation is how one of them comes to
 * grade a different set from the other and nobody notices which.
 *
 * Both halves of the filter are load-bearing. `formData()` alone would pull in
 * the SAML POST-binding callback, which reads a form for a base64 assertion
 * and never touches a file — and an exemption list with one entry on it is a
 * list that grows.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from './blank-non-code';
import { collectSourceFiles, REPO_ROOT } from './collect-files';

export const SRC_DIR = path.join(REPO_ROOT, 'src');
export const API_DIR = path.join(SRC_DIR, 'app/api');

/**
 * Routes that take a file: they read `formData()` AND handle a `File`.
 *
 * Comments are stripped before matching, so a docblock that merely DESCRIBES
 * reading a form does not put a route in the population — and, the direction
 * that matters more, a route whose only `File` is in prose does not either.
 */
export function fileAcceptingRoutes(): string[] {
    /*
     * `collectSourceFiles` and NOT a walk of our own (#865): a hand-rolled
     * collector can be gutted to `return []` with every assertion built on it
     * still green, and a mutation sweep found 37 of 47 dead guards were exactly
     * that. This one refuses to hand back an empty list, so the guarantee is
     * "the collector cannot return nothing" rather than "we mutated it once".
     *
     * The filesystem variant rather than `collectTrackedFiles`: `git ls-files`
     * cannot see an UNSTAGED new file, and a route added but not yet committed
     * is precisely when a developer needs these guards to fire.
     *
     * The floor is on every file under `src/app/api`, not on the filtered
     * result — the filter legitimately narrows ~500 route files to the dozen
     * that take an upload, and a floor on the narrow set would have to move
     * every time one is added.
     */
    return collectSourceFiles({ roots: ['src/app/api'], floor: 200 })
        .filter((f) => path.basename(f) === 'route.ts')
        .filter((f) => {
            const src = blankNonCode(fs.readFileSync(f, 'utf-8'));
            return /\bformData\s*\(\s*\)/.test(src) && /\bFile\b/.test(src);
        });
}
