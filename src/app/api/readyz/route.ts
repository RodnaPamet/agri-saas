/**
 * GET /api/readyz
 *
 * Kubernetes-compatible readiness probe with real dependency checks.
 *
 * Returns 200 only when ALL critical dependencies are reachable.
 * Returns 503 with the failed component(s) named in the response when
 * any dependency is unavailable. The orchestrator should stop routing
 * traffic to this instance when 503.
 *
 * Checked dependencies:
 *   - PostgreSQL (via Prisma `SELECT 1`)
 *   - Redis (REQUIRED in production per GAP-13; skipped in dev/test
 *     when REDIS_URL is unset)
 *   - S3 (HeadBucket — Epic OI-3; skipped when STORAGE_PROVIDER != 's3')
 *
 * Each check has a 2-second timeout (CHECK_TIMEOUT_MS) so the probe
 * never blocks longer than ~2.1s end-to-end (checks run in parallel
 * via Promise.all). A hung dependency surfaces as `error: timeout`,
 * never as a probe that hangs forever.
 *
 * Skipped paths:
 *   - Redis is skipped when REDIS_URL is unset under dev/test only.
 *     Under NODE_ENV=production this is a configuration error and the
 *     probe returns 503 (defense-in-depth past the SKIP_ENV_VALIDATION
 *     escape hatch).
 *   - Storage is skipped when STORAGE_PROVIDER != 's3' (local-dev
 *     using filesystem storage). Production sets STORAGE_PROVIDER=s3
 *     via the chart's runtime ConfigMap.
 *
 * Response shape (machine-readable for probe automation):
 *   {
 *     "status":    "ready" | "not_ready",
 *     "timestamp": ISO-8601,
 *     "uptime":    number (seconds),
 *     "version":   string (BUILD_SHA or 'dev'),
 *     "checks": {
 *       "database": { "status": "ok" | "error", "latencyMs": N, "error"?: "..." },
 *       "redis":    { "status": "ok" | "error" | "skipped", ... },
 *       "storage":  { "status": "ok" | "error" | "skipped", ... }
 *     },
 *     "failed":    string[]   // names of components that failed
 *     "capabilities": {
 *       // Degradable, OPTIONAL features — reported for operator
 *       // observability, never part of `checks`/`failed`, so they can
 *       // never 503 the probe.
 *       "satellite": { "configured": boolean, "missing": string[] },
 *       "basemap":   { "branch": "maptiler" | "demotiles" | "blind", ... },
 *       "platformConsole": { "state": "unconfigured" | "misconfigured"
 *                                    | "reachable" | "unknown" },
 *       "email":     { "provider": "resend" | "smtp" | "console", "sends": boolean },
 *       "lookupKey": { "pinned": boolean },  // false => the master KEK is
 *                                            // NOT safely rotatable (P1.1)
 *       "featureFlags": { "state": "complete" | "incomplete" | "unknown",
 *                         "missingRows": string[], "dormantRows": string[],
 *                         "staleDormantEntries": string[],
 *                         "referenced": N,
 *                         "orphanRows": N },  // a referenced key with no row is
 *                                             // a surface off for everybody —
 *                                             // `missingRows` when nobody
 *                                             // decided that, `dormantRows`
 *                                             // when somebody did (#2841).
 *                                             // `state` follows missingRows
 *                                             // ONLY, so a decided absence is
 *                                             // reported without being an
 *                                             // alarm. `staleDormantEntries`
 *                                             // are decisions that have been
 *                                             // reversed — the key now HAS a
 *                                             // row and the list should lose
 *                                             // its entry.
 *       "worker":    { "state": "beating" | "stale" | "unknown",
 *                       "lastBeatAt": ISO|null, "ageSeconds": N|null,
 *                       "ttlSeconds": N },   // #2825 — `beating` means a job
 *                                            // was pulled, run and RETURNED,
 *                                            // not that a process is alive.
 *                                            // `stale` is the key EXPIRING;
 *                                            // `unknown` is Redis, not the
 *                                            // worker.
 *       "mailCanary": { "state": "ok" | "not_sending" | "stale"
 *                                | "never_recorded" | "unknown",
 *                       "outcome": "SENT" | "SKIPPED_NO_RECIPIENT"
 *                                | "NOT_CONFIGURED" | "FAILED" | null,
 *                       "lastRunAt": "..." | null, "ageMinutes": N | null,
 *                       "expectedEveryMinutes": N, "staleAfterMinutes": N }
 *                       // #2467 — the canary's only record used to be a
 *                       // container log erased ~15x a day, so `stale` is the
 *                       // state that was previously unobservable. Carries no
 *                       // recipient and no provider error text: this endpoint
 *                       // is probed unauthenticated from six regions.
 *       "documentStorage": { "band": "under_1gb" | "1_5gb" | "5_20gb"
 *                                    | "over_20gb" | "unknown",
 *                            "perTenantLimitBytes": N }
 *                       // BUCKETED, never an exact total, because this
 *                       // endpoint is anonymous. `unknown` is a failed read.
 *       "aiDeploymentBudget": { "state": "ok" | "near_limit" | "reached"
 *                                        | "unknown" }
 *                       // All farms' AI tokens this month against
 *                       // AI_DEPLOYMENT_TOKENS_MONTHLY. No figures: this
 *                       // endpoint is anonymous.
 *       "embeddings": { "state": "ok" | "unreachable" | "keyword_only"
 *                                 | "unconfigured" | "unknown",
 *                       "missingVectors": "none" | "some" | "many" | "unknown" }
 *                       // Vector search. `unreachable` costs each question up
 *                       // to 3 s and answers it by keyword; `missingVectors`
 *                       // is chunks without a vector for over an hour, which
 *                       // rank below every chunk that has one. Neither errors
 *                       // anywhere else.
 *       "cardHealth": { "state": "ok" | "cards_missing" | "stale"
 *                                | "never_recorded" | "unknown",
 *                       "at"?: ISO, "day"?: "YYYY-MM-DD",
 *                       "ageMinutes"?: N, "kindsConsidered"?: N,
 *                       "kindsDormant"?: N, "shortfall"?: N,
 *                       "shortKinds"?: string[],
 *                       "periodMinutes": N, "staleAfterMinutes": N }
 *                       // `kindsDormant` is the half that stops a false
 *                       // alarm: a kind that CANNOT fire is not a shortfall.
 *       "marketFeeds": { "state": "ok" | "locked" | "refused" | "stale"
 *                                 | "never_recorded" | "unknown",
 *                        "feeds": { "<source>": { "state": same,
 *                                                 "at"?: ISO,
 *                                                 "ageMinutes"?: N,
 *                                                 "verdict"?: string,
 *                                                 "reason"?: string,
 *                                                 "pointsWritten"?: N,
 *                                                 "handoffAgeMinutes"?: N,
 *                                                 "staleAfterMinutes": N } } }
 *                        // `locked` is NOT `stale` (#3551): they look
 *                        // identical in the data — no new points — and mean
 *                        // opposite things. `stale` is a source with nothing
 *                        // new to say; `locked` is a bill that went unpaid
 *                        // while the fetch still parses. Top-level `state` is
 *                        // the WORST across feeds, with `locked` ranked above
 *                        // `stale` because the lock is the actionable half.
 *                        // `pointsWritten: 0` is never a fault on its own — a
 *                        // weekly feed, or a quiet day, legitimately stores
 *                        // nothing. But a RECENT run that REFUSED its input
 *                        // (`reason` other than `ok`) is `refused`, not `ok`:
 *                        // the job ran and the feed did not deliver.
 *       "socialSlo": { "state": "ok" | "breached" | "unknown",
 *                      "breached": ("delivery"|"moderationQueue"|"apiErrors")[],
 *                      "delivery": { "state", "p95Ms", "samples", ... },
 *                      "moderationQueue": { "state": "ok" | "breached"
 *                                                  | "empty" | "unknown",
 *                                           "oldestAgeMinutes": N|null },
 *                      "apiErrors": { "state", "requests", "errors", "errorRate" },
 *                      "redisMemory": { "state": "ok" | "high" | "unbounded"
 *                                              | "unknown", "usedRatio" },
 *                      "windowMinutes": N, "thresholds": {...} }
 *                        // P11.2 — `insufficient` is a signal with too few
 *                        // samples to judge, never `ok`. Thresholds live in
 *                        // `src/lib/slo/social-slo.ts` and nowhere else.
 *       "deletionLedger": { "state": "off" | "misconfigured" | "ok"
 *                                      | "behind" | "unknown" }
 *                        // #3762 — `behind`: a deletion over 15 minutes old
 *                        // has not reached the bucket.
 *     },
 *
 * THIS BLOCK LISTED EIGHT CAPABILITIES WHILE THE ROUTE EMITTED TEN, until
 * #3080 — `documentStorage` and `cardHealth` were added below without being
 * added here, and this block is what an operator automating against the probe
 * reads. Do not re-derive the list from this comment: it is now held by
 * `tests/guards/readyz-capabilities-are-documented.test.ts`, which derives the
 * emitted keys from the code below and requires each to appear in the
 * generated OpenAPI document, so a new capability must be described in the
 * same diff that adds it.
 *     "latencyMs": N           // total probe time
 *   }
 *
 * Error messages are bounded to a small enum (`Connection failed`,
 * `App client failed to load`,
 * `Ping failed`, `head_bucket_failed`, `timeout`, `Not configured`,
 * ...) so we never leak credentials or infrastructure details (e.g.
 * a Postgres connection error often includes the host/port/role in
 * its message).
 *
 * This endpoint NEVER throws — every check is wrapped in try/catch
 * and reported as a structured CheckResult.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { env } from '@/env';
import { geeConfigStatus } from '@/lib/agro/gee-config';
import { emailCapabilityStatus } from '@/lib/email/provider-selection';
import { isLookupKeyPinned } from '@/lib/security/encryption';
import { basemapBranchStatus } from '@/lib/geo/basemap-bundle-scan';
import { platformConsoleCapability } from '@/lib/auth/platform-console-capability';
import { featureFlagsCapability } from '@/lib/feature-flags-capability';
import { mailCanaryCapability } from '@/lib/email/mail-canary-capability';
import { workerHeartbeatCapability } from '@/app-layer/jobs/worker-heartbeat-capability';
import { cardHealthCapability } from '@/lib/channels/card-health-capability';
import { marketFeedsCapability } from '@/lib/market/feed-health-capability';
import { documentStorageCapability } from '@/lib/documents/storage-capability';
import { aiDeploymentBudgetCapability } from '@/app-layer/ai/deployment-usage';
import { embeddingsCapability } from '@/app-layer/ai/rag/embeddings-capability';
import { socialSloCapability } from '@/lib/slo/social-slo-capability';
import { deletionLedgerCapability } from '@/lib/privacy/deletion-ledger-capability';
import { jsonResponse } from '@/lib/api-response';
import { SERVICE_ID } from '@/lib/service-identity';
import { logger } from '@/lib/observability/logger';

const CHECK_TIMEOUT_MS = 2000;

// Reuse module-level clients so probe traffic doesn't churn pools.
// Prisma 7 — adapter is required for connection initialisation.
const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? '' }),
});

// Redis is optional — import dynamically to avoid a hard dependency
// on the cache layer in environments where it's unconfigured.
let getRedis: (() => import('ioredis').default | null) | undefined;
let isRedisConfigured = false;

try {

    const redisModule = require('@/lib/redis');
    getRedis = redisModule.getRedis;
    isRedisConfigured = !!process.env.REDIS_URL;
} catch {
    // Redis module not available — skip Redis checks
}

let _s3Client: S3Client | null = null;
function getS3Client(): S3Client {
    if (_s3Client) return _s3Client;

    // Mirrors src/lib/storage/s3-provider.ts::getS3Client() so the
    // probe and the real upload path see the same backend.
    const config: ConstructorParameters<typeof S3Client>[0] = {
        region: env.S3_REGION || 'us-east-1',
    };
    if (env.S3_ENDPOINT) {
        config.endpoint = env.S3_ENDPOINT;
        config.forcePathStyle = true;
    }
    if (env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY) {
        config.credentials = {
            accessKeyId: env.S3_ACCESS_KEY_ID,
            secretAccessKey: env.S3_SECRET_ACCESS_KEY,
        };
    }
    _s3Client = new S3Client(config);
    return _s3Client;
}

interface CheckResult {
    status: 'ok' | 'error' | 'skipped';
    latencyMs: number;
    error?: string;
}

/**
 * Race a promise against a per-check timeout. The timeout error
 * carries the literal string "<dep>_timeout" so callers can map it
 * to a structured `error: 'timeout'` value without parsing free-
 * form error strings (which can carry creds).
 */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<T>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error(`${label}_timeout`)),
                    ms,
                );
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function classifyError(err: unknown, defaultCode: string): string {
    if (err instanceof Error && err.message.endsWith('_timeout')) return 'timeout';
    return defaultCode;
}

/**
 * Whether the shared database client loaded. A module that failed once can come
 * back empty the next time instead of failing again, so its content is checked.
 */
async function appClientLoads(): Promise<boolean> {
    try {
        const app = await import('@/lib/prisma');
        return typeof app.prisma?.$queryRaw === 'function';
    } catch (err) {
        logger.error('readyz: the app database client failed to load', {
            component: 'readyz',
            error: err instanceof Error ? err.message : String(err),
        });
        return false;
    }
}

async function checkDatabase(): Promise<CheckResult> {
    const start = Date.now();
    try {
        await withTimeout(prisma.$queryRaw`SELECT 1`, CHECK_TIMEOUT_MS, 'database');
        // The probe has its own client, so the line above says nothing about
        // the one every page uses. On 2026-12-27 that one failed to load while
        // this endpoint said ready (#4017). Loaded here rather than imported at
        // the top: a client that fails to load must be reported, not take the
        // probe down with it.
        if (!(await appClientLoads())) {
            return {
                status: 'error',
                latencyMs: Date.now() - start,
                error: 'App client failed to load',
            };
        }
        return { status: 'ok', latencyMs: Date.now() - start };
    } catch (err) {
        return {
            status: 'error',
            latencyMs: Date.now() - start,
            error: classifyError(err, 'Connection failed'),
        };
    }
}

async function checkRedis(): Promise<CheckResult> {
    if (!isRedisConfigured || !getRedis) {
        // GAP-13 — In production REDIS_URL is required by the env
        // schema (`src/env.ts`). Reaching this branch under prod
        // means validation was bypassed (SKIP_ENV_VALIDATION) or
        // the module failed to load — either way, surface the
        // misconfiguration rather than report a false "ready".
        return process.env.NODE_ENV === 'production'
            ? { status: 'error', latencyMs: 0, error: 'Not configured' }
            : { status: 'skipped', latencyMs: 0 };
    }
    const start = Date.now();
    try {
        const client = getRedis();
        if (!client) {
            return { status: 'error', latencyMs: Date.now() - start, error: 'Client unavailable' };
        }
        const result = await withTimeout(client.ping(), CHECK_TIMEOUT_MS, 'redis');
        if (result !== 'PONG') {
            return { status: 'error', latencyMs: Date.now() - start, error: 'Unexpected ping response' };
        }
        return { status: 'ok', latencyMs: Date.now() - start };
    } catch (err) {
        return {
            status: 'error',
            latencyMs: Date.now() - start,
            error: classifyError(err, 'Ping failed'),
        };
    }
}

async function checkStorage(): Promise<CheckResult> {
    if (env.STORAGE_PROVIDER !== 's3') {
        return { status: 'skipped', latencyMs: 0 };
    }
    if (!env.S3_BUCKET) {
        // Misconfiguration — STORAGE_PROVIDER=s3 but no bucket means
        // the runtime is incomplete; surface as 'error' so the pod
        // stays NotReady and the operator notices at boot.
        return { status: 'error', latencyMs: 0, error: 'bucket_not_configured' };
    }
    const start = Date.now();
    try {
        await withTimeout(
            getS3Client().send(new HeadBucketCommand({ Bucket: env.S3_BUCKET })),
            CHECK_TIMEOUT_MS,
            'storage',
        );
        return { status: 'ok', latencyMs: Date.now() - start };
    } catch (err) {
        return {
            status: 'error',
            latencyMs: Date.now() - start,
            error: classifyError(err, 'head_bucket_failed'),
        };
    }
}

/**
 * How old the CAPABILITIES half of a response may be.
 *
 * This route is anonymous and its capabilities cost a dozen database and Redis
 * reads, so a burst of calls shares one reading. The checks are never shared:
 * `status`, `checks`, `failed` and the HTTP code are measured on every call,
 * because they are what an uptime probe decides on. Every reader of the
 * capabilities polls at 60 s or slower and judges windows of minutes, so five
 * seconds is below anything one of them can observe.
 */
const CAPABILITIES_TTL_MS = 5_000;

let capabilitiesMemo: { expiresAt: number; value: ReturnType<typeof readCapabilities> } | null = null;

/** The PROMISE is shared, so calls arriving together do one read, not one each. */
function capabilitiesMemoised(): ReturnType<typeof readCapabilities> {
    if (capabilitiesMemo && capabilitiesMemo.expiresAt > Date.now()) return capabilitiesMemo.value;
    const value = readCapabilities();
    const memo = { expiresAt: Date.now() + CAPABILITIES_TTL_MS, value };
    capabilitiesMemo = memo;
    // A failed read is not an answer worth repeating for five seconds.
    value.catch(() => {
        if (capabilitiesMemo === memo) capabilitiesMemo = null;
    });
    return value;
}

async function readCapabilities() {
    // OPTIONAL CAPABILITIES — reported, never gating.
    //
    // Satellite (Google Earth Engine) is a degradable capability, not a
    // dependency: with no credentials `/farm-risk` shows "no data" levels and
    // the field briefing runs without satellite input — both by design. But a
    // prod deploy that lost its GEE keys would go dark SILENTLY, so the state is
    // surfaced here for operators (and dashboards) to alert on. It is
    // deliberately OUTSIDE `checks`/`failed` so it can never 503 the probe.
    const satellite = geeConfigStatus();

    // Basemap branch (#781). Same argument as satellite, different silence: the
    // map keeps WORKING when the MapTiler key is missing — it just falls back
    // to a third-party demo CDN. There is no error to alert on, which is why
    // nothing noticed. `resolveBasemapStyle` reads a build-time-inlined var, so
    // the only honest place to read the answer is the shipped bundle itself;
    // the workflow, the Dockerfile ARG and the code that READS the var all
    // report the same thing on both branches. Memoized after the first probe
    // (~90ms one-time over ~560 chunk files), OUTSIDE `checks`/`failed`, and
    // the result is a closed enum — the key never appears in the response.
    const basemap = await basemapBranchStatus();

    // Mail transport (P0.6). Third instance of the same argument, third kind of
    // silence: with no transport configured `sendEmail` logs to the console
    // sink and DISCARDS the message — invites, verification links, password
    // resets — and the sink's log line sat at `debug`, which production log
    // levels drop. Delivery had only ever been proved from OUTSIDE the app
    // (calling Resend by hand with the container's env), so nothing said which
    // transport the running process picked. This reports it: a closed enum
    // from the same selector `initMailerFromEnv` branches on, never a key,
    // never a host, and OUTSIDE `checks`/`failed` so mail can never 503 a
    // healthy instance.
    const email = emailCapabilityStatus(env);

    // P1.1 — is the lookup hash pinned to its OWN key, or bootstrapped off the
    // master KEK? Reported because "the code shipped" and "the capability is
    // active" are different claims, and the capability in question is whether
    // DATA_ENCRYPTION_KEY can be rotated at all. While bootstrapped, a KEK
    // rotation silently breaks every lookup by email — so an operator about to
    // rotate needs to read this, not a changelog. A boolean and nothing else:
    // never the key, never its length, never a hash of it.
    const lookupKey = { pinned: isLookupKeyPinned() };

    // #1669 — is the platform-support console reachable? Fourth instance of the
    // same argument and the same silence: `assertPlatformSupport` is
    // fail-closed, so an unset `PLATFORM_TENANT_SLUG` makes every route behind
    // it unreachable rather than open — correct, and indistinguishable from
    // "deliberately closed" from outside. Measured on the VM 2026-10-12: unset,
    // so #12's console has never worked in production.
    //
    // OUTSIDE `checks`/`failed`, like its three siblings, and that placement is
    // load-bearing rather than stylistic: this endpoint IS the GCP uptime
    // check's target, and a misconfigured console must never 503 a healthy
    // instance or page somebody for a non-outage. A closed enum, never the slug.
    //
    // The client is PASSED, not imported by the capability: `@/lib/prisma`
    // reads `Prisma.dmmf` at module load and three readyz suites mock
    // `@prisma/client` with `PrismaClient` alone, so importing it there broke
    // 28 tests before any of them ran. This raw client is also the correct one
    // — `slug` and `deletedAt` are not encrypted.
    const platformConsole = await platformConsoleCapability(prisma);

    // #2009 / #2291 — does every flag key the code gates on have a row? Fifth
    // instance of the same argument, and the silence here is doubly by design:
    // a missing row is OFF, and `assertFeatureEnabled` 404s rather than 403s
    // for anti-enumeration, so a surface whose key was never inserted is
    // indistinguishable from one that does not exist. Measured 2026-10-24: two
    // of six referenced keys had no row, and with `social.public-profile`
    // enabled the public farm page rendered while every photograph 404'd.
    //
    // OUTSIDE `checks`/`failed` like its four siblings, and here that matters
    // most of all: #2009 says plainly that a startup assertion is the wrong
    // shape because "a container that refuses to boot because a flag row is
    // missing turns a dark feature into an outage". This can never 503.
    //
    // Same injected-client rule as the console capability above, for the same
    // dmmf reason. `FeatureFlag` is tenantless and `key` is not encrypted, so
    // the raw client is also the right one.
    const featureFlags = await featureFlagsCapability(prisma);

    // #2467 — WATCHED, not gated, like every sibling in `capabilities`: a
    // canary that missed a run must never 503 the probe the GCP uptime check
    // reads. The client is the one `getRedis` already hands this route for
    // `checks.redis`; `null` when Redis is unconfigured, which the capability
    // reports as `unknown` rather than inventing a mail problem.
    const mailCanary = await mailCanaryCapability(getRedis ? getRedis() : null);
    // #2825. WATCHED, never gated: the worker is a separate tier, and a dead
    // worker does not make the API unready — reads and writes keep working,
    // which is precisely why the app tier stayed green through a 13-18 hour
    // worker outage that nothing reported. 503ing the API because background
    // jobs stopped would turn a degraded deployment into an outage.
    //
    // Same client as `mailCanary` above, for the same reason it takes one.
    const worker = await workerHeartbeatCapability(getRedis ? getRedis() : null);

    // #2944 — WATCHED, never gated, and OUTSIDE `checks`/`failed` like every
    // sibling here. A quiet news feed is a content problem, not an outage of
    // this service, and this endpoint is the GCP uptime check's target.
    //
    // Same client as `mailCanary` and `worker` above, for the same reason they
    // take one: `null` when Redis is unconfigured, which the capability
    // reports as `unknown` rather than inventing a card problem.
    const cardHealth = await cardHealthCapability(getRedis ? getRedis() : null);

    // #3551 — WATCHED, not gated, and OUTSIDE `checks`/`failed` like every
    // sibling here. A lapsed subscription is not an outage: the application is
    // healthy and one INPUT has stopped, so it must never 503 the probe this
    // uptime check reads.
    //
    // Same client, same reason — `null` reports `unknown` rather than
    // inventing a feed problem. It exists because ZarnoBorsa delivered nothing
    // for 29 days while its fetch reported `parsedRows: 107`, which is the
    // shape of success; `locked` was the discriminator and reached nobody.
    const marketFeeds = await marketFeedsCapability(getRedis ? getRedis() : null);

    // #2495 step 3 — WATCHED, not gated, and OUTSIDE `checks`/`failed` like
    // every sibling here. A band rather than the byte total, because this
    // endpoint is probed unauthenticated from six regions and roughly how
    // much data the business stores does not need to be public to make a
    // threshold crossing visible.
    //
    // Reuses the same raw client the database check builds, for the reason
    // `platformConsole` does: importing `@/lib/prisma` here reads
    // `Prisma.dmmf` at module load and breaks three readyz suites that mock
    // `@prisma/client` with `PrismaClient` alone.
    const documentStorage = await documentStorageCapability(prisma);

    // What every farm's AI used this month against the deployment ceiling.
    // WATCHED, not gated: when it is reached farm AI answers 503 and nothing
    // else is affected, so without this the first signal would be a farmer.
    const aiDeploymentBudget = await aiDeploymentBudgetCapability(prisma);

    // Is vector search answering, and does any knowledge chunk lack its
    // vector? WATCHED, not gated: the keyword branch answers without it.
    const embeddings = await embeddingsCapability(prisma);

    // P11.2 (#1202) — the social SLOs. WATCHED, not gated, like every sibling:
    // a slow push or an old DSA notice is a degraded social surface, not an
    // outage, and this endpoint is the readiness check's target. The social
    // alerts are separate uptime checks reading `capabilities.socialSlo` by
    // JSON path (`infra/alerts/social-slo.yml`). Same raw client as
    // `documentStorage` for the dmmf reason; `ContentReport.createdAt` and
    // `status` are not encrypted.
    const socialSlo = await socialSloCapability(getRedis ? getRedis() : null, prisma);

    // #3762 — are deletions reaching the record kept outside the database?
    // WATCHED, not gated: nothing a person does depends on it.
    const deletionLedger = await deletionLedgerCapability(prisma);

    return {
        capabilities: {
            satellite,
            basemap,
            email,
            lookupKey,
            platformConsole,
            featureFlags,
            mailCanary,
            worker,
            documentStorage,
            aiDeploymentBudget,
            embeddings,
            cardHealth,
            marketFeeds,
            socialSlo,
            deletionLedger,
        },
    };
}

export async function GET() {
    const start = Date.now();

    // Run all three checks in parallel for minimum probe latency.
    // Each has its own timeout so a single hung dependency can't
    // delay the others.
    const [database, redis, storage] = await Promise.all([
        checkDatabase(),
        checkRedis(),
        checkStorage(),
    ]);

    // Stable response shape — checks.redis and checks.storage are
    // always present so probe consumers don't need to check for key
    // existence. Under dev/test without REDIS_URL the redis entry
    // reports `status: 'skipped'` (counts as ready). Under prod a
    // missing REDIS_URL still surfaces as `status: 'error'` per
    // GAP-13 (defense-in-depth past SKIP_ENV_VALIDATION).
    const checks: Record<string, CheckResult> = { database, redis, storage };

    // 'skipped' counts as ready — those services aren't configured
    // for this deployment (local dev). Only 'error' fails the probe.
    const failed = Object.entries(checks)
        .filter(([, c]) => c.status === 'error')
        .map(([name]) => name);

    const allOk = failed.length === 0;

    const { capabilities } = await capabilitiesMemoised();

    if (!allOk) {
        // Log the failure for observability — operators want to see
        // readyz failures in the logs even though the probe response
        // is the canonical signal. Don't log full error messages —
        // they may carry creds; the structured response body has the
        // bounded error codes for operators.
        logger.warn('readyz: dependency check failed', {
            component: 'readyz',
            failed,
        });
    }

    return jsonResponse(
        {
            // WHOSE readiness this is. A probe that only asks "is something
            // here ready?" passes when another app is misrouted to this
            // hostname — which happened for ~6h on 2026-09-27 (#1117/#1143).
            service: SERVICE_ID,
            status: allOk ? 'ready' : 'not_ready',
            timestamp: new Date().toISOString(),
            uptime: process.uptime(),
            version: process.env.BUILD_SHA || process.env.VERCEL_GIT_COMMIT_SHA || 'dev',
            checks,
            failed,
            capabilities,
            latencyMs: Date.now() - start,
        },
        { status: allOk ? 200 : 503 },
    );
}
