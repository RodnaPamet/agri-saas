/**
 * A person HELD at the terms, age or access-key gate can still leave (#3792
 * follow-up): download their data, ask to be deleted — including the
 * sole-owner steps that deletion asks for first — and cancel a deletion.
 *
 * Two halves. The allowlists are EXECUTED (the same predicates the Edge and
 * `assertNoSessionHold` read), and each hold page is checked to mount the
 * controls, because a reachable route with nothing offering it is #2844's
 * shape.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { blankNonCode } from '../helpers/blank-non-code';

import { NextRequest } from 'next/server';

import { assertNoSessionHold } from '@/lib/auth/session-holds';
import {
    isAccessKeyAllowedPath,
    isAgeConfirmationAllowedPath,
    isTermsAllowedPath,
} from '@/lib/auth/guard';

const HOLDS = {
    terms: isTermsAllowedPath,
    age: isAgeConfirmationAllowedPath,
    accessKey: isAccessKeyAllowedPath,
} as const;

const WAY_OUT = [
    '/api/account/export',
    '/api/account/deletion',
    '/api/account/deletion/farms',
    '/api/account/deletion/handover',
    '/api/account/deletion/org-handover',
];

const CODE_PAGE = [
    '/t/kod/auth/mfa',
    '/api/t/kod/security/mfa/enroll',
    '/api/t/kod/security/mfa/challenge/verify',
];

describe.each(Object.entries(HOLDS))('the %s hold', (_name, allowed) => {
    it.each(WAY_OUT)('admits %s', (path) => {
        expect(allowed(path)).toBe(true);
    });

    // An account route refused with MFA_REQUIRED sends the person to the farm's
    // code page and back: the page, and the calls it makes, must clear every
    // hold, or the way out loops between a hold and a code it cannot enter.
    it.each(CODE_PAGE)('admits the code page path %s', (path) => {
        expect(allowed(path)).toBe(true);
    });

    it('does not open the rest of the account surface (control)', () => {
        expect(allowed('/api/account/profile')).toBe(false);
        expect(allowed('/api/account/deletion/anything-else')).toBe(false);
        expect(allowed('/account/security')).toBe(false);
    });
});

describe('the server half admits the code page calls under each hold', () => {
    const claims = { terms: { termsPending: true }, age: { agePending: true }, accessKey: { accessPending: true } } as const;
    it.each(Object.entries(claims))('%s: the verify call passes, a farm page does not (control)', async (_name, claim) => {
        const session = { sub: 'u-1', ...claim } as unknown as Parameters<typeof assertNoSessionHold>[0];
        const at = (path: string) => new NextRequest(`https://app.example${path}`);
        await expect(assertNoSessionHold(session, at('/api/t/kod/security/mfa/challenge/verify'))).resolves.toBeUndefined();
        await expect(assertNoSessionHold(session, at('/api/t/kod/journal'))).rejects.toMatchObject({ status: 403 });
    });
});

describe('each hold page offers the way out', () => {
    it.each(['accept-terms', 'confirm-age', 'access-key'])('/%s mounts HeldAccountExits', (page) => {
        const src = blankNonCode(readFileSync(join(process.cwd(), 'src/app', page, 'page.tsx'), 'utf8'));
        expect(src).toMatch(/import \{ HeldAccountExits \} from '@\/app\/account\/security\/HeldAccountExits'/);
        expect(src).toMatch(/<HeldAccountExits userId=\{session\.user\.id\} \/>/);
    });

    it('the controls are the account page\u2019s own, not a copy', () => {
        const src = blankNonCode(readFileSync(join(process.cwd(), 'src/app/account/security/HeldAccountExits.tsx'), 'utf8'));
        expect(src).toMatch(/<DataExportSection \/>/);
        expect(src).toMatch(/<DeleteAccountSection\s+graceDays=\{DELETION_GRACE_DAYS\}\s+initialDeletion=\{deletion\}\s+appleConfirm=\{apple\.canEndOnWeb\}\s+\/>/);
    });

    it('the anchor id is on the item, not the trigger, so Radix keeps the trigger id the region is labelled by', () => {
        const src = blankNonCode(readFileSync(join(process.cwd(), 'src/app/account/security/HeldAccountExits.tsx'), 'utf8'));
        expect(src).toMatch(/<AccordionItem [^>]*id="held-account-exits"/);
        expect(src).not.toMatch(/<AccordionTrigger [^>]*\bid=/);
        // With a deletion pending, the line under the heading names the cancel.
        expect(src).toMatch(/t\(deletion \? 'whyPending' : 'why'\)/);
    });
});
