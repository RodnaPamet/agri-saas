/**
 * Platform flag console — cohort membership.
 *
 * HTTP boundary only; the queries and log lines live in
 * `@/app-layer/usecases/feature-flag-admin`.
 *
 * ── why this route exists at all ──
 *
 * `FeatureFlag.cohorts` is the limited-rollout half of the flag design: enabled
 * AND a member of one of these cohorts. Without an operator path to POPULATE a
 * cohort, setting one makes the flag unreachable for everybody and the cohort
 * mechanism is inert — code-complete and never delivered. The sibling route
 * sets the cohort NAMES on a flag; this one puts people in them.
 *
 * ── membership is by `userId`, not by email, until P1.1 ──
 *
 * Resolving an email would mean a 17th `hashForLookup` call site — added in the
 * week before P1.1 re-keys that derivation onto `LOOKUP_HMAC_KEY`, so it would
 * be a site that migration has to find and nothing would point it there. A
 * `userId` is stable across that change. `GET` lists the ids in a cohort so the
 * console is self-describing once the first member is in.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import {
    listCohortSizes,
    listCohortMembers,
    addCohortMember,
    removeCohortMember,
} from '@/app-layer/usecases/feature-flag-admin';
import { API_READ_LIMIT, LOGIN_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit } from '@/lib/security/rate-limit-middleware';

export const runtime = 'nodejs';

/**
 * A cohort name. Same bound as the sibling's `cohorts[]` entries, because the
 * two must agree: a name settable on a flag but not creatable here (or the
 * reverse) is a rollout an operator can half-configure.
 */
const CohortKey = z.string().min(1).max(64);

const MemberBody = z.object({
    cohort: CohortKey,
    userId: z.string().min(1).max(64),
});

/** Convert the verifier's typed failure into its HTTP answer. */
/** Members of one cohort, or every cohort's size when `cohort` is omitted. */
export const GET = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        // Enforced HERE, after the gate (#3155 shape): the wrapper's limiter
        // cannot act on a GET. API_READ_LIMIT (120/min, no lockout) rather
        // than LOGIN_LIMIT, because this is an incident console an operator
        // polls while something is wrong, and a lockout would cost them the
        // screen. It still bounds how fast a leaked key can read it.
        const limited = await enforceRateLimit(req, { scope: 'platform-flag-cohorts-read', config: API_READ_LIMIT });
        if (limited.response) return limited.response;

        const cohort = req.nextUrl.searchParams.get('cohort');

        if (cohort === null) {
            return jsonResponse({ cohorts: await listCohortSizes() });
        }

        const parsed = CohortKey.safeParse(cohort);
        if (!parsed.success) {
            return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
        }

        const { members, truncated } = await listCohortMembers(parsed.data);
        return jsonResponse({ cohort: parsed.data, members, truncated });
    },
    { rateLimit: false },
);

/** Add a user to a cohort. Idempotent — see the usecase. */
export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        let raw: unknown;
        try {
            raw = await req.json();
        } catch {
            return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
        }
        const body = MemberBody.parse(raw);

        const { added } = await addCohortMember(body.cohort, body.userId);
        return jsonResponse({ cohort: body.cohort, added });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'platform-flag-cohorts' } },
);

/**
 * Remove a user from a cohort. Idempotent, and 200 for a non-member.
 *
 * Both parameters are required: without them this would be a request to empty
 * a whole cohort, which is not an operation this surface offers.
 */
export const DELETE = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        const params = req.nextUrl.searchParams;
        const parsed = MemberBody.safeParse({
            cohort: params.get('cohort'),
            userId: params.get('userId'),
        });
        if (!parsed.success) {
            return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
        }

        const { removed } = await removeCohortMember(parsed.data.cohort, parsed.data.userId);
        return jsonResponse({ cohort: parsed.data.cohort, removed });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'platform-flag-cohorts' } },
);
