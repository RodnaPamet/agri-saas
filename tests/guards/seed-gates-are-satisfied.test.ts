/**
 * Guard: every script that CREATES a user lets that user in — #3463, found
 * by #2914.
 *
 * ## The failure this is about
 *
 * #3463 holds every new account at `/access-key` until a key is spent or an
 * invitation accepted: `User.accessGrantedAt` NULL ⇒ the `accessPending`
 * claim ⇒ `src/middleware.ts` answers `403 ACCESS_KEY_REQUIRED` to every
 * tenant and person route, or redirects a page request.
 *
 * It updated `prisma/seed.ts` and `scripts/seed-demo.ts`. It missed
 * `scripts/seed-load-streams.ts`, `scripts/add-tenant-owner.ts` and
 * `scripts/add-test-user.ts` — three of the five that need it, out of six
 * that write a user at all — and nothing said so:
 *
 *   - the two dev helpers fail in somebody's local browser, silently, as
 *     "the app redirects me to a page asking for a key";
 *   - the load seed failed in CI, and that failure was legible only because
 *     the scheduled `Load Test (k6)` run went red. It reported
 *     `stream_rejected: 70341` with no status attached, so the issue
 *     collected 37 comments and no diagnosis until the counter was tagged.
 *
 * One line of seed data, five scripts, and the only signal was a red
 * scheduled job nobody could read.
 *
 * ## Why a DERIVED population rather than a list
 *
 * The thing that went wrong is not that somebody mistyped a field — it is
 * that "the seeds" meant "the seeds whoever shipped the gate thought of".
 * So the population here is every script under `scripts/` and `prisma/` that
 * writes a `User`, read from the source. A new seed is covered the day it
 * exists rather than when somebody remembers this file.
 *
 * ## What it does NOT check
 *
 * That the value is sensible, or that the account can actually sign in. This
 * is a presence check on one field at the write site; the behaviour it stands
 * for is `tests/integration/access-keys.test.ts`'s. A presence check is
 * enough here because the failure mode is omission, not a wrong value — and
 * stating that is cheaper than a guard that pretends to more reach than it
 * has.
 */
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');

/** A `prisma.user.create` / `.upsert`, however the client is spelled. */
const WRITES_USER = /\buser\.(create|upsert)\s*\(/;

/**
 * Gates a signed-in person passes before any route answers them. Each is a
 * column on `User`, and each one NULL holds the session on its own screen.
 *
 * `acceptedTermsAt` is deliberately NOT here. The terms gate admits an
 * absent claim for accounts that predate it, and several scripts leave it
 * unset on purpose; adding it would make this guard an opinion about product
 * flow rather than a check on a gate that refuses every route.
 */
const REQUIRED_GATE_FIELDS = ['accessGrantedAt'] as const;

/**
 * Scripts that write a `User` the gate has no business letting in, keyed by
 * path with the reason.
 *
 * I wrote this map expecting it to stay empty — "every script here today
 * creates an account somebody is then expected to use" — and the guard's
 * first run said otherwise, which is the only reason it is worth having.
 * There is a third kind of user row: one that exists to be REFERENCED rather
 * than signed in as.
 */
const DELIBERATELY_HELD: Readonly<Record<string, string>> = {
    'scripts/rag/ingest-satellite-guide.ts':
        'Upserts the PLATFORM-AUTHOR row, a byline for a globally-seeded '
        + 'knowledge article (`getOrCreatePlatformAuthor`). Nobody ever signs in '
        + 'as it: it has no password, no OAuth link and no membership, and its '
        + 'only purpose is to be the `authorUserId` an article points at. '
        + '`accessGrantedAt` on it would claim somebody was let in who cannot '
        + 'log in at all — a false fact in the column a regulator or an appeal '
        + 'reads as "when this person was let in". Held at a gate it can never '
        + 'reach is the correct state, not an oversight.',
};

function seedScriptsWritingUsers(): string[] {
    const files = collectSourceFiles({
        roots: ['scripts', 'prisma'],
        extensions: ['.ts'],
        // A floor on the SCAN, not on the finding: a renamed root collects
        // zero files, finds zero offenders and passes.
        floor: 20,
    });
    return files
        .filter((abs) => WRITES_USER.test(blankNonCode(fs.readFileSync(abs, 'utf8'))))
        .map((abs) => path.relative(ROOT, abs))
        .sort();
}

describe('every seed that creates a user lets it in (#3463)', () => {
    const writers = seedScriptsWritingUsers();

    it('reports the population it covers', () => {
        console.log(
            `[seed-gates] ${writers.length} script(s) write a User: ${writers.join(', ')}`,
        );
        // Measured at 6 when this landed (five that need the field, plus the
        // exempt platform-author byline). A floor rather than an equality so
        // a new seed does not fail this line before it fails the real one,
        // and under the live count so a collector that stopped matching is
        // visible.
        expect(writers.length).toBeGreaterThanOrEqual(4);
    });

    it.each(REQUIRED_GATE_FIELDS)('every writer sets %s', (field) => {
        const missing = writers
            .filter((rel) => !(rel in DELIBERATELY_HELD))
            .filter((rel) => !blankNonCode(fs.readFileSync(path.join(ROOT, rel), 'utf8')).includes(field));
        expect(missing).toEqual([]);
    });

    it('no DELIBERATELY_HELD entry is stale', () => {
        // An entry naming a script that no longer writes a user would read as
        // a live carve-out and cover nothing (#1285).
        expect(Object.keys(DELIBERATELY_HELD).length).toBeGreaterThan(0);
        for (const rel of Object.keys(DELIBERATELY_HELD)) {
            expect(writers).toContain(rel);
        }
    });

    it('every exemption carries a real reason', () => {
        // The map is a place to JUSTIFY a held account, not a place to put
        // one. A path with a thin string is how an exemption outlives its
        // argument.
        for (const [rel, why] of Object.entries(DELIBERATELY_HELD)) {
            expect({ rel, long: why.trim().length > 80 }).toEqual({ rel, long: true });
        }
    });

    it('CONTROL: the detector finds both write forms, and not a mention', () => {
        // Without this, a regex that matched nothing would satisfy the
        // assertion above over an empty set — and the whole point of this
        // guard is that the omission was invisible.
        expect(WRITES_USER.test('await prisma.user.create({ data: {} })')).toBe(true);
        expect(WRITES_USER.test('const u = await db.user.upsert({ where: {} })')).toBe(true);
        expect(WRITES_USER.test('await prisma.tenantMembership.create({})')).toBe(false);
        // A COMMENT describing the call is not the call — this file's own
        // docblock names `user.create` several times.
        expect(WRITES_USER.test(blankNonCode('// prisma.user.create is the write\nconst x = 1;\n')))
            .toBe(false);
    });
});
