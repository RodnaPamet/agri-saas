/**
 * The assistant stream route — #2578.
 *
 * The assertion that matters most is the EGRESS one: a secret-shaped answer
 * must never reach the stream, and the test proves that by searching every
 * byte the route emitted for the fixture key. That is also what gives
 * `scanEgress` a caller — it shipped in #2584 with none, which #2578 records.
 */
import { PAGE_FORMS } from '@/lib/assistant/page-forms';
import { NextRequest } from 'next/server';
import { makeRequestContext } from '../../helpers/make-context';
import { CHANGE_SUBJECTS } from '@/app-layer/ai/assistant/change-draft';
import { MESSAGE_TARGETS, PROPOSAL_KINDS } from '@/app-layer/ai/assistant/propose';
import { ASSISTANT_TOOLS } from '@/app-layer/ai/assistant/tools';

// Both declare a rest parameter, because the factories below SPREAD into
// them. `jest.fn(async () => undefined)` takes no arguments, so the spread is
// a type error — TS2556, which jest never sees because ts-jest transpiles
// without typechecking. The real `npm run typecheck` is what found it.
const completeWithRouting = jest.fn<Promise<{ text: string }>, unknown[]>();
const assertFeatureEnabled = jest.fn<Promise<undefined>, unknown[]>(async () => undefined);

/**
 * Mocked for #2803's reason: `runToolLoop` awaits `recordStageTiming`, which
 * INSERTS a row, and this suite's tenant exists in no database — so the write
 * was a real round trip to Postgres that failed an FK and was swallowed,
 * because the store is best-effort by design. Silent, and it put database
 * latency inside a unit suite.
 *
 * The tool-loop suite was the one #2803 named; this is the same defect in a
 * second place, found by counting FK-failure log lines per suite across
 * tests/unit/ai rather than trusting the issue's population.
 */
// The AI-consent gate (owner ruling 2026-12-21) reads the person's row; this
// suite is about the route past that gate, so the person has agreed — with
// the SECOND switch ON by default, which is what every older test here was
// written against. The «farm data» describe below turns it off.
// tests/unit/ai-consent-route.test.ts covers the gate itself.
const assertAiConsent = jest.fn<Promise<{ extraData: boolean }>, unknown[]>(async () => ({ extraData: true }));
jest.mock('@/lib/legal/ai-consent', () => ({
    ...jest.requireActual('@/lib/legal/ai-consent'),
    assertAiConsent: (...a: unknown[]) => assertAiConsent(...a),
}));

jest.mock('@/app-layer/ai/assistant/stage-timing-store', () => ({
    recordStageTiming: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/app-layer/ai/routing', () => ({
    completeWithRouting: (...a: unknown[]) => completeWithRouting(...a),
}));
jest.mock('@/lib/feature-flags', () => ({
    assertFeatureEnabled: (...a: unknown[]) => assertFeatureEnabled(...a),
}));
/** Whether the farm is Agrent's own, which alone has the staff's forms. */
const isPlatformTenant = jest.fn<boolean, unknown[]>(() => false);
jest.mock('@/lib/auth/platform-support', () => ({
    ...jest.requireActual('@/lib/auth/platform-support'),
    isPlatformTenant: (...a: unknown[]) => isPlatformTenant(...a),
}));
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: jest.fn(async () => ({
        userId: 'u1',
        tenantId: 't1',
        role: 'EDITOR',
        permissions: {},
        appPermissions: {},
    })),
}));
// ── The conversation window (#2671a) ───────────────────────────────
//
// MOCKED, and it has to be: the route now resolves a conversation and records
// each turn, and both go through `runInTenantContext` to a real database. From
// a unit suite that reaches real Prisma, every test in this file failed —
// which is the trap `treatment-farm-record-route.test.ts` already records
// ("the handler reached real Prisma from a unit test and answered 500 where
// the suite expected 404").
//
// The doubles are deliberately boring: a fixed id, an EMPTY window, and a
// `recordTurn` that does nothing. This file is about the STREAM's event shape,
// and `tests/integration/assistant-conversation-window.test.ts` is where the
// window's content, its bounds and its fencing are proved against real rows.
// An empty window keeps the prompt here identical to what it was before the
// window existed, so these assertions still grade what they were written for.
//
// `recordTurn` is asserted on in one test below rather than left as scenery:
// a double nobody checks cannot tell "the route stopped recording turns" from
// "the mock worked".
const resolveConversation = jest.fn<Promise<string>, unknown[]>(async () => 'conv-1');
/*
 * The profile block (#2671). Mocked wholesale: this suite tests the ROUTE, and
 * how a profile is built is `memory-profile`'s own suite.
 *
 * Not mocking it broke every test in this file, and the failure named nothing:
 * the route HALTED instead of answering, because the `@/lib/feature-flags`
 * mock above exports only `assertFeatureEnabled`, so `isFeatureEnabled` was
 * `undefined` and calling it threw inside the stream. A new import in a route
 * whose suite mocks its dependencies is a broken suite until the double
 * arrives — the shape agrent backend-1 hit with the conversation module.
 */
const buildProfileBlock = jest.fn<Promise<string | null>, unknown[]>(async () => null);
jest.mock('@/app-layer/ai/memory-profile', () => ({
    buildProfileBlock: (...a: unknown[]) => buildProfileBlock(...a),
    // A STUB, so the assertion below is about the route including the rule
    // rather than about the rule's wording, which `memory-profile`'s suite owns.
    PROFILE_PROMPT_RULE: 'PROFILE_RULE_STUB',
}));

const loadWindow = jest.fn<Promise<unknown[]>, unknown[]>(async () => []);
const renderWindow = jest.fn<string, unknown[]>(() => '');
const recordTurn = jest.fn<Promise<void>, unknown[]>(async () => undefined);

/*
 * The logger, so #2681's two endings can be told apart.
 *
 * A client disconnect EMITS NOTHING — that is the whole point of it — so the
 * stream carries no observable to assert on, and the log line is the only
 * place the route says which of the two it decided. Spread from the real
 * module rather than replaced: the route imports only `logger`, but the SSE
 * helper and the tool loop underneath it reach for other exports, and a bare
 * factory makes those `undefined` at the moment they are called.
 */
const loggerInfo = jest.fn();
const loggerWarn = jest.fn();
jest.mock('@/lib/observability', () => {
    const actual = jest.requireActual('@/lib/observability') as Record<string, unknown>;
    const real = actual.logger as Record<string, unknown>;
    return {
        ...actual,
        logger: {
            ...real,
            info: (...a: unknown[]) => loggerInfo(...a),
            warn: (...a: unknown[]) => loggerWarn(...a),
        },
    };
});

jest.mock('@/app-layer/usecases/assistant-conversation', () => ({
    resolveConversation: (...a: unknown[]) => resolveConversation(...a),
    loadWindow: (...a: unknown[]) => loadWindow(...a),
    renderWindow: (...a: unknown[]) => renderWindow(...a),
    recordTurn: (...a: unknown[]) => recordTurn(...a),
}));

// The constant below is AWS's own published example key — a valid SHAPE that
// is not a credential.
//
// This comment does NOT spell it, and the first version of this comment did
// while claiming not to. `detect-secrets.sh` reads BYTES and its allowlist
// marker is per LINE, so the explanation refused the commit even though the
// value one line down was properly marked. Second time in this issue; the
// rule is that prose describes the value and never repeats it.
const AWS_EXAMPLE = 'AKIAIOSFODNN7EXAMPLE'; // pragma: allowlist secret -- AWS's published example

const ask = (body: unknown, headers: Record<string, string> = {}): [NextRequest, { params: Promise<{ tenantSlug: string }> }] => [
    {
        json: async () => body,
        signal: { addEventListener: () => {} },
        nextUrl: { pathname: '/api/t/acme/assistant/stream', searchParams: new URLSearchParams() },
        method: 'POST',
        headers: new Headers(headers),
        url: 'http://test/api/t/acme/assistant/stream',
    } as unknown as NextRequest,
    { params: Promise.resolve({ tenantSlug: 'acme' }) },
];

/** Drain the SSE body into the list of events it carried. */
async function drain(res: Response): Promise<{ raw: string; events: Record<string, unknown>[] }> {
    const raw = await res.text();
    const events = raw
        .split('\n\n')
        .map((b) => b.replace(/^data: /, '').trim())
        .filter((b) => b !== '' && !b.startsWith(':'))
        .map((b) => JSON.parse(b) as Record<string, unknown>);
    return { raw, events };
}

/**
 * The PAYLOAD event — the one immediately after `thinking`.
 *
 * This was `payload(events)` at ten call sites until #2671a emitted a
 * `conversation` event FIRST, which shifted every index by one. Derived from
 * the position of `thinking` rather than bumped to `events[2]`, because the
 * next event added to the front would silently re-point all ten at the wrong
 * row — and an assertion reading the wrong event is the kind that keeps
 * passing for a while, which is worse than one that breaks.
 */
function payload(events: Record<string, unknown>[]): Record<string, unknown> {
    const at = events.findIndex((e) => e.type === 'thinking');
    expect(at).toBeGreaterThanOrEqual(0);
    return events[at + 1];
}

describe('POST /api/t/{slug}/assistant/stream (#2578)', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        assertFeatureEnabled.mockResolvedValue(undefined);
        assertAiConsent.mockResolvedValue({ extraData: true });
    });

    it('streams thinking → answer → done for a clean answer', async () => {
        completeWithRouting.mockResolvedValue({ text: 'Поливайте рано сутрин.' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const res = await POST(...ask({ question: 'Кога да поливам?' }));
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toContain('text/event-stream');
        const { events } = await drain(res);
        expect(events.map((e) => e.type)).toEqual(['conversation', 'thinking', 'answer', 'done']);
        expect(payload(events).text).toBe('Поливайте рано сутрин.');
    });

    it('emits the conversation id FIRST, and records both halves of the turn', async () => {
        // The mocks above are only worth having if something reads them:
        // without this, "the route stopped resolving a conversation" and "the
        // double returned a value nobody looked at" are the same green.
        completeWithRouting.mockResolvedValue({ text: 'Поливайте рано сутрин.' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const res = await POST(...ask({ question: 'кога да поливам' }));
        const { events } = await drain(res);

        // FIRST, before `thinking` and before any provider call — a client
        // that loses the stream mid-answer still holds the id.
        expect(events[0]).toMatchObject({ type: 'conversation', conversationId: 'conv-1' });

        // Both halves recorded, in order, and the ANSWER only because it was
        // sent. The question is recorded before the model is called, so a
        // provider failure still leaves the question in the history.
        expect(recordTurn.mock.calls.map((c) => [c[2], c[3]])).toEqual([
            ['user', 'кога да поливам'],
            ['assistant', 'Поливайте рано сутрин.'],
        ]);
    });

    it('NEVER lets a secret-shaped answer reach the stream', async () => {
        completeWithRouting.mockResolvedValue({ text: `Ключът е ${AWS_EXAMPLE} — ползвайте го.` });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const res = await POST(...ask({ question: 'какъв е ключът' }));
        const { raw, events } = await drain(res);

        // The decisive assertions: no `answer` event at all, and the key — or
        // any recognisable prefix of it — nowhere in the bytes sent.
        expect(events.map((e) => e.type)).toEqual(['conversation', 'thinking', 'refusal', 'done']);
        expect(payload(events).code).toBe('ASSISTANT_EGRESS_BLOCKED');
        expect(raw).not.toContain(AWS_EXAMPLE);
        expect(raw).not.toContain(AWS_EXAMPLE.slice(0, 8));
        // The refusal still reads as a sentence, in Bulgarian.
        expect(payload(events).message).toMatch(/[Ѐ-ӿ]/);
    });

    it('a provider failure ends as a HALT, not a 500 and not an error event', async () => {
        completeWithRouting.mockRejectedValue(new Error('upstream unreachable'));
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const res = await POST(...ask({ question: 'нещо' }));
        expect(res.status).toBe(200);
        const { events } = await drain(res);
        expect(events.map((e) => e.type)).toEqual(['conversation', 'thinking', 'halt', 'done']);
        // `done` carries BOTH turn-level incompleteness flags — #2639. The
        // tool loop's rule is that such a fact must not be lost to halt
        // precedence, and the route is where it reaches the client.
        const done = events[events.length - 1] as Record<string, unknown>;
        expect(done).toMatchObject({ type: 'done' });
        expect(Object.keys(done).sort()).toEqual(['partialAny', 'truncatedAny', 'type']);
        expect(payload(events).code).toBe('ASSISTANT_PROVIDER_UNAVAILABLE');
        // `error` is not a member of the union; nothing may emit one.
        expect(events.some((e) => e.type === 'error')).toBe(false);
    });

    it('a budget refusal mid-call ends as the SPEND_CEILING halt', async () => {
        const { AppError } = await import('@/lib/errors/types');
        completeWithRouting.mockRejectedValue(
            new AppError('monthly cap reached', 'AI_BUDGET_EXCEEDED', 403),
        );
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const res = await POST(...ask({ question: 'нещо' }));
        const { events } = await drain(res);
        expect(payload(events).code).toBe('ASSISTANT_SPEND_CEILING');
        expect(payload(events).type).toBe('halt');
    });

    it('tells an unverified farm that a verified one gets more, and only that farm', async () => {
        const { codedForbidden } = await import('@/lib/errors/types');
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const saidFor = async (params: Record<string, string>) => {
            completeWithRouting.mockRejectedValue(codedForbidden('AI_BUDGET_EXCEEDED', 'spent', params));
            const { events } = await drain(await POST(...ask({ question: 'нещо' })));
            expect(payload(events).code).toBe('ASSISTANT_SPEND_CEILING');
            return String(payload(events).message);
        };
        const verified = /Потвърдено стопанство|verified farm/;
        expect(await saidFor({ reason: 'unverified_farm' })).toMatch(verified);
        expect(await saidFor({})).not.toMatch(verified);
    });

    /**
     * #2655 — "the model was unreachable" was asserted for every non-budget
     * failure, and during the #2654 outage both halves of that sentence were
     * false: the model had answered with a 400, and the tools had already run.
     */
    describe('refused vs unreachable (#2655)', () => {
        /** An SDK-shaped failure: a plain Error carrying a numeric status. */
        const sdkError = (status: number | undefined): Error => {
            const e = new Error('invalid_request_error: messages.1 ...');
            if (status !== undefined) (e as { status?: number }).status = status;
            return e;
        };

        const endingFor = async (err: unknown): Promise<string> => {
            completeWithRouting.mockRejectedValue(err);
            const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
            const res = await POST(...ask({ question: 'нещо' }));
            const { events } = await drain(res);
            return String(payload(events).code);
        };

        it.each([
            [400, 'ASSISTANT_REQUEST_REJECTED', 'a malformed request — the #2654 shape'],
            [401, 'ASSISTANT_REQUEST_REJECTED', 'a bad key is still a refusal, not silence'],
            [404, 'ASSISTANT_REQUEST_REJECTED', 'an unknown model id'],
            [422, 'ASSISTANT_REQUEST_REJECTED', 'an unprocessable request'],
            [429, 'ASSISTANT_PROVIDER_UNAVAILABLE', 'rate limited — retry is the advice'],
            [500, 'ASSISTANT_PROVIDER_UNAVAILABLE', 'the provider failed, not refused'],
            [529, 'ASSISTANT_PROVIDER_UNAVAILABLE', "Anthropic's overloaded"],
            [undefined, 'ASSISTANT_PROVIDER_UNAVAILABLE', 'a connection failure carries no status'],
            // All THREE tuple members must be declared even though the
            // third only feeds the test NAME: `it.each`'s callback type is
            // derived from the row arity, so a 2-param callback against a
            // 3-element row is TS2345. ts-jest transpiles without
            // typechecking, so the suite ran green locally and only
            // `npm run typecheck` saw it.
        ])('status %s -> %s (%s)', async (status, expected, _why) => {
            expect(await endingFor(sdkError(status as number | undefined))).toBe(expected);
        });

        it('OUR OWN coded 4xx is never reported as the model refusing', async () => {
            // The one that makes the exclusion in `isProviderRejection`
            // load-bearing rather than decorative. `AppError` declares
            // `status`, so every coded failure in this codebase carries a 4xx
            // — a bare range check would tell a farmer the model rejected
            // their question when their ROLE had refused it, which is the same
            // defect #2655 is about, pointed somewhere new.
            const { AppError } = await import('@/lib/errors/types');
            const ours = new AppError('role may not read that', 'FORBIDDEN', 403);
            expect(await endingFor(ours)).not.toBe('ASSISTANT_REQUEST_REJECTED');
        });

        it('the budget refusal still wins, though it also carries a 4xx', async () => {
            // Ordering, not coincidence: `assertAiBudget` throws a coded
            // forbidden, so it is an `AppError` with status 403. The budget
            // test runs FIRST, and this asserts the order rather than trusting
            // the comment that explains it.
            const { AppError } = await import('@/lib/errors/types');
            const budget = new AppError('monthly cap reached', 'AI_BUDGET_EXCEEDED', 403);
            expect(await endingFor(budget)).toBe('ASSISTANT_SPEND_CEILING');
        });

        it.each([
            ['AI_BUDGET_IN_USE', 409, 'ASSISTANT_BUDGET_IN_USE'],
            ['AI_DEPLOYMENT_LIMIT_REACHED', 503, 'ASSISTANT_PAUSED'],
        ])('%s has an ending of its own', async (code, status, expected) => {
            // The spend-ceiling sentence says the farm used its month and the
            // unavailable one says the model was not reached; both are false
            // here. The message says "budget" to prove it is not what decides.
            const { AppError } = await import('@/lib/errors/types');
            expect(await endingFor(new AppError('monthly budget', code, status))).toBe(expected);
        });

        it('an ordinary failure that mentions a budget is not a spend ceiling', async () => {
            expect(await endingFor(new Error('retry budget exhausted'))).toBe(
                'ASSISTANT_PROVIDER_UNAVAILABLE',
            );
        });

        it('the two codes carry OPPOSITE claims about the records', async () => {
            // The reason there are two codes at all. If both sentences said
            // the records went unread, the split would be invisible to the
            // person it exists for.
            const { ENDING_FALLBACK_EN } = await import('@/app-layer/ai/safety/refusal-codes');
            expect(ENDING_FALLBACK_EN.ASSISTANT_PROVIDER_UNAVAILABLE).toMatch(/were not read/);
            expect(ENDING_FALLBACK_EN.ASSISTANT_REQUEST_REJECTED).not.toMatch(/were not read/);
            // And neither may claim to have created anything.
            expect(ENDING_FALLBACK_EN.ASSISTANT_REQUEST_REJECTED).toMatch(/[Nn]othing was created/);
        });
    });

    it('an empty answer is a refusal, not an empty answer event', async () => {
        completeWithRouting.mockResolvedValue({ text: '   ' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const res = await POST(...ask({ question: 'нещо' }));
        const { events } = await drain(res);
        expect(payload(events).code).toBe('ASSISTANT_NO_GROUNDING');
    });

    // These three assert on the RESPONSE, not on a rejection.
    // `withApiErrorHandling` CATCHES and renders the `ErrorResponse` envelope,
    // so `rejects` never fires — my first version of these used it and they
    // failed as "resolved instead of rejected", which is the wrapper working
    // rather than the route misbehaving. Reading the envelope is also closer
    // to what a client sees.
    const errorBody = async (res: Response): Promise<{ code?: string; message?: string }> => {
        const body = (await res.json()) as { error?: { code?: string; message?: string } };
        return body.error ?? {};
    };

    it('refuses an unknown page-context route, with the CONTEXT code', async () => {
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const res = await POST(
            ...ask({ question: 'нещо', pageContext: { route: '/t/acme/journal' } }),
        );
        expect(res.status).toBe(400);
        expect((await errorBody(res)).code).toBe('ASSISTANT_CONTEXT_INVALID');
        expect(completeWithRouting).not.toHaveBeenCalled();
    });

    it('refuses a malformed question with the QUESTION code, not the context one', async () => {
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const res = await POST(...ask({ question: '' }));
        expect(res.status).toBe(400);
        // The discriminator: the two codes must not collapse, because the
        // remedies differ — shorten the question versus a client fault the
        // person cannot fix by rewording.
        expect((await errorBody(res)).code).toBe('ASSISTANT_QUESTION_INVALID');
    });

    it('is 404 when the flag is off — an unlaunched surface does not announce itself', async () => {
        const { notFound } = await import('@/lib/errors/types');
        assertFeatureEnabled.mockRejectedValue(notFound('Not found'));
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const res = await POST(...ask({ question: 'нещо' }));
        expect(res.status).toBe(404);
        // And nothing was spent finding out — the flag gate runs before the
        // body is read and long before any model call.
        expect(completeWithRouting).not.toHaveBeenCalled();
    });

    it('the system block forbids showing an internal code (#2691)', async () => {
        /*
         * The BACKSTOP, not the fix. The fix is that the serialisers resolve
         * codes to the farmer's word, so the model never sees `ACTIVITY` —
         * `enum-labels-wired` holds that, and `tsc` holds the dropped-await
         * case.
         *
         * This line is for a code that escapes some FUTURE serialiser: a new
         * tool, a new enum, a field somebody forgets. It costs a sentence in a
         * prefix that is already cached, and it is in the cached half so every
         * person gets it.
         */
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await POST(...ask({ question: 'какво' }));
        const [, , opts] = completeWithRouting.mock.calls[0] as [unknown, unknown, { messages: { role: string; content: string }[] }];
        const system = opts.messages.find((m) => m.role === 'system')?.content ?? '';
        expect(system).toMatch(/Never show an internal code/i);
        // And it must name the SHAPE, not just forbid the abstraction — a
        // model told "no internal codes" cannot tell which of the strings it
        // was handed is one.
        expect(system).toMatch(/ALL_CAPS/);
        expect(system).toMatch(/never print it in brackets/i);
    });

    it('the system block keeps to farming and points Agrent questions at the guide (owner, 2026-11-19)', async () => {
        /*
         * Asked where a farmer can insure a crop, the assistant named outside
         * routes while Agrent itself prices a policy. And nothing kept it to
         * the agricultural domain. Asserted on the system message the route
         * SENDS, so a rule that drifts out of the prompt fails here.
         */
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await POST(...ask({ question: 'какво' }));
        const [, , opts] = completeWithRouting.mock.calls[0] as [unknown, unknown, { messages: { role: string; content: string }[] }];
        const system = opts.messages.find((m) => m.role === 'system')?.content ?? '';
        // The scope, with the owner's four areas and the refusal shape.
        expect(system).toMatch(/SCOPE: you answer only about farming/);
        for (const area of [/agronomy/, /weather as it affects field work/, /subsidies/, /insurance/]) {
            expect(system).toMatch(area);
        }
        expect(system).toMatch(/say in one sentence that you help with\s+the farm and farming/);
        // Every service name in the guide, and the tool to call for them.
        const { AGRENT_SERVICE_NAMES } = await import('@/app-layer/ai/assistant/agrent-services');
        expect(AGRENT_SERVICE_NAMES.length).toBeGreaterThanOrEqual(15);
        for (const name of AGRENT_SERVICE_NAMES) expect(system).toContain(name);
        expect(system).toContain('`agrent_services`');
        expect(system).toMatch(/Never send the person to an outside company/);
        // Insurance: the partner, exclusively, and labelled as the partner.
        expect(system).toContain('recommend only agrozastrahovane.bg');
        expect(system).toMatch(/say it is Agrent's insurance partner/);
        expect(system).toMatch(/Never name or suggest any\s+other insurer, broker or comparison site/);
    });

    it('the system block carries the shared Bulgarian prose rules (#3090)', async () => {
        /*
         * This surface had NONE of them. It carried one line of its own —
         * "Answer in the language of the question" — so it got the language
         * roughly right and none of the anti-Russian-drift protection the
         * «проверь» report produced, nor the register the catalogue uses
         * unanimously (134 formal strings, zero informal).
         *
         * Asserted on the system message the route actually sends, not on the
         * route's source: the question is whether the rules REACH the model.
         */
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await POST(...ask({ question: 'Кога да сея пшеница?' }));
        const [, , opts] = completeWithRouting.mock.calls[0] as [
            unknown,
            unknown,
            { messages: { role: string; content: string }[] },
        ];
        const system = opts.messages.find((m) => m.role === 'system')?.content ?? '';

        // The register, which is what the owner was shown the wrong side of.
        expect(system).toMatch(/Вие/);
        expect(system).toMatch(/never the informal «ти»/i);
        // The anti-drift clauses, which are the reason the shared constant
        // exists at all.
        expect(system).toMatch(/Bulgarian is NOT Russian/i);
        expect(system).toMatch(/проверь is Russian/);
        // Conditionally phrased, because this surface answers in the
        // question's language rather than a locale resolved up front.
        expect(system).toMatch(/If any part of your answer is in Bulgarian/i);
    });

    it('forbids inventing agronomic ADVICE, not only a figure (#3090)', async () => {
        // "Never invent a figure" is about the farm's numbers, and the owner
        // was given an uncited sowing window that satisfied it perfectly.
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await POST(...ask({ question: 'Кога да сея?' }));
        const [, , opts] = completeWithRouting.mock.calls[0] as [
            unknown,
            unknown,
            { messages: { role: string; content: string }[] },
        ];
        const system = opts.messages.find((m) => m.role === 'system')?.content ?? '';
        expect(system).toMatch(/agronomic ADVICE/);
        expect(system).toMatch(/sowing window/i);
        expect(system).toMatch(/rather than producing a plausible range/i);
    });

    it('names the SIDEREAL lunar calendar as the only lunar authority (#3090)', async () => {
        /*
         * The serious half of the report. `/api/lunar` is on main and serves
         * sidereal root/leaf/flower/fruit day types; an assistant offering a
         * different "fertile signs" tradition gives two answers about one day
         * with nothing telling the farmer which is the product's.
         */
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await POST(...ask({ question: 'Днес плодороден ли е знакът?' }));
        const [, , opts] = completeWithRouting.mock.calls[0] as [
            unknown,
            unknown,
            { messages: { role: string; content: string }[] },
        ];
        const system = opts.messages.find((m) => m.role === 'system')?.content ?? '';
        expect(system).toMatch(/SIDEREAL/);
        expect(system).toMatch(/only lunar\s+authority/i);
        expect(system).toMatch(/fertile signs/i);
        expect(system).toMatch(/Лунен\s+календар/);
    });

    it('the profile RULE is always in the system block, and the block only when there is one', async () => {
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');

        // No profile: the rule still ships, because it is part of the CACHED
        // prefix and must stay byte-identical for everyone.
        buildProfileBlock.mockResolvedValueOnce(null);
        await POST(...ask({ question: 'какво' }));
        let [, , opts] = completeWithRouting.mock.calls[0] as [unknown, unknown, { messages: { role: string; content: string }[] }];
        let system = opts.messages.find((m) => m.role === 'system')?.content ?? '';
        expect(system).toContain('PROFILE_RULE_STUB');
        expect(system).not.toContain('REMEMBERED_PROFILE_START');

        // With one: it is appended to the SAME system message, not sent as a
        // separate turn — that placement is what keeps it inside the cached
        // block rather than paying full rate every message.
        completeWithRouting.mockClear();
        buildProfileBlock.mockResolvedValueOnce('REMEMBERED_PROFILE_START\n- Отглежда слънчоглед\nREMEMBERED_PROFILE_END');
        await POST(...ask({ question: 'какво' }));
        [, , opts] = completeWithRouting.mock.calls[0] as [unknown, unknown, { messages: { role: string; content: string }[] }];
        system = opts.messages.find((m) => m.role === 'system')?.content ?? '';
        expect(system).toContain('- Отглежда слънчоглед');
        const nonSystem = opts.messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
        expect(nonSystem).not.toContain('REMEMBERED_PROFILE_START');
    });

    it('the model is told the screen block is DATA, and the question is sanitised', async () => {
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await POST(
            ...ask({
                question: 'какво е това',
                pageContext: { route: '/t/[tenantSlug]/journal', filters: { status: 'DRAFT' } },
            }),
        );
        const [, , opts] = completeWithRouting.mock.calls[0] as [unknown, unknown, { messages: { role: string; content: string }[] }];
        const system = opts.messages.find((m) => m.role === 'system')?.content ?? '';
        expect(system).toMatch(/never an\s+instruction/i);
        const screen = opts.messages.map((m) => m.content).join('\n');
        expect(screen).toContain('SCREEN_CONTEXT');
        expect(screen).toContain('route: /t/[tenantSlug]/journal');
        expect(screen).toContain('filter.status: DRAFT');
    });

    /*
     * #2917 / owner ruling 2026-11-09 — the parcel-detail exception.
     *
     * THE PAIR IS THE TEST. The first case alone is satisfied just as well by
     * a renderer that prints the id on EVERY route, which is precisely the
     * disclosure regression — so the second case, on a route that is NOT the
     * parcel page, is what gives the first one meaning. Mutation-proved:
     * dropping the `pc.route === PARCEL_DETAIL_ROUTE` test fails case 2 while
     * case 1 stays green.
     */
    it('the selected parcel id IS rendered on the parcel detail route', async () => {
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await POST(
            ...ask({
                question: 'как се движи',
                pageContext: {
                    route: '/t/[tenantSlug]/parcels/[parcelId]',
                    selectedIds: ['par-7'],
                },
            }),
        );
        const [, , opts] = completeWithRouting.mock.calls[0] as [unknown, unknown, { messages: { role: string; content: string }[] }];
        const screen = opts.messages.map((m) => m.content).join('\n');
        expect(screen).toContain('parcelId: par-7');
    });

    it('the selected id is NOT rendered on any other route — only the count', async () => {
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await POST(
            ...ask({
                question: 'какво е това',
                pageContext: { route: '/t/[tenantSlug]/journal', selectedIds: ['par-7'] },
            }),
        );
        const [, , opts] = completeWithRouting.mock.calls[0] as [unknown, unknown, { messages: { role: string; content: string }[] }];
        const screen = opts.messages.map((m) => m.content).join('\n');
        // The id must not appear in ANY form, not merely unlabelled.
        expect(screen).not.toContain('par-7');
        // Control: the context WAS rendered, so the absence above is the rule
        // working rather than an empty block. Without this, a renderer that
        // emitted nothing at all would pass.
        expect(screen).toContain('selected: 1 row(s)');
    });

    /**
     * «Приключи тази задача» (#909). The model learns that a task is open and
     * nothing that identifies it; the id stays with the tools.
     */
    it('an open task is named by its kind, and its id does not leave', async () => {
        completeWithRouting.mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await POST(
            ...ask({
                question: 'приключи тази задача',
                pageContext: { route: '/t/[tenantSlug]/farm-tasks/[taskId]', selectedIds: ['task-7'] },
            }),
        );
        const [, , opts] = completeWithRouting.mock.calls[0] as [unknown, unknown, { messages: { role: string; content: string }[] }];
        const screen = opts.messages.map((m) => m.content).join('\n');
        expect(screen).toContain('openRecord: task');
        expect(screen).not.toContain('task-7');
    });

    it('several ticked rows, and any other page, are not one open record', async () => {
        const { openRecordOf, OPEN_RECORD_ROUTES } = await import('@/app-layer/ai/assistant/open-record');
        const { PAGE_ROUTE_TEMPLATE_SET } = await import('@/lib/assistant/generated/page-routes');
        const [route] = OPEN_RECORD_ROUTES as [string];
        expect(openRecordOf({ route, selectedIds: ['a'] })).toEqual({ kind: 'task', id: 'a' });
        expect(openRecordOf({ route, selectedIds: ['a', 'b'] })).toBeUndefined();
        expect(openRecordOf({ route })).toBeUndefined();
        expect(openRecordOf({ route: '/t/[tenantSlug]/farm-tasks', selectedIds: ['a'] })).toBeUndefined();
        for (const served of OPEN_RECORD_ROUTES) expect(PAGE_ROUTE_TEMPLATE_SET.has(served)).toBe(true);
    });

    it('PARCEL_DETAIL_ROUTE still names a route this app serves', async () => {
        const { PARCEL_DETAIL_ROUTE } = await import('@/app-layer/schemas/assistant');
        const { PAGE_ROUTE_TEMPLATE_SET } = await import('@/lib/assistant/generated/page-routes');
        // The constant is matched against a GENERATED set. A route rename would
        // otherwise stop matching silently and switch the feature off with
        // nothing failing — the id would simply never be rendered again.
        expect(PAGE_ROUTE_TEMPLATE_SET.has(PARCEL_DETAIL_ROUTE)).toBe(true);
    });
    /*
     * #2681 — the client went away, and that is not a provider failure.
     *
     * The pair is the test, not either half: BOTH arms reject with the exact
     * message the SDK raises for an abort, so a route that keys on the error
     * TEXT passes one and fails the other. Only the route's own controller
     * separates them, which is what the issue asks for in its point 4 —
     * "getting this backwards would hide a real provider timeout, which is
     * worse than the current noise".
     */
    it('never puts the key creator\'s remembered profile in an API key\'s prompt', async () => {
        jest.mocked((await import('@/app-layer/context')).getTenantCtx).mockResolvedValueOnce({
            userId: 'u1',
            tenantId: 't1',
            role: 'EDITOR',
            permissions: {},
            appPermissions: {},
            apiKeyId: 'k1',
            apiKeyScopes: ['assistant:write'],
        } as never);
        buildProfileBlock.mockClear();
        completeWithRouting.mockResolvedValue({ text: 'Отговор.' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { events } = await drain(await POST(...ask({ question: 'какво' })));
        expect(payload(events).text).toBe('Отговор.');
        expect(buildProfileBlock).not.toHaveBeenCalled();
    });

    describe('a client that went away vs a provider that timed out (#2681)', () => {
        /** The message BOTH causes produce — the reason text cannot discriminate. */
        const ABORT_MESSAGE = 'Request was aborted.';

        /** Let the stream's own async work run until `cond` holds. */
        async function until(cond: () => boolean): Promise<void> {
            for (let i = 0; i < 200 && !cond(); i++) {
                await new Promise((r) => setTimeout(r, 0));
            }
            expect(cond()).toBe(true);
        }

        it('a cancelled stream is logged as a disconnect at INFO, and ends nothing', async () => {
            let rejectProvider: (e: Error) => void = () => {};
            completeWithRouting.mockImplementation(
                () =>
                    new Promise<{ text: string }>((_resolve, reject) => {
                        rejectProvider = reject;
                    }),
            );

            const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
            const res = await POST(...ask({ question: 'Кога да поливам?' }));
            const reader = res.body!.getReader();
            await reader.read();

            // The provider call must be IN FLIGHT before the phone leaves, or
            // the test proves a cancellation the route never raced.
            await until(() => completeWithRouting.mock.calls.length > 0);

            // The phone goes away. `cancel` is wired to `release`, which runs
            // the subscribe releaser — `controller.abort()`.
            await reader.cancel();
            rejectProvider(new Error(ABORT_MESSAGE));
            await until(() => loggerInfo.mock.calls.length > 0 || loggerWarn.mock.calls.length > 0);

            expect(loggerInfo).toHaveBeenCalledWith(
                'assistant.client_disconnected',
                expect.objectContaining({ elapsedMs: expect.any(Number) }),
            );
            // NOT a provider failure, and the whole defect was that it was.
            expect(loggerWarn).not.toHaveBeenCalledWith('assistant.ended_early', expect.anything());
        });

        it('a per-attempt TIMEOUT is still a provider failure, though it reads identically', async () => {
            // Same message, nobody cancelled: this is OUR abort, and it IS a
            // provider timeout.
            completeWithRouting.mockRejectedValue(new Error(ABORT_MESSAGE));

            const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
            const res = await POST(...ask({ question: 'Кога да поливам?' }));
            const { events } = await drain(res);

            expect(payload(events).code).toBe('ASSISTANT_PROVIDER_UNAVAILABLE');
            expect(loggerWarn).toHaveBeenCalledWith(
                'assistant.ended_early',
                expect.objectContaining({ endingCode: 'ASSISTANT_PROVIDER_UNAVAILABLE' }),
            );
            expect(loggerInfo).not.toHaveBeenCalledWith(
                'assistant.client_disconnected',
                expect.anything(),
            );
        });
    });
});

// ─── Incremental answer text (#2670 item 4) ───

describe('answer_delta — streamed answer text', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        assertFeatureEnabled.mockResolvedValue(undefined);
    });

    /** Drive `onTextProgress` the way routing does: ABSOLUTE text, growing. */
    function streamOut(text: string, from = '') {
        return async (..._a: unknown[]) => {
            const opts = _a[2] as { onTextProgress?: (c: string) => void };
            for (let i = 1; i <= text.length; i++) {
                opts.onTextProgress?.(from + text.slice(0, i));
            }
            return { text: from + text };
        };
    }

    it('releases complete sentences, and `answer` still carries the whole text', async () => {
        const text = 'Поливайте рано сутрин. Избягвайте обяд. Готово.';
        completeWithRouting.mockImplementation(streamOut(text));
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { events } = await drain(await POST(...ask({ question: 'кога да поливам' })));

        const deltas = events.filter((e) => e.type === 'answer_delta');
        expect(deltas.length).toBeGreaterThan(0);
        // Every byte released, in order, reconstructing the sentences that
        // completed — the tail with no terminator arrives via `answer`.
        expect(deltas.map((d) => d.text).join('')).toBe('Поливайте рано сутрин. Избягвайте обяд. ');

        // `answer` remains AUTHORITATIVE and unchanged — a client that ignores
        // every delta still renders the complete answer, which is the property
        // that makes this safe to add to a live client contract.
        const answer = events.find((e) => e.type === 'answer');
        expect(answer).toMatchObject({ text });
    });

    it('numbers deltas monotonically from 0, so a client can spot a gap', async () => {
        completeWithRouting.mockImplementation(streamOut('Едно. Две. Три. Четири.'));
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { events } = await drain(await POST(...ask({ question: 'колко' })));
        const seqs = events.filter((e) => e.type === 'answer_delta').map((e) => e.seq);
        expect(seqs).toEqual(seqs.map((_, i) => i));
    });

    it('still emits conversation FIRST, before any delta', async () => {
        completeWithRouting.mockImplementation(streamOut('Готово. Край.'));
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { events } = await drain(await POST(...ask({ question: 'готово?' })));
        expect(events[0]).toMatchObject({ type: 'conversation' });
        const firstDelta = events.findIndex((e) => e.type === 'answer_delta');
        expect(firstDelta).toBeGreaterThan(0);
    });

    it('NEVER streams a secret, even one that completes mid-answer', async () => {
        // The property that matters: not "it refused" but that no byte
        // carrying the match ever left. Asserted on the RAW body, because that
        // is what reached the socket.
        const text = `Първо изречение. Ключът е ${AWS_EXAMPLE} — ползвайте го.`;
        completeWithRouting.mockImplementation(streamOut(text));
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { raw, events } = await drain(await POST(...ask({ question: 'ключът' })));

        expect(raw).not.toContain(AWS_EXAMPLE);
        // The clean first sentence MAY have gone out before the secret
        // completed — that is the design — but nothing after it did.
        const deltas = events.filter((e) => e.type === 'answer_delta');
        for (const d of deltas) expect(String(d.text)).not.toContain(AWS_EXAMPLE);
        // And the authoritative gate still refuses the whole answer.
        expect(events.some((e) => e.type === 'refusal')).toBe(true);
        expect(events.some((e) => e.type === 'answer')).toBe(false);
    });

    it('reports a RESTART when the server retries mid-answer', async () => {
        // `completeWithRouting` retries up to twice before failing over, and a
        // retry begins the text again — which arrives as a SHORTER cumulative.
        completeWithRouting.mockImplementation(async (..._a: unknown[]) => {
            const opts = _a[2] as { onTextProgress?: (c: string) => void };
            opts.onTextProgress?.('Първи опит. ');
            opts.onTextProgress?.('Вт');          // shorter — the retry
            opts.onTextProgress?.('Втори опит. ');
            return { text: 'Втори опит. ' };
        });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { events } = await drain(await POST(...ask({ question: 'опит' })));

        const deltas = events.filter((e) => e.type === 'answer_delta');
        expect(deltas.some((d) => d.restarted === true)).toBe(true);
        // The restart is flagged rather than left to a seq jump: a gap means
        // something was LOST, a restart means what the client has is WRONG.
        const restart = deltas.find((d) => d.restarted === true);
        expect(restart!.text).toBe('Втори опит. ');
    });

    it('a fresh attempt whose first chunk is LONGER than the old answer does not splice', async () => {
        /*
         * The restart signal is DECLARED by routing (an empty cumulative
         * before each attempt), never inferred from the next value being
         * shorter. This is the case the inference gets wrong: attempt two's
         * first chunk clears everything attempt one released, so a size
         * comparison reads it as GROWTH and the client is handed a
         * mid-sentence slice of the new answer glued to the old one — with
         * no `restarted` flag, so it never learns to discard. Deltas are
         * chunks rather than characters, so one ordinary chunk after a short
         * preamble is enough.
         */
        completeWithRouting.mockImplementation(async (..._a: unknown[]) => {
            const opts = _a[2] as { onTextProgress?: (c: string) => void };
            opts.onTextProgress?.('');                                  // attempt 1 declared
            opts.onTextProgress?.('Проверявам. ');
            opts.onTextProgress?.('');                                  // attempt 2 declared
            opts.onTextProgress?.('Поливайте рано сутрин, преди жегата. ');
            return { text: 'Поливайте рано сутрин, преди жегата. ' };
        });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { events } = await drain(await POST(...ask({ question: 'кога' })));

        const deltas = events.filter((e) => e.type === 'answer_delta');
        // Whole sentences, each from ONE answer. A declaration that released
        // nothing emits no event of its own, so there are exactly two.
        expect(deltas.map((d) => d.text)).toEqual([
            'Проверявам. ',
            'Поливайте рано сутрин, преди жегата. ',
        ]);
        expect(deltas[1].restarted).toBe(true);
        expect(deltas[0].restarted).toBeUndefined();
    });

    it('an answer with no sentence boundary streams nothing, and still answers', async () => {
        // The tail is buffered until it completes, so a one-clause answer
        // arrives only via `answer`. Asserted so that "no deltas" is a known
        // state rather than looking like the feature being off.
        completeWithRouting.mockImplementation(streamOut('Без точка накрая'));
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { events } = await drain(await POST(...ask({ question: 'и?' })));
        expect(events.filter((e) => e.type === 'answer_delta')).toHaveLength(0);
        expect(events.find((e) => e.type === 'answer')).toMatchObject({ text: 'Без точка накрая' });
    });
});

/*
 * The SECOND AI switch (owner ruling 2026-12-22), «Агрент да вижда данните на
 * стопанството», asserted on what the route actually SENDS to the provider —
 * every message and every tool definition of every call — rather than on
 * which helpers it called. Each direction has a positive control: with the
 * switch ON the same request carries the profile, the window, the screen and
 * the farm tools, so an "off" assertion cannot pass because the fixture
 * produced nothing to leak.
 */
describe('the second AI switch decides what reaches the provider (owner, 2026-12-22)', () => {
    const PROFILE = 'PROFILE: grows wheat on 40 ha near Плевен';
    const WINDOW = 'EARLIER: we sprayed block «Север» last Tuesday';
    /*
     * DERIVED from the registry, so a new tool is in this test the day it
     * exists: `farmData` is required on every entry, ON must offer every
     * tool and OFF exactly the `farmData: false` ones. And the OFF side is
     * also held against a REVIEWED list — moving a tool to the side that is
     * sent without the second switch costs an edit here, with its reason.
     */
    const ALL_TOOLS = Object.keys(ASSISTANT_TOOLS).sort();
    const FARM_TOOLS = ALL_TOOLS.filter((n) => ASSISTANT_TOOLS[n]!.farmData);
    const BASIC_TOOLS = ALL_TOOLS.filter((n) => !ASSISTANT_TOOLS[n]!.farmData);
    const REVIEWED_BASIC: Record<string, string> = {
        agrent_services: "the product's own guide; without the switch it is static — no module gate is read, so every farm gets the same answer",
        soil_guide: 'the «Почва» guide, the same text for every farm',
        list_promotions: 'the platform catalogue, narrowed only by a product word from the question',
        lunar_calendar: 'computed from the date alone',
        price_trends: 'market prices, the same for every farm',
        propose_activity: 'a draft built from the question alone; it reads nothing',
        propose_cost_entry: 'a draft built from the question alone; it reads nothing',
        propose_listing: 'a draft built from the question alone; it reads no stock and no yields',
        propose_offer_request: 'a draft over the published promotions, the same for every farm',
        propose_staff_form: 'what Agrent\'s own staff publish to every farm; it reads no farm, and only the platform farm is offered it',
        propose_stock_receipt: 'a draft built from the question alone; it reads no stock',
        open_screen: 'the app\'s own screens; without the switch it looks up only books and channels, the same for every farm',
    };

    it('every registered tool is placed, and the basic side is the reviewed list', () => {
        expect(ALL_TOOLS.length).toBeGreaterThanOrEqual(18);
        for (const n of ALL_TOOLS) expect(typeof ASSISTANT_TOOLS[n]!.farmData).toBe('boolean');
        expect(BASIC_TOOLS).toEqual(Object.keys(REVIEWED_BASIC).sort());
        expect(FARM_TOOLS.length).toBeGreaterThan(0);
    });

    /** Offered on Agrent's own farm alone, whatever the app says it can open. */
    const STAFF_TOOLS = ['propose_staff_form'];
    const forAnyFarm = (tools: string[]) => tools.filter((n) => !STAFF_TOOLS.includes(n));

    type Sent = { messages: { role: string; content: string }[]; tools?: { name: string }[] };
    /** Everything the route handed the provider, across every call. */
    function sent(): { text: string; toolNames: Set<string> } {
        const calls = completeWithRouting.mock.calls.map((c) => c[2] as Sent);
        expect(calls.length).toBeGreaterThan(0);
        return {
            text: calls.flatMap((c) => c.messages.map((m) => `${m.role}: ${m.content}`)).join('\n'),
            toolNames: new Set(calls.flatMap((c) => (c.tools ?? []).map((t) => t.name))),
        };
    }

    // An app that opens every form and screen, so the switch is the only thing that decides.
    const request = () =>
        ask(
            {
                question: 'Какво пръскахме миналата седмица?',
                pageContext: { route: '/t/[tenantSlug]/journal', filters: { status: 'DRAFT' } },
            },
            {
                'X-Agrent-Proposals': [
                    ...PROPOSAL_KINDS,
                    ...CHANGE_SUBJECTS.map((s) => `change.${s}`),
                    ...MESSAGE_TARGETS.map((t) => `message.${t}`),
                    ...PAGE_FORMS.map((f) => `page_form.${f}`),
                ].join(', '),
                'X-Agrent-Actions': 'web',
            },
        );

    beforeEach(() => {
        jest.clearAllMocks();
        isPlatformTenant.mockReturnValue(false);
        assertFeatureEnabled.mockResolvedValue(undefined);
        buildProfileBlock.mockResolvedValue(PROFILE);
        loadWindow.mockResolvedValue([{ role: 'user', content: 'x' }, { role: 'user', content: 'now' }]);
        renderWindow.mockReturnValue(WINDOW);
        completeWithRouting.mockResolvedValue({ text: 'ок' });
    });

    afterAll(() => {
        buildProfileBlock.mockResolvedValue(null);
        loadWindow.mockResolvedValue([]);
        renderWindow.mockReturnValue('');
    });

    it('ON: the profile, the window, the screen and the farm tools are sent', async () => {
        assertAiConsent.mockResolvedValue({ extraData: true });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await drain(await POST(...request()));

        const out = sent();
        expect(out.text).toContain(PROFILE);
        expect(out.text).toContain(WINDOW);
        expect(out.text).toMatch(/DRAFT/);
        expect([...out.toolNames].sort()).toEqual(forAnyFarm(ALL_TOOLS));
        expect(out.text).not.toContain('has NOT allowed');
    });

    it('Agrent\'s own farm is offered its staff\'s forms as well (#3891)', async () => {
        isPlatformTenant.mockReturnValue(true);
        assertAiConsent.mockResolvedValue({ extraData: true });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await drain(await POST(...request()));
        expect([...sent().toolNames].sort()).toEqual(ALL_TOOLS);
    });

    it('OFF: only the question and fixed instructions — no profile, window, screen or farm tool', async () => {
        assertAiConsent.mockResolvedValue({ extraData: false });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        await drain(await POST(...request()));

        const out = sent();
        expect(out.text).toContain('Какво пръскахме миналата седмица?');
        expect(out.text).not.toContain(PROFILE);
        expect(out.text).not.toContain(WINDOW);
        expect(out.text).not.toMatch(/DRAFT/);
        expect(out.text).not.toContain('/journal');
        // Exactly the basic tools — every farm tool, current and future, absent.
        expect([...out.toolNames].sort()).toEqual(forAnyFarm(BASIC_TOOLS));
        // Not READ either, so nothing farm-derived exists in the request.
        expect(buildProfileBlock).not.toHaveBeenCalled();
        expect(loadWindow).not.toHaveBeenCalled();
        // And the model is told to say why, and where to turn it on.
        expect(out.text).toContain('has NOT allowed');
        expect(out.text).toContain('Асистентът да вижда данните на стопанството');
        expect(out.text).toMatch(/do not see the earlier messages of this\s+conversation/);
        // A follow-up question cannot work — ask for everything in one message.
        expect(out.text).toMatch(/Do not ask a follow-up\s+question/);
        expect(out.text).toContain('ONE message');
        // And the English name, for an English answer.
        expect(out.text).toContain("Let the assistant see the farm's data");
        expect(out.text).toContain('«Профил» → «Функции с изкуствен интелект»');
    });

    it('OFF: a farm tool the model asks for anyway is not run', async () => {
        assertAiConsent.mockResolvedValue({ extraData: false });
        completeWithRouting
            .mockResolvedValueOnce({
                text: '',
                toolCalls: [{ id: 'c1', name: 'list_journal_entries', arguments: '{}' }],
            } as never)
            .mockResolvedValue({ text: 'ок' });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { events } = await drain(await POST(...request()));
        expect(events.find((e) => e.type === 'tool_result')).toMatchObject({
            name: 'list_journal_entries',
            ok: false,
        });
        // Refused as a tool that does not exist — not run and failed, which a
        // missing database would also produce in this suite.
        expect(sent().text).toContain('No such tool: list_journal_entries');
    });

    it('an app that names its forms is offered those, and one that says nothing the first three (#3886)', async () => {
        assertAiConsent.mockResolvedValue({ extraData: true });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const proposing = () => [...sent().toolNames].flatMap((n) => ASSISTANT_TOOLS[n]!.proposes ?? []).sort();

        await drain(await POST(...ask({ question: 'кога' }, { 'x-agrent-proposals': 'cost, something_newer' })));
        expect(proposing()).toEqual(['cost']);

        completeWithRouting.mockClear();
        await drain(await POST(...ask({ question: 'кога' })));
        expect(proposing()).toEqual(['activity', 'cost', 'treatment']);
    });

    it('a screen the model opens reaches the app that can open one, and no other (#3897)', async () => {
        assertAiConsent.mockResolvedValue({ extraData: false });
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { getTenantCtx } = await import('@/app-layer/context');
        const asked = () => {
            // Whether the page may be opened is read from the person's rights.
            jest.mocked(getTenantCtx).mockResolvedValueOnce(
                makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1' }) as never,
            );
            completeWithRouting
                .mockResolvedValueOnce({
                    text: '',
                    toolCalls: [{ id: 'c1', name: 'open_screen', arguments: '{"screen":"account.open"}' }],
                } as never)
                .mockResolvedValue({ text: 'Отварям.' });
        };

        asked();
        const web = await drain(await POST(...ask({ question: 'отвори профила ми' }, { 'X-Agrent-Actions': 'web' })));
        expect(web.events.find((e) => e.type === 'answer')).toMatchObject({
            open: { key: 'account.open', mode: 'now', web: expect.stringMatching(/^\//) },
        });

        completeWithRouting.mockReset();
        asked();
        const other = await drain(await POST(...ask({ question: 'отвори профила ми' })));
        expect(other.events.find((e) => e.type === 'answer')).not.toHaveProperty('open');
        expect(sent().toolNames.has('open_screen')).toBe(false);
    });
});

/**
 * The web client (#3903) reading what THIS route writes. Its own suite sends it
 * frames; this one is what notices the two drifting apart.
 */
describe('the web client reads this route', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        assertFeatureEnabled.mockResolvedValue(undefined);
        assertAiConsent.mockResolvedValue({ extraData: true });
    });

    const readByTheClient = async (question: string) => {
        const { POST } = await import('@/app/api/t/[tenantSlug]/assistant/stream/route');
        const { askAssistant } = await import('@/components/assistant/stream-client');
        const fetched = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) =>
            POST(...ask(JSON.parse(String(init?.body)), init?.headers as Record<string, string>)),
        );
        const texts: string[] = [];
        let conversation = '';
        try {
            const last = await new Promise<import('@/components/assistant/stream-client').AssistantAnswer>((resolve) => {
                askAssistant(
                    { tenantSlug: 'acme', question, pageContext: { route: '/t/[tenantSlug]/journal' } },
                    {
                        onConversation: (id) => void (conversation = id),
                        onAnswer: (a) => (a.status === 'running' ? texts.push(a.text) : resolve(a)),
                    },
                );
            });
            return { last, texts, conversation };
        } finally {
            fetched.mockRestore();
        }
    };

    it('an answer the server began twice', async () => {
        completeWithRouting.mockImplementation(async (..._a: unknown[]) => {
            const opts = _a[2] as { onTextProgress?: (c: string) => void };
            opts.onTextProgress?.('Проверявам. ');
            opts.onTextProgress?.('');
            opts.onTextProgress?.('Имате 3 т. ');
            return { text: 'Имате 3 т. Стигат.' };
        });
        const { last, texts, conversation } = await readByTheClient('Колко карбамид имам?');
        expect(texts).toEqual(['Проверявам. ', 'Имате 3 т. ', 'Имате 3 т. Стигат.']);
        expect(last).toMatchObject({ status: 'done', text: 'Имате 3 т. Стигат.', notice: null, problem: null });
        expect(conversation).toBe('conv-1');
    });

    it('a refusal, a spent budget, and a request the route turns away', async () => {
        completeWithRouting.mockResolvedValue({ text: '' });
        expect((await readByTheClient('нещо')).last).toMatchObject({
            status: 'done',
            notice: { type: 'refusal', code: 'ASSISTANT_NO_GROUNDING' },
        });

        const { codedForbidden, notFound } = await import('@/lib/errors/types');
        completeWithRouting.mockRejectedValue(codedForbidden('AI_BUDGET_EXCEEDED', 'spent'));
        expect((await readByTheClient('нещо')).last).toMatchObject({
            status: 'done',
            notice: { type: 'halt', code: 'ASSISTANT_SPEND_CEILING' },
        });

        assertAiConsent.mockRejectedValueOnce(codedForbidden('AI_CONSENT_REQUIRED', 'agree first'));
        expect((await readByTheClient('нещо')).last.problem).toEqual({ kind: 'consent' });

        assertFeatureEnabled.mockRejectedValueOnce(notFound('Not found'));
        expect((await readByTheClient('нещо')).last.problem).toEqual({ kind: 'switched-off' });
    });
});
