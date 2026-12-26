/**
 * No tracked text file contains a merge-conflict marker line.
 *
 * #3818 landed with a `<<<<<<<` … `>>>>>>>` pair in CLAUDE.md, around two
 * versions of one paragraph, and nothing noticed: it is documentation, so no
 * compiler or test read it. A marker in source code fails the typecheck, but
 * in Markdown, JSON comments, YAML or a shell script it can ship.
 *
 * The population is `git ls-files`, so every tracked file is covered the day it
 * is added. A file that must hold a marker on purpose (a fixture for merge
 * tooling) goes in `EXEMPT` with its reason.
 */
import * as fs from 'fs';
import * as path from 'path';
import { collectTrackedFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');

/** Lines a merge tool writes. `=======` alone is a Markdown rule, so it is not checked. */
const MARKER = /^(?:<{7}|>{7})(?: |$)/m;

/** Files that hold a marker deliberately: `path` → reason. */
const EXEMPT: Readonly<Record<string, string>> = {};

/** Extensions never read as text. */
const BINARY = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz|tgz|wasm|glb|bin|parquet|mp3|mp4|webm|pbf|mvt)$/i;

/** Repo-relative paths of every tracked text file. */
function trackedTextFiles(): string[] {
    return collectTrackedFiles({ roots: ['.'], exclude: (rel) => BINARY.test(rel), floor: 5000 })
        .map((abs) => path.relative(ROOT, abs));
}

describe('no merge-conflict markers in tracked files', () => {
    it('the detector matches a marker line and nothing that merely resembles one', () => {
        expect(MARKER.test('a\n<<<<<<< HEAD\nb')).toBe(true);
        expect(MARKER.test('a\n>>>>>>> origin/main\nb')).toBe(true);
        expect(MARKER.test('a\n<<<<<<<\nb')).toBe(true);
        // Not at the start of a line, or a Markdown rule: not a marker.
        expect(MARKER.test("const s = '<<<<<<< HEAD';")).toBe(false);
        expect(MARKER.test('title\n=======\n')).toBe(false);
        expect(MARKER.test('<<<<<<<<< longer')).toBe(false);
    });

    it('no tracked file carries one', () => {
        const files = trackedTextFiles();
        console.log(`[merge-markers] ${files.length} tracked text files scanned`);

        const found: string[] = [];
        for (const rel of files) {
            if (rel in EXEMPT) continue;
            const abs = path.join(ROOT, rel);
            let text: string;
            try {
                text = fs.readFileSync(abs, 'utf8');
            } catch {
                // Absent in this checkout (sparse), or not a regular file: a
                // submodule or a link to a directory throws EISDIR. One read,
                // no separate stat, so the check cannot race the read.
                continue;
            }
            const m = MARKER.exec(text);
            if (m) found.push(`${rel}:${text.slice(0, m.index).split('\n').length}`);
        }
        expect(found).toEqual([]);
    });

    it('every exemption names a tracked file that still has a marker', () => {
        const files = new Set(trackedTextFiles());
        for (const rel of Object.keys(EXEMPT)) {
            expect(files.has(rel)).toBe(true);
            expect(MARKER.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'))).toBe(true);
        }
    });
});
