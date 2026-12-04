/**
 * No tenant-scoped route flushes the GLOBAL notification outbox — #3363.
 *
 * ## What happened
 *
 * `POST /api/t/{tenantSlug}/notification-settings/run-job` accepted
 * `jobType: 'processOutbox'` and called `processOutbox({ limit: 100 })`. That
 * function takes no tenant and applies no `tenantId` filter, and it reads
 * through the GLOBAL prisma client rather than `runInTenantContext` — so RLS
 * did not bind it either, the app role being a superuser.
 *
 * The effect: any single farm's OWNER or ADMIN could send up to 100 OTHER
 * farms' queued notifications whenever they liked, and read back
 * `{ sent, failed, skipped }` counted across every tenant.
 *
 * `ctx.tenantId` was resolved on that handler and not used on that branch,
 * while the sibling `dailySweep` branch passes it. The route even labelled its
 * own response "(Global)", so the scope was known; the reachability was not
 * weighed.
 *
 * ## Why a SOURCE guard is the right tool here, unusually
 *
 * This repository's rule is that guards assert text and prove nothing about
 * behaviour, so an executing test is normally preferred. The property here is
 * "this call is ABSENT from a population of routes", which is precisely the
 * case CLAUDE.md names a guard for — and the behaviour that replaced it (an
 * unknown `jobType` answering 400) is the route's pre-existing default path,
 * not new logic needing cover.
 *
 * What an executing test could NOT do is stop the branch being re-added under
 * a different `jobType` name, or the same call appearing on a different
 * tenant route. This ranges over every tenant-scoped route for the call, so it
 * covers both.
 *
 * ## The population is DERIVED
 *
 * From the filesystem through the shared `scripts/lib/api-routes.ts`, filtered
 * to the tenant tree — not a list of files, which would miss the next route.
 * Comments are stripped first: the route it was removed from explains the
 * removal AT LENGTH and names the function four times, so a raw-text scan
 * would report the thing it is checking for.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT, routeFiles } from '../../scripts/lib/api-routes';
import { blankNonCode } from '../helpers/blank-non-code';

/**
 * Does this source CALL the global outbox flush, as opposed to mentioning it?
 *
 * Routed through the SHARED `blankNonCode` rather than a local stripper, and
 * both meta-guards that police this caught the first draft for rolling its
 * own: `comment-stripper-order` because a hand-rolled stripper that removes
 * BLOCK comments before LINE comments deletes real code (a line comment
 * containing a block-open runs to the next close marker — #1497), and
 * `guards-blank-comments-before-matching` because a guard that text-matches
 * source must not count prose as the code it polices.
 *
 * `strings` is left OFF deliberately, against that guard's usual advice for a
 * structural subject: half of what this looks for IS a string — the import
 * specifier `'@/app-layer/notifications/processOutbox'`. Blanking strings
 * would delete the evidence and the guard would pass over a file that imports
 * the function. The call-shape half is unaffected either way, since a call is
 * not inside a string literal.
 */
export function callsGlobalOutboxFlush(src: string): boolean {
    const c = blankNonCode(src);
    // An import alone is not a call, and a call is what matters — but an
    // import with no call is dead weight that reads as wiring, so both count.
    return /\bprocessOutbox\s*\(/.test(c) || /from '@\/app-layer\/notifications\/processOutbox'/.test(c);
}

const TENANT_ROUTES = routeFiles().filter((f) => f.startsWith('src/app/api/t/'));

describe('the detector can select, and can fail', () => {
    it('fires on a real call', () => {
        expect(callsGlobalOutboxFlush('const r = await processOutbox({ limit: 100 });')).toBe(true);
    });

    it('fires on a bare import, which is wiring with no caller', () => {
        expect(
            callsGlobalOutboxFlush("import { processOutbox } from '@/app-layer/notifications/processOutbox';"),
        ).toBe(true);
    });

    it('does NOT fire on prose that names it — the removal is explained at length', () => {
        // Without the comment blanking this guard would report the very file
        // it is protecting, because that file's header discusses
        // `processOutbox` four times to say why it is gone.
        expect(
            callsGlobalOutboxFlush(
                '/** This route used to call processOutbox({ limit: 100 }) and must not again. */\nconst x = 1;',
            ),
        ).toBe(false);
        expect(callsGlobalOutboxFlush('// processOutbox was removed here\nconst y = 2;')).toBe(false);
        // The #1497 case the shared stripper handles and a block-first one does
        // not: a LINE comment containing a block-open. A naive stripper treats
        // everything to the next close marker as a comment, which would blank
        // the real call below and pass.
        expect(
            callsGlobalOutboxFlush(
                ['// see /* the note on */ outbox flushing', 'await processOutbox({ limit: 1 });'].join('\n'),
            ),
        ).toBe(true);
    });
});

describe('no tenant route flushes the global outbox (#3363)', () => {
    it('[outbox-flush] ranges over the real tenant route population', () => {
        console.log(
            `[outbox-flush] ${TENANT_ROUTES.length} tenant-scoped route file(s) scanned for a `
                + 'global outbox flush',
        );
        // A floor, so a walk that stopped resolving fails instead of passing
        // over nothing — the shape this repo keeps finding in its own guards.
        expect(TENANT_ROUTES.length).toBeGreaterThan(100);
    });

    it('not one of them calls processOutbox', () => {
        const offenders = TENANT_ROUTES.filter((rel) =>
            callsGlobalOutboxFlush(readFileSync(join(ROOT, rel), 'utf8')),
        ).sort();
        if (offenders.length > 0) {
            throw new Error(
                `${offenders.length} tenant-scoped route(s) call the GLOBAL outbox flush:\n\n`
                    + offenders.map((f) => `  ${f}`).join('\n')
                    + '\n\n`processOutbox` takes no tenant and reads through the global client, '
                    + 'so a tenant route calling it sends OTHER farms\' notifications and '
                    + 'returns cross-tenant counts (#3363). It is already on a 5-minute '
                    + 'schedule, so a manual trigger buys nothing. If an operator genuinely '
                    + 'needs one, it belongs on the platform-key surface where "global" '
                    + 'matches the credential.',
            );
        }
        expect(offenders).toEqual([]);
    });
});
