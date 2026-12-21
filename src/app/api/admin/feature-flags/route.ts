/**
 * Platform flag console — read and flip runtime feature flags.
 *
 * HTTP boundary only: verify the platform key, parse, call the usecase, shape
 * the response. Every Prisma query, the cache invalidation and the log line
 * live in `@/app-layer/usecases/feature-flag-admin` — the layer rule, and
 * `tests/unit/no-direct-prisma.test.ts` enforces it on route handlers.
 *
 * ── why this is platform-admin and not a tenant role ──
 *
 * `FeatureFlag` has no `tenantId` by design (see `prisma/schema/social.prisma`):
 * a dark-launch rail is flipped for the whole deployment, and the surfaces it
 * gates are person-scoped rather than farm-scoped. So the gate is
 * `X-Platform-Admin-Key`, the same one `/api/admin/tenants` uses — not
 * `admin.manage`, which an ADMIN of any single tenant holds. A tenant admin
 * being able to launch a feature for every other tenant would be the wrong
 * boundary, and it is the obvious mistake here.
 *
 * ── it has to be REACHABLE, which the gate below cannot tell you ──
 *
 * The Edge calls `getToken()`, which understands only a NextAuth JWE, so an
 * `x-platform-admin-key` request yields null and is 401'd before this handler
 * runs — the SCIM / `iflk_` / signed-webhook shape, six prior instances. Both
 * paths are therefore opened in `src/lib/auth/guard.ts`, as an EXACT entry plus
 * a children prefix so a neighbouring path is not opened with them.
 * `tests/unit/admin-feature-flags-console.test.ts` asserts both halves.
 *
 * ── the kill switch is NOT reachable from here, deliberately ──
 *
 * `FEATURE_FLAGS_FORCE_OFF` is an environment variable read per request, and it
 * stays that way. An API that could clear the kill switch would be an API that
 * can be compromised into clearing it; the switch exists for the case where the
 * application is the thing going wrong. Turning it off is an operator action on
 * the VM.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { flagsForcedOff } from '@/lib/feature-flags';
import { UpsertFlagBody } from '@/app-layer/schemas/feature-flag-admin.schemas';
import { listFeatureFlags, upsertFeatureFlag } from '@/app-layer/usecases/feature-flag-admin';
import { API_READ_LIMIT, LOGIN_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit } from '@/lib/security/rate-limit-middleware';

export const runtime = 'nodejs';

// The key grammar and the write shape moved to
// `@/app-layer/schemas/feature-flag-admin.schemas` when #2706 added the
// session-gated door onto the same table. Two copies would drift silently:
// one console accepting a key the other refuses means a flag an operator can
// create in one place and never edit in the other.

/** Convert the verifier's typed failure into its HTTP answer. */
export const GET = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        // Enforced HERE, after the gate (#3155 shape): the wrapper's limiter
        // cannot act on a GET. API_READ_LIMIT (120/min, no lockout) rather
        // than LOGIN_LIMIT, because this is an incident console an operator
        // polls while something is wrong, and a lockout would cost them the
        // screen. It still bounds how fast a leaked key can read it.
        const limited = await enforceRateLimit(req, { scope: 'platform-flag-console-read', config: API_READ_LIMIT });
        if (limited.response) return limited.response;

        return jsonResponse({
            flags: await listFeatureFlags(),
            /**
             * Surfaced because it overrides every row above. Without it the console
             * would show `enabled: true` while every client sees the flag off, and
             * the operator would have no way to tell from this screen. The rows are
             * NOT rewritten to false — that would misreport what a flip-back does.
             */
            forcedOff: flagsForcedOff(),
        });
    },
    { rateLimit: false },
);

export const PUT = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        let raw: unknown;
        try {
            raw = await req.json();
        } catch {
            return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
        }
        const body = UpsertFlagBody.parse(raw);

        const flag = await upsertFeatureFlag({
            key: body.key,
            enabled: body.enabled,
            // Resolved HERE rather than defaulted in the usecase, so the write
            // is always explicit: `undefined` in a Prisma `update` means "leave
            // it alone", and omitting cohorts must mean "everyone", not "keep
            // whatever narrowing was there".
            cohorts: body.cohorts ?? [],
            description: body.description,
        });

        return jsonResponse({ flag, forcedOff: flagsForcedOff() });
    },
    {
        // Same pre-auth tier as the other platform-admin surfaces: the header IS
        // the credential, so this sits in the same abuse position as sign-in.
        rateLimit: { config: LOGIN_LIMIT, scope: 'platform-flag-console' },
    },
);
