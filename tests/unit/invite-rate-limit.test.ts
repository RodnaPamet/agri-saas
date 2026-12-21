/**
 * The invite allowance belongs to the person, whichever door they use.
 *
 * Drives the real limiter and the helper both organization routes issue through: the guard next door
 * proves a call is written, this proves what it counts.
 */
import { NextRequest } from 'next/server';

const createOrgInviteTokenMock = jest.fn();
jest.mock('@/app-layer/usecases/org-invites', () => ({
    __esModule: true,
    createOrgInviteToken: (...a: unknown[]) => createOrgInviteTokenMock(...a),
}));
const sendInviteEmailMock = jest.fn();
jest.mock('@/lib/email/invite-email', () => ({
    __esModule: true,
    sendInviteEmail: (...a: unknown[]) => sendInviteEmailMock(...a),
}));
jest.mock('@/lib/email/inviter-locale', () => ({
    __esModule: true,
    inviterLocale: async () => 'bg',
}));

import { issueOrgInvite } from '@/app/api/org/[orgSlug]/_lib/issue-invite';
import type { OrgContext } from '@/app-layer/types';
import { enforceInviteLimit } from '@/lib/invites/invite-rate-limit';
import { clearAllRateLimits, TENANT_INVITE_CREATE_LIMIT } from '@/lib/security/rate-limit';

const saved = { ...process.env };
beforeAll(() => {
    // The limiter is bypassed under jest unless this is explicitly '1'.
    process.env.RATE_LIMIT_ENABLED = '1';
    process.env.RATE_LIMIT_MODE = 'memory';
    delete process.env.AUTH_TEST_MODE;
    delete process.env.NEXT_TEST_MODE;
});
afterAll(() => {
    process.env = saved;
});
beforeEach(() => {
    clearAllRateLimits();
    jest.clearAllMocks();
    const at = new Date('2026-01-01T00:00:00Z');
    createOrgInviteTokenMock.mockResolvedValue({
        invite: { id: 'i', email: 'a@example.com', role: 'ORG_READER', expiresAt: at, createdAt: at },
        url: '/invite/org/t',
    });
    sendInviteEmailMock.mockResolvedValue({ sent: true });
});

const request = (ip: string) =>
    new NextRequest('http://localhost/api/anything', {
        method: 'POST',
        headers: { 'x-forwarded-for': ip },
    });

async function spend(userId: string) {
    for (let i = 0; i < TENANT_INVITE_CREATE_LIMIT.maxAttempts; i++) {
        // A different address each time: changing it must not refill anything.
        expect(await enforceInviteLimit(request(`203.0.113.${i}`), userId)).toBeUndefined();
    }
}

const org = (organizationId: string, userId: string) =>
    ({ organizationId, orgSlug: organizationId, userId }) as OrgContext;

it('refuses the invite past the allowance, and leaves another person theirs', async () => {
    await spend('u-1');
    expect((await enforceInviteLimit(request('198.51.100.1'), 'u-1'))?.status).toBe(429);
    expect(await enforceInviteLimit(request('198.51.100.1'), 'u-2')).toBeUndefined();
});

it('an organization invite spends the same allowance, and a refused one writes and sends nothing', async () => {
    await spend('u-1');

    const refused = await issueOrgInvite(request('198.51.100.1'), org('org-new', 'u-1'), {
        email: 'a@example.com',
        role: 'ORG_READER',
    });
    expect(refused.status).toBe(429);
    expect(createOrgInviteTokenMock).not.toHaveBeenCalled();
    expect(sendInviteEmailMock).not.toHaveBeenCalled();

    // Control: the same call from somebody with an allowance goes through.
    const ok = await issueOrgInvite(request('198.51.100.1'), org('org-new', 'u-2'), {
        email: 'a@example.com',
        role: 'ORG_READER',
    });
    expect(ok.status).toBe(201);
    expect(sendInviteEmailMock).toHaveBeenCalledTimes(1);
});
