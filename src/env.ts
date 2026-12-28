// Side effect — set Zod's `jitless` flag (browser only) before this
// module's own client env-validation parse, which would otherwise be the
// first thing to trigger Zod's CSP-violating `new Function` probe. See
// src/lib/zod-jitless.ts.
import '@/lib/zod-jitless';
import { createEnv } from '@t3-oss/env-nextjs';
import { z } from 'zod';
import { DEV_FALLBACK_DATA_ENCRYPTION_KEY } from '@/lib/security/encryption-constants';

export const env = createEnv({
    /**
     * Specify your server-side environment variables schema here. This way you can ensure the app
     * isn't built with invalid env vars.
     */
    server: {
        NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
        DATABASE_URL: z.string().url(),
        // Direct connection to Postgres (bypasses PgBouncer).
        // Used by Prisma for migrations, schema push, and introspection.
        // Falls back to DATABASE_URL if not set (non-pooled environments).
        DIRECT_DATABASE_URL: z.string().url().optional(),

        // Redis (rate limits, BullMQ jobs, session/cache coordination)
        //
        // Schema layer carries the optional() shape so dev/test boots
        // without Redis (rate-limit middleware + audit-stream buffer
        // both fall back to in-memory). The production-required
        // contract is enforced by the per-field superRefine() below
        // (mirrors the GAP-03 DATA_ENCRYPTION_KEY pattern).
        //
        // GAP-13 — Redis is REQUIRED in production. Without it three
        // production-load-bearing practices collapse into no-ops:
        //   - login brute-force throttle (Epic A.3)
        //   - invite-redemption rate limit
        //   - email-dispatch rate limit
        // Refuse to boot rather than ship with the limits stripped.
        //
        // Production also requires the Redis URL to be AUTHENTICATED:
        // a bare `redis://host:6379` (no password) is rejected. An
        // unauthenticated Redis that is network-reachable is wide
        // open — anyone who can reach the port can read sessions,
        // dump rate-limit counters, and enqueue jobs. The URL must
        // parse and carry a non-empty password in its userinfo
        // (`redis://:PASSWORD@HOST:6379`, `redis://user:pw@host`, or
        // `rediss://:token@host` for TLS managed Redis). The
        // `rediss://` scheme is NOT required — a same-host compose
        // service on an internal docker network is acceptable with
        // password auth alone.
        REDIS_URL: z
            .string()
            .optional()
            .superRefine((val, ctx) => {
                if (process.env.NODE_ENV !== 'production') return;
                if (!val) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message:
                            'REDIS_URL is REQUIRED in production. ' +
                            'Rate limits, queues, and session coordination depend on it. ' +
                            'Set REDIS_URL to your Redis / ElastiCache connection string ' +
                            '(e.g. redis://:PASSWORD@HOST:6379) before deploying.',
                    });
                    return;
                }
                let url: URL;
                try {
                    url = new URL(val);
                } catch {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message:
                            'REDIS_URL is not a valid URL. ' +
                            'Expected redis://:PASSWORD@HOST:6379 ' +
                            '(or rediss:// for TLS).',
                    });
                    return;
                }
                if (!url.password) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message:
                            'REDIS_URL must be AUTHENTICATED in production. ' +
                            'A bare redis://HOST:6379 leaves Redis open to anyone ' +
                            'who can reach the port — sessions, rate-limit counters, ' +
                            'and the job queue all live there. Set a password: ' +
                            'redis://:PASSWORD@HOST:6379 (or rediss:// for TLS).',
                    });
                }
            }),

        // P11.1 — the CACHE Redis (an evicting, unpersisted second instance).
        // OPTIONAL everywhere: unset, `getCacheRedis()` returns the durable
        // client, which is the pre-P11.1 layout. Set by
        // deploy/docker-compose.vm.yml's `environment:` block, not by .env.
        // When set in production it must carry a password, for REDIS_URL's
        // reason: the cache holds tenant-scoped payloads.
        REDIS_CACHE_URL: z
            .string()
            .optional()
            .superRefine((val, ctx) => {
                if (!val || process.env.NODE_ENV !== 'production') return;
                let url: URL;
                try {
                    url = new URL(val);
                } catch {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: 'REDIS_CACHE_URL is not a valid URL. Expected redis://:PASSWORD@HOST:6379.',
                    });
                    return;
                }
                if (!url.password) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message:
                            'REDIS_CACHE_URL must be AUTHENTICATED in production: it holds ' +
                            'tenant-scoped cached payloads. Use redis://:PASSWORD@HOST:6379.',
                    });
                }
            }),

        // NextAuth
        NEXTAUTH_URL: z.preprocess(
            // This makes Vercel deployments not fail if you don't set NEXTAUTH_URL
            // Since NextAuth automatically uses the VERCEL_URL if present.
            (str) => process.env.VERCEL_URL ? process.env.VERCEL_URL : str,
            process.env.VERCEL ? z.string().optional() : z.string().url()
        ),
        AUTH_URL: z.preprocess(
            (str) => process.env.VERCEL_URL ? process.env.VERCEL_URL : str,
            process.env.VERCEL ? z.string().optional() : z.string().url()
        ),
        AUTH_SECRET: z.string().min(16, "AUTH_SECRET must be at least 16 characters long"),
        JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 characters long"),

        // Providers
        GOOGLE_CLIENT_ID: z.string().min(1, "Google Client ID is required"),
        GOOGLE_CLIENT_SECRET: z.string().min(1, "Google Client Secret is required"),
        MICROSOFT_CLIENT_ID: z.string().min(1, "Microsoft Client ID is required"),
        MICROSOFT_CLIENT_SECRET: z.string().min(1, "Microsoft Client Secret is required"),
        // The Entra authority. `common` (and `organizations` /
        // `consumers`) are MULTI-TENANT authorities: they let a user from
        // ANY Entra directory in the world obtain a token for this app.
        //
        // That matters here because an Entra ID token does not carry an
        // `email_verified` claim, and the `signIn` callback in
        // `src/auth.ts` links an OAuth identity to an existing user
        // whenever the addresses match — guarded only by a check for
        // `email_verified === false`, which an ABSENT claim does not
        // trigger. On a multi-tenant authority those two facts compose:
        // whoever can set a mailbox address in a directory they control
        // can be matched to a user here who merely shares that address.
        // Scoping the authority to one directory is what keeps that
        // composition out of reach, so the value is load-bearing rather
        // than cosmetic.
        //
        // `default("common")` therefore used to mean a deploy that simply
        // forgot the variable silently chose the widest setting. Four of
        // our own example files recommended `common` outright. The default
        // is kept for dev/test/CI ergonomics (a fake tenant is fine there)
        // and refused in production unless an operator opts in LOUDLY,
        // which mirrors the REDIS_URL and DATA_ENCRYPTION_KEY refinements
        // above.
        MICROSOFT_TENANT_ID: z
            .string()
            .default("common")
            .superRefine((val, ctx) => {
                if (process.env.NODE_ENV !== 'production') return;
                const authority = val.trim().toLowerCase();
                const MULTI_TENANT = ['common', 'organizations', 'consumers'];
                if (!MULTI_TENANT.includes(authority)) return;
                if (process.env.ENTRA_ALLOW_MULTITENANT === '1') return;
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message:
                        `MICROSOFT_TENANT_ID is "${authority}", a MULTI-TENANT Entra ` +
                        'authority — any user from any Entra directory can obtain a token ' +
                        'for this app. Because an Entra token carries no email_verified ' +
                        'claim and the signIn callback links an OAuth identity to an ' +
                        'existing user with a matching address, that is an account-takeover ' +
                        'path. Set MICROSOFT_TENANT_ID to your directory (tenant) GUID. ' +
                        'If a multi-tenant app is genuinely intended, set ' +
                        'ENTRA_ALLOW_MULTITENANT=1 to say so deliberately — and harden the ' +
                        'linking in src/auth.ts first.',
                });
            }),

        // Opt-in escape hatch for the refinement above. Declared so it is
        // discoverable rather than a magic string read from the ambient
        // environment, and so a future reader can find every use.
        ENTRA_ALLOW_MULTITENANT: z.enum(["0", "1"]).optional(),

        // Rate Limiting
        RATE_LIMIT_ENABLED: z.enum(["0", "1"]).optional(),
        // P1.8 — "redis" is the VM's OWN Redis (ioredis via REDIS_URL), for a
        // self-hosted single-container deployment where Upstash is not used and
        // the in-process Map resets on every deploy. "memory" stays
        // DEFINITIVE: an operator who sets it to debug gets the Map, not a
        // silent upgrade to a shared store.
        RATE_LIMIT_MODE: z.enum(["upstash", "redis", "memory"]).default("upstash"),
        AUTH_TEST_MODE: z.enum(["0", "1"]).optional(),
        // E2E ONLY. "1" makes the per-location basemap tile proxy serve a
        // fixture tile instead of fetching the public demotiles upstream.
        // SEPARATE from NEXT_PUBLIC_MAP_BASEMAP_FIXTURE because this half runs
        // in the NODE process — Playwright route interception cannot see it —
        // so it must be a RUNTIME var, not a build-time inlined one (#764).
        E2E_BASEMAP_FIXTURE_TILES: z.enum(["0", "1"]).optional(),
        // Sibling of the above for the ISRIC soil WMS proxy (#782). Server-only
        // and separate because the soil overlay is a different upstream with a
        // different licence — one flag would make "which third party did this
        // run reach" unanswerable, which is the question #781 was about.
        E2E_SOIL_FIXTURE_TILES: z.enum(["0", "1"]).optional(),
        // LOAD-MEASUREMENT ONLY, and unset everywhere else — #2381. A path; when
        // present the Prisma client is built with query events and
        // `db/acquisition-probe` counts them, to answer how many Postgres
        // ACQUISITIONS one request makes. Under a driver adapter each query is
        // its own acquisition, and the count is not derivable by reading the
        // code: `resolveFlags` holds a `Promise.all` and `readFlagTable` may be
        // cached, so it differs between a cold and a warm process.
        //
        // Declared here rather than read as raw `process.env`, which
        // `no-fallbacks` forbids in src/ — the sibling probe
        // `tests/load/loop-lag.cjs` escapes that rule only by living outside
        // src/. Going through the schema also gives the semantics the probe
        // wants: captured ONCE at module load, so the variable cannot switch
        // the instrument on mid-process.
        ACQUISITION_PROBE_OUT: z.string().optional(),
        // E2E/test ONLY. "1" makes checkPasswordAgainstHIBP answer from a
        // local fixture instead of reaching api.pwnedpasswords.com. Every
        // isolated-tenant test registers a user, so a full E2E run made ~55-65
        // range requests; unreachable, each one burns the 2s abort SILENTLY
        // (the helper fails open and nothing asserts on it) — ~2 minutes a run
        // that looks like general slowness. Substitutes the TRANSPORT only:
        // hashing, prefix/suffix split, parsing and the count comparison all
        // still execute (#779).
        E2E_HIBP_FIXTURE: z.enum(["0", "1"]).optional(),
        // When "1", the Credentials provider rejects sign-ins whose User row
        // has `emailVerified = null`. See src/lib/auth/credentials.ts. Default
        // is OFF so existing deployments behave unchanged until verification
        // flow ships.
        AUTH_REQUIRE_EMAIL_VERIFICATION: z.enum(["0", "1"]).optional(),
        UPSTASH_REDIS_REST_URL: z.string().url().optional(),
        UPSTASH_REDIS_REST_TOKEN: z.string().min(1).optional(),

        // File Storage
        UPLOAD_DIR: z.string().min(1, "UPLOAD_DIR must be specified"),
        FILE_STORAGE_ROOT: z.string().optional(),
        FILE_MAX_SIZE_BYTES: z.coerce.number().optional(),
        /**
         * Per-tenant ceiling on «Документи» bytes (#2495 Decision 3).
         *
         * `.optional()` with the default applied in code, NOT `.default()`.
         * `jest.setup.js` sets `SKIP_ENV_VALIDATION=1` and `@t3-oss/env` then
         * skips zod entirely — it neither validates nor applies defaults — so
         * every `.default()` in this file is INERT under test and the variable
         * reads `undefined` (#2518). A ceiling whose default exists only in
         * production is a ceiling no test can exercise, and the one that
         * matters here is the refusal. The code owns the number instead; this
         * is the same shape `FILE_MAX_SIZE_BYTES` above already uses.
         *
         * It is an env var and not a plan limit because a plan-based cap would
         * have been INERT for a different reason: `STRIPE_SECRET_KEY` is absent
         * on the VM, so every tenant resolves to ENTERPRISE and every
         * ENTERPRISE limit is null. What needs protecting is the disk, not
         * revenue — `STORAGE_PROVIDER` is `local` and the volume sits on the
         * boot disk, shared with two other products.
         */
        DOCUMENT_STORAGE_LIMIT_BYTES: z.coerce.number().int().positive().optional(),
        /**
         * How many farms one person may actively own (`farm-limit.ts`). The
         * default, 10, lives in code for the same reason as the ceiling above.
         * Unset is a bound, never unlimited.
         */
        MAX_FARMS_PER_PERSON: z.coerce.number().int().positive().optional(),
        /**
         * Per-tenant byte ceiling over ALL stored files, documents included.
         * Optional with no default for the reason above; the default (5 GiB)
         * lives in `src/lib/upload/storage-quota.ts`.
         */
        TENANT_STORAGE_LIMIT_BYTES: z.coerce.number().int().positive().optional(),
        FILE_ALLOWED_MIME: z.string().optional(),

        // Cloud Storage (S3/R2/MinIO)
        STORAGE_PROVIDER: z.enum(["local", "s3"]).default("s3"),
        S3_BUCKET: z.string().optional(),
        S3_REGION: z.string().optional(),
        S3_ENDPOINT: z.string().optional(),
        S3_ACCESS_KEY_ID: z.string().optional(),
        S3_SECRET_ACCESS_KEY: z.string().optional(),

        // AV Scanning
        AV_WEBHOOK_SECRET: z.string().optional(),          // HMAC secret for webhook auth
        // Resend delivery events (#1753). Svix-signed; absent means the
        // endpoint refuses rather than trusting an unsigned body.
        RESEND_WEBHOOK_SECRET: z.string().optional(),
        AV_SCAN_MODE: z.enum(["strict", "permissive", "disabled"]).default("strict"),
        CLAMAV_HOST: z.string().optional(),                  // ClamAV daemon host (e.g. clamav:3310)

        // Data Protection (Epic 8) — GAP-03 enforcement.
        //
        // Schema layer: optional() carries the *shape* (string ≥32 chars
        // when present). The production-required + dev-fallback-rejection
        // contract is enforced by the per-field superRefine() below,
        // which reads the same `process.env.NODE_ENV` the schema is
        // about to validate. Two-stage so the field-level error message
        // points at DATA_ENCRYPTION_KEY rather than a top-level object
        // refinement that prints the whole env shape.
        DATA_ENCRYPTION_KEY: z
            .string()
            .min(32, "DATA_ENCRYPTION_KEY must be at least 32 characters")
            .optional()
            .superRefine((val, ctx) => {
                // GAP-03 — production cannot boot without an encryption
                // key. Read NODE_ENV from process.env directly because
                // the parsed `env.NODE_ENV` is not yet available at
                // refine time (zod parses fields independently).
                if (process.env.NODE_ENV !== 'production') return;
                if (!val) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message:
                            'DATA_ENCRYPTION_KEY is REQUIRED in production. ' +
                            'Generate with: openssl rand -base64 48',
                    });
                    return;
                }
                if (val === DEV_FALLBACK_DATA_ENCRYPTION_KEY) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message:
                            'DATA_ENCRYPTION_KEY equals the documented dev ' +
                            'fallback. Refusing to boot — generate a real ' +
                            'key with: openssl rand -base64 48',
                    });
                }
            }),
        // Epic B.3 — master KEK rotation. When set, the old key is used
        // as a decrypt fallback for any ciphertext the new primary KEK
        // can't read. Encryption always uses DATA_ENCRYPTION_KEY
        // (primary). Remove this var ONCE the rotation job reports zero
        // remaining v1 rows under the previous key.
        DATA_ENCRYPTION_KEY_PREVIOUS: z.string().min(32).optional(),

        // P1.1 — the LOOKUP HASH key, independent of the master KEK.
        //
        // EMPTY BY DEFAULT, and empty means the lookup hash BOOTSTRAPS off
        // DATA_ENCRYPTION_KEY's material — which is the pre-P1.1 behaviour and
        // is why shipping this rehashes nothing. What empty DISABLES is master
        // KEK rotation: while bootstrapped, `hashForLookup` still tracks
        // DATA_ENCRYPTION_KEY, so rotating it moves every `User.emailHash` and
        // `UserIdentityLink.emailAtLinkTimeHash` with nothing to rehash them.
        // That failure is silent, not an outage — sign-in reports no such user,
        // reset / verification / invite / SCIM stop matching existing accounts,
        // and registration SUCCEEDS into a duplicate because its uniqueness
        // check is the same hash that now misses.
        //
        // Set it to the material DATA_ENCRYPTION_KEY holds TODAY. Not a new
        // secret — the same bytes, written down, so a later KEK rotation leaves
        // the lookup derivation behind. `isLookupKeyPinned()` reports which
        // state a process is in and `/api/readyz` surfaces it, because "the
        // code shipped" and "the capability is active" are different claims.
        LOOKUP_HMAC_KEY: z.string().default(""),
        // The outgoing lookup material while rotating the LOOKUP key itself (a
        // separate event from a KEK rotation). Reads try both — see
        // `hashForLookupCandidates`; a hash has no auth failure, so "either
        // key" can only be expressed by widening the query. Writes addressed by
        // a unique where use the primary alone, so a row still hashed under the
        // previous key is not addressable by email for those until the P1.3
        // rehash sweep runs. Remove once that sweep reports zero rows.
        LOOKUP_HMAC_KEY_PREVIOUS: z.string().min(32).optional(),

        // Security / CORS
        CORS_ALLOWED_ORIGINS: z.string().default(""),

        // Native OAuth handoff — comma-separated allowlist of redirect
        // prefixes the authorization code may be delivered to (e.g.
        // "bg.agrent.app://,https://app.agrent.bg/native/").
        //
        // EMPTY BY DEFAULT, and empty means REFUSE EVERYTHING. An unset
        // allowlist that allowed everything would make the start endpoint an
        // open redirect that also carries an authorization code — the worst
        // available combination. A deployment that has not configured this
        // simply has no native sign-in, which is the safe failure.
        NATIVE_AUTH_REDIRECT_ALLOWLIST: z.string().default(""),

        // SMTP / Email (all optional — when SMTP_HOST is absent, console sink is used)
        SMTP_HOST: z.string().optional(),
        SMTP_PORT: z.coerce.number().optional(),
        SMTP_USER: z.string().optional(),
        SMTP_PASS: z.string().optional(),
        SMTP_FROM: z.string().default("noreply@agrent.bg"),

        /**
         * Where a farmer's "ask for an insurance offer" is mailed.
         *
         * An ENV VAR and not a constant because this repository is PUBLIC and
         * the value is a real inbox. It is also deliberately OPTIONAL: with it
         * unset the lead is still recorded and the requester still gets their
         * confirmation — only the operator's copy is skipped, and
         * `createInsuranceLead` logs that it was. A missing address must not
         * cost a farmer their quote request.
         */
        INSURANCE_LEAD_NOTIFY_EMAIL: z.string().email().optional(),

        // Resend (https://resend.com) — preferred over SMTP when set. Uses
        // Resend's HTTPS API (no SMTP egress needed). RESEND_FROM must be a
        // Resend-verified sender; it falls back to SMTP_FROM when omitted.
        RESEND_API_KEY: z.string().optional(),
        RESEND_FROM: z.string().optional(),

        // Stripe Billing
        STRIPE_SECRET_KEY: z.string().optional(),
        STRIPE_WEBHOOK_SECRET: z.string().optional(),
        STRIPE_PRICE_ID_PRO: z.string().optional(),
        STRIPE_PRICE_ID_ENTERPRISE: z.string().optional(),
        APP_URL: z.string().url().optional(),

        // AI Risk Assessment

        // ── Soil integration (#37) ──
        // Per-parcel soil comes from ISRIC SoilGrids (open, CC-BY 4.0).
        // SOIL_PROVIDER selects the client ("soilgrids" today). SOIL_BASE_URL
        // overrides the endpoint — point it at a self-hosted SoilGrids/
        // OpenLandMap mirror (same query shape) as the fallback when the beta
        // public REST API is rate-limited or down. Both optional; defaults
        // live in the client so soil "just works" out of the box.
        SOIL_PROVIDER: z.string().default('soilgrids'),
        SOIL_BASE_URL: z.string().url().optional(),

        // ── Market-price trends backbone (feat/trends-data-backbone) ──
        // Optional overrides for the market-price pull job. Both OPTIONAL:
        // EC_AGRIFOOD_BASE_URL overrides the EC AGRI-food API endpoint (point
        // it at a mirror/proxy; defaults live in the client). ALPHA_VANTAGE_API_KEY
        // enables the Alpha Vantage global reference feed — when UNSET the
        // Alpha Vantage source is simply skipped by the pull. Mirrors the
        // SOIL_BASE_URL pattern (feature degrades gracefully when unset).
        EC_AGRIFOOD_BASE_URL: z.string().url().optional(),
        // EC Weekly Oil Bulletin (road diesel). Overrides ONLY — the feed is
        // keyless and CC BY 4.0, so there is nothing to enable and the source
        // is always on. These exist because the document URLs carry no
        // published permanence guarantee: if a node moves, an operator can
        // repoint the job without a deploy. Defaults live in the client.
        EC_OIL_BULLETIN_WITH_TAX_URL: z.string().url().optional(),
        EC_OIL_BULLETIN_WITHOUT_TAX_URL: z.string().url().optional(),
        // World Bank Pink Sheet (urea + DAP). Override ONLY — keyless feed.
        // Exists because the doc-id URL segment rolls over annually AND the
        // previous generation keeps returning HTTP 200 with a frozen file, so
        // an operator needs to repoint it without waiting for a deploy.
        WORLD_BANK_PINK_SHEET_URL: z.string().url().optional(),
        ALPHA_VANTAGE_API_KEY: z.string().optional(),
        // BARCHART_API_KEY enables the Barchart OnDemand delayed-futures feed
        // (Euronext MATIF wheat/corn benchmark). UNSET → the Barchart source is
        // skipped by the pull, exactly like the Alpha Vantage key. Requires a
        // per-exchange redistribution licence before showing to end users.
        BARCHART_API_KEY: z.string().optional(),

        // ── Market-news feeds (feat/trends-news-tab) ──
        // Optional JSON override for the RSS/Atom feeds the market-news-pull job
        // aggregates into the Trends → News tab: a JSON array of
        // `{ slug, url, category }` (category ∈ market|policy|general). SERVER-ONLY
        // + OPTIONAL — when unset the curated defaults in src/lib/news/feeds.ts
        // are used; a malformed value also falls back to the defaults. Lets an
        // operator retune sources (a feed dies / a better one appears) without a
        // redeploy. The pull is fail-soft per feed, so a bad URL just yields no
        // items.
        MARKET_NEWS_FEEDS: z.string().optional(),

        // ── КАИС cadastre OpenData import (feat/cadastre-opendata-import) ──
        // Base URL of the Bulgarian cadastre (АГКК) OpenData portal
        // (https://kais.cadastre.bg). SERVER-ONLY + OPTIONAL: when unset the
        // "import from the cadastre" feature is HIDDEN (the UI tab is gated on a
        // server-computed boolean; the URL is NEVER exposed to the client).
        // Mirrors the SOIL_BASE_URL pattern.
        CADASTRE_OPENDATA_INDEX_URL: z.string().url().optional(),

        // ── Bulgarian cadastre (КККР / АГКК) WMS overlay ──
        // Opt-in, operator-configured seam for the toggleable cadastral-parcel
        // overlay on the location map. ALL optional — the overlay is HIDDEN
        // (the toggle never renders) unless an upstream is configured, which is
        // the correct default: the free INSPIRE view WMS for КККР parcels could
        // not be located by probing, and a hardcoded URL that 404s is worse
        // than nothing. See docs/implementation-notes/2026-07-13-cadastre-wms-
        // overlay.md for the discovery outcome + the paid №8002 commercial
        // terms. The resolved URL is SERVER-ONLY — never NEXT_PUBLIC — because
        // a №8002 licence is IP-bound to the VM, so tiles must be fetched from
        // the server via the same-origin proxy, never the browser. The client
        // only ever sees a `configured` boolean + the same-origin tile URL.
        //   CADASTRE_WMS_URL         — free INSPIRE GetMap base URL.
        //   CADASTRE_WMS_LAYERS      — WMS LAYERS value (INSPIRE default).
        //   CADASTRE_WMS_PREMIUM_URL — paid №8002 GetMap base; wins when set.
        // #2421 — МЗХ orthophoto upstream. OPTIONAL, and unset is the shipped
        // state: until МЗХ answers the owner's licence enquiry in writing the
        // «Ортофотокарта» surface must not serve imagery, and an env var
        // nobody sets is how that position is enforced by the system rather
        // than remembered by people. Note the service is HTTP-only on port
        // 8080 — https does not answer — so this is deliberately not
        // constrained to https.
        ORTHO_WMS_URL: z.string().url().optional(),
        CADASTRE_WMS_URL: z.string().url().optional(),
        CADASTRE_WMS_LAYERS: z.string().default('CP.CadastralParcel'),
        CADASTRE_WMS_PREMIUM_URL: z.string().url().optional(),

        // ── Bulgarian cadastre (КККР / АГКК) VECTOR parcels overlay ──
        // The FREE default that actually renders: an ArcGIS FeatureServer-style
        // layer (spp.api.bg CadBaseMap MapServer/2) whose `/query` returns
        // GeoJSON parcel polygons reprojected server-side to EPSG:4326. When set,
        // the location-map cadastre toggle drives this VECTOR boundary overlay
        // (preferred over the raster WMS path above). SERVER-ONLY + OPTIONAL —
        // the overlay stays hidden unless configured; the resolved URL is fetched
        // server-side via the same-origin `/cadastre/parcels` proxy and NEVER
        // reaches the browser (the client sees only a `configured` boolean + the
        // same-origin endpoint). Mirrors the SOIL_BASE_URL pattern.

        // ── Swappable AI provider (feat/ai-provider) ──
        // ONE OpenAI-compatible provider serves local dev (Ollama) and
        // any hosted backend (OpenRouter / Groq / Together) — they differ
        // only by base URL + key + model. Dev defaults point at a local
        // Ollama server (zero API cost, clean-licensed qwen3:1.7b), so
        // local dev works with NO configuration. Prod swaps the backend
        // purely by setting these env vars.
        //   AI_BACKEND   — explicit backend hint; when unset it is inferred
        //                  from the base-URL host (openrouter.ai → openrouter,
        //                  groq → groq, together → together, else ollama).
        //                  Drives the per-backend capability map.
        //   AI_BASE_URL  — OpenAI-compatible base (…/v1).
        //   AI_API_KEY   — bearer key. Ollama ignores it but the SDK needs a
        //                  non-empty string, hence the 'ollama' default.
        //   AI_MODEL     — model id (qwen3:1.7b locally).
        //   AI_EMBED_MODEL — embedding model for RAG (feat/ai-rag). 768-dim
        //                  nomic-embed-text by default (matches the
        //                  KnowledgeChunk.embedding vector(768) column).
        //   AI_BACKEND='claude' — native Anthropic Messages-API backend
        //                  (ClaudeProvider). When selected, the provider
        //                  uses ANTHROPIC_API_KEY (+ optional
        //                  ANTHROPIC_BASE_URL) and AI_MODEL as the model
        //                  id, rather than AI_BASE_URL / AI_API_KEY.
        AI_BACKEND: z
            .enum(['ollama', 'openrouter', 'groq', 'together', 'openai-compatible', 'claude'])
            .default('ollama'),
        // Kept a LITERAL: env-defaults-reach-the-tests reads it, and
        // tests/unit/ai-provider.test.ts holds it equal to DEFAULT_AI_BASE_URL
        // (src/lib/ai-base-url.ts), which embeddingBackendConfigured() compares to.
        AI_BASE_URL: z.string().url().default('http://localhost:11434/v1'),
        AI_API_KEY: z.string().min(1).default('ollama'),
        AI_MODEL: z.string().min(1).default('qwen3:1.7b'),
        AI_EMBED_MODEL: z.string().min(1).default('nomic-embed-text'),
        // ── Native Claude backend (feat/ai-prod-routing) ──
        // Used only when AI_BACKEND='claude'. ANTHROPIC_API_KEY is the
        // bearer key; ANTHROPIC_BASE_URL optionally points at a proxy /
        // gateway (Anthropic's default host when unset).
        ANTHROPIC_API_KEY: z.string().optional(),

        // The platform's OWN monthly AI token ceiling (#1423). Three global
        // jobs spend without a tenant, so no per-tenant budget can cover them.
        //
        // OPTIONAL, and unset means NO CAP rather than zero. All three callers
        // are fail-safe — they return null or an empty array rather than
        // throwing — so a default-deny would switch off three working features
        // INVISIBLY the moment it shipped. The ledger records unconditionally,
        // which gives an operator the number before they have to pick a limit.
        //
        // A string rather than `z.coerce.number()`: the module treats an
        // unusable value as uncapped and logs what it read, which a coercion
        // failure at boot could not do — it would refuse to start the whole app
        // over a cost-control typo.
        PLATFORM_AI_TOKENS_MONTHLY: z.string().optional(),
        ANTHROPIC_BASE_URL: z.string().url().optional(),
        // ── Embedding provider — resolved INDEPENDENTLY of AI_BACKEND ──
        // (fix/rag-embedding-provider-split). Anthropic exposes no
        // embeddings endpoint, so `getAiProvider().embed()` throws
        // whenever AI_BACKEND='claude' — that used to silently disable
        // RAG ingestion + retrieval. `getEmbeddingProvider()` (see
        // src/app-layer/ai/provider/index.ts) resolves a SEPARATE
        // OpenAiCompatibleProvider from these three vars, all optional:
        // unset, they fall back to AI_EMBED_BACKEND → inferred from
        // AI_EMBED_BASE_URL ?? AI_BASE_URL, and AI_EMBED_API_KEY ??
        // AI_API_KEY — i.e. local dev's Ollama-serves-both default keeps
        // working with zero extra config. In production (Option B —
        // see deploy/env.prod.example), point these at a hosted
        // OpenAI-compatible embedding API (e.g. OpenAI, OpenRouter, or
        // a self-hosted TEI endpoint) so retrieval works independently
        // of whichever backend serves completions. Left unset IN
        // PRODUCTION (and AI_BASE_URL left at its default), no embedding
        // backend is configured: RAG retrieval then runs keyword-only and
        // does not attempt the embedding call at all (owner decision
        // 2026-12-18; `embeddingBackendConfigured()` in
        // src/app-layer/ai/provider/index.ts). A configured backend that
        // fails still degrades to keyword-only rather than 500ing.
        //
        // Two backends are named for the embedding role alone (2026-12-18),
        // never inferred from a host and not accepted by AI_BACKEND:
        //   'openai' — OpenAI's own API. The ONLY backend sent `dimensions`
        //              (768, the column width), which is how
        //              text-embedding-3-small fits vector(768).
        //   'tei'    — HuggingFace Text Embeddings Inference
        //              (OpenAI-compatible /v1/embeddings), e.g. serving
        //              intfloat/multilingual-e5-base. No `dimensions`.
        // Production runs 'tei' (since 2026-12-21, set in
        // deploy/docker-compose.vm.yml); deploy/env.prod.example carries a
        // working example of each.
        AI_EMBED_BACKEND: z
            .enum(['ollama', 'openrouter', 'groq', 'together', 'openai-compatible', 'openai', 'tei'])
            .optional(),
        AI_EMBED_BASE_URL: z.string().url().optional(),
        AI_EMBED_API_KEY: z.string().min(1).optional(),
        // Instruction prefixes some embedding models are trained with
        // (multilingual-e5: `query: ` / `passage: `). OPTIONAL, unset = no
        // prefix, which is every configuration before 2026-12-18. The query
        // prefix goes on the search query in rag/retrieve.ts and nowhere
        // else; the passage prefix on every chunk an ingest path embeds.
        // A prefix not ending in whitespace gets one separating space, so a
        // trailing space trimmed by an env file does not matter
        // (withEmbeddingPrefix, src/app-layer/ai/provider/index.ts).
        AI_EMBED_QUERY_PREFIX: z.string().max(64).optional(),
        AI_EMBED_PASSAGE_PREFIX: z.string().max(64).optional(),
        // The model REVISION the embedder is pinned to, when it is pinned
        // (compose sets it equal to the `tei` service's --revision). Used only
        // in the query-vector cache key: a revision change keeps the model
        // name and changes every vector.
        AI_EMBED_REVISION: z.string().max(64).optional(),


        // ── AI eval harness (feat/ai-evals-safety) ──
        // Opt-in flag for the LLM-judge rubric scorer in the offline eval
        // runner (`scripts/ai/eval/run.ts`). '1' enables the live-model
        // judge + any case that needs a model; the CI default ('0') runs
        // the deterministic exact/contains + safety-behaviour subset with
        // no secrets and never touches a live backend.
        AI_EVAL_LLM_JUDGE: z.enum(['0', '1']).default('0'),

        // ── AI guardrails (feat/ai-guardrails) ──
        //   AI_CACHE_TTL_SECONDS       — Redis TTL for cached deterministic
        //                                completion responses. Default 3600.
        //   AI_EMBED_CACHE_TTL_SECONDS — Redis TTL for cached query
        //                                embeddings. Default 3600.
        //   AI_RATE_LIMIT_PER_MIN      — per-(tenant,user) AI completion rate
        //                                ceiling per minute. Default 30.
        // All optional with sane defaults so AI works with zero config; an
        // operator tunes throughput/abuse posture by setting them.
        AI_CACHE_TTL_SECONDS: z.coerce.number().int().positive().optional(),
        AI_EMBED_CACHE_TTL_SECONDS: z.coerce.number().int().positive().optional(),
        AI_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().optional(),
        //   AI_MONTHLY_TOKEN_CAP      — SELF-HOSTED monthly AI token ceiling
        //                               per tenant (#2666). Unset means the
        //                               default in `entitlements.ts`; it is a
        //                               BOUND either way, never unlimited.
        //                               Ignored in SaaS mode, where the plan
        //                               ladder decides.
        AI_MONTHLY_TOKEN_CAP: z.coerce.number().int().positive().optional(),
        //   AI_UNVERIFIED_MONTHLY_TOKEN_CAP — the monthly allowance of a farm
        //                               that is not verified, where a platform
        //                               farm is configured to verify it (and
        //                               always in SaaS mode). Unset means the
        //                               default in `ai/budget.ts` (1,000,000).
        AI_UNVERIFIED_MONTHLY_TOKEN_CAP: z.coerce.number().int().positive().optional(),
        //   AI_DEPLOYMENT_TOKENS_MONTHLY — ceiling on what ALL farms use
        //                               together in a UTC month. Unset means
        //                               50,000,000. A string, like
        //                               PLATFORM_AI_TOKENS_MONTHLY: a typo
        //                               falls back to the default and is
        //                               logged instead of refusing to boot.
        AI_DEPLOYMENT_TOKENS_MONTHLY: z.string().optional(),
        //   EXCHANGE_MAX_ACTIVE_LISTINGS — SELF-HOSTED ceiling on ACTIVE
        //                               exchange listings per farm. Same rule
        //                               as the cap above: unset means the
        //                               default in `entitlements.ts` (100),
        //                               never unlimited, and it is ignored in
        //                               SaaS mode.
        EXCHANGE_MAX_ACTIVE_LISTINGS: z.coerce.number().int().positive().optional(),
        // ── Dhenu2 A/B eval hook (feat/ai-guardrails, OPTIONAL) ──
        // When set to a base URL + model (`<baseURL>|<model>`), the offline
        // eval harness runs the agronomy suites a SECOND time against this
        // operator-supplied endpoint and reports it side-by-side with the
        // default (general + RAG) backend. Default unset → no A/B run; CI is
        // unaffected. NO model is bundled — see docs/ai-data-flow.md for the
        // Dhenu2 licence note. Read only by scripts/ai/eval/* (eval-only).
        AI_EVAL_AB_BACKEND: z.string().optional(),

        // Agro-intel — sensor/data-stream ingestion endpoint feature flag.
        // '1' enables the token-gated POST ingestion route; anything else
        // (default) returns 503 feature_disabled. Off by default — the
        // stream-definition CRUD is always available; only live ingestion
        // is flagged so an operator opts in before exposing the endpoint.
        AGRO_DATASTREAMS_ENABLED: z.enum(['0', '1']).default('0'),

        // Agro-intel — NDVI raster tile source for the location map's
        // satellite-vegetation overlay. An XYZ `{z}/{x}/{y}` template URL.
        // Google Earth Engine (NDVI overlay). Both OPTIONAL — when either
        // is unset the NDVI service reports "not configured" and the map
        // overlay stays off, so CI + contributor builds need no GEE creds.
        // GEE_PROJECT_ID is the Earth-Engine-registered Cloud project;
        // GEE_SERVICE_ACCOUNT_KEY is the FULL service-account JSON key as a
        // single string (parsed at runtime, server-only — never NEXT_PUBLIC).
        GEE_PROJECT_ID: z.string().optional(),
        GEE_SERVICE_ACCOUNT_KEY: z.string().optional(),

        // Dictation (#3901): the FULL service-account JSON key for Google
        // Speech-to-Text, as a single line. OPTIONAL — unset, dictation answers
        // "not available" and everything else works. The project is read from
        // the key; the EU host is pinned in `lib/speech/google-speech.ts`.
        // Separate from the GEE key so each can be revoked on its own.
        SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY: z.string().optional(),

        // The deletion ledger (#3762): the bucket, and the whole JSON key of an
        // account that can only CREATE objects in it. Both unset = off, and
        // /api/readyz says so. docs/backup-restore.md.
        DELETION_LEDGER_BUCKET: z.string().optional(),
        DELETION_LEDGER_SERVICE_ACCOUNT_KEY: z.string().optional(),

        // Audit stream delivery retry (Epic E.2)
        // '0' disables retry (single POST); anything else (or unset) keeps retry on.
        // Kill-switch for debugging a misbehaving SIEM without redeploy.
        AUDIT_STREAM_RETRY_ENABLED: z.string().optional(),

        // Outbound-webhook legacy header dual-emit (Roadmap-5 PR3 brand migration)
        // '0' emits ONLY the canonical X-Agrent-* headers; unset / '1' (default)
        // ALSO emits the legacy X-Inflect-* headers with identical values, so
        // existing tenant SIEM integrations keep working during the deprecation
        // window. Read via process.env in webhook-headers.ts (operator toggle).
        AUDIT_STREAM_LEGACY_HEADERS: z.enum(["0", "1"]).optional(),

        // Epic 1, PR 2 — Platform-admin API key.
        // Optional platform-scoped secret for the tenant-creation endpoint
        // (POST /api/admin/tenants). Keep out of tenant env — inject via
        // orchestrator or secret-manager only. When unset, the endpoint
        // returns 503 "Platform admin API not configured".
        PLATFORM_ADMIN_API_KEY: z.string().min(32).optional(),

        // R-4: zero-downtime rotation. During key swap, set this to the
        // OUTGOING key alongside the new PLATFORM_ADMIN_API_KEY. The
        // verifier accepts either; once you've confirmed callers use the
        // new key, drop this from env. Same shape as
        // DATA_ENCRYPTION_KEY_PREVIOUS.
        PLATFORM_ADMIN_API_KEY_PREVIOUS: z.string().min(32).optional(),

        // #12 — slug of the tenant whose admins curate the GLOBAL catalogues
        // (companies + promotions) from the support console. Distinct from the
        // API key above: that is a session-less shared secret for machine
        // callers, this designates a tenant whose real, logged-in admins do
        // recurring human curation — so audit rows carry a real userId.
        //
        // UNSET = the console is unreachable for every tenant (fail closed).
        // Never default this: a blank value that matched any slug would hand
        // every farm's owner write access to every other farm's feed.
        PLATFORM_TENANT_SLUG: z.string().min(1).optional(),

        // #2664 — the prescribed safety wording that Reg. (EC) 1107/2009 Art 66
        // requires on advertising for plant protection products, in Bulgarian.
        //
        // UNSET = every ПРЗ promotion is withheld from the assistant (fail
        // closed). Never default this, and in particular never default it to a
        // plausible paraphrase: wording that LOOKS official and is not is worse
        // than none, because it reads as compliance to everyone who sees it.
        // The authoritative text is a БАБХ / legal question, not a thing to
        // write from memory.
        //
        // A deployment that promotes no pesticides never needs to set it.
        PPP_ADVERTISING_SAFETY_BG: z.string().min(1).optional(),

        // Contact address shown on the public /privacy page. The data
        // CONTROLLER is the organisation operating this deployment, not the
        // software, so the address cannot be baked in. UNSET renders no contact
        // block at all rather than a placeholder that reads as a real address.
        PRIVACY_CONTACT_EMAIL: z.string().email().optional(),
        // The named data controller, for Google's OAuth consent-screen review
        // (#3070). OPTIONAL on purpose: a self-hosted deployment is not this
        // company, and an unset value must leave the generic wording rather
        // than name somebody who is not the controller.
        PRIVACY_CONTROLLER_NAME: z.string().min(2).optional(),
        // The registered seat and a phone number. Bulgarian e-commerce law
        // (ЗЕТ чл. 4) expects a service provider to publish both, alongside
        // the name — so these are not decoration, they are the other half of
        // the same legal identification Google's review also wants.
        //
        // Config rather than source, and deliberately: the seat is a
        // residential address and this repository is PUBLIC. Same rule that
        // keeps the operator's personal mailbox out of `deploy/Caddyfile`.
        PRIVACY_CONTROLLER_ADDRESS: z.string().min(5).optional(),
        PRIVACY_CONTROLLER_PHONE: z.string().min(5).optional(),

        // P3.1 — the DSA Article 11/12 single point of contact, shown on
        // /dsa-contact and on the terms page. Configuration for the same
        // reason as PRIVACY_CONTACT_EMAIL above: the counterparty is the
        // organisation operating this deployment, not the software, and this
        // repository is public so an operator's own mailbox is not ours to
        // bake in. UNSET renders a line saying it is unset rather than a
        // placeholder that reads as a real address — an authority writing to
        // an invented address is worse served than one told to ask.
        DSA_CONTACT_EMAIL: z.string().email().optional(),
        /**
         * Where the daily МЗХ discovery job emails newly published documents
         * (agri-saas#3146; owner, 2026-11-17: "email me"). Unset means the job
         * records what it finds and sends nothing — and stamps nothing, so
         * setting it later announces what was found meanwhile.
         */
        MZH_WATCH_NOTIFY_EMAIL: z.string().email().optional(),

        /*
         * ZarnoBorsa's subscriber login (#3081). OPTIONAL, because a
         * self-hosted deployment has no subscription and must still boot —
         * the job treats absence as "not configured" and writes nothing,
         * rather than failing a run for a feature that deployment does not
         * have.
         *
         * The PASSWORD is deliberately not `.min()`-constrained: a length
         * rule here would put a fact about the credential into a file this
         * public repository tracks. Validation that matters is whether the
         * login SUCCEEDS, which only the job can tell.
         */
        ZARNOBORSA_EMAIL: z.string().email().optional(),
        ZARNOBORSA_PASSWORD: z.string().optional(),

        // ── Sign in with Apple (P4.2) ──
        //
        // All four are OPTIONAL and the feature is DORMANT without them, the
        // way P3.5c shipped Turnstile. Apple REQUIRES Sign in with Apple for
        // any app offering Google or Microsoft sign-in, so this is an App
        // Store review gate rather than a preference — but the credentials
        // need a paid Apple Developer account that does not exist yet.
        //
        // Dormancy is checked EXPLICITLY by `appleSignInConfigured()`, never
        // left to the framework: `next-auth` will register a provider with
        // `undefined` credentials and fail at the token exchange with an
        // opaque error, which reads as a broken button rather than an
        // unconfigured feature. The same mistake is why `verifyTurnstile`
        // tests for its secret and says so in the log.
        APPLE_TEAM_ID: z.string().optional(),
        /** The Services ID (web) — this is the OAuth `client_id`, not the App ID. */
        APPLE_SERVICES_ID: z.string().optional(),
        APPLE_KEY_ID: z.string().optional(),
        /**
         * The .p8 signing key, PEM. Newlines may arrive escaped from a .env
         * file, so readers must normalise `\n` before use — a PEM with
         * literal backslash-n is not a PEM, and the failure is a signature
         * error that names nothing.
         */
        APPLE_PRIVATE_KEY: z.string().optional(),
        /**
         * The iOS app's bundle id. The NATIVE audience differs from the web
         * one: an identity token minted for the app carries the bundle id in
         * `aud`, while the web flow carries the Services ID. Accepting either
         * without knowing which flow is asking would let a token minted for
         * one be replayed at the other.
         */
        APPLE_BUNDLE_ID: z.string().optional(),

        // Local zone for task-due deadline notifications — sets BOTH the
        // cron firing time AND the calendar-day classification ("due
        // today / tomorrow / in a week"). Must be one zone so a task
        // due near local midnight is not mis-bucketed. IANA zone name,
        // DST-aware; defaults to Europe/London.
        NOTIFICATIONS_TZ: z
            .string()
            .default('Europe/London')
            .refine(
                (val) => {
                    try {
                        // A bad zone makes the formatter throw RangeError.
                        new Intl.DateTimeFormat('en-US', { timeZone: val });
                        return true;
                    } catch {
                        return false;
                    }
                },
                { message: 'NOTIFICATIONS_TZ must be a valid IANA timezone' },
            ),

        // ── Web Push (VAPID) ──
        // All optional: Web Push is opt-in. When the key pair is unset the
        // push layer is a silent no-op (subscribe endpoint 503s, sends skip),
        // so dev/CI/self-hosted run without push configured. Generate a pair
        // with `npx web-push generate-vapid-keys`.
        VAPID_PUBLIC_KEY: z.string().optional(),
        VAPID_PRIVATE_KEY: z.string().optional(),
        // `mailto:` or https contact URL embedded in the push request (push
        // services use it to reach you about delivery problems).
        VAPID_SUBJECT: z.string().optional(),

        // ── APNs (iOS push) — #1764 step 3 ──
        // All optional, and for the same reason VAPID is: iOS push is opt-in,
        // so with any of them unset `isApnsConfigured()` is false and every
        // send returns without touching the network. A self-hosted deploy that
        // wants no push stays clean, and this module ships BEFORE the key
        // exists — an unconfigured deployment has to be a no-op rather than an
        // error.
        //
        // Four values, not two, because APNs authenticates with a JWT you sign
        // yourself rather than a static secret: the Key ID goes in the token's
        // `kid`, the Team ID in its `iss`, and the `.p8` signs it. The topic is
        // the app's bundle id and travels as a header on every request.
        APNS_KEY_ID: z.string().optional(),
        APNS_TEAM_ID: z.string().optional(),
        // The bundle id, e.g. `bg.agrent.app`. Sent as `apns-topic`; a wrong
        // value is a 400 that names the topic, which is at least legible.
        APNS_TOPIC: z.string().optional(),
        // The `.p8` itself, PKCS#8 PEM. Escaped newlines are accepted, because
        // a PEM is multi-line and `.env` is not.
        APNS_PRIVATE_KEY: z.string().optional(),
    },

    /**
     * Specify your client-side environment variables schema here. This way you can ensure the app
     * isn't built with invalid env vars. To expose them to the client, prefix them with
     * `NEXT_PUBLIC_`.
     */
    client: {
        // PR-C 2026-05-27 — opt-in flag for the SSE notification
        // bell. Off by default (the bell stays on REST polling)
        // until the client integration is verified end-to-end in
        // a real browser. Server-side stream is wired regardless;
        // flipping this to '1' is the only step to engage SSE.

        // NEXT_PUBLIC_VAPID_PUBLIC_KEY was HERE and is deliberately gone
        // (P7.4, #1993). It was a build-time mirror of VAPID_PUBLIC_KEY, and
        // the mirror never worked: a `NEXT_PUBLIC_*` value is inlined by
        // `next build`, this one reached no Dockerfile `ARG`, so every image
        // baked `undefined` and the key-gated opt-in UI rendered as
        // unsupported in production for its whole life. Measured 2026-10-20 —
        // neither VAPID variable set in the container, zero `platform='WEB'`
        // subscription rows ever created.
        //
        // The public key now travels as a PROP from a server component that
        // reads `VAPID_PUBLIC_KEY` at request time, so configuring web push is
        // an env change plus a restart rather than a rebuild. Re-adding a
        // `NEXT_PUBLIC_` mirror would restore the trap, which is why
        // `tests/guards/vapid-key-is-served-at-runtime.test.ts` forbids the
        // identifier outright.

        // MapTiler basemap (parcel map). The key is fetched by MapLibre
        // in the browser, so it is necessarily public — restrict it by
        // HTTP referrer in the MapTiler dashboard rather than treating it
        // as a secret. Absent → MapCanvas falls back to the bare
        // `demotiles.maplibre.org` style (no imagery), so the map keeps
        // working without any signup.
        NEXT_PUBLIC_MAPTILER_KEY: z.string().optional(),

        // Which MapTiler style id to render. Defaults to `hybrid`
        // (satellite imagery + road/place labels) — the best fit for an
        // agriculture product, where operators navigate by what their
        // land looks like. Only consulted when NEXT_PUBLIC_MAPTILER_KEY
        // is set.
        NEXT_PUBLIC_MAP_BASEMAP_STYLE: z
            .enum(['hybrid', 'satellite', 'streets-v2', 'outdoor-v2', 'basic-v2'])
            .default('hybrid'),

        // E2E ONLY. '1' makes MapCanvas render an INLINE, network-free
        // fixture basemap instead of MapTiler/demotiles, so a Playwright run
        // never depends on a third-party CDN being up (#764). Never set in
        // dev/staging/production — the keyless demotiles fallback is a PRODUCT
        // feature (the map renders without a MapTiler signup); this flag does
        // not remove it, it steps in front of it under test.
        // Deliberately NOT `.default('0')`: every E2E build sets
        // SKIP_ENV_VALIDATION=1, and @t3-oss/env-core returns `runtimeEnv`
        // verbatim in that case, so a zod default NEVER fires under E2E. The
        // off-state is `undefined`, handled in code.
        NEXT_PUBLIC_MAP_BASEMAP_FIXTURE: z.enum(['0', '1']).optional(),

        // ── Sentry (browser error reporting) ──
        // The client Sentry SDK is gated on this DSN: absent ⇒ no-op (a
        // self-hosted deploy stays clean), mirroring how VAPID gates web push.
        // `RELEASE` tags field crashes to a specific deploy.
        /**
         * OVERRIDE for the operator's own privacy notice. The app now ships an
         * in-app `/privacy` page, which the consent notice links to by default;
         * set this only when a deployment hosts its own policy elsewhere and
         * wants the link to point there instead.
         */
        NEXT_PUBLIC_PRIVACY_URL: z.string().url().optional(),
        NEXT_PUBLIC_SENTRY_DSN: z.string().optional(),
        NEXT_PUBLIC_SENTRY_RELEASE: z.string().optional(),
    },

    /**
     * You can't destruct `process.env` as a regular object in the Next.js edge runtimes (e.g.
     * middlewares) or client-side so we need to destruct manually.
     */
    runtimeEnv: {
        NODE_ENV: process.env.NODE_ENV,
        DATABASE_URL: process.env.DATABASE_URL,
        DIRECT_DATABASE_URL: process.env.DIRECT_DATABASE_URL,
        REDIS_URL: process.env.REDIS_URL,
        REDIS_CACHE_URL: process.env.REDIS_CACHE_URL,
        NEXTAUTH_URL: process.env.NEXTAUTH_URL,
        AUTH_URL: process.env.AUTH_URL,
        AUTH_SECRET: process.env.AUTH_SECRET,
        JWT_SECRET: process.env.JWT_SECRET,

        GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
        GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
        MICROSOFT_CLIENT_ID: process.env.MICROSOFT_CLIENT_ID,
        MICROSOFT_CLIENT_SECRET: process.env.MICROSOFT_CLIENT_SECRET,
        MICROSOFT_TENANT_ID: process.env.MICROSOFT_TENANT_ID,
        ENTRA_ALLOW_MULTITENANT: process.env.ENTRA_ALLOW_MULTITENANT,

        RATE_LIMIT_ENABLED: process.env.RATE_LIMIT_ENABLED,
        RATE_LIMIT_MODE: process.env.RATE_LIMIT_MODE,
        AUTH_TEST_MODE: process.env.AUTH_TEST_MODE,
        E2E_BASEMAP_FIXTURE_TILES: process.env.E2E_BASEMAP_FIXTURE_TILES,
        E2E_SOIL_FIXTURE_TILES: process.env.E2E_SOIL_FIXTURE_TILES,
        ACQUISITION_PROBE_OUT: process.env.ACQUISITION_PROBE_OUT,
        E2E_HIBP_FIXTURE: process.env.E2E_HIBP_FIXTURE,
        AUTH_REQUIRE_EMAIL_VERIFICATION: process.env.AUTH_REQUIRE_EMAIL_VERIFICATION,
        UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
        UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,

        UPLOAD_DIR: process.env.UPLOAD_DIR,
        FILE_STORAGE_ROOT: process.env.FILE_STORAGE_ROOT,
        FILE_MAX_SIZE_BYTES: process.env.FILE_MAX_SIZE_BYTES,
        DOCUMENT_STORAGE_LIMIT_BYTES: process.env.DOCUMENT_STORAGE_LIMIT_BYTES,
        MAX_FARMS_PER_PERSON: process.env.MAX_FARMS_PER_PERSON,
        TENANT_STORAGE_LIMIT_BYTES: process.env.TENANT_STORAGE_LIMIT_BYTES,
        FILE_ALLOWED_MIME: process.env.FILE_ALLOWED_MIME,

        STORAGE_PROVIDER: process.env.STORAGE_PROVIDER,
        S3_BUCKET: process.env.S3_BUCKET,
        S3_REGION: process.env.S3_REGION,
        S3_ENDPOINT: process.env.S3_ENDPOINT,
        S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
        S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,

        AV_WEBHOOK_SECRET: process.env.AV_WEBHOOK_SECRET,
        RESEND_WEBHOOK_SECRET: process.env.RESEND_WEBHOOK_SECRET,
        AV_SCAN_MODE: process.env.AV_SCAN_MODE,
        CLAMAV_HOST: process.env.CLAMAV_HOST,

        DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
        DATA_ENCRYPTION_KEY_PREVIOUS: process.env.DATA_ENCRYPTION_KEY_PREVIOUS,
        LOOKUP_HMAC_KEY: process.env.LOOKUP_HMAC_KEY,
        LOOKUP_HMAC_KEY_PREVIOUS: process.env.LOOKUP_HMAC_KEY_PREVIOUS,

        CORS_ALLOWED_ORIGINS: process.env.CORS_ALLOWED_ORIGINS,
        NATIVE_AUTH_REDIRECT_ALLOWLIST: process.env.NATIVE_AUTH_REDIRECT_ALLOWLIST,
        SMTP_HOST: process.env.SMTP_HOST,
        SMTP_PORT: process.env.SMTP_PORT,
        SMTP_USER: process.env.SMTP_USER,
        SMTP_PASS: process.env.SMTP_PASS,
        SMTP_FROM: process.env.SMTP_FROM,
        INSURANCE_LEAD_NOTIFY_EMAIL: process.env.INSURANCE_LEAD_NOTIFY_EMAIL,
        RESEND_API_KEY: process.env.RESEND_API_KEY,
        RESEND_FROM: process.env.RESEND_FROM,

        STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
        STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
        STRIPE_PRICE_ID_PRO: process.env.STRIPE_PRICE_ID_PRO,
        STRIPE_PRICE_ID_ENTERPRISE: process.env.STRIPE_PRICE_ID_ENTERPRISE,
        APP_URL: process.env.APP_URL,

        SOIL_PROVIDER: process.env.SOIL_PROVIDER,
        SOIL_BASE_URL: process.env.SOIL_BASE_URL,
        EC_AGRIFOOD_BASE_URL: process.env.EC_AGRIFOOD_BASE_URL,
        EC_OIL_BULLETIN_WITH_TAX_URL: process.env.EC_OIL_BULLETIN_WITH_TAX_URL,
        EC_OIL_BULLETIN_WITHOUT_TAX_URL: process.env.EC_OIL_BULLETIN_WITHOUT_TAX_URL,
        WORLD_BANK_PINK_SHEET_URL: process.env.WORLD_BANK_PINK_SHEET_URL,
        ALPHA_VANTAGE_API_KEY: process.env.ALPHA_VANTAGE_API_KEY,
        BARCHART_API_KEY: process.env.BARCHART_API_KEY,
        MARKET_NEWS_FEEDS: process.env.MARKET_NEWS_FEEDS,
        CADASTRE_OPENDATA_INDEX_URL: process.env.CADASTRE_OPENDATA_INDEX_URL,
        ORTHO_WMS_URL: process.env.ORTHO_WMS_URL,
        CADASTRE_WMS_URL: process.env.CADASTRE_WMS_URL,
        CADASTRE_WMS_LAYERS: process.env.CADASTRE_WMS_LAYERS,
        CADASTRE_WMS_PREMIUM_URL: process.env.CADASTRE_WMS_PREMIUM_URL,
        AI_BACKEND: process.env.AI_BACKEND,
        AI_BASE_URL: process.env.AI_BASE_URL,
        AI_API_KEY: process.env.AI_API_KEY,
        AI_MODEL: process.env.AI_MODEL,
        AI_EMBED_MODEL: process.env.AI_EMBED_MODEL,
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
        PLATFORM_AI_TOKENS_MONTHLY: process.env.PLATFORM_AI_TOKENS_MONTHLY,
        ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
        AI_EMBED_BACKEND: process.env.AI_EMBED_BACKEND,
        AI_EMBED_BASE_URL: process.env.AI_EMBED_BASE_URL,
        AI_EMBED_API_KEY: process.env.AI_EMBED_API_KEY,
        AI_EMBED_QUERY_PREFIX: process.env.AI_EMBED_QUERY_PREFIX,
        AI_EMBED_PASSAGE_PREFIX: process.env.AI_EMBED_PASSAGE_PREFIX,
        AI_EMBED_REVISION: process.env.AI_EMBED_REVISION,
        AI_EVAL_LLM_JUDGE: process.env.AI_EVAL_LLM_JUDGE,
        AI_CACHE_TTL_SECONDS: process.env.AI_CACHE_TTL_SECONDS,
        AI_EMBED_CACHE_TTL_SECONDS: process.env.AI_EMBED_CACHE_TTL_SECONDS,
        AI_RATE_LIMIT_PER_MIN: process.env.AI_RATE_LIMIT_PER_MIN,
        AI_MONTHLY_TOKEN_CAP: process.env.AI_MONTHLY_TOKEN_CAP,
        AI_UNVERIFIED_MONTHLY_TOKEN_CAP: process.env.AI_UNVERIFIED_MONTHLY_TOKEN_CAP,
        AI_DEPLOYMENT_TOKENS_MONTHLY: process.env.AI_DEPLOYMENT_TOKENS_MONTHLY,
        EXCHANGE_MAX_ACTIVE_LISTINGS: process.env.EXCHANGE_MAX_ACTIVE_LISTINGS,
        AI_EVAL_AB_BACKEND: process.env.AI_EVAL_AB_BACKEND,
        AGRO_DATASTREAMS_ENABLED: process.env.AGRO_DATASTREAMS_ENABLED,
        GEE_PROJECT_ID: process.env.GEE_PROJECT_ID,
        GEE_SERVICE_ACCOUNT_KEY: process.env.GEE_SERVICE_ACCOUNT_KEY,
        SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY: process.env.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY,
        DELETION_LEDGER_BUCKET: process.env.DELETION_LEDGER_BUCKET,
        DELETION_LEDGER_SERVICE_ACCOUNT_KEY: process.env.DELETION_LEDGER_SERVICE_ACCOUNT_KEY,

        AUDIT_STREAM_RETRY_ENABLED: process.env.AUDIT_STREAM_RETRY_ENABLED,
        AUDIT_STREAM_LEGACY_HEADERS: process.env.AUDIT_STREAM_LEGACY_HEADERS,
        PLATFORM_ADMIN_API_KEY: process.env.PLATFORM_ADMIN_API_KEY,
        PLATFORM_ADMIN_API_KEY_PREVIOUS: process.env.PLATFORM_ADMIN_API_KEY_PREVIOUS,
        PLATFORM_TENANT_SLUG: process.env.PLATFORM_TENANT_SLUG,
        PPP_ADVERTISING_SAFETY_BG: process.env.PPP_ADVERTISING_SAFETY_BG,
        PRIVACY_CONTACT_EMAIL: process.env.PRIVACY_CONTACT_EMAIL,
        PRIVACY_CONTROLLER_NAME: process.env.PRIVACY_CONTROLLER_NAME,
        PRIVACY_CONTROLLER_ADDRESS: process.env.PRIVACY_CONTROLLER_ADDRESS,
        PRIVACY_CONTROLLER_PHONE: process.env.PRIVACY_CONTROLLER_PHONE,
        DSA_CONTACT_EMAIL: process.env.DSA_CONTACT_EMAIL,
        MZH_WATCH_NOTIFY_EMAIL: process.env.MZH_WATCH_NOTIFY_EMAIL,
        ZARNOBORSA_EMAIL: process.env.ZARNOBORSA_EMAIL,
        ZARNOBORSA_PASSWORD: process.env.ZARNOBORSA_PASSWORD,
        APPLE_TEAM_ID: process.env.APPLE_TEAM_ID,
        APPLE_SERVICES_ID: process.env.APPLE_SERVICES_ID,
        APPLE_KEY_ID: process.env.APPLE_KEY_ID,
        APPLE_PRIVATE_KEY: process.env.APPLE_PRIVATE_KEY,
        APPLE_BUNDLE_ID: process.env.APPLE_BUNDLE_ID,
        NOTIFICATIONS_TZ: process.env.NOTIFICATIONS_TZ,
        VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
        VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
        VAPID_SUBJECT: process.env.VAPID_SUBJECT,
        APNS_KEY_ID: process.env.APNS_KEY_ID,
        APNS_TEAM_ID: process.env.APNS_TEAM_ID,
        APNS_TOPIC: process.env.APNS_TOPIC,
        APNS_PRIVATE_KEY: process.env.APNS_PRIVATE_KEY,

        NEXT_PUBLIC_MAPTILER_KEY: process.env.NEXT_PUBLIC_MAPTILER_KEY,
        NEXT_PUBLIC_MAP_BASEMAP_STYLE: process.env.NEXT_PUBLIC_MAP_BASEMAP_STYLE,
        NEXT_PUBLIC_MAP_BASEMAP_FIXTURE: process.env.NEXT_PUBLIC_MAP_BASEMAP_FIXTURE,
        NEXT_PUBLIC_PRIVACY_URL: process.env.NEXT_PUBLIC_PRIVACY_URL,
        NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN,
        NEXT_PUBLIC_SENTRY_RELEASE: process.env.NEXT_PUBLIC_SENTRY_RELEASE,
    },
    /**
     * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation.
     * This is especially useful for Docker builds.
     */
    skipValidation: !!process.env.SKIP_ENV_VALIDATION,
    /**
     * Makes it so that empty strings are treated as undefined.
     * `SOME_VAR: z.string()` and `SOME_VAR=''` will throw an error.
     */
    emptyStringAsUndefined: true,
});
