/**
 * The OPERATOR surface — probes, the RUM sink, the CSP sink, the spec itself,
 * and the device-identity oracle (#3080).
 *
 * Seven paths, eight operations. These are the endpoints a monitoring system,
 * a load balancer and an SDK consumer call, and almost none of them behaves
 * like the rest of this API: four need no credential at all, two answer 204
 * whatever you send, and one is the only endpoint whose 200/503 a load
 * balancer is expected to act on.
 *
 * ── WHICH OF THESE ARE ANONYMOUS, MEASURED ──
 *
 * By CALLING `isPublicPath`, not by reading `PUBLIC_PATH_PREFIXES` — a regex
 * over that array is a documented way to get this wrong:
 *
 *   PUBLIC   /api/health  /api/livez  /api/readyz  /api/metrics
 *   PUBLIC   /api/security/csp-report
 *   private  /api/openapi  /api/offline/whoami
 *
 * The four probes are public DELIBERATELY and the reason is operational: the
 * read-tier rate limit excludes health probes and `/api/docs` so that
 * **operators keep monitoring access during an attack**. A probe that 401s
 * when the limiter is angry is a probe that reports an outage it caused.
 *
 * `POST /api/security/csp-report` is public because a browser sends violation
 * reports with no credentials — there is nobody to authenticate. Its `GET`
 * sibling is NOT public by the Edge, and cannot be: the path is in
 * `PUBLIC_PATH_PREFIXES` for the POST's sake, so **the GET authenticates
 * inside the handler** with `verifyPlatformApiKey`. That is the C.1a/b/c
 * shape, and it is the one case on this surface where two methods on one path
 * have completely different trust models.
 *
 * ── THE THREE HEALTH ENDPOINTS ARE NOT INTERCHANGEABLE ──
 *
 *   | path | checks dependencies | what a non-200 means |
 *   |---|---|---|
 *   | `/api/livez` | none | the event loop is wedged — RESTART the container |
 *   | `/api/readyz` | database, Redis, storage | stop sending TRAFFIC here; do not restart |
 *   | `/api/health` | database, Redis | **deprecated**, kept for old probes |
 *
 * Point a liveness probe at `readyz` and a transient database blip restarts a
 * healthy process. Point a readiness probe at `livez` and traffic keeps
 * arriving at an instance that cannot serve it. `/api/health` is semantically
 * `readyz` minus the storage check and carries a `_deprecated` field saying
 * so; it pings Redis specifically so an operator who left a legacy probe
 * there does not get a "healthy" reading while Redis is down.
 *
 * **`/api/readyz` is the one the production alert actually watches**, from six
 * regions, requiring a 2xx whose body contains `"service":"agri-saas"`. That
 * literal is why `service` is on every probe response: the sibling product
 * emits an identical `"status":"ready"`, and for nearly six hours on
 * 2026-09-27 this check went green-then-red on another application's answer.
 * **Do not remove `service` from any of these three bodies**, and if you
 * change what a probe emits: serve it, verify it on the live response, THEN
 * tighten the matcher. Tightening first pages for an outage you caused.
 *
 * ── `capabilities` CAN NEVER 503 THE PROBE, AND THAT IS THE DESIGN ──
 *
 * `readyz` reports two different kinds of thing and keeps them structurally
 * apart:
 *
 *   · **`checks`** — database, Redis, storage. A failure here lands in
 *     `failed[]` and makes the whole response a 503.
 *   · **`capabilities`** — ten degradable, optional features. They are
 *     OUTSIDE `checks` and `failed` by construction, so none of them can ever
 *     turn this probe red.
 *
 * That separation is load-bearing rather than tidy. This endpoint is the GCP
 * uptime check's target, so a mistyped environment variable or an empty
 * feature-flag table must never page anybody — the repo's own words are that
 * "a startup assertion is the wrong tool... a flag row missing turns a dark
 * feature into an outage". A client MUST NOT compute readiness from
 * `capabilities`; read `status` and `failed`.
 *
 * Several capabilities have a fourth state whose entire purpose is to stop a
 * FALSE alarm. `platformConsole` reports `unknown` for a lookup that could not
 * run, because during a database incident every probe would otherwise claim a
 * configuration fault that does not exist. `basemap` reports `blind` when the
 * scanner cannot classify the build, and **`blind` is to be read as red** by a
 * human: a scanner that cannot tell which basemap shipped does not know.
 * `worker` reports `unknown` for Redis being unreadable rather than for the
 * worker being dead — `stale` is the worker, `unknown` is the transport.
 *
 * `worker: beating` means a job was **pulled, run and RETURNED** — not that a
 * process is alive. That is why it is worth having: a wedged worker keeps its
 * container `running` with the web tier green.
 *
 * ── `redis` AND `storage` CAN REPORT `skipped`, AND IT COUNTS AS READY ──
 *
 * Outside production an unconfigured Redis or object store is `skipped`, which
 * does not enter `failed[]`. In production the same absence is an `error`,
 * because `REDIS_URL` is required there — so the SAME body shape means
 * different things depending on the environment, and a monitoring rule written
 * against a developer's response will not fire on a production outage. Check
 * `status`, never the presence of a key.
 *
 * Every error string is drawn from a small closed set (`Connection failed`,
 * `Ping failed`, `head_bucket_failed`, `timeout`, `Not configured`,
 * `bucket_not_configured`, `Client unavailable`, `Unexpected ping response`).
 * A Postgres error routinely carries host, port and role in its message, and
 * this endpoint is probed anonymously from six regions, so the bounded enum is
 * a disclosure control rather than tidiness. `readyz` never throws.
 *
 * ── TWO ENDPOINTS ANSWER 204 TO EVERYTHING, ON PURPOSE ──
 *
 * `POST /api/metrics` and `POST /api/security/csp-report` are browser beacons.
 * A malformed body is ignored and still answered 204: the visitor's page must
 * not break because telemetry failed, and an error code would tell an
 * anonymous caller which bodies are interesting.
 *
 * **Neither is rate-limited the usual way, and `/api/metrics` is not
 * rate-limited at all.** It sits outside `withApiErrorHandling` deliberately,
 * because real vitals fire several times per page load and throttling them
 * would drop the measurements the endpoint exists to collect. The consequence
 * is that every field it echoes to the log is an unauthenticated write anyone
 * on the internet can drive, so **every echoed field is a CLOSED SET**:
 * `name`, `rating`, `navigationType`, `surface`, `channelError`. A value
 * outside its set is DROPPED, never defaulted — defaulting would attribute a
 * stranger's beacon to a real rating. An unrecognised `name` drops the whole
 * beacon, because `name` is what the measurement IS; an unrecognised `rating`
 * drops only that field, because the value is still good.
 *
 * `csp-report` DOES have its own limiter — 30 reports per IP per minute, a
 * 16 KB payload cap, and it answers 429 or 413 with an empty body rather than
 * 204 when either trips. Those are the only two non-204 answers its POST has.
 *
 * ── THE CSP SUMMARY IS A PER-PROCESS BUFFER ──
 *
 * `GET /api/security/csp-report` reads a module-level in-memory array. So the
 * summary describes ONE replica, `totalReceived` counts what that replica saw,
 * and a deploy erases all of it. Nothing is persisted. Same class as the
 * rate-limiter's in-process Map: correct on a single node, and the first thing
 * to revisit when a second replica appears.
 *
 * ── `/api/openapi` SERVES THIS DOCUMENT, AND IS GATED ──
 *
 * It used to be `public/openapi.json`, which Next's static handler serves
 * before any application code runs — anonymous by construction. That cost
 * nothing while the document described zero endpoints; a COMPLETE spec is a
 * complete map of the API surface, so publishing one anonymously was made a
 * decision rather than a side effect. Any signed-in user may read it and
 * nobody else can.
 *
 * It is deliberately NOT gated on `isDocsEnabled()`, which the Swagger UI
 * route uses: that hard-404s whenever `NODE_ENV` is production, **and staging
 * runs as production**, so gating the spec that way would make it unreadable
 * in every deployed environment — including to the native client written
 * against it. `private, no-store`, because it is per-session gated and must
 * never reach a shared cache.
 *
 * The interactive docs UI at `/api/docs` is deliberately NOT in this document:
 * it serves an HTML page and static assets rather than an API resource, and it
 * is recorded as such in `scripts/lib/api-routes.ts` rather than described
 * here (owner ruling, 2026-12-04).
 *
 * ── `/api/offline/whoami` HAS THREE ANSWERS AND A CLIENT MUST NOT MERGE TWO ──
 *
 * It exists because the id the app already holds is a property of the
 * DOCUMENT, not of the session: the service worker caches navigations and can
 * hand operator B a page rendered for operator A. So the outbox drain needs an
 * id the SERVER verified for THIS request.
 *
 *   · `200 { userId }` — VERIFIED. The server accepted this request's credential.
 *   · `401` / `403` — DEFINITE. Not signed in, or refused.
 *   · **anything else — UNKNOWN**, and that includes a 5xx, a network throw, a
 *     426 from the version gate, and a captive portal answering 200 with HTML.
 *
 * Collapsing UNKNOWN into "signed out" would hold an operator's queued field
 * work on-device indefinitely — trading a mis-attributed write for a lost one.
 * It answers 401 rather than `200 { userId: null }` precisely so DEFINITE is
 * distinguishable, and it is `no-store` and deliberately outside every path
 * the service worker caches: a cached answer here re-creates the exact
 * confusion the endpoint exists to escape.
 *
 * ── THE 4xx/5xx ON THE PROBES ARE THE SHARED ENVELOPE ──
 *
 * `op()` attaches the common error responses to every operation, so the
 * probes below list statuses they cannot actually produce — `livez` in
 * particular answers 200 or nothing at all. That is the house pattern (the
 * native auth redirects carry the same surplus) and it is documented rather
 * than suppressed, because a per-operation override would be a second place
 * the envelope is spelled.
 */
import { z } from '@/lib/openapi/zod';
import { SocialSloCapabilitySchema } from './social-slo.schema';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { op, NO_AUTH } from './helpers';

const TAGS = ['Operations'];

// ── Shared probe pieces ───────────────────────────────────────────────

const CheckResult = z
    .object({
        status: z.enum(['ok', 'error', 'skipped']).openapi({
            description:
                '`skipped` means the dependency is not configured and that is acceptable '
                + 'HERE — outside production only. In production the same absence is '
                + '`error`, so the environment decides what an identical body means.',
        }),
        latencyMs: z.number().optional(),
        error: z.string().optional().openapi({
            description:
                'Drawn from a small closed set — `Connection failed`, `Ping failed`, '
                + '`head_bucket_failed`, `timeout`, `Not configured`, '
                + '`bucket_not_configured`, `Client unavailable`, `Unexpected ping '
                + 'response`. Never the driver\'s own message, which routinely carries '
                + 'the host, port and role.',
        }),
    })
    .openapi('ProbeCheckResult');

const ProbeIdentity = {
    service: z.string().openapi({
        description:
            'Always `agri-saas`, from `SERVICE_ID`. A LITERAL rather than derived from '
            + '`package.json`, which still reads `inflect-compliance` and would match the '
            + 'sibling product exactly. The production uptime alert matches on this '
            + 'field — do not remove it.',
    }),
    timestamp: z.string().datetime(),
    uptime: z.number().openapi({ description: 'Process uptime in seconds.' }),
};

export function registerOpsPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/livez',
        operationId: 'liveness',
        summary: 'Liveness probe — is the process responsive?',
        description:
            'Checks NOTHING. It answers 200 if the Node event loop is running, which is '
            + 'the whole contract: a non-200 means the orchestrator should RESTART the '
            + 'container.\n\n'
            + '**Do not point a readiness probe here** — it stays 200 while the database '
            + 'is unreachable, so traffic would keep arriving at an instance that cannot '
            + 'serve it. Use `/api/readyz` for that.\n\n'
            + 'Anonymous, by design: a probe that needs a credential is a probe that '
            + 'fails for reasons unrelated to liveness.',
        tags: TAGS,
        security: NO_AUTH,
        success: {
            status: 200,
            description: 'The process is alive. It returns nothing else while running.',
            schema: z.object({ ...ProbeIdentity, status: z.literal('alive') }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/readyz',
        operationId: 'readiness',
        summary: 'Readiness probe — can this instance serve traffic?',
        description:
            '200 only when every CRITICAL dependency is reachable; **503 with the failed '
            + 'components named in `failed[]`** otherwise, which is the signal a load '
            + 'balancer should act on by withholding traffic — not by restarting.\n\n'
            + 'This is the endpoint the production uptime alert probes every 60s from six '
            + 'regions, requiring a 2xx whose body contains `"service":"agri-saas"`.\n\n'
            + '**`capabilities` can never make this a 503.** The ten entries there are '
            + 'degradable optional features, reported for operator observability and '
            + 'structurally outside `checks`/`failed`, because a mistyped environment '
            + 'variable must not page anybody. Compute readiness from `status` and '
            + '`failed` ONLY.\n\n'
            + 'Every check is bounded (~2s each, run in parallel) and wrapped, so this '
            + 'endpoint never throws: a broken dependency is reported as structured data '
            + 'rather than as a 500.',
        tags: TAGS,
        security: NO_AUTH,
        success: {
            status: 200,
            description: 'Ready — `failed` is empty.',
            schema: z
                .object({
                    ...ProbeIdentity,
                    status: z.enum(['ready', 'not_ready']),
                    version: z.string().openapi({
                        description: '`BUILD_SHA` when the image carries one, else `dev`.',
                    }),
                    checks: z
                        .object({
                            database: CheckResult,
                            redis: CheckResult,
                            storage: CheckResult,
                        })
                        .openapi({
                            description:
                                'The CRITICAL dependencies. A failure here enters `failed` and '
                                + 'makes the response a 503.',
                        }),
                    failed: z.array(z.string()).openapi({
                        description:
                            'Names of the failed components. Empty on a 200. This and `status` '
                            + 'are the only readiness signals.',
                    }),
                    capabilities: z
                        .object({
                            satellite: z.object({
                                configured: z.boolean(),
                                missing: z.array(z.string()),
                            }),
                            basemap: z
                                .object({ branch: z.enum(['maptiler', 'demotiles', 'blind']) })
                                .openapi({
                                    description:
                                        '**`blind` is to be read as RED by a human**: the scanner '
                                        + 'could not classify the build, so it does not know which '
                                        + 'basemap shipped. Reporting unknown as fine is the defect '
                                        + 'its positive controls exist to prevent.',
                                }),
                            email: z.object({
                                provider: z.enum(['resend', 'smtp', 'console']),
                                sends: z.boolean().openapi({
                                    description: '`console` means composed and never delivered.',
                                }),
                            }),
                            lookupKey: z.object({
                                pinned: z.boolean().openapi({
                                    description:
                                        '`false` means the master KEK is NOT safely rotatable.',
                                }),
                            }),
                            platformConsole: z
                                .object({
                                    state: z.enum([
                                        'unconfigured',
                                        'misconfigured',
                                        'reachable',
                                        'unknown',
                                    ]),
                                })
                                .openapi({
                                    description:
                                        '`unconfigured` is the legitimate self-hosted state; '
                                        + '`misconfigured` is a slug naming no live tenant, which the '
                                        + 'fail-closed gate itself cannot tell from absent; '
                                        + '`unknown` is a lookup that could not RUN, which exists so '
                                        + 'a database incident does not report a configuration fault '
                                        + 'that does not exist.',
                                }),
                            featureFlags: z
                                .object({
                                    state: z.enum(['complete', 'incomplete', 'unknown']),
                                    missingRows: z.array(z.string()),
                                    dormantRows: z.array(z.string()),
                                    staleDormantEntries: z.array(z.string()),
                                    referenced: z.number().int(),
                                    orphanRows: z.number().int(),
                                })
                                .openapi({
                                    description:
                                        'A referenced flag key with no row is a surface that is off '
                                        + 'for everybody. `state` follows `missingRows` ONLY, so a '
                                        + 'DECIDED absence (`dormantRows`) is reported without being '
                                        + 'an alarm; `staleDormantEntries` are decisions that have '
                                        + 'been reversed — the key now has a row.',
                                }),
                            mailCanary: z
                                .object({
                                    state: z.enum([
                                        'ok',
                                        'not_sending',
                                        'stale',
                                        'never_recorded',
                                        'unknown',
                                    ]),
                                    outcome: z
                                        .enum([
                                            'SENT',
                                            'SKIPPED_NO_RECIPIENT',
                                            'NOT_CONFIGURED',
                                            'FAILED',
                                        ])
                                        .nullable(),
                                    lastRunAt: z.string().datetime().nullable(),
                                    ageMinutes: z.number().nullable(),
                                    expectedEveryMinutes: z.number(),
                                    staleAfterMinutes: z.number(),
                                })
                                .openapi({
                                    description:
                                        "The canary's only record used to be a container log erased "
                                        + '~15x a day, so `stale` is the state that was previously '
                                        + 'unobservable. Carries no recipient and no provider error '
                                        + 'text — this endpoint is probed anonymously.',
                                }),
                            worker: z
                                .object({
                                    state: z.enum(['beating', 'stale', 'unknown']),
                                    lastBeatAt: z.string().datetime().nullable(),
                                    ageSeconds: z.number().nullable(),
                                    ttlSeconds: z.number(),
                                })
                                .openapi({
                                    description:
                                        '**`beating` means a job was pulled, run and RETURNED** — not '
                                        + 'that a process is alive, which is the distinction that '
                                        + 'matters because a wedged worker keeps its container '
                                        + '`running` with the web tier green. `stale` is the '
                                        + 'heartbeat key expiring; `unknown` is Redis being '
                                        + 'unreadable, NOT the worker being dead.',
                                }),
                            documentStorage: z
                                .object({
                                    band: z.enum([
                                        'under_1gb',
                                        '1_5gb',
                                        '5_20gb',
                                        'over_20gb',
                                        'unknown',
                                    ]),
                                    perTenantLimitBytes: z.number(),
                                })
                                .openapi({
                                    description:
                                        'A BUCKETED total across every tenant, never an exact figure, '
                                        + 'and `unknown` when the read failed. Bucketed because this '
                                        + 'endpoint is anonymous.',
                                }),
                            aiDeploymentBudget: z
                                .object({
                                    state: z.enum(['ok', 'near_limit', 'reached', 'unknown']),
                                })
                                .openapi({
                                    description:
                                        'AI tokens used by every farm together this UTC month, '
                                        + 'against the deployment ceiling. `near_limit` from 80%; at '
                                        + '`reached` farm AI answers 503 '
                                        + '`AI_DEPLOYMENT_LIMIT_REACHED`. `unknown` is a read that '
                                        + 'could not run. No figures, because this endpoint is '
                                        + 'anonymous.',
                                }),
                            embeddings: z
                                .object({
                                    state: z.enum(['ok', 'unreachable', 'keyword_only', 'unconfigured', 'unknown']),
                                    missingVectors: z.enum(['none', 'some', 'many', 'unknown']),
                                })
                                .openapi({
                                    description:
                                        'Vector search in the knowledge base. `unreachable`: the embedding '
                                        + 'server did not answer within a second, so each question waits up '
                                        + 'to 3 s and is answered by keyword search; a long indexing run can '
                                        + 'cause it too. `keyword_only`: the rollback flag or the global kill '
                                        + 'switch is on. `unknown`: a backend this endpoint does not call. '
                                        + '`missingVectors` is a band of chunks that have had no vector for '
                                        + 'over an hour. Never part of readiness.',
                                }),
                            deletionLedger: z
                                .object({
                                    state: z.enum(['off', 'misconfigured', 'ok', 'behind', 'unknown']),
                                })
                                .openapi({
                                    description:
                                        'The record of deletions kept outside the database, so that a restore '
                                        + 'can apply them again. `off`: not configured. `behind`: a deletion '
                                        + 'more than 15 minutes old has not reached it; it is retried every '
                                        + 'minute. Never part of readiness.',
                                }),
                            cardHealth: z
                                .object({
                                    state: z.enum([
                                        'ok',
                                        'cards_missing',
                                        'stale',
                                        'never_recorded',
                                        'unknown',
                                    ]),
                                    at: z.string().datetime().optional().openapi({
                                        description: 'ISO instant of the newest record.',
                                    }),
                                    day: z.string().date().optional().openapi({
                                        description:
                                            'The SOFIA day the record was generating for — '
                                            + 'day-resolution, not an instant.',
                                    }),
                                    ageMinutes: z.number().optional(),
                                    kindsConsidered: z.number().optional(),
                                    kindsDormant: z.number().optional(),
                                    shortfall: z.number().optional(),
                                    shortKinds: z.array(z.string()).optional(),
                                    periodMinutes: z.number(),
                                    staleAfterMinutes: z.number(),
                                })
                                .openapi({
                                    description:
                                        '`kindsDormant` is the half that stops a false alarm: a card '
                                        + 'kind that CANNOT fire (nothing eligible) is not a '
                                        + 'shortfall. `shortKinds` names the finding so it does not '
                                        + 'have to be derived from counts.',
                                }),
                            marketFeeds: z
                                .object({
                                    state: z.enum([
                                        'ok',
                                        'locked',
                                        'refused',
                                        'stale',
                                        'never_recorded',
                                        'unknown',
                                    ]),
                                    feeds: z.record(
                                        z.string(),
                                        z.object({
                                            state: z.enum([
                                                'ok',
                                                'locked',
                                                'refused',
                                                'stale',
                                                'never_recorded',
                                                'unknown',
                                            ]),
                                            at: z.string().datetime().optional().openapi({
                                                description:
                                                    'ISO instant of the feed\'s newest recorded run.',
                                            }),
                                            ageMinutes: z.number().optional(),
                                            verdict: z.string().optional().openapi({
                                                description:
                                                    "The run's own verdict, carried through rather "
                                                    + 'than re-judged here.',
                                            }),
                                            reason: z.string().optional(),
                                            pointsWritten: z.number().optional(),
                                            handoffAgeMinutes: z.number().optional().openapi({
                                                description:
                                                    'Age of the input the run consumed — the number '
                                                    + 'that explains a `refused`.',
                                            }),
                                            staleAfterMinutes: z.number(),
                                        }),
                                    ),
                                })
                                .openapi({
                                    description:
                                        '`locked` is NOT `stale`: they look identical in the data — '
                                        + 'no new points — and mean opposite things. `stale` is a '
                                        + 'source with nothing new to say; `locked` is a '
                                        + 'subscription that lapsed while the fetch still parses. '
                                        + 'The top-level `state` is the WORST across feeds, with '
                                        + '`locked` above `stale` because the lock is the '
                                        + 'actionable half. `pointsWritten: 0` is never a fault on '
                                        + 'its own — a weekly feed, or a quiet day, legitimately '
                                        + 'stores nothing. But a RECENT run that REFUSED its input '
                                        + '(`reason` other than `ok`) is `refused` rather than `ok`: '
                                        + 'the job ran and the feed did not deliver. Thresholds are '
                                        + 'PER FEED because the cadences span 500x.',
                                }),
                            socialSlo: SocialSloCapabilitySchema
                                .openapi({
                                    description:
                                        'P11.2 — the social SLOs over a rolling window: DM and '
                                        + 'channel delivery p95 (commit → sent, realtime and push '
                                        + 'judged separately), the age of the oldest unhandled DSA '
                                        + 'notice against 24h, the 5xx rate on `/api/social/**`, and '
                                        + 'Redis memory. `insufficient` is a signal with too few '
                                        + 'samples to judge and is never `ok`. Redis memory is '
                                        + 'reported but is not one of the three `breached` triggers.',
                                }),
                        })
                        .openapi({
                            description:
                                'FOURTEEN degradable features, reported for observability and outside '
                                + '`checks`/`failed` so none of them can ever 503 this probe.',
                        }),
                    latencyMs: z.number().openapi({ description: 'Total probe time.' }),
                })
                .openapi('ReadinessReport'),
        },
        extraResponses: {
            503: {
                description:
                    'NOT ready — at least one entry in `checks` failed and is named in '
                    + '`failed`. The body is the same shape as the 200, so a client reads '
                    + '`failed` to learn which dependency. Withhold traffic; do NOT restart '
                    + 'the container, which is what `/api/livez` is for.',
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/health',
        operationId: 'healthLegacy',
        summary: 'Legacy health probe (deprecated)',
        description:
            '**Deprecated — use `/api/livez` for liveness and `/api/readyz` for '
            + 'readiness.** Kept so existing monitoring and load-balancer configuration '
            + 'does not break, and it says so in the response: the body carries a '
            + '`_deprecated` field.\n\n'
            + 'Semantically `readyz` without the storage check: it pings the database AND '
            + 'Redis, deliberately, so an operator who left a legacy probe pointed here '
            + 'does not get a "healthy" reading while Redis is down.\n\n'
            + 'Note the status vocabulary differs from `readyz` — `healthy` / `degraded` '
            + 'rather than `ready` / `not_ready` — so a probe matching on the string '
            + 'cannot be repointed between the two without editing the matcher.',
        tags: TAGS,
        security: NO_AUTH,
        success: {
            status: 200,
            description: 'Every check passed.',
            schema: z.object({
                ...ProbeIdentity,
                status: z.enum(['healthy', 'degraded']),
                version: z.string(),
                node: z.string().openapi({ description: 'The Node runtime version.' }),
                checks: z.object({ database: CheckResult, redis: CheckResult }),
                latencyMs: z.number(),
                _deprecated: z.string().openapi({
                    description:
                        'A constant pointing at the two replacements. Present on every '
                        + 'response, including the 503.',
                }),
            }),
        },
        extraResponses: {
            503: {
                description:
                    'At least one check failed — `status` is `degraded`. Same body shape as '
                    + 'the 200.',
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/metrics',
        operationId: 'reportWebVital',
        summary: 'Web-vitals RUM beacon',
        description:
            'Anonymous, and **deliberately not rate-limited at all** — real vitals fire '
            + 'several times per page load and throttling them would drop the measurements '
            + 'this endpoint exists to collect.\n\n'
            + 'That makes every echoed field an unauthenticated write into the log, so '
            + '**every one is a CLOSED SET** and a value outside its set is DROPPED rather '
            + 'than defaulted: defaulting would attribute a stranger\'s beacon to a real '
            + 'rating, surface or navigation type. The asymmetry is deliberate — an '
            + 'unrecognised `name` drops the WHOLE beacon (there is no measurement left), '
            + 'an unrecognised `rating` drops only that field (the value is still good).\n\n'
            + '**Always 204, including for a malformed body.** A visitor\'s page must not '
            + 'break because telemetry failed, and an error code would tell an anonymous '
            + 'caller which bodies are interesting. No PII is accepted or stored: name, '
            + 'value, rating, navigation type and a coarse surface label.',
        tags: TAGS,
        security: NO_AUTH,
        body: z
            .object({
                name: z.enum(['CLS', 'FCP', 'INP', 'LCP', 'TTFB']).optional().openapi({
                    description:
                        'The metric. Derived from `web-vitals`\' own `Metric` type, so a '
                        + 'library upgrade that adds a metric fails the build rather than '
                        + 'silently dropping the new value. An unknown value discards the '
                        + 'whole beacon.',
                }),
                value: z.number().optional().openapi({
                    description:
                        'Required alongside `name` for anything to be recorded. Rounded to '
                        + 'three decimals. A non-finite value records nothing.',
                }),
                rating: z.enum(['good', 'needs-improvement', 'poor']).optional(),
                navigationType: z
                    .enum([
                        'navigate',
                        'reload',
                        'back-forward',
                        'back-forward-cache',
                        'prerender',
                        'restore',
                        'soft-navigation',
                    ])
                    .optional()
                    .openapi({
                        description:
                            'SEVEN values, derived from the installed library rather than '
                            + 'transcribed — `soft-navigation` is the one a hand-kept list '
                            + 'misses.',
                    }),
                surface: z.enum(['public-farm', 'app']).optional().openapi({
                    description: 'Ours, not the library\'s — a coarse label, never a URL.',
                }),
                channelError: z
                    .enum(['import-failed', 'beacon-refused'])
                    .optional()
                    .openapi({
                        description:
                            'The channel reporting its OWN failure. Logged at warn under a '
                            + 'separate message, never folded into a metric, so "the channel is '
                            + 'broken" is a query rather than an inference from an absence — '
                            + 'this pipeline once produced zero measurements for 30 days and '
                            + 'looked exactly like a healthy one with nothing interesting to '
                            + 'say. Checked independently of `name`, not in an `else`.',
                    }),
            })
            .openapi('WebVitalBeacon'),
        success: {
            status: 204,
            description:
                'Accepted, ignored, or partially recorded — all three answer 204 and the '
                + 'caller cannot tell them apart. By design.',
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/security/csp-report',
        operationId: 'reportCspViolation',
        summary: 'CSP violation sink',
        description:
            'Anonymous, because a browser posts violation reports with NO credentials — '
            + 'there is nobody to authenticate, and no CSRF token is possible.\n\n'
            + 'Accepts three content types: `application/csp-report` (the legacy single '
            + 'violation), `application/reports+json` (Reporting API v1, an array) and '
            + '`application/json` as a fallback.\n\n'
            + '**Always 204 on success, and also on a body it could not parse** — never '
            + 'leaking internal state. The only two other answers are 429 (over 30 reports '
            + 'per IP per minute) and 413 (over the 16 KB payload cap), both with an empty '
            + 'body.\n\n'
            + 'Note its `GET` sibling on this same path has a completely different trust '
            + 'model: this path is Edge-public for the POST\'s sake, so the GET '
            + 'authenticates in the handler.',
        tags: TAGS,
        security: NO_AUTH,
        bodyContentType: 'application/csp-report',
        body: z.unknown().openapi({
            description:
                'A browser-generated report. Shape is the browser\'s, not ours, and an '
                + 'unparseable one is accepted-and-ignored rather than refused.',
        }),
        success: { status: 204, description: 'Recorded, or ignored. Indistinguishable.' },
        extraResponses: {
            413: {
                description: 'Over the 16 KB payload cap. Empty body.',
            },
            429: {
                description:
                    'Over 30 reports per IP per minute. Empty body — and the drop is counted, '
                    + 'so `totalDropped` on the GET shows it.',
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/security/csp-report',
        operationId: 'getCspViolationSummary',
        summary: 'Recent CSP violations (operator debugging)',
        description:
            '**Authenticated IN THE HANDLER with the platform admin key, not by the '
            + 'Edge.** It has to be: the path sits in `PUBLIC_PATH_PREFIXES` so the POST '
            + 'beside it can receive credential-less browser reports, and opening a prefix '
            + 'opens every method on it. This is the C.1a/b/c shape — a surface the Edge '
            + 'cannot authenticate, gating the privileged method itself.\n\n'
            + '**The buffer is PER-PROCESS and in memory.** The summary describes one '
            + 'replica, `totalReceived` counts what that replica saw, and a deploy erases '
            + 'it entirely. Nothing is persisted — same class as the rate limiter\'s '
            + 'in-process Map.\n\n'
            + '`byBlockedUri` groups by scheme and host only, so a blocked URL\'s path and '
            + 'query do not appear in the aggregate; the newest 50 raw reports do carry '
            + 'whatever the browser sent.',
        tags: TAGS,
        security: [{ platformAdminKey: [] }],
        success: {
            status: 200,
            description: 'The newest 50 violations, plus aggregates.',
            schema: z
                .object({
                    totalReceived: z.number().int().openapi({
                        description: 'Since this PROCESS started, not since deployment.',
                    }),
                    totalDropped: z.number().int().openapi({
                        description: 'Reports refused by the rate limit or the size cap.',
                    }),
                    bufferSize: z.number().int().openapi({
                        description:
                            'How many are retained right now. The buffer is bounded, so this '
                            + 'is not `totalReceived`.',
                    }),
                    oldestEntry: z.string().nullable(),
                    newestEntry: z.string().nullable(),
                    byDirective: z.record(z.string(), z.number().int()),
                    byBlockedUri: z.record(z.string(), z.number().int()).openapi({
                        description: 'Keyed by scheme + host only, never the full URL.',
                    }),
                    recentViolations: z.array(z.unknown()).openapi({
                        description: 'Newest first, capped at 50.',
                    }),
                })
                .openapi('CspViolationSummary'),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/openapi',
        operationId: 'getOpenApiDocument',
        summary: 'This document',
        description:
            'The generated OpenAPI document, behind the session gate — any signed-in user '
            + 'may read it, nobody else can. A complete spec is a complete map of the API '
            + 'surface, so publishing one anonymously was made a decision rather than a '
            + 'side effect of filling the document in — it used to be a static file that '
            + 'Next served before any application code ran.\n\n'
            + 'The gate is the middleware\'s and this route adds none of its own. It is '
            + 'deliberately NOT gated on `isDocsEnabled()`, which the interactive UI uses: '
            + 'that hard-404s whenever `NODE_ENV` is production, **and staging runs as '
            + 'production**, so gating the spec that way would make it unreadable in every '
            + 'deployed environment — including to the native client written against it.\n\n'
            + '`private, no-store`: it is per-session gated, so it must never land in a '
            + 'shared cache. The document changes only with a deploy.',
        tags: TAGS,
        success: {
            status: 200,
            description: 'The OpenAPI 3.1 document — this document.',
            schema: z
                .object({
                    openapi: z.string().openapi({
                        description: 'The spec version. `3.1.0`.',
                        example: '3.1.0',
                    }),
                    info: z.object({
                        title: z.string(),
                        version: z.string(),
                        description: z.string().optional(),
                        license: z.unknown().optional(),
                    }),
                    servers: z.array(z.unknown()),
                    paths: z.record(z.string(), z.unknown()).openapi({
                        description: 'Keyed by path template.',
                    }),
                    webhooks: z.record(z.string(), z.unknown()),
                    components: z.object({
                        schemas: z.record(z.string(), z.unknown()).optional(),
                        securitySchemes: z.record(z.string(), z.unknown()).optional(),
                    }),
                    'x-api-version': z.string().optional(),
                    'x-minimum-client-version': z.string().optional(),
                    'x-client-version-header': z.string().optional(),
                })
                .openapi('OpenApiDocument', {
                    description:
                        'The TOP LEVEL only. The members are deliberately `unknown` rather '
                        + "than reproduced: the full shape is OpenAPI 3.1's own meta-schema, "
                        + 'and hand-writing a copy of it here would be a mirror with no '
                        + 'source of truth — exactly what this repo refuses elsewhere. What '
                        + 'a client needs from the document is which top-level keys exist, '
                        + 'and the three `x-` extensions are what the native client reads to '
                        + 'decide whether it is too old to call this API.',
                }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/offline/whoami',
        operationId: 'whoami',
        summary: 'Who is signed in on THIS device, verified by the server',
        description:
            'The authoritative answer to a question the client cannot answer itself. The '
            + 'user id the app holds is a property of the DOCUMENT, not of the session: '
            + 'the service worker caches navigations and replays them, so on a shared '
            + 'phone it can hand operator B a page rendered for operator A. The offline '
            + 'outbox drain needs an id the SERVER verified for THIS request, or it '
            + 'replays one operator\'s queued work under another\'s credential into an '
            + 'append-only audit trail.\n\n'
            + '**THREE answers, and a client must not merge two of them:**\n\n'
            + '  · `200 { userId }` — VERIFIED.\n'
            + '  · `401` / `403` — DEFINITE: not signed in, or refused.\n'
            + '  · **anything else — UNKNOWN**, including a 5xx, a network throw, a 426 '
            + 'from the version gate, and a captive portal answering 200 with HTML.\n\n'
            + 'Treating UNKNOWN as signed-out holds an operator\'s queued field work '
            + 'on-device indefinitely — trading a mis-attributed write for a lost one. It '
            + 'answers 401 rather than `200 { userId: null }` so that DEFINITE is '
            + 'unambiguous: a caller must never read "signed out" as "verified as '
            + 'nobody".\n\n'
            + '`no-store`, and deliberately outside every path the service worker caches: '
            + 'a cached answer re-creates exactly the document-versus-session confusion '
            + 'this endpoint exists to escape. Do not add it to the worker\'s cacheable '
            + 'predicates.',
        tags: TAGS,
        success: {
            status: 200,
            description: 'Verified. This request\'s credential belongs to `userId`.',
            schema: z.object({ userId: z.string() }),
        },
        extraResponses: {
            401: {
                description:
                    'Code `UNAUTHENTICATED`. DEFINITE — not signed in. Distinct from any '
                    + 'other non-200, which a caller must treat as UNKNOWN.',
            },
        },
    });
}
