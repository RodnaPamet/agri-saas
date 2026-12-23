/**
 * The field briefing is made automatically, from the farm's records, when
 * «Табло» opens — so it needs BOTH AI switches (owner ruling 2026-12-22).
 * Without the second, nothing is read and nothing is sent: the route refuses
 * before the usecase runs.
 */
import { NextRequest } from 'next/server';

const getFieldBriefing = jest.fn();
jest.mock('@/app-layer/usecases/satellite-briefing', () => ({
    getFieldBriefing: (...a: unknown[]) => getFieldBriefing(...a),
}));
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: jest.fn(async () => ({ userId: 'u1', tenantId: 't1', requestId: 'r' })),
}));
let row: Record<string, unknown> | null = null;
jest.mock('@/lib/prisma', () => {
    const client = { user: { findUnique: jest.fn(async () => row) } };
    return { __esModule: true, default: client, prisma: client };
});

import { GET } from '@/app/api/t/[tenantSlug]/reports/field-briefing/route';
import { AI_CONSENT_VERSION } from '@/lib/legal/ai-consent';

const AT = new Date('2026-12-22T08:00:00Z');
const FIRST = { aiConsentAt: AT, aiConsentVersion: AI_CONSENT_VERSION, aiExtraDataConsentAt: null, aiExtraDataConsentVersion: null };
const BOTH = { ...FIRST, aiExtraDataConsentAt: AT, aiExtraDataConsentVersion: AI_CONSENT_VERSION };

const call = () =>
    GET(new NextRequest('http://localhost/api/t/acme/reports/field-briefing'), {
        params: Promise.resolve({ tenantSlug: 'acme' }),
    });
const codeOf = async (res: Response) => ((await res.json()) as { error?: { code?: string } }).error?.code;

beforeEach(() => {
    getFieldBriefing.mockReset().mockResolvedValue({ briefing: null });
});

it.each([
    ['no consent', null, 'AI_CONSENT_REQUIRED'],
    ['the first switch only', FIRST, 'AI_EXTRA_DATA_CONSENT_REQUIRED'],
])('%s → 403 %s, and the briefing is never made', async (_label, r, code) => {
    row = r;
    const res = await call();
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe(code);
    expect(getFieldBriefing).not.toHaveBeenCalled();
});

it('both switches → the briefing is made', async () => {
    row = BOTH;
    const res = await call();
    expect(res.status).toBe(200);
    expect(getFieldBriefing).toHaveBeenCalledTimes(1);
});
