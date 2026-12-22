/**
 * `GET …/audit-log/verify` has a budget of its own.
 *
 * The route is a GET, where `withApiErrorHandling`'s `rateLimit` option does
 * nothing, so the limit is only real if the handler enforces it. Executed for
 * that reason: a declared option would satisfy a source check.
 */
import { NextRequest } from 'next/server';

const mockVerify = jest.fn(async (..._a: unknown[]) => ({ valid: true, breaks: [] }));
jest.mock('@/lib/audit/verify', () => ({ verifyTenantChain: (...a: unknown[]) => mockVerify(...a) }));

const mockCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({ getTenantCtx: (...a: unknown[]) => mockCtx(...a) }));

import { GET } from '@/app/api/t/[tenantSlug]/audit-log/verify/route';
import { AUDIT_VERIFY_LIMIT } from '@/lib/security/rate-limit';

const call = async (tenantId: string, userId: string) => {
    mockCtx.mockResolvedValue({ tenantId, userId, role: 'ADMIN' });
    const res = await GET(
        new NextRequest(`http://localhost/api/t/${tenantId}/audit-log/verify`) as never,
        { params: Promise.resolve({ tenantSlug: tenantId }) } as never,
    );
    return res.status;
};

it('refuses past the farm budget, whoever asks, and leaves other farms alone', async () => {
    for (let i = 0; i < AUDIT_VERIFY_LIMIT.maxAttempts; i++) {
        expect(await call('farm-a', `admin-${i}`)).toBe(200);
    }
    expect(await call('farm-a', 'another-admin')).toBe(429);
    // Refused before the read, not after it.
    expect(mockVerify).toHaveBeenCalledTimes(AUDIT_VERIFY_LIMIT.maxAttempts);
    expect(await call('farm-b', 'admin-0')).toBe(200);
});
