/**
 * B8 (2026-06-07) — repo landing page hygiene.
 *
 * 1. No demo USER PASSWORD is published in the operator docs that listed it
 *    (staging, load-test). The password lives only in the seed script; the docs
 *    reference it, not its value.
 * 2. The repository's page shows no README (owner, 2026-12-28). GitHub takes one
 *    from three places, so none of them holds one.
 *
 * (The seed's own hardcoded default is the separate secret-remediation
 * concern tracked under B9 — this ratchet guards the user-facing docs.)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const DOCS_WITH_CREDS = [
    'docs/staging.md',
    'tests/load/README.md',
];

describe('B8 — landing page: no demo passwords, no README', () => {
    it('no doc publishes the literal demo password', () => {
        for (const p of DOCS_WITH_CREDS) {
            // Where the password is, so this is still the page that would print it.
            expect(read(p)).toMatch(/seed/i);
            expect(read(p)).not.toMatch(/password123/i);
        }
    });

    it('the repository page shows no README', () => {
        const shown = ['README.md', '.github/README.md', 'docs/README.md'].filter((p) => fs.existsSync(path.join(ROOT, p)));
        expect(shown).toEqual([]);
    });
});
