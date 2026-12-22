/**
 * How many codes a pending-MFA ticket, and a person, may try.
 *
 * Real rows: the property is that a conditional UPDATE hands each attempt out
 * once, which a mocked client would agree with whatever the code did. The
 * per-person limiter is the real one too, switched off only where the
 * ticket's own cap is the thing being measured.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';

let personLimitOn = true;
jest.mock('@/lib/rate-limit/mutationRateLimit', () => {
    const real = jest.requireActual<typeof import('@/lib/rate-limit/mutationRateLimit')>(
        '@/lib/rate-limit/mutationRateLimit',
    );
    return {
        ...real,
        checkRateLimitDistributed: async (...a: Parameters<typeof real.checkRateLimitDistributed>) =>
            personLimitOn ? real.checkRateLimitDistributed(...a) : { allowed: true, remaining: 1, retryAfterMs: 0 },
    };
});

import { DB_AVAILABLE } from './db-helper';
import { POST as redeemRoute } from '@/app/api/auth/native/mfa/route';
import { env } from '@/env';
import { deriveChallenge, issueAuthCode, MAX_MFA_TICKET_ATTEMPTS, redeemMfaTicket } from '@/lib/auth/native/auth-codes';
import { prisma } from '@/lib/prisma';
import { encryptTotpSecret, generateTotpSecret } from '@/lib/security/totp-crypto';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const FARM = `mta-${randomUUID().slice(0, 8)}`;
const secret = generateTotpSecret();
let userId = '';

/** The current code for a base32 secret (RFC 6238), as an authenticator shows it. */
function currentCode(): string {
    const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
    const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
    const mac = createHmac('sha1', key).update(counter).digest();
    const at = mac[mac.length - 1]! & 0x0f;
    return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/** Six digits no window around now accepts: one off the current code, twice over. */
const wrongCode = () => String((Number(currentCode()) + 500_000) % 1_000_000).padStart(6, '0');

async function ticket() {
    const codeVerifier = randomBytes(32).toString('base64url');
    const { raw } = await issueAuthCode({
        userSessionRowId: null, userId, tenantId: FARM,
        codeChallenge: deriveChallenge(codeVerifier), redirectUri: 'native:mfa', purpose: 'PENDING_MFA',
    });
    return { rawCode: raw, codeVerifier };
}

describeFn('attempts on a pending-MFA ticket', () => {
    const rateMode = process.env.RATE_LIMIT_MODE;
    beforeAll(async () => {
        process.env.RATE_LIMIT_MODE = 'memory';
        await prisma.tenant.create({ data: { id: FARM, name: FARM, slug: FARM } });
    }, 60_000);
    // A fresh person each time, so one case's count is not the next one's.
    beforeEach(async () => {
        personLimitOn = true;
        userId = (await prisma.user.create({
            data: { email: `${randomUUID()}@example.test`, emailVerified: new Date() }, select: { id: true },
        })).id;
        await prisma.tenantMembership.create({ data: { tenantId: FARM, userId, role: 'EDITOR', status: 'ACTIVE' } });
        await prisma.userMfaEnrollment.create({
            data: {
                userId, tenantId: FARM, type: 'TOTP', isVerified: true, verifiedAt: new Date(),
                secretEncrypted: encryptTotpSecret(secret, env.AUTH_SECRET!),
            },
        });
    });
    afterAll(() => {
        if (rateMode === undefined) delete process.env.RATE_LIMIT_MODE;
        else process.env.RATE_LIMIT_MODE = rateMode;
    });

    it('requests arriving together share the cap rather than each getting one', async () => {
        personLimitOn = false;
        const t = await ticket();
        const answers = await Promise.all(
            Array.from({ length: 12 }, () => redeemMfaTicket({ ...t, totpCode: wrongCode() })),
        );
        const judged = answers.filter((a) => !a.ok && a.reason === 'code_invalid');
        expect(judged).toHaveLength(MAX_MFA_TICKET_ATTEMPTS);
        // And the ticket is finished, for the right code as well.
        expect(await redeemMfaTicket({ ...t, totpCode: currentCode() })).toEqual({ ok: false, reason: 'ticket_invalid' });
    });

    it('CONTROL: the right code on the last attempt still works', async () => {
        const t = await ticket();
        for (let i = 1; i < MAX_MFA_TICKET_ATTEMPTS; i++) {
            expect(await redeemMfaTicket({ ...t, totpCode: wrongCode() })).toEqual({
                ok: false, reason: 'code_invalid', attemptsRemaining: MAX_MFA_TICKET_ATTEMPTS - i,
            });
        }
        expect(await redeemMfaTicket({ ...t, totpCode: currentCode() })).toMatchObject({ ok: true, userId });
    });

    it('a new ticket is not a new allowance, and waiting does not cost the ticket', async () => {
        const first = await ticket();
        for (let i = 0; i < MAX_MFA_TICKET_ATTEMPTS; i++) await redeemMfaTicket({ ...first, totpCode: wrongCode() });

        const second = await ticket();
        const res = await redeemRoute(
            new NextRequest('http://localhost/api/auth/native/mfa', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ticket: second.rawCode, code_verifier: second.codeVerifier, code: currentCode() }),
            }),
            { params: Promise.resolve({}) },
        );
        expect(res.status).toBe(429);
        expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);

        personLimitOn = false; // the wait is over
        expect(await redeemMfaTicket({ ...second, totpCode: currentCode() })).toMatchObject({ ok: true });
    });
});
