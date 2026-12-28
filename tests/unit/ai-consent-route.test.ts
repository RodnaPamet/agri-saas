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
const update = jest.fn();
type Event = { userId: string; switch: string; on: boolean; version: string; client: string | null; createdAt: Date };
let events: Event[] = [];
/** The order of the calls inside the transaction: the lock must come first. */
let steps: string[] = [];

jest.mock('@/lib/prisma', () => {
    const client = {
        user: {
            findUnique: jest.fn(async () => {
                steps.push('read');
                return { ...row };
            }),
            update: jest.fn(async (args: { data: Partial<Row> }) => {
                steps.push('write');
                update(args);
                row = { ...row, ...args.data };
                return { ...row };
            }),
        },
        aiConsentEvent: {
            createMany: jest.fn(async (args: { data: Event[] }) => {
                events.push(...args.data);
                return { count: args.data.length };
            }),
        },
        $queryRaw: jest.fn(async () => {
            steps.push('lock');
            return [];
        }),
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(client)),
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
import { AI_CONSENT_VERSION, assertAiConsent, assertAiExtraDataConsent, consentClientOf } from '@/lib/legal/ai-consent';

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
    events = [];
    steps = [];
    update.mockClear();
});

it('refuses AI with AI_CONSENT_REQUIRED until the person agrees, then lets it through', async () => {
    expect(await gateCode()).toBe('AI_CONSENT_REQUIRED');

    const res = await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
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
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    const first = row.aiConsentAt;
    await new Promise((r) => setTimeout(r, 5));
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    expect(row.aiConsentAt).toBe(first);
});

it.each([[{ agree: false, version: AI_CONSENT_VERSION }], [{ agree: 'yes', version: AI_CONSENT_VERSION }], [{}], [null]])(
    'refuses %j with AI_CONSENT_NOT_GIVEN and writes nothing',
    async (body) => {
        const res = await post(body);
        expect(res.status).toBe(400);
        const json = (await res.json()) as { error?: { code?: string } };
        expect(json.error?.code).toBe('AI_CONSENT_NOT_GIVEN');
        expect(update).not.toHaveBeenCalled();
    },
);

it('refuses a stale consent text with AI_CONSENT_VERSION_MISMATCH and writes nothing', async () => {
    const res = await post({ agree: true, version: '2000-01-01' });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error?: { code?: string } };
    expect(json.error?.code).toBe('AI_CONSENT_VERSION_MISMATCH');
    expect(update).not.toHaveBeenCalled();
});

it('withdrawal clears both columns and re-arms the gate', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    expect(await gateCode()).toBeNull();

    const res = await DELETE(new NextRequest(URL, { method: 'DELETE' }), ctx);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ required: true, consentedAt: null });
    expect(update.mock.calls.at(-1)![0]).toMatchObject({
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

it('the version is 2026-12-26, so an agreement to an older text asks again', async () => {
    // The 2026-12-21 text said «Само това, което изпращате», which was not true
    // of the assistant; everybody who agreed to it is asked again.
    expect(AI_CONSENT_VERSION).toBe('2026-12-26');
    row = { ...EMPTY, aiConsentAt: new Date('2026-12-21T12:00:00Z'), aiConsentVersion: '2026-12-21' };
    expect(await gateCode()).toBe('AI_CONSENT_REQUIRED');
    const old = await post({ agree: true, version: '2026-12-21' });
    expect(old.status).toBe(400);
    expect(((await old.json()) as { error?: { code?: string } }).error?.code).toBe('AI_CONSENT_VERSION_MISMATCH');
});

it('the second switch is OFF after a plain agreement, and on only when asked for', async () => {
    const plain = await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    await expect(plain.json()).resolves.toMatchObject({ extraData: { enabled: false, consentedAt: null } });
    expect(await grant()).toBe(false);

    const both = await post({ agree: true, version: AI_CONSENT_VERSION, extraData: true });
    const body = (await both.json()) as { extraData: { enabled: boolean; consentedAt: string | null; version: string } };
    expect(body.extraData).toMatchObject({ enabled: true, version: AI_CONSENT_VERSION });
    expect(body.extraData.consentedAt).not.toBeNull();
    expect(await grant()).toBe(true);

    // `extraData: false` turns it back off.
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    expect(await grant()).toBe(false);
});

/*
 * A body without a boolean `extraData` comes from a client showing OLDER
 * words: a web page left open across the deploy echoes the server's
 * `currentVersion` from a refusal, so the version alone cannot tell. Every
 * client showing the 2026-12-22 text sends `extraData`.
 */
it.each([[undefined], ['yes'], [1], [null]])(
    'extraData %j is AI_CONSENT_VERSION_MISMATCH and writes nothing',
    async (extraData) => {
        const res = await post({ agree: true, version: AI_CONSENT_VERSION, extraData });
        expect(res.status).toBe(400);
        const json = (await res.json()) as { error?: { code?: string; params?: { currentVersion?: string } } };
        expect(json.error?.code).toBe('AI_CONSENT_VERSION_MISMATCH');
        expect(update).not.toHaveBeenCalled();
    },
);

it('turning the first switch on again does not revive an earlier second switch', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: true });
    expect(await grant()).toBe(true);
    // Withdrawn, then the first switch alone agreed to again.
    await DELETE(new NextRequest(URL, { method: 'DELETE' }), ctx);
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    expect(await grant()).toBe(false);
    // And a stale second switch left on a row is cleared by a fresh first agreement.
    row = { ...row, aiExtraDataConsentAt: new Date('2026-12-22T00:00:00Z'), aiExtraDataConsentVersion: AI_CONSENT_VERSION };
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    expect(row.aiExtraDataConsentAt).toBeNull();
    expect(row.aiExtraDataConsentVersion).toBeNull();
});

it('decides from the row it has locked, so a withdrawal in between cannot leave the second switch on alone', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    expect(steps).toEqual(['lock', 'read', 'write']);

    // The gate before the transaction still saw the agreement; the locked read does not.
    const current = { ...row };
    const { prisma } = jest.requireMock('@/lib/prisma') as { prisma: { user: { findUnique: jest.Mock } } };
    prisma.user.findUnique.mockImplementationOnce(async () => current);
    row = { ...EMPTY };
    events = [];
    await postExtra({ agree: true, version: AI_CONSENT_VERSION });
    expect(row.aiExtraDataConsentAt).toBeNull();
    expect(events).toEqual([]);
});

it('extra-data POST needs the first switch: 403 AI_CONSENT_REQUIRED and nothing written', async () => {
    const res = await postExtra({ agree: true, version: AI_CONSENT_VERSION });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe('AI_CONSENT_REQUIRED');
    expect(row.aiExtraDataConsentAt).toBeNull();
});

it('extra-data POST checks the version shown, like the first switch', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
    const res = await postExtra({ agree: true, version: '2026-12-21' });
    expect(res.status).toBe(400);
    expect(row.aiExtraDataConsentAt).toBeNull();
});

it('extra-data on and off leave the first switch alone', async () => {
    await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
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
    // The voice agreement goes with them (#3902): it is of no use without the first.
    expect(row).toEqual({ ...EMPTY, voiceConsentAt: null, voiceConsentVersion: null });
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


// ── The field briefing needs BOTH switches (owner ruling 2026-12-22) ────

describe('assertAiExtraDataConsent', () => {
    const code = async () => {
        try {
            await assertAiExtraDataConsent('u1');
            return null;
        } catch (err) {
            return (err as { code?: string }).code ?? 'UNKNOWN';
        }
    };

    it('no consent at all → AI_CONSENT_REQUIRED', async () => {
        expect(await code()).toBe('AI_CONSENT_REQUIRED');
    });

    it('first switch only → its OWN code, because the remedy is a different question', async () => {
        await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
        expect(await code()).toBe('AI_EXTRA_DATA_CONSENT_REQUIRED');
    });

    it('both → through', async () => {
        await post({ agree: true, version: AI_CONSENT_VERSION, extraData: true });
        expect(await code()).toBeNull();
    });
});

// ── The history: one row per switch that changed (#3794) ────────────────

describe('the history of changes', () => {
    const said = () => events.map((e) => `${e.switch} ${e.on ? 'on' : 'off'} ${e.version}`);
    const agreed = `AI on ${AI_CONSENT_VERSION}`;

    it('names the switch, the text and the person; the same answer again adds nothing', async () => {
        await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
        expect(events).toEqual([
            { userId: 'u1', switch: 'AI', on: true, version: AI_CONSENT_VERSION, client: 'web', createdAt: row.aiConsentAt },
        ]);
        await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
        expect(events).toHaveLength(1);
    });

    it('a change of both switches is two rows, and withdrawing twice records it once', async () => {
        await post({ agree: true, version: AI_CONSENT_VERSION, extraData: true });
        expect(said()).toEqual([agreed, `EXTRA_DATA on ${AI_CONSENT_VERSION}`]);
        events = [];
        await DELETE(new NextRequest(URL, { method: 'DELETE' }), ctx);
        await DELETE(new NextRequest(URL, { method: 'DELETE' }), ctx);
        expect(said()).toEqual([`AI off ${AI_CONSENT_VERSION}`, `EXTRA_DATA off ${AI_CONSENT_VERSION}`]);
    });

    it('agreeing again without the second switch records that it went off', async () => {
        await post({ agree: true, version: AI_CONSENT_VERSION, extraData: true });
        events = [];
        await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
        expect(said()).toEqual([`EXTRA_DATA off ${AI_CONSENT_VERSION}`]);
    });

    it('agreeing to a newer text is a change, and an off row keeps the OLD text', async () => {
        const at = new Date('2026-12-22T00:00:00Z');
        row = { aiConsentAt: at, aiConsentVersion: '2026-12-22', aiExtraDataConsentAt: at, aiExtraDataConsentVersion: '2026-12-22' };
        await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
        expect(said()).toEqual([agreed, 'EXTRA_DATA off 2026-12-22']);
    });

    it('the second switch alone: on once, off once', async () => {
        await post({ agree: true, version: AI_CONSENT_VERSION, extraData: false });
        events = [];
        const off = () => DELETE_EXTRA(new NextRequest(EXTRA_URL, { method: 'DELETE' }), ctx);
        await postExtra({ agree: true, version: AI_CONSENT_VERSION });
        await postExtra({ agree: true, version: AI_CONSENT_VERSION });
        await off();
        await off();
        expect(said()).toEqual([`EXTRA_DATA on ${AI_CONSENT_VERSION}`, `EXTRA_DATA off ${AI_CONSENT_VERSION}`]);
    });

    it.each([
        [{ 'x-agrent-client': 'ios/1.4', authorization: 'Bearer x' }, 'ios'],
        [{}, 'web'],
        // A bearer caller that does not name itself, and a name nobody knows.
        [{ authorization: 'Bearer x' }, null],
        [{ 'x-agrent-client': 'curl/8' }, null],
    ])('%j is recorded as %s', (headers, client) => {
        expect(consentClientOf(new NextRequest(URL, { headers }))).toBe(client);
    });
});
