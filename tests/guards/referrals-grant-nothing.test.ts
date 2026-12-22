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
 *
 * ## The one invitation that DOES grant (owner ruling 2026-12-20, §1a)
 *
 * «Покани механизатор» on the same page is a membership grant, and it is
 * held to the opposite rule: it may reach the grant ONLY through the existing
 * staff-invite route (`/admin/members`, role `MECHANISATOR`), whose
 * `TenantInvite` is single-use and email-bound and is already on
 * `no-auto-join`'s allowlist. So the panel is outside the surface above, and a
 * second block asserts both directions: no farm-owner file names the members
 * route, and the panel names nothing else that writes.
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
    // The «Регистрирайте стопанство» redirect: sets the attribution cookie,
    // grants nothing (owner ruling 2026-12-21).
    'src/app/r/[code]/start/route.ts',
    'src/lib/referrals/cookie.ts',
    'src/app/t/[tenantSlug]/(app)/invite-farmer/page.tsx',
    'src/app/t/[tenantSlug]/(app)/invite-farmer/InviteFarmerClient.tsx',
    // §1b — the farm-owner lead: a phone number for staff, never a grant.
    'src/app-layer/usecases/referral-leads.ts',
    'src/app/api/public/referrals/lead/route.ts',
    'src/app/r/[code]/ReferralLeadForm.tsx',
    'src/app/api/t/[tenantSlug]/admin/referral-leads/route.ts',
    'src/app/api/t/[tenantSlug]/admin/referral-leads/[leadId]/route.ts',
];

/**
 * The staff alert READS the platform tenant's OWNER/ADMIN memberships to know
 * whom to tell, so it is outside the token rule above and held to the narrower
 * one that matters: it never WRITES a membership, key or grant.
 */
const LEAD_ALERT_JOB = 'src/app-layer/jobs/referral-lead-alert.ts';

const MECHANISATOR_PANEL = 'src/app/t/[tenantSlug]/(app)/invite-farmer/MechanisatorInvitePanel.tsx';
const MEMBERS_ROUTE = /['"`]\/admin\/members['"`]/;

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

    it('no farm-owner file reaches the staff-invite route', () => {
        for (const rel of REFERRAL_SURFACE) {
            const code = blankNonCode(readFileSync(join(ROOT, rel), 'utf8'), { strings: false });
            expect({ rel, reaches: MEMBERS_ROUTE.test(code) }).toEqual({ rel, reaches: false });
        }
    });

    it('the mechanisator panel grants ONLY through the existing staff invite, as MECHANISATOR', () => {
        const code = blankNonCode(readFileSync(join(ROOT, MECHANISATOR_PANEL), 'utf8'), { strings: false });
        // The positive control: it does reach the members route…
        expect(MEMBERS_ROUTE.test(code)).toBe(true);
        // …with that role and no other…
        expect(code).toMatch(/role:\s*'MECHANISATOR'/);
        expect(code.match(/role:\s*'[A-Z]+'/g)).toEqual(["role: 'MECHANISATOR'"]);
        // …and through no write of its own.
        expect(code).not.toMatch(/\b(tenantMembership|accessKey|accessGrantedAt|prisma)\b/i);
        // A generic between the name and the paren (`apiPost<T>(`) must count.
        expect((code.match(/\bapi(Post|Put|Patch|Delete)\s*(<[^>(]*>)?\(/g) ?? []).length).toBe(1);
        expect(code).not.toMatch(/\bfetch\(/);
    });

    it('the lead alert job only READS memberships, to find whom to tell', () => {
        // The staff read moved into `platformStaff()` (P11.8, shared with the
        // launch rollback mail), so the job and the helper are judged together.
        const code = [LEAD_ALERT_JOB, 'src/lib/platform/platform-staff.ts']
            .map((f) => blankNonCode(readFileSync(join(ROOT, f), 'utf8'), { strings: false }))
            .join('\n');
        expect(code).toMatch(/tenantMembership\.findMany\(/); // control: it is read
        expect(code).not.toMatch(/tenantMembership\.(create|update|upsert|delete)/);
        expect(code).not.toMatch(/\b(accessKey|accessGrantedAt)\b/i);
    });
});

