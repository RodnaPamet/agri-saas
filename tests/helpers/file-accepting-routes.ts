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

const ROOT = path.resolve(__dirname, '../..');
export const SRC_DIR = path.join(ROOT, 'src');
export const API_DIR = path.join(SRC_DIR, 'app/api');

/** Every `.ts`/`.tsx` file under `dir`, skipping build output. */
export function walkSources(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === '.next') continue;
            walkSources(full, out);
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
}

/**
 * Routes that take a file: they read `formData()` AND handle a `File`.
 *
 * Comments are stripped before matching, so a docblock that merely DESCRIBES
 * reading a form does not put a route in the population — and, the direction
 * that matters more, a route whose only `File` is in prose does not either.
 */
export function fileAcceptingRoutes(): string[] {
    return walkSources(API_DIR)
        .filter((f) => path.basename(f) === 'route.ts')
        .filter((f) => {
            const src = blankNonCode(fs.readFileSync(f, 'utf-8'));
            return /\bformData\s*\(\s*\)/.test(src) && /\bFile\b/.test(src);
        });
}
