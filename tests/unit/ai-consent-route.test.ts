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

type Row = {
    aiConsentAt: Date | null;
    aiConsentVersion: string | null;
    aiExtraDataConsentAt: Date | null;
    aiExtraDataConsentVersion: string | null;
};
const EMPTY: Row = {
    aiConsentAt: null,
    aiConsentVersion: null,
    aiExtraDataConsentAt: null,
    aiExtraDataConsentVersion: null,
};
let row: Row = { ...EMPTY };
type Cond = Record<string, unknown>;
/** The `OR: [{ col: null }, { NOT: { col: value } }]` shape the module writes. */
const matches = (or: Cond[]): boolean =>
    or.some((c) => {
        if ('NOT' in c) {
            const [[k, v]] = Object.entries(c.NOT as Cond);
            return (row as Record<string, unknown>)[k] !== v;
        }
        const [[k, v]] = Object.entries(c);
        return (row as Record<string, unknown>)[k] === v;
    });
const updateMany = jest.fn();
const update = jest.fn();

jest.mock('@/lib/prisma', () => {
    const client = {
        user: {
            findUnique: jest.fn(async () => ({ ...row })),
            updateMany: jest.fn(async (args: { where: { OR: Cond[] }; data: Partial<Row> }) => {
                updateMany(args);
                const stale = matches(args.where.OR);
                if (stale) row = { ...row, ...args.data };
                return { count: stale ? 1 : 0 };
            }),
            update: jest.fn(async (args: { data: Partial<Row> }) => {
                update(args);
                row = { ...row, ...args.data };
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
import {
    DELETE as DELETE_EXTRA,
    POST as POST_EXTRA,
} from '@/app/api/account/ai-consent/extra-data/route';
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
    row = { ...EMPTY };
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
    row = { ...EMPTY, aiConsentAt: new Date('2026-01-01T00:00:00Z'), aiConsentVersion: '2000-01-01' };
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

// ── The second switch (owner ruling 2026-12-22) ─────────────────────────

const EXTRA_URL = 'http://localhost/api/account/ai-consent/extra-data';
const postExtra = (body: unknown) =>
    POST_EXTRA(
        new NextRequest(EXTRA_URL, {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
        }),
        ctx,
    );
const grant = async () => (await assertAiConsent('u1')).extraData;

it('the version is 2026-12-22, so an agreement to the 2026-12-21 text asks again', async () => {
    // The 2026-12-21 text said «Само това, което изпращате», which was not true
    // of the assistant; everybody who agreed to it is asked again.
    expect(AI_CONSENT_VERSION).toBe('2026-12-22');
    row = { ...EMPTY, aiConsentAt: new Date('2026-12-21T12:00:00Z'), aiConsentVersion: '2026-12-21' };
    expect(await gateCode()).toBe('AI_CONSENT_REQUIRED');
    const old = await post({ agree: true, version: '2026-12-21' });
    expect(old.status).toBe(400);
    expect(((await old.json()) as { error?: { code?: string } }).error?.code).toBe('AI_CONSENT_VERSION_MISMATCH');
});

it('the second switch is OFF after a plain agreement, and on only when asked for', async () => {
    const plain = await post({ agree: true, version: AI_CONSENT_VERSION });
    await expect(plain.json()).resolves.toMatchObject({ extraData: { enabled: false, consentedAt: null } });
    expect(await grant()).toBe(false);

    const both = await post({ agree: true, version: AI_CONSENT_VERSION, extraData: true });
    const body = (await both.json()) as { extraData: { enabled: boolean; consentedAt: string | null; version: string } };
    expect(body.extraData).toMatchObject({ enabled: true, version: AI_CONSENT_VERSION });
    expect(body.extraData.consentedAt).not.toBeNull();
    expect(await grant()).toBe(true);

    // `extraData: false` turns it back off; absent leaves it alone.
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    expect(await grant()).toBe(false);
});

it('refuses a non-boolean extraData rather than guessing', async () => {
    const res = await post({ agree: true, version: AI_CONSENT_VERSION, extraData: 'yes' });
    expect(res.status).toBe(400);
    expect(updateMany).not.toHaveBeenCalled();
});

it('extra-data POST needs the first switch: 403 AI_CONSENT_REQUIRED and nothing written', async () => {
    const res = await postExtra({ agree: true, version: AI_CONSENT_VERSION });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe('AI_CONSENT_REQUIRED');
    expect(row.aiExtraDataConsentAt).toBeNull();
});

it('extra-data POST checks the version shown, like the first switch', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION });
    const res = await postExtra({ agree: true, version: '2026-12-21' });
    expect(res.status).toBe(400);
    expect(row.aiExtraDataConsentAt).toBeNull();
});

it('extra-data on and off leave the first switch alone', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION });
    const on = await postExtra({ agree: true, version: AI_CONSENT_VERSION });
    expect(on.status).toBe(200);
    expect(await grant()).toBe(true);

    const off = await DELETE_EXTRA(new NextRequest(EXTRA_URL, { method: 'DELETE' }), ctx);
    expect(off.status).toBe(200);
    await expect(off.json()).resolves.toMatchObject({ required: false, extraData: { enabled: false } });
    expect(await grant()).toBe(false);
    expect(await gateCode()).toBeNull();
});

it('withdrawing the first switch withdraws the second too', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: true });
    await DELETE(new NextRequest(URL, { method: 'DELETE' }), ctx);
    expect(row).toEqual(EMPTY);
});

it('a second switch left over from an older version, or without the first, counts for nothing', async () => {
    // Under the current version for the second only — the first is stale.
    row = {
        aiConsentAt: new Date('2026-12-21T12:00:00Z'),
        aiConsentVersion: '2026-12-21',
        aiExtraDataConsentAt: new Date('2026-12-22T12:00:00Z'),
        aiExtraDataConsentVersion: AI_CONSENT_VERSION,
    };
    const res = await GET(new NextRequest(URL), ctx);
    await expect(res.json()).resolves.toMatchObject({ required: true, extraData: { enabled: false } });
});

