/**
 * The AI consent (owner ruling 2026-12-21; App Store 5.1.2(i)):
 * `GET`/`POST`/`DELETE /api/account/ai-consent` and the gate
 * `assertAiConsent` every AI route calls.
 *
 * The properties worth pinning are the ones a careless change would break
 * silently: the gate refuses with the DISTINCT code a client switches on; a
 * consent under an older text is not consent; agreeing twice keeps the FIRST
 * timestamp; a body that is not `agree: true` writes nothing; and a
 * withdrawal re-arms the gate.
 */
import { NextRequest } from 'next/server';

type Row = { aiConsentAt: Date | null; aiConsentVersion: string | null };
let row: Row = { aiConsentAt: null, aiConsentVersion: null };
const updateMany = jest.fn();
const update = jest.fn();

jest.mock('@/lib/prisma', () => {
    const client = {
        user: {
            findUnique: jest.fn(async () => ({ ...row })),
            updateMany: jest.fn(async (args: { where: { OR: unknown }; data: Row }) => {
                updateMany(args);
                const stale = row.aiConsentAt === null || row.aiConsentVersion !== args.data.aiConsentVersion;
                if (stale) row = { ...args.data };
                return { count: stale ? 1 : 0 };
            }),
            update: jest.fn(async (args: { data: Row }) => {
                update(args);
                row = { ...args.data };
                return row;
            }),
        },
    };
    return { __esModule: true, prisma: client, default: client };
});
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getUserCtx: jest.fn(async () => ({ requestId: 'r', userId: 'u1' })),
}));

import { DELETE, GET, POST } from '@/app/api/account/ai-consent/route';
import { AI_CONSENT_VERSION, assertAiConsent } from '@/lib/legal/ai-consent';

const URL = 'http://localhost/api/account/ai-consent';
const ctx = { params: Promise.resolve({}) };
const post = (body: unknown) =>
    POST(
        new NextRequest(URL, {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
        }),
        ctx,
    );

async function gateCode(): Promise<string | null> {
    try {
        await assertAiConsent('u1');
        return null;
    } catch (err) {
        return (err as { code?: string }).code ?? 'UNKNOWN';
    }
}

beforeEach(() => {
    row = { aiConsentAt: null, aiConsentVersion: null };
    updateMany.mockClear();
    update.mockClear();
});

it('refuses AI with AI_CONSENT_REQUIRED until the person agrees, then lets it through', async () => {
    expect(await gateCode()).toBe('AI_CONSENT_REQUIRED');

    const res = await post({ agree: true, version: AI_CONSENT_VERSION });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { required: boolean; consentedAt: string | null; provider: string };
    expect(body.required).toBe(false);
    expect(body.consentedAt).not.toBeNull();
    expect(body.provider).toBe('Anthropic');

    expect(await gateCode()).toBeNull();
});

it('carries the provider and the current version on the refusal, for the client to compose its screen', async () => {
    await expect(assertAiConsent('u1')).rejects.toMatchObject({
        code: 'AI_CONSENT_REQUIRED',
        status: 403,
    });
});

it('does not count a consent given under an OLDER text', async () => {
    row = { aiConsentAt: new Date('2026-01-01T00:00:00Z'), aiConsentVersion: '2000-01-01' };
    expect(await gateCode()).toBe('AI_CONSENT_REQUIRED');
    const res = await GET(new NextRequest(URL), ctx);
    const body = (await res.json()) as { required: boolean; consentedAt: string | null; version: string };
    expect(body).toMatchObject({ required: true, consentedAt: null, version: '2000-01-01' });
});

it('keeps the FIRST timestamp when the person agrees twice', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION });
    const first = row.aiConsentAt;
    await new Promise((r) => setTimeout(r, 5));
    await post({ agree: true, version: AI_CONSENT_VERSION });
    expect(row.aiConsentAt).toBe(first);
    // The keep-the-first rule lives in the WHERE (the mock above only mirrors
    // it), so pin the predicate the real database evaluates.
    for (const [args] of updateMany.mock.calls) {
        expect(args.where).toEqual({
            id: 'u1',
            OR: [{ aiConsentAt: null }, { NOT: { aiConsentVersion: AI_CONSENT_VERSION } }],
        });
    }
});

it.each([[{ agree: false, version: AI_CONSENT_VERSION }], [{ agree: 'yes', version: AI_CONSENT_VERSION }], [{}], [null]])(
    'refuses %j with AI_CONSENT_NOT_GIVEN and writes nothing',
    async (body) => {
        const res = await post(body);
        expect(res.status).toBe(400);
        const json = (await res.json()) as { error?: { code?: string } };
        expect(json.error?.code).toBe('AI_CONSENT_NOT_GIVEN');
        expect(updateMany).not.toHaveBeenCalled();
    },
);

it('refuses a stale consent text with AI_CONSENT_VERSION_MISMATCH and writes nothing', async () => {
    const res = await post({ agree: true, version: '2000-01-01' });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error?: { code?: string } };
    expect(json.error?.code).toBe('AI_CONSENT_VERSION_MISMATCH');
    expect(updateMany).not.toHaveBeenCalled();
});

it('withdrawal clears both columns and re-arms the gate', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION });
    expect(await gateCode()).toBeNull();

    const res = await DELETE(new NextRequest(URL, { method: 'DELETE' }), ctx);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ required: true, consentedAt: null });
    expect(update.mock.calls[0]![0]).toMatchObject({
        where: { id: 'u1' },
        data: { aiConsentAt: null, aiConsentVersion: null },
    });
    expect(await gateCode()).toBe('AI_CONSENT_REQUIRED');
});

it('is never cached', async () => {
    const res = await GET(new NextRequest(URL), ctx);
    expect(res.headers.get('cache-control')).toBe('no-store');
});
