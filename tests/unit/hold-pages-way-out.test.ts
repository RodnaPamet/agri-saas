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
];

describe.each(Object.entries(HOLDS))('the %s hold', (_name, allowed) => {
    it.each(WAY_OUT)('admits %s', (path) => {
        expect(allowed(path)).toBe(true);
    });

    it('does not open the rest of the account surface (control)', () => {
        expect(allowed('/api/account/profile')).toBe(false);
        expect(allowed('/api/account/deletion/anything-else')).toBe(false);
        expect(allowed('/account/security')).toBe(false);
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
        expect(src).toMatch(/<DeleteAccountSection graceDays=\{DELETION_GRACE_DAYS\} initialDeletion=\{deletion\} \/>/);
    });
});
