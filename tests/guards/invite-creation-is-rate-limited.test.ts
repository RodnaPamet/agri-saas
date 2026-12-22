/**
 * Every API file that emails an invite consumes the inviter's allowance.
 *
 * ## The defect this pins (#1448, and its organization twin)
 *
 * `TENANT_INVITE_CREATE_LIMIT` bounds how many invite emails one person can
 * cause. `POST /admin/invites` enforced it while `POST /admin/members`, which
 * sends the same mail and is the one the admin UI calls, did not; later the
 * organization's invite route was found with none either. And where it was
 * enforced it was keyed per farm, which bounds nothing once farms are free to
 * create. One helper, `enforceInviteLimit`, now carries both the preset and the
 * per-person key.
 *
 * ## Why the population is derived, not listed
 *
 * The population is every file under `src/app/api` that calls
 * `sendInviteEmail`: the mail IS the thing bounded, so a new invite kind is
 * covered the day it is written. `_lib` helpers count as well as `route.ts`,
 * because the organization's invite is issued from one.
 *
 * ## What it cannot see
 *
 * That the call precedes the send, or that its answer is returned. The order is
 * asserted on the text below; `tests/unit/invite-rate-limit.test.ts` executes
 * the key.
 */
import * as fs from 'fs';
import * as path from 'path';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';
import { blankNonCode } from '../helpers/blank-non-code';

/** The floor guards against an empty sweep. */
const apiFiles = collectSourceFiles({ roots: ['src/app/api'], extensions: ['.ts'], floor: 150 });

// Comments stripped: a file DISCUSSING the call is not a caller.
const senders = apiFiles
    .map((abs) => ({
        file: path.relative(REPO_ROOT, abs),
        code: blankNonCode(fs.readFileSync(abs, 'utf8')),
    }))
    .filter(({ code }) => /\bsendInviteEmail\s*\(/.test(code));

/** Limited, by returning the 429, before anything is sent. */
function limitsFirst(code: string): boolean {
    const limit = code.search(
        /const limited = await enforceInviteLimit\(req, ctx\.userId\);\s*if \(limited\) return limited;/,
    );
    return limit !== -1 && limit < code.search(/\bsendInviteEmail\s*\(/);
}

describe('every file that emails an invite spends the inviter’s allowance first', () => {
    it('found the senders at all', () => {
        // Farm invites, farm members, and the helper both organization routes
        // share. Zero would make the assertion below vacuously true.
        expect(senders.length).toBeGreaterThanOrEqual(3);
    });

    it('each one limits before it sends', () => {
        const unguarded = senders.filter((s) => !limitsFirst(s.code)).map((s) => s.file);
        expect({ unguarded, examined: senders.length }).toEqual({
            unguarded: [],
            examined: senders.length,
        });
    });

    it('the detector refuses a sender with no limit, and one that limits too late', () => {
        const limit = 'const limited = await enforceInviteLimit(req, ctx.userId); if (limited) return limited;';
        const send = 'await sendInviteEmail({});';
        expect(limitsFirst(`${limit} ${send}`)).toBe(true);
        expect(limitsFirst(send)).toBe(false);
        expect(limitsFirst(`${send} ${limit}`)).toBe(false);
        expect(limitsFirst(`await enforceInviteLimit(req, ctx.userId); ${send}`)).toBe(false);
    });
});
