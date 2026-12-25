import fs from 'fs';
import path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';

function walkDir(dir: string, fileList: string[] = []) {
    // A named throw rather than an ENOENT, and a throw rather than a silent
    // return: this guard asserts an ABSENCE, so an unresolvable root would
    // make it pass having read nothing (#875, #2377).
    if (!fs.existsSync(dir)) {
        throw new Error(`no-fallbacks: scan root does not exist: ${dir}`);
    }
    // `withFileTypes` rather than a `statSync` per entry — the kind is already
    // known from the directory read, and the extra round trip is the
    // check-then-use race CodeQL flags (see #2384's walk, fixed the same way).
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const filePath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== 'node_modules' && entry.name !== '.next') {
                walkDir(filePath, fileList);
            }
        } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
            fileList.push(filePath);
        }
    }

    return fileList;
}

describe('Static Analysis: No process.env fallbacks', () => {
    it('should not contain forbidden process.env or secret fallback patterns in src', () => {
        const srcDir = path.resolve(__dirname, '../../src');
        const files = walkDir(srcDir);

        // The denominator. This test asserts that NO file contains a
        // forbidden pattern, which an empty `files` satisfies perfectly — so
        // the population has to be shown real before anything is concluded
        // from its emptiness (#2377).
        expect(files.length).toBeGreaterThan(200);

        let foundErrors = false;

        for (const file of files) {
            // Ignore the env definition itself since it maps process.env
            if (file.endsWith('env.ts')) continue;
            // Infrastructure routes intentionally use process.env for env gating / build info
            if (file.includes('health') && file.includes('route.ts')) continue;
            if (file.includes('readyz') && file.includes('route.ts')) continue;
            if (file.includes('livez') && file.includes('route.ts')) continue;
            if (file.includes('staging') && file.includes('route.ts')) continue;
            // Stripe SDK wrapper intentionally uses process.env for lazy key loading
            if (file.endsWith('stripe.ts')) continue;
            // Observability modules bootstrap before env validation (OTel/Sentry/diagnostics)
            if (file.includes('observability')) continue;
            if (file.endsWith('instrumentation.ts')) continue;
            // Diagnostics endpoint reads runtime-only observability config (OTEL_*, SENTRY_*, LOG_LEVEL)
            if (file.includes('diagnostics') && file.includes('route.ts')) continue;
            // AV webhook uses process.env for webhook auth that must run before env validation
            if (file.includes('av-webhook') && file.includes('route.ts')) continue;
            // Encryption module reads DATA_ENCRYPTION_KEY directly (must work before env validation)
            if (file.endsWith('encryption.ts') && file.includes('security')) continue;
            // Redis connection helper reads REDIS_URL directly (graceful null when unconfigured, pre-env-validation)
            if (file.endsWith('redis.ts') && file.includes('lib')) continue;
            // Edge middleware reads CSP_REPORT_ONLY before env validation (optional runtime toggle)
            if (file.endsWith('middleware.ts') && !file.includes('pii-middleware')) continue;
            // Dub-ported utility files use process.env by upstream design
            if (file.includes('dub-utils')) continue;
            // Feature flags read FEATURE_FLAGS_FORCE_OFF from process.env on
            // every call, for the same reason ui-config does below: it is a
            // RUNTIME switch. Going through `@/env` would capture it once at
            // module load, so a container started before the switch was set
            // would ignore it until restarted — exactly when a kill switch
            // has to work. The one read moved to its own module, so readyz can
            // ask without loading the flag table's client.
            if (file.endsWith('feature-flags-forced-off.ts')) continue;
            // The same runtime switch, now read in one place by ui-config and
            // by the routes that create passwords (OD71).
            if (file.endsWith('auth/password-accounts.ts')) continue;
            // ui-config endpoint is intentionally a runtime process.env
            // reader so operators can toggle AUTH_CREDENTIALS_UI_HIDDEN
            // without a rebuild/rollout (NEXT_PUBLIC_* inlines at build
            // time). See the docblock in the file.
            if (file.endsWith('ui-config/route.ts')) continue;
            // Turnstile (P3.5c) reads TURNSTILE_SECRET_KEY and
            // TURNSTILE_SITEKEY at CALL time, for the same reason
            // feature-flags.ts and ui-config do, and it is the entire design
            // rather than a convenience: the control ships DORMANT and the
            // operator activates it by pasting two values into the env file
            // and recreating the container — no rebuild, no image push, no
            // rollout. Routing it through `@/env` would capture both at module
            // load, so a container started before the keys were set would
            // ignore them until restarted, and `@/env`'s schema would have to
            // make them required (breaking every deployment that has none) or
            // optional (which is what reading them here already expresses).
            // The secret is never logged; see the module docblock.
            if (file.endsWith('security/turnstile.ts')) continue;
            // mail-canary (P3.10) reads MAIL_CANARY_TO at CALL time, and the
            // reason is sharper than for its siblings above: this is a
            // SCHEDULED job in a long-lived worker. Routing it through
            // `@/env` would capture the value at module load, so setting the
            // address would need the worker RESTARTED before monitoring
            // began — and a monitoring control you cannot switch on without a
            // restart is one that will not be switched on during the incident
            // that needs it.
            //
            // The absent case is announced rather than silent: the job
            // returns SKIPPED_NO_RECIPIENT and warns once per process naming
            // the variable, because a quiet skip is indistinguishable from a
            // passing canary.
            //
            // Fourth entry in this file for env-at-call-time (feature-flags,
            // ui-config, turnstile, mail-canary). The shared property is that
            // all four are OPERATOR SWITCHES rather than configuration: the
            // value is expected to change on a running deployment, which is
            // exactly what the env.ts snapshot cannot express.
            if (file.endsWith('jobs/mail-canary.ts')) continue;
            // Rate-limit bypass predicate reads RATE_LIMIT_ENABLED /
            // NODE_ENV at request time so tests can flip the bypass
            // per-test via env mutation (used by the Epic A.2/A.3
            // suites and the Epic B end-to-end). Reading through the
            // cached env.ts snapshot would freeze the value at import
            // time and break those flows.
            if (file.endsWith('rate-limit-middleware.ts')) continue;
            // The same predicate, which now LIVES in `rate-limit-bypass.ts`.
            // It moved out of the middleware because that module imports
            // `next/server`, and a four-line env read was dragging Next into
            // the BullMQ worker's bundle — the worker crash-looped on
            // ERR_MODULE_NOT_FOUND for ~12-17 hours. The body is unchanged and
            // the reason for reading `process.env` directly is unchanged: the
            // env.ts snapshot is captured at first import and cannot express a
            // per-test flip. The entry above is kept because the middleware
            // still re-exports it for its ten-plus route importers.
            if (file.endsWith('rate-limit-bypass.ts')) continue;
            // Outbound-webhook headers read AUDIT_STREAM_LEGACY_HEADERS at
            // call time (same convention as rate-limit-middleware.ts) so an
            // operator can flip the legacy X-Inflect-* dual-emit without a
            // redeploy, and the unit test can toggle it per-case via env
            // mutation. Reading the cached env.ts snapshot would freeze it.
            if (file.endsWith('webhook-headers.ts')) continue;
            // The fail-closed audit tier's kill switch reads
            // AUDIT_FAIL_CLOSED_ENABLED at call time, the same convention as
            // webhook-headers.ts above and for a sharper reason: it exists to
            // be flipped DURING an incident, when the audit writer is failing
            // wholesale and taking every tenant, invite and role change down
            // with it. The env.ts snapshot freezes at import, so routing it
            // there would make the switch need the very restart it exists to
            // avoid. (`audit-stream.ts` reads its sibling flag through env.ts
            // instead, which is fine for its purpose -- changing an env var and
            // restarting the container needs no new image -- but a RESTART is
            // exactly what is unaffordable mid-incident here.) Exact-string
            // `=== '0'` only, so a typo cannot disarm an audit control.
            if (file.endsWith('audit/fail-closed-entities.ts')) continue;
            // #3012 — the raw-position sweep reads MACHINE_POSITION_SWEEP at
            // call time, and the reason is DISARMING rather than arming.
            // Arming is a deliberate one-time act that can wait for a
            // restart; stopping a job that is deleting employee location data
            // cannot. The env.ts snapshot freezes at import, so routing it
            // there would make the stop button need the restart it exists to
            // avoid — the same argument as the audit kill switch above, with
            // the polarity reversed: that one must not be DISARMED by a typo,
            // this one must not be ARMED by one, so it compares against an
            // exact string and anything else is a dry run.
            if (file.endsWith('jobs/machine-position-sweep.ts')) continue;
            // GAP-17 read-tier rate limiter follows the same convention
            // as rate-limit-middleware.ts above — NEXT_TEST_MODE must be
            // read at request time so the Playwright suite can flip the
            // bypass per-test without re-importing the module.
            if (file.endsWith('apiReadRateLimit.ts')) continue;
            // SCIM tier — same convention and the same reason as the read
            // tier directly above: NEXT_TEST_MODE has to be read at request
            // time so a test can flip the bypass without re-importing the
            // module. See src/lib/rate-limit/scimRateLimit.ts.
            if (file.endsWith('scimRateLimit.ts')) continue;
            // Shared Edge-limiter primitives, extracted from scimRateLimit.ts
            // when the API-key tier needed the same buckets. `isRateLimitBypassed`
            // is the bypass predicate the exclusions above describe; it now
            // lives here and is read at request time for exactly their reason.
            if (file.endsWith('edge-bucket.ts')) continue;
            // GAP-10 Swagger-UI route gates prod via process.env.NODE_ENV
            // (HARD 404 in production). Same rationale as health/readyz
            // routes above — env.ts snapshot freezes at import time and
            // the route MUST refuse to render under prod.
            if (file.endsWith('docs/route.ts')) continue;
            // GAP-18 billing entitlements reads STRIPE_SECRET_KEY at
            // module load to decide SaaS vs self-hosted mode. The
            // decision MUST happen before env.ts validation runs
            // because self-hosted deployments deliberately do not
            // configure STRIPE_SECRET_KEY (the variable is treated as
            // optional under that mode). Routing through env.ts
            // would force every self-hosted operator to set the
            // variable to satisfy schema validation, contradicting
            // the operating model documented in docs/billing.md.
            if (file.endsWith('billing/entitlements.ts')) continue;
            // ClientProviders gates the Driver.js onboarding-tour
            // auto-trigger via NEXT_PUBLIC_TEST_MODE. NEXT_PUBLIC_*
            // env vars MUST be read via `process.env.NEXT_PUBLIC_*`
            // for Next.js's build-time inlining to fire — env.ts
            // validates at runtime and would break the inlining.
            // The fallback to `process.env.NODE_ENV` covers test
            // environments that don't set NEXT_PUBLIC_TEST_MODE
            // explicitly (e.g. jsdom + jest).
            if (file.endsWith('layout/ClientProviders.tsx')) continue;
            // The operator-PWA service-worker registrar gates registration
            // on `process.env.NODE_ENV === 'production'` — a SW intercepting
            // fetches in dev fights Next.js HMR. Same rationale as the
            // swr-devtools / docs-route prod gates: env.ts's snapshot
            // freezes at import time, and a client prod-gate must read
            // NODE_ENV directly.
            if (file.endsWith('pwa/ServiceWorkerRegistrar.tsx')) continue;
            // use-calendar-badge gates the sidebar polling fetch via
            // NEXT_PUBLIC_TEST_MODE for the same build-time-inlining
            // reason. Two SidebarContent mounts × N test page loads
            // produced enough in-flight requests to keep
            // `waitForLoadState('networkidle')` from settling on slow
            // CI runners — see the docblock in use-calendar-badge.ts.
            if (file.endsWith('use-calendar-badge.ts')) continue;
            // Epic 69 SWRDevTools is dev-only by design — it gates
            // visibility on `process.env.NODE_ENV === 'development'`
            // AND `process.env.NEXT_PUBLIC_TEST_MODE === '1'` so
            // Next.js can tree-shake the entire panel from the prod
            // bundle. NEXT_PUBLIC_* MUST be read via process.env for
            // the build-time inlining to fire; routing through env.ts
            // would break the inlining (same rationale as
            // ClientProviders + use-calendar-badge above).
            if (file.endsWith('dev/swr-devtools.tsx')) continue;
            // PushOptIn reads NEXT_PUBLIC_VAPID_PUBLIC_KEY via process.env so
            // Next inlines it at build time (same rationale as ClientProviders
            // / swr-devtools above — env.ts would break the inlining).
            if (file.endsWith('pwa/PushOptIn.tsx')) continue;
            // InstallPrompt suppresses itself under NEXT_PUBLIC_TEST_MODE
            // (promotional chrome, like the onboarding tour) — read via
            // process.env for build-time inlining (same as ClientProviders).
            if (file.endsWith('pwa/InstallPrompt.tsx')) continue;
            // DeferredOnMobile reads process.env.NODE_ENV to render heavy
            // children eagerly under jest (jsdom resolves to "mobile"); a
            // client test-env gate must read NODE_ENV directly, same as the
            // ServiceWorkerRegistrar prod-gate above.
            if (file.endsWith('ui/DeferredOnMobile.tsx')) continue;
            // #2353 — both of these read a NEXT_PUBLIC_* via process.env for
            // the same build-time-inlining reason as the entries above, and
            // for a second one: they are in the CLIENT graph, and importing
            // `@/env` there pulled 944 lines of environment schema plus zod
            // (via its first import, `@/lib/zod-jitless`) into the browser
            // bundle to resolve one optional string.
            //
            // `instrumentation-client.ts` is the worse of the two: Next
            // auto-loads it in the browser on EVERY route, so that cost was
            // paid on every page. The declarations stay in `env.ts`'s
            // `client` block — @t3-oss validates client vars on the server
            // too, so startup validation is unchanged, and
            // `next-public-vars-are-settable` still sees the names it checks
            // for a Dockerfile `ARG`. All three carry one.
            if (file.endsWith('instrumentation-client.ts')) continue;
            if (file.endsWith('offers/AskForOfferModal.tsx')) continue;
            // The stale-chunk recovery hook gates its auto-reload on
            // `process.env.NODE_ENV === 'production'` — a reload in dev fights
            // Next.js HMR, and it shares the same reload window as the
            // ServiceWorkerRegistrar prod-gate above. env.ts's snapshot freezes
            // at import time; a client prod-gate must read NODE_ENV directly.
            if (file.endsWith('pwa/use-chunk-error-recovery.ts')) continue;

            // Comments blanked, STRINGS KEPT (#1774). The distinction is
            // load-bearing here: one assertion below looks for
            // `|| "…secret…"`, so its subject IS a string literal and
            // `{ strings: true }` would erase exactly what it hunts. The other
            // looks for `process.env.`, which is code. Comments are noise to
            // both — a docblock explaining why a fallback is forbidden used to
            // read as a fallback.
            const content = blankNonCode(fs.readFileSync(file, 'utf8'));

            // Look for `process.env.Something`
            if (content.includes('process.env.')) {
                console.error(`Forbidden 'process.env' usage found in ${file}`);
                foundErrors = true;
            }

            // Look for `|| "secret"` or `|| 'secret'` pattern (simplistic regex but effective)
            if (/\|\|\s*["'].*secret.*["']/i.test(content)) {
                console.error(`Forbidden hardcoded secret fallback found in ${file}`);
                foundErrors = true;
            }
        }

        expect(foundErrors).toBe(false);
    });
});
