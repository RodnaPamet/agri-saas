/**
 * Guard: every invite refusal REASON the server writes has copy in both
 * locales, and the admin screen can render it — #3464.
 *
 * ## What this is protecting
 *
 * `TenantInvite.refusedReason` is a plain STRING, not an enum, and the column
 * comment says why: the reason set is OURS and closed, so a second reason
 * should cost a catalogue entry and a mapping rather than a migration. That
 * argument is only safe if something fails when the catalogue entry is
 * forgotten — otherwise a new reason reaches the admin screen as a missing
 * translation, which `translateFor`/`next-intl` render as the key path itself.
 * That is #2958's class, and P9.3d shipped exactly it: an Art 17 statement
 * delivered to a recipient reading
 * `statementOfReasons.action.CONTENT_AUTO_HIDDEN`.
 *
 * ## Why key parity cannot see this
 *
 * `i18n-completeness` compares the two catalogues to EACH OTHER, so a key
 * missing from BOTH is perfectly balanced and green. The population that
 * matters here is not a catalogue — it is the set of string literals the
 * SERVER writes into that column, and nothing but a derived check relates the
 * two.
 *
 * ## The population, derived
 *
 * Every `refusedReason: '<TOKEN>'` literal under `src/app-layer/`, read from
 * the source rather than listed here. Comments are blanked first: this file's
 * own docblock would otherwise count, and so would the column's — a mention
 * is not a write (`a-scar-is-not-a-wound`).
 */
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';
import { readCatalogue } from '../helpers/catalogue';

const ROOT = path.resolve(__dirname, '../..');

/** `refusedReason: 'TOKEN'` — the write form, not a mention. */
const WRITE_RE = /refusedReason:\s*'([A-Z0-9_]+)'/g;

function writtenReasons(): { token: string; file: string }[] {
    const out: { token: string; file: string }[] = [];
    const files = collectSourceFiles({
        roots: ['src/app-layer'],
        extensions: ['.ts'],
        // A floor, because a scan over nothing would satisfy every assertion
        // below: zero written reasons and zero unmapped ones read identically.
        floor: 100,
    });
    for (const abs of files) {
        // `{ strings: false }` — the subject IS a string literal, so blanking
        // strings would blank the thing being looked for. Comments only.
        const src = blankNonCode(fs.readFileSync(abs, 'utf8'));
        for (const m of src.matchAll(WRITE_RE)) {
            out.push({ token: m[1], file: path.relative(ROOT, abs) });
        }
    }
    return out;
}

/** `EMAIL_MISMATCH` → `inviteRefusedEmailMismatch`. */
function copyKeyFor(token: string): string {
    const camel = token
        .toLowerCase()
        .split('_')
        .map((p, i) => (i === 0 ? p : p[0].toUpperCase() + p.slice(1)))
        .join('');
    return `inviteRefused${camel[0].toUpperCase()}${camel.slice(1)}`;
}

describe('invite refusal reasons are mapped to copy (#3464)', () => {
    const written = writtenReasons();

    it('reports the population it covers', () => {
        console.log(
            `[invite-refusal-reasons] ${written.length} write site(s) across `
                + `${new Set(written.map((w) => w.file)).size} file(s): `
                + `${[...new Set(written.map((w) => w.token))].join(', ') || 'none'}`,
        );
        // Not a floor on "some reason exists" — on the DETECTOR. One write
        // site is the real number today, and zero means the regex stopped
        // matching rather than that the product stopped refusing invites.
        expect(written.length).toBeGreaterThanOrEqual(1);
    });

    it('every written reason has copy in BOTH locales', () => {
        // Per locale, not key-parity: `next-intl` falls back across locales,
        // so a key present in `en` and missing from `bg` renders English to a
        // Bulgarian admin — and `bg` is four readers in five here.
        const missing: string[] = [];
        for (const loc of ['en', 'bg'] as const) {
            const members = readCatalogue(loc).admin.members as Record<string, string>;
            for (const { token, file } of written) {
                const key = copyKeyFor(token);
                if (!members[key]) missing.push(`${loc}: admin.members.${key} (written in ${file})`);
            }
        }
        expect(missing).toEqual([]);
    });

    it('the generic fallback exists too, in both locales', () => {
        // The UI keys the specific copy on the reason and falls back to
        // `inviteRefused` for a token it does not know — a deployment skew
        // where the server is ahead of the client. That fallback has to be
        // real, or the skew renders a key path.
        for (const loc of ['en', 'bg'] as const) {
            const members = readCatalogue(loc).admin.members as Record<string, string>;
            expect(members.inviteRefused).toBeTruthy();
        }
    });

    it('CONTROL: the detector finds a crafted reason, and the mapper names its key', () => {
        // Without this, a regex that matched nothing would satisfy both
        // assertions above over an empty set.
        const sample = "await db.tenantInvite.update({ data: { refusedReason: 'ALREADY_A_MEMBER' } });";
        const found = [...sample.matchAll(WRITE_RE)].map((m) => m[1]);
        expect(found).toEqual(['ALREADY_A_MEMBER']);
        expect(copyKeyFor('ALREADY_A_MEMBER')).toBe('inviteRefusedAlreadyAMember');
        expect(copyKeyFor('EMAIL_MISMATCH')).toBe('inviteRefusedEmailMismatch');
    });

    it('CONTROL: a reason named only in a COMMENT is not a write', () => {
        // `a-scar-is-not-a-wound`: the column's own docblock names
        // `EMAIL_MISMATCH`, and so does this file. Counting those would make
        // the population grow every time somebody documents the mechanism.
        const commented = blankNonCode("// refusedReason: 'MENTIONED_ONLY'\nconst x = 1;\n");
        expect([...commented.matchAll(WRITE_RE)]).toHaveLength(0);
    });
});
