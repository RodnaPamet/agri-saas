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
 *
 * ## TWO namespaces, since #3490
 *
 * `TenantInvite` and `OrgInvite` are separate models with the same defect and
 * the same refusal reason, written by two usecases this scan cannot tell
 * apart — and their screens read different catalogue subtrees
 * (`admin.members` and `org.members`). So the requirement is copy in BOTH,
 * per locale. That deliberately over-covers: a reason only one invite kind
 * can ever produce still costs the other screen an entry. The alternative is
 * attributing each token to a namespace, which means a map from usecase file
 * to subtree — a second place to forget, and the thing a derived population
 * exists to avoid. One extra catalogue line is the cheaper half, and #1769 is
 * why the over-coverage is not even theoretical: both models carry a delivery
 * column because a handler that knew only one of them silently no-opped for
 * half the invites this product sends.
 */
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';
import { readCatalogue } from '../helpers/catalogue';

const ROOT = path.resolve(__dirname, '../..');

/**
 * The catalogue subtrees an invite status badge renders from — the farm
 * members screen and the organization one. Both read a key this file's
 * `copyKeyFor` derives, through the SAME `inviteStatusBadge`
 * (`src/lib/invites/status-badge.ts`), so a reason mapped in one subtree and
 * not the other renders a dotted key path on one of the two screens.
 */
const NAMESPACES = ['admin', 'org'] as const;

/**
 * One namespace's members copy, by TYPED property access and not a cast over
 * the catalogue.
 *
 * `readCatalogue(loc) as Record<string, …>` typechecks and would be the short
 * way to index by `ns` — and a cast erases the target a later mistake fails
 * against, so a renamed subtree would resolve to `undefined` and every lookup
 * below would report missing copy with no explanation. Accessing
 * `cat.admin.members` and `cat.org.members` by name keeps `tsc` as the check
 * that both subtrees still exist. The leaf cast matches what this file already
 * did: the generated type knows each key, and the derived token names cannot
 * be among them.
 */
function membersCopy(
    loc: 'en' | 'bg',
    ns: (typeof NAMESPACES)[number],
): Record<string, string> {
    const cat = readCatalogue(loc);
    const members = ns === 'admin' ? cat.admin.members : cat.org.members;
    return members as unknown as Record<string, string>;
}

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
                + `${[...new Set(written.map((w) => w.token))].join(', ') || 'none'}`
                + ` — copy required in ${NAMESPACES.length} namespace(s): `
                + `${NAMESPACES.join(', ')}`,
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
            for (const ns of NAMESPACES) {
                const members = membersCopy(loc, ns);
                for (const { token, file } of written) {
                    const key = copyKeyFor(token);
                    if (!members[key]) missing.push(`${loc}: ${ns}.members.${key} (written in ${file})`);
                }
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
            for (const ns of NAMESPACES) {
                expect({ ns, loc, present: Boolean(membersCopy(loc, ns).inviteRefused) })
                    .toEqual({ ns, loc, present: true });
            }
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
