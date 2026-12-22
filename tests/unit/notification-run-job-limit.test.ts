/**
 * Running the evidence-expiry sweep by hand scans the farm and queues mail, so
 * it has the hourly mail budget rather than the general per-minute one.
 */
import { NextRequest } from 'next/server';

const mockSweep = jest.fn(async (..._a: unknown[]) => ({}));
jest.mock('@/app-layer/jobs/dailyEvidenceExpiry', () => ({
    runDailyEvidenceExpiryNotifications: (...a: unknown[]) => mockSweep(...a),
}));
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: async () => ({ tenantId: 'farm-a', userId: 'admin', role: 'ADMIN' }),
}));

import { POST } from '@/app/api/t/[tenantSlug]/notification-settings/run-job/route';
import { EMAIL_DISPATCH_LIMIT } from '@/lib/security/rate-limit';

const saved = { mode: process.env.RATE_LIMIT_MODE, on: process.env.RATE_LIMIT_ENABLED };
beforeAll(() => {
    process.env.RATE_LIMIT_ENABLED = '1';
    process.env.RATE_LIMIT_MODE = 'memory';
});
afterAll(() => {
    for (const [key, value] of [['RATE_LIMIT_MODE', saved.mode], ['RATE_LIMIT_ENABLED', saved.on]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

it('runs up to the budget and then refuses before sweeping', async () => {
    const run = async () => {
        const res = await POST(
            new NextRequest('http://localhost/api/t/farm-a/notification-settings/run-job', {
                method: 'POST',
                body: JSON.stringify({ jobType: 'dailySweep' }),
            }) as never,
            { params: Promise.resolve({ tenantSlug: 'farm-a' }) } as never,
        );
        return res.status;
    };
    for (let i = 0; i < EMAIL_DISPATCH_LIMIT.maxAttempts; i++) expect(await run()).toBe(200);
    expect(await run()).toBe(429);
    expect(mockSweep).toHaveBeenCalledTimes(EMAIL_DISPATCH_LIMIT.maxAttempts);
});
