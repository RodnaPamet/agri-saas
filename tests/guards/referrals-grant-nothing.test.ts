/**
 * P10.5 (#1201), OD28 — a referral never joins anybody to anything.
 *
 * The SOURCE half of that rule. `tests/integration/p10-5-referrals.test.ts`
 * executes attribution and counts memberships, keys and the access grant
 * before and after; this guard covers the files no fixture exercises in full —
 * every file of the referral surface — and refuses any CODE reference to the
 * three things that would let a referral grant entry:
 *
 *   · `tenantMembership` — a join. Staff invitation into a farm is
 *     `TenantInvite`, a different act; `no-auto-join` holds its allowlist.
 *   · `accessKey` — the #3463 gate. A referral link is posted in public Viber
 *     groups, so a link that spent or minted a key would open the gate to the
 *     whole group.
 *   · `accessGrantedAt` — the other way past that gate.
 *
 * Comments are blanked first: these files EXPLAIN why they touch none of the
 * three, and an explanation is not a reference.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = process.cwd();
const REFERRAL_SURFACE = [
    'src/app-layer/usecases/referrals.ts',
    'src/lib/referrals/code.ts',
    'src/app/api/social/referrals/route.ts',
    'src/app/api/public/referrals/open/route.ts',
    'src/app/r/[code]/page.tsx',
    'src/app/r/[code]/ReferralOpenBeacon.tsx',
    'src/app/t/[tenantSlug]/(app)/invite-farmer/page.tsx',
    'src/app/t/[tenantSlug]/(app)/invite-farmer/InviteFarmerClient.tsx',
];

const FORBIDDEN = /\b(tenantMembership|accessKey|accessGrantedAt)\b/i;

describe('referrals grant nothing (OD28)', () => {
    it('reads a non-empty surface', () => {
        // The denominator: a renamed file must fail here, not pass over nothing.
        for (const rel of REFERRAL_SURFACE) expect(existsSync(join(ROOT, rel))).toBe(true);
        console.log(`[referrals-grant-nothing] ${REFERRAL_SURFACE.length} file(s) in the referral surface`);
    });

    it.each(REFERRAL_SURFACE)('%s names no membership, access key or access grant', (rel) => {
        const code = blankNonCode(readFileSync(join(ROOT, rel), 'utf8'), { strings: false });
        const hits = code
            .split('\n')
            .map((line, i) => ({ line, n: i + 1 }))
            .filter(({ line }) => FORBIDDEN.test(line));
        expect(hits).toEqual([]);
    });

    it('the detector sees a real reference (control)', () => {
        const synthetic = "await prisma.tenantMembership.create({ data });\n// accessKey in a comment\n";
        const code = blankNonCode(synthetic, { strings: false });
        expect(FORBIDDEN.test(code.split('\n')[0]!)).toBe(true);
        expect(FORBIDDEN.test(code.split('\n')[1]!)).toBe(false);
    });
});
