import { NextResponse, type NextRequest } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { checkAuthRateLimit } from '@/lib/rate-limit/authRateLimit';
import {
    checkApiReadRateLimit,
    extractTenantSlug,
    isApiReadRateLimited,
} from '@/lib/rate-limit/apiReadRateLimit';
import { isScimRateLimited, checkScimRateLimit } from '@/lib/rate-limit/scimRateLimit';
import {
    isPublicReadRateLimited,
    checkPublicReadRateLimit,
} from '@/lib/rate-limit/publicReadRateLimit';
import {
    isPublicMediaRateLimited,
    checkPublicMediaRateLimit,
} from '@/lib/rate-limit/publicMediaRateLimit';
import { isApiKeyRateLimited, checkApiKeyRateLimit } from '@/lib/rate-limit/apiKeyRateLimit';
import { API_KEY_AUTH_ENABLED } from '@/lib/auth/api-key-availability';
import { env } from '@/env';
import {
    CLIENT_VERSION_HEADER,
    checkClientVersion,
    clientTooOldBody,
} from '@/lib/api/contract-version';
import {
    isPublicPath,
    isApiRoute,
    isAdminPath,
    isTenantPath,
    isOrgPath,
    isMfaAllowedPath,
    buildLoginRedirect,
    unauthorizedJson,
    forbiddenJson,
    checkTenantAccess,
    checkOrgAccess,
    isOperatorAllowedPath,
    isOperatorSecondFactorPath,
    isPersonPath,
    isPersonHoldPath,
    isOperatorBlockedPersonPath,
    isTermsAllowedPath,
    isAccessKeyAllowedPath,
    isAgeConfirmationAllowedPath,
    REQUEST_PATHNAME_HEADER,
} from '@/lib/auth/guard';
import { generateNonce, buildCspHeader, CSP_NONCE_HEADER, CSP_REPORT_PATH, CSP_REPORT_GROUP, getCspHeaderName, isCspReportOnly } from '@/lib/security/csp';
import { AUTH_SURFACE_HEADER, isAuthSurface } from '@/lib/i18n/auth-surface';
import { isPublicSurface, PUBLIC_SURFACE_HEADER } from '@/lib/i18n/public-surface';
import { applySecurityHeaders } from '@/lib/security/headers';
import { resolveCorsConfig, isOriginAllowed, applyCorsHeaders, CORS_PREFLIGHT_HEADERS } from '@/lib/security/cors';
import { shouldBlockAdminRequest } from '@/lib/security/admin-session-guard';
import { isForeignCookieWrite } from '@/lib/security/foreign-origin';
import {
    LOCALE_COOKIE,
    LOCALE_COOKIE_MAX_AGE_SECONDS,
    DEFAULT_LOCALE,
    isLocale,
} from '@/lib/i18n/locales';

/** One year, in seconds — the locale-cookie lifetime. */

/**
 * T00 — seed the `NEXT_LOCALE` cookie from the authenticated user's
 * persisted `uiLanguage` claim so a returning user's device renders in
 * their chosen locale on the very first request, with no DB hit.
 *
 * Non-destructive: if the cookie is already present (the user switched
 * languages this session, or a prior request already seeded it) we
 * leave it untouched. Client-readable (httpOnly:false) so the switcher
 * can reason about the active value; `sameSite: lax` matches the auth
 * cookie posture.
 */
function seedLocaleCookie(
    req: NextRequest,
    res: NextResponse,
    uiLanguage: unknown,
): void {
    if (req.cookies.get(LOCALE_COOKIE)) return;
    const pref = isLocale(uiLanguage) ? uiLanguage : DEFAULT_LOCALE;
    res.cookies.set(LOCALE_COOKIE, pref, {
        path: '/',
        maxAge: LOCALE_COOKIE_MAX_AGE_SECONDS,
        sameSite: 'lax',
        httpOnly: false,
    });
}

/**
 * GAP-04 — Edge middleware: centralized auth guard + CSP for ALL routes.
 *
 * v4 migration: switched from the v5 `auth(async (req) => …)` async
 * wrapper (which bundled the full NextAuth config into the Edge
 * runtime) to the v4 `getToken()` direct JWT verification path. This
 * has three benefits:
 *
 *   1. The Edge bundle no longer needs the `auth.config.ts`
 *      edge/node split — middleware just verifies the JWT cookie,
 *      same as in v5 but without the wrapper indirection.
 *   2. Token fields are typed via the `next-auth/jwt` module
 *      augmentation in `src/auth.ts`. The 4 `as any` casts that v5's
 *      loose `req.auth` typing required are now typed accesses.
 *   3. `getToken()` is sync-callable from Edge functions and avoids
 *      v5-beta-specific runtime issues with the `auth()` wrapper.
 *
 * CSP flow:
 *   1. Generate cryptographic nonce per request
 *   2. Pass nonce to server components via x-csp-nonce request header
 *   3. Set Content-Security-Policy response header with nonce
 *
 * Auth behavior:
 *   ┌──────────────────┬───────────────┬──────────────────────────┐
 *   │ Route type       │ Unauthed      │ Authed but wrong role    │
 *   ├──────────────────┼───────────────┼──────────────────────────┤
 *   │ /api/*           │ 401 JSON      │ 403 JSON                 │
 *   │ App pages        │ redirect →    │ 403 redirect to /login   │
 *   │                  │  /login?next= │                          │
 *   │ Public paths     │ allowed       │ allowed                  │
 *   └──────────────────┴───────────────┴──────────────────────────┘
 */

async function authMiddleware(req: NextRequest): Promise<NextResponse> {
    const { pathname } = req.nextUrl;

    // ── 1. Allow public paths (login, auth callbacks, static, etc.) ──
    if (isPublicPath(pathname)) {
        // SCIM and the signed webhooks are public HERE and nowhere else in
        // spirit: their credentials are
        // things `getToken()` cannot verify — an opaque hashed bearer, a
        // Stripe signature, an HMAC over the raw body — and the Edge has no
        // database to check them against, so the handlers authenticate
        // instead. That makes these the API surfaces where an anonymous
        // caller reaches a credential comparison, which is unbounded database
        // and log load unless budgeted. Neither existing tier covers them:
        // the read tier requires an `/api/t/` prefix, and the mutation tier
        // lives in `withApiErrorHandling`, which these handlers do not use.
        if (isScimRateLimited(pathname)) {
            const rl = await checkScimRateLimit(req);
            if (!rl.ok && rl.response) return rl.response;
        }

        // P1.6's public read tier (60/min/IP), here for the same reason and by
        // the same precedent: this branch RETURNS, so a limiter placed after it
        // never sees a public request. It covers the public, unauthenticated,
        // token-parameterised GET reads — the invite lookups — where an
        // anonymous caller can probe tokens and each probe is a database read.
        // Deliberately NOT every public GET; `isPublicReadRateLimited` lists
        // why each other public prefix is excluded, probes and `/api/auth`
        // among them.
        if (isPublicReadRateLimited(req.method, pathname)) {
            const rl = await checkPublicReadRateLimit(req);
            if (!rl.ok && rl.response) return rl.response;
        }
        // Farm-profile IMAGES, on their own budget — P6.3 (#1812). A separate
        // tier rather than another prefix in the one above, because that one
        // is sized for one-request-per-action reads and a profile page is a
        // logo plus a few photos. `publicMediaRateLimit` carries the
        // arithmetic; the short version is that 60/min would start breaking
        // images, silently, around the ninth profile a visitor opened.
        //
        // Checked independently of the tier above rather than as an `else`:
        // the two prefix sets are disjoint today, and an `else` would make
        // that a requirement nothing states.
        if (isPublicMediaRateLimited(req.method, pathname)) {
            const rl = await checkPublicMediaRateLimit(req);
            if (!rl.ok && rl.response) return rl.response;
        }
        return NextResponse.next();
    }

    // ── 1b. Tenant API-key carve-out ──
    //
    // An `iflk_` key is an opaque token compared against a hash in the
    // database. The Edge has no database, so it cannot verify one — and
    // `getToken()` below runs an `Authorization: Bearer` value through
    // NextAuth's JWE decode, which throws on a non-JWE and 401s the request
    // before any handler. That is why a tenant API key had never
    // authenticated a request on any deployment since the feature shipped.
    //
    // So this is the same deliberate hole SCIM and the signed webhooks have,
    // with the same two obligations, both met:
    //
    //   - the handler authenticates instead. Every route under `/api/t/`
    //     reaches `getTenantCtx`, which calls `tryApiKeyAuth` ->
    //     `verifyApiKey`; `tests/guards/tenant-api-routes-self-authenticate.test.ts`
    //     is the fail-closed proof, derived from the filesystem so a route
    //     that does not exist yet is covered the moment it is created.
    //   - an anonymous caller now reaches a key comparison, so it is
    //     budgeted. `isApiKeyRateLimited` is the SAME predicate that admits
    //     the request, deliberately: a limiter narrower than the hole it
    //     defends is worse than none, and one definition cannot drift.
    //
    // Bounded to `/api/t/` and to requests actually presenting an `iflk_`
    // bearer. Everything else — pages, `/api/admin`, a cookie session, a
    // native JWE bearer — falls through to `getToken()` unchanged.
    //
    // Gated on the feature switch so that while API-key auth is OFF this hole
    // does not exist at all, rather than existing and being unreachable.
    if (
        API_KEY_AUTH_ENABLED &&
        isApiKeyRateLimited(pathname, req.headers.get('authorization'))
    ) {
        const rl = await checkApiKeyRateLimit(req);
        if (!rl.ok && rl.response) return rl.response;
        return NextResponse.next();
    }

    // ── 1c. Cookie-authenticated API write from another origin ──
    // After the public paths and the API-key carve-out on purpose: webhooks,
    // anonymous forms, NextAuth and provider callbacks never reach this line.
    if (
        isApiRoute(pathname) &&
        isForeignCookieWrite(req, resolveCorsConfig(env.CORS_ALLOWED_ORIGINS, env.NODE_ENV))
    ) {
        return forbiddenJson('CSRF_BLOCKED', 'Requests from another site are not allowed');
    }

    // ── 2. Verify JWT cookie ──
    // v4 — `getToken()` reads + verifies the JWT cookie set by NextAuth.
    // Returns null if no cookie / bad signature / expired.
    const token = await getToken({
        req,
        secret: env.AUTH_SECRET,
    });

    if (!token) {
        if (isApiRoute(pathname)) {
            return unauthorizedJson();
        }
        const proto = req.headers.get('x-forwarded-proto') || 'http';
        const host = req.headers.get('host') || req.nextUrl.host;
        const origin = `${proto}://${host}`;
        return NextResponse.redirect(
            buildLoginRedirect(origin, pathname),
        );
    }

    // ── 2b. Reject a token whose session is no longer valid ──
    //
    // The `jwt` callback signals its failure modes by setting
    // `token.error`, and until this check existed NOTHING READ ANY OF THEM:
    //
    //   SessionRevoked        admin revoke, expiry, maxConcurrentSessions
    //                         eviction, or a User.sessionVersion bump
    //   MfaDependencyFailure  a FAIL-CLOSED MFA check could not complete
    //                         — so it was failing OPEN
    //
    // There was a FOURTH, `RefreshTokenError`, set when the proactive OAuth
    // refresh failed. #1986 removed that refresh, so the producer is gone and
    // with it a surprising behaviour: a Google grant revoked in Google's own
    // settings used to land here and sign the person out of agrent, over an
    // access token no agrent code read. This gate is unchanged — it denies any
    // non-empty value, whatever sets it.
    //
    // (Line numbers deliberately dropped from the list above: they rotted
    // against every one of these call sites.)
    //
    // The flag was written in five places and read in none, so the
    // /admin/members "revoke session" button, the concurrency cap, session
    // expiry, and the sessionVersion backstop that password change/reset
    // relies on were all inert. `session: { strategy: 'jwt' }` sets no
    // maxAge (30-day default) and NextAuth re-issues on each request, so an
    // actively-used revoked session was effectively unbounded.
    //
    // This is the ONLY enforcement point on purpose. `getToken()` reads the
    // cookie AND an `Authorization: Bearer` header (next-auth/jwt/index.js:83),
    // so a bearer credential is denied by exactly the same code — there is no
    // second, looser path to keep in sync.
    //
    // Placed AFTER `isPublicPath` (which covers `/login` and `/api/auth`), so
    // a denial cannot redirect-loop. Each remaining producer clears or re-sets
    // the flag on the path that sets it, so a value present here is current.
    //
    // NOT changed here: `verifyAndTouchSession` still fails OPEN on a
    // transient DB error. Failing closed there would turn a database blip
    // into a fleet-wide sign-out of every operator mid-field. The bug was
    // never the fail-open on an UNKNOWN answer — it was ignoring a DEFINITE
    // one.
    if (typeof token.error === 'string' && token.error.length > 0) {
        if (isApiRoute(pathname)) {
            return unauthorizedJson();
        }
        const proto = req.headers.get('x-forwarded-proto') || 'http';
        const host = req.headers.get('host') || req.nextUrl.host;
        const origin = `${proto}://${host}`;
        const res = NextResponse.redirect(
            buildLoginRedirect(origin, pathname),
        );
        // Clear the stale session cookie so the browser stops re-presenting a
        // credential we have just refused; otherwise every subsequent
        // protected navigation bounces through this same denial. Both names
        // are cleared because the `__Secure-` prefix is used over HTTPS only.
        for (const name of [
            'next-auth.session-token',
            '__Secure-next-auth.session-token',
        ]) {
            res.cookies.set(name, '', { maxAge: 0, path: '/' });
        }
        return res;
    }

    // ── 2c. Client contract version ──
    //
    // A native binary cannot be rolled back the way an image can — an App Store
    // release is out of our hands once installed — so a server that has moved
    // past what an old app understands must say so in a way the app can ACT on.
    //
    // The refusal is a distinct machine-readable code, never a generic 400:
    // an app receiving `{"error":"Bad Request"}` shows the operator a bug; one
    // receiving `client_version_unsupported` shows "please update".
    //
    // Absent header = compatible, deliberately. The web client ships with the
    // server and cannot be stale, and refusing unversioned requests would break
    // every existing integration on the day this lands. Only a client that
    // DECLARES a version older than the floor is refused.
    if (isApiRoute(pathname)) {
        const verdict = checkClientVersion(req.headers.get(CLIENT_VERSION_HEADER));
        if (!verdict.ok) {
            return NextResponse.json(clientTooOldBody(), { status: 426 });
        }
    }

    // ── 3. Admin-only paths ──
    if (isAdminPath(pathname)) {
        const role = token.role;
        // OWNER is strictly superior to ADMIN (see CLAUDE.md RBAC section).
        const ADMIN_ROLES = new Set(['ADMIN', 'OWNER']);
        if (!role || !ADMIN_ROLES.has(role)) {
            if (isApiRoute(pathname)) {
                return forbiddenJson('ADMIN_REQUIRED', 'Admin access required');
            }

            // Allow the request to proceed to the App Router.
            // The guard in `admin/layout.tsx` will safely capture this and
            // render the `<ForbiddenPage>`. It is a CLIENT component, not a
            // Server Component as this comment claimed until 2026-10-09 —
            // which matters, because a client guard decides what is DISPLAYED
            // and the thing that keeps admin DATA away from a non-admin is the
            // `/api/admin/**` refusal a few lines above.
            // (Avoiding NextResponse.redirect(dashboardUrl) here prevents a known Next.js 14 dev server crash
            // where 307-redirecting an HTML request back to the browser's currently active URL causes an Edge Runtime panic).
            return NextResponse.next();
        }

        // Admin role confirmed — enforce stricter session posture.
        // Block cross-site requests to admin API routes (Sec-Fetch-Site check).
        // This provides equivalent protection to SameSite=strict cookies
        // without breaking OAuth redirect flows that require SameSite=lax.
        if (isApiRoute(pathname)) {
            const secFetchSite = req.headers.get('sec-fetch-site');
            const method = req.method || 'GET';
            if (shouldBlockAdminRequest(secFetchSite, method)) {
                return forbiddenJson('CSRF_BLOCKED', 'Cross-site admin requests are not allowed');
            }
        }
    }

    // ── 4. MFA enforcement ──
    //
    // P1.6: PERSON-scoped paths are gated too. They were not, and the omission
    // was invisible because this block was wrapped in `isTenantPath` alone — so
    // `/account/`, `/onboarding/`, `/api/me/` and `/api/social/` were reachable
    // by a session that had authenticated but not cleared its second factor.
    // That is exactly the session a stolen first factor produces, and a
    // person's own account is what it is most useful against. `getUserCtx`
    // refuses those sessions at the handler (P1.5); this is the Edge half, and
    // the only half that can protect a PAGE.
    if ((isTenantPath(pathname) || isPersonPath(pathname)) && !isMfaAllowedPath(pathname)) {
        // Per FARM, not per session.
        //
        // This read `token.mfaPending`, one boolean the sign-in path computed
        // against the session's PRIMARY tenant — while the policy is per farm.
        // So a member of farm A (MFA off, primary) and farm B (REQUIRED) passed
        // here on `/t/B/…` without B's factor.
        //
        // The REDIRECT below was already per-path; only the decision was not.
        //
        // No database on the Edge, so the slug is mapped through
        // `token.memberships`, which already carries `{ slug, tenantId }` for
        // the tenant picker and the authorisation gate below.
        const pathSlug = (() => {
            const segments = pathname.split('/');
            const i = segments.indexOf('t');
            return i >= 0 ? (segments[i + 1] ?? null) : null;
        })();
        const pathTenantId = pathSlug
            ? ((token.memberships ?? []).find((m) => m.slug === pathSlug)?.tenantId ?? null)
            : null;

        const mfaPending = (() => {
            const perTenant = token.mfaPendingTenantIds;
            // A session minted before this claim existed has no list; it falls
            // back to the session-wide boolean, which holds rather than
            // releases.
            if (!Array.isArray(perTenant)) return token.mfaPending === true;
            // A PERSON path carries no slug, so there is no tenant to test: a
            // factor owed anywhere holds it. That is the session a stolen
            // first factor produces, and someone's own account is what it is
            // most useful against.
            if (!pathSlug) return token.mfaPending === true;
            if (pathTenantId) return perTenant.includes(pathTenantId);
            // `memberships` is capped at MAX_JWT_MEMBERSHIPS, so a farm past
            // the cap has a slug this cookie cannot map. The owed LIST is read
            // from the database for every farm, so it is complete: the one
            // owing farm the cookie can name by slug is `mfaOwingSlug`, and
            // any other farm's page and API check the list by id on the server
            // (`redirectIfSecondFactorOwed`, `assertSecondFactorPresented`).
            // Holding every farm on the session-wide boolean here would hold
            // farms that owe nothing.
            if (token.membershipsTruncated === true) return pathSlug === token.mfaOwingSlug;
            return token.mfaPending === true;
        })();

        if (mfaPending) {
            // Extract tenant slug from path: /t/:slug/... or /api/t/:slug/...
            const segments = pathname.split('/');
            const tIndex = segments.indexOf('t');
            // A person path carries no slug, so send them to a farm that
            // actually OWES the code (#3798): `mfaOwingSlug`, which the jwt
            // callback reads from the database with that list, so it names a
            // farm past the capped `memberships` claim too. The challenge page is
            // tenant-scoped (`/t/:slug/auth/mfa`) and has no person-scoped
            // equivalent.
            //
            // It used to be the PRIMARY farm, always. When the primary owed
            // nothing and another farm did, that page cleared the primary —
            // or offered to enrol a code it never asked for — the re-mint
            // still listed the other farm, and `next` led straight back here:
            // a loop that never offered the farm that owed the code.
            //
            // A cookie written before that claim existed falls back to the
            // first listed membership that owes, then the primary.
            const owingSlug = (() => {
                if (typeof token.mfaOwingSlug === 'string' && token.mfaOwingSlug) return token.mfaOwingSlug;
                if (token.membershipsTruncated === true) return null;
                const owed = token.mfaPendingTenantIds;
                if (!Array.isArray(owed) || owed.length === 0) return null;
                return (token.memberships ?? []).find((m) => owed.includes(m.tenantId))?.slug ?? null;
            })();
            const tenantSlug = (tIndex >= 0 ? segments[tIndex + 1] : null)
                ?? owingSlug
                ?? (token.tenantSlug as string | undefined)
                ?? null;

            if (isApiRoute(pathname)) {
                // Names the farm owed, so a client on a person route (no slug
                // in the path) knows where to send the code (#3792): the
                // path's farm when it is one of the caller's own (a listed
                // membership, or the owing farm a capped claim names), else the
                // first owing farm. Never a slug the caller merely typed: the
                // spec promises the caller's own farm. Absent when unknown.
                const ownPathSlug = pathSlug && (pathTenantId || pathSlug === token.mfaOwingSlug) ? pathSlug : null;
                const owed = ownPathSlug ?? owingSlug;
                return forbiddenJson(
                    'MFA_REQUIRED',
                    'MFA verification required',
                    owed ? { tenantSlug: owed } : undefined,
                );
            }

            if (tenantSlug) {
                const mfaUrl = new URL(`/t/${tenantSlug}/auth/mfa`, req.nextUrl.origin);
                mfaUrl.searchParams.set('next', pathname);
                return NextResponse.redirect(mfaUrl);
            }

            // No tenant anywhere: there is no MFA page to send them to, so
            // land on `/no-tenant` rather than fall through onto the person
            // page with a second factor still outstanding. Defensive — MFA is
            // enrolled per tenant, so a tenantless session should not be able
            // to be mfaPending — but falling through is the one outcome that
            // would make this whole gate a no-op for the case it cannot
            // classify, and `/no-tenant` is public so there is no redirect
            // loop. Person paths only: a tenant path always yields a slug, and
            // changing its behaviour is not this PR's business.
            if (isPersonPath(pathname)) {
                return NextResponse.redirect(new URL('/no-tenant', req.nextUrl.origin));
            }
        }
    }

    // ── 4b. Access-key gate (#3463) ──
    //
    // A NEW account nobody has let in — no key spent, no invitation accepted —
    // is held at `/access-key` (owner, 2026-12-08: the first users get in with
    // a key). The terms gate's shape exactly: the same path families
    // (`isPersonHoldPath`), an allowlist with the ways out, a JSON 403 for an
    // API route so the phone can show its own screen.
    //
    // BEFORE the terms gate: a person who cannot get in has nothing to agree
    // to yet. AFTER MFA, for the reason terms is: a security control first.
    // An ABSENT claim does not hold — tokens minted before this shipped belong
    // to accounts the migration let in.
    if (isPersonHoldPath(pathname) && !isAccessKeyAllowedPath(pathname)) {
        if (token.accessPending === true) {
            if (isApiRoute(pathname)) {
                return forbiddenJson('ACCESS_KEY_REQUIRED', 'An access key is required');
            }
            const keyUrl = new URL('/access-key', req.nextUrl.origin);
            // Sanitised where it is READ, as the terms page does.
            keyUrl.searchParams.set('next', pathname);
            return NextResponse.redirect(keyUrl);
        }
    }

    // ── 4c. Terms-acceptance gate (P3.1) ──
    //
    // A signed-in session with no recorded acceptance is held at
    // `/accept-terms` before it reaches anything that is not on
    // `isTermsAllowedPath`. This is the Edge half and the only half that can
    // protect a PAGE.
    //
    // AFTER the MFA gate on purpose: MFA is a security control, consent is a
    // compliance record, and a session with an outstanding second factor
    // should clear that before being asked to agree to anything. The
    // allowlist exempts the MFA paths too, so the two cannot deadlock if this
    // order is ever changed.
    //
    // Scoped to `isPersonHoldPath` — farm, person and organization paths —
    // rather than everything. The gate's job is to stop an unconsented
    // session USING the product; it has no business on a public page, and
    // `/` is a public landing page now.
    //
    // Why this exists at all: consent is captured by
    // `POST /api/auth/register/start`, and NOTHING captures it on the Google
    // OAuth path, where `PrismaAdapter` creates the user row inside NextAuth
    // (#1376). Recording an acceptance there would have been worse than this
    // — it files an agreement nobody gave. So the product asks, which is also
    // what the terms themselves promise: "we will ask".
    if (isPersonHoldPath(pathname) && !isTermsAllowedPath(pathname)) {
        if (token.termsPending === true) {
            if (isApiRoute(pathname)) {
                return forbiddenJson('TERMS_ACCEPTANCE_REQUIRED', 'Terms acceptance required');
            }
            const acceptUrl = new URL('/accept-terms', req.nextUrl.origin);
            // `sanitizeRedirectPath` is applied where this is READ, so a
            // crafted `next` cannot become an open redirect.
            acceptUrl.searchParams.set('next', pathname);
            return NextResponse.redirect(acceptUrl);
        }
    }

    // ── 4d. Age-declaration gate (OD33) ──
    //
    // An account that predates the 18+ declaration is held at `/confirm-age`
    // while the `auth.age-confirmation` flag is on for it — the flag is
    // resolved into the `agePending` claim at sign-in, so the Edge reads a
    // boolean and never the flag table. A NEW account never carries the claim
    // undischarged: it declared at `register/start`, or it is held by the
    // terms gate above and declares at `/accept-terms`.
    //
    // AFTER the terms gate: a session owing both is sent to `/accept-terms`,
    // which records both, so it never sees this page. An ABSENT claim does not
    // hold — tokens minted before this shipped are asked at their next
    // sign-in or refresh, which is the "once, at the next session" the ruling
    // asked for.
    if (isPersonHoldPath(pathname) && !isAgeConfirmationAllowedPath(pathname)) {
        if (token.agePending === true) {
            if (isApiRoute(pathname)) {
                return forbiddenJson('AGE_CONFIRMATION_REQUIRED', 'Age confirmation required');
            }
            const ageUrl = new URL('/confirm-age', req.nextUrl.origin);
            // Sanitised where it is READ, as the terms page does.
            ageUrl.searchParams.set('next', pathname);
            return NextResponse.redirect(ageUrl);
        }
    }

    // ── 5. Tenant-access gate ──
    // R-1: check whether the URL slug appears in the user's memberships
    // array. No DB hit — the JWT claim is the early-rejection layer. If
    // the membership list was capped at sign-in (membershipsTruncated),
    // a slug-miss defers to the authoritative server-side gate
    // (TenantLayout / getTenantCtx) instead of a definitive denial.
    if (isTenantPath(pathname)) {
        const memberships = token.memberships;
        const gateResult = checkTenantAccess(
            pathname,
            memberships,
            token.membershipsTruncated === true,
        );

        if (gateResult === 'no_tenant_access') {
            if (isApiRoute(pathname)) {
                return NextResponse.json(
                    { error: 'no_tenant_access' },
                    { status: 403 },
                );
            }
            return NextResponse.redirect(new URL('/no-tenant', req.nextUrl.origin));
        }

        if (gateResult === 'cross_tenant') {
            if (isApiRoute(pathname)) {
                return NextResponse.json(
                    { error: 'cross_tenant_access_denied' },
                    { status: 403 },
                );
            }
            return NextResponse.redirect(new URL('/no-tenant', req.nextUrl.origin));
        }

        // ── MECHANISATOR operator lockdown ──
        // A machine-operator persona is confined to its "My work" screen +
        // the field-operation completion flow. Resolve the membership for
        // THIS URL's slug (token.role is the PRIMARY membership only — it may
        // not match the tenant being visited) and, if it's MECHANISATOR,
        // redirect any other page to /my-work and 403 any non-task API. This
        // is the load-bearing lockdown; the stripped app shell + minimal
        // permissions are defence-in-depth. (If the JWT membership list was
        // truncated the entry may be absent — the operator then has just one
        // tenant in practice, and the authoritative server layout + minimal
        // permissions still confine them.)
        const slugMatch = pathname.match(/^\/(?:api\/)?t\/([^/]+)/);
        const slug = slugMatch?.[1];
        const membership = slug
            ? memberships?.find((m) => m.slug === slug)
            : undefined;
        if (
            membership?.role === 'MECHANISATOR' &&
            slug &&
            !isOperatorAllowedPath(pathname, slug) &&
            // The farm's code steps, so an operator can present one (#3798).
            !isOperatorSecondFactorPath(pathname, slug, req.method)
        ) {
            if (isApiRoute(pathname)) {
                return NextResponse.json({ error: 'operator_scope' }, { status: 403 });
            }
            return NextResponse.redirect(
                new URL(`/t/${slug}/my-work`, req.nextUrl.origin),
            );
        }
    }

    // ── 5b. Org-access gate (GAP O4-1) ──
    // Mirror of the tenant gate, keyed on `token.orgMemberships`.
    // Same anti-enumeration posture as `getOrgCtx` / `getOrgServerContext`:
    // both `no_org_access` and `cross_org` collapse to a single
    // external response (notFound for pages, 404 JSON for API). The
    // gate-result string distinguishes them for ops via the standard
    // request-id correlation; nothing leaks to the caller.
    //
    // No DB hit — the JWT claim is the authority. The `orgMemberships`
    // array is populated by the JWT callback in `src/auth.ts` at
    // sign-in time. Page-level (`getOrgServerContext`) and API-level
    // (`getOrgCtx`) checks remain in place as defense-in-depth — this
    // is the early-rejection layer, not a replacement.
    if (isOrgPath(pathname)) {
        const gateResult = checkOrgAccess(
            pathname,
            token.orgMemberships,
            token.orgMembershipsTruncated === true,
        );
        if (gateResult !== 'allow') {
            if (isApiRoute(pathname)) {
                return NextResponse.json(
                    { error: 'not_found' },
                    { status: 404 },
                );
            }
            // 404 surface — route to the same landing page non-members
            // see today via the layout's `notFound()` collapse, so a
            // probing user can't tell whether the slug exists.
            return NextResponse.redirect(new URL('/no-tenant', req.nextUrl.origin));
        }
    }

    // ── 5d. Operator lockdown on PERSON-scoped paths (P1.6) ──
    //
    // The tenant lockdown in stage 5 keys on the slug in the URL, and a person
    // path has none — so it could not fire here at all, and the one persona
    // deliberately confined to a single screen would have reached every
    // person-scoped surface in the product.
    //
    // Scope is the SOCIAL half only, per the owner's ruling: `/account/` and
    // `/onboarding/` stay open to an operator because the lockdown exists to
    // keep a shared field device off the FARM's data, not off the person's own
    // identity — and blocking `/account/security` would mean a field operator
    // could never change their own password.
    //
    // It FAILS OPEN on a truncated membership list, deliberately. The Edge has
    // no database, and `memberships` is capped at MAX_JWT_MEMBERSHIPS: "every
    // entry is MECHANISATOR" over a truncated list can be true while the user
    // holds a non-operator membership past the cap, and the cost of being wrong
    // is locking a legitimate user out. `getUserCtx` makes the authoritative
    // call against the database, so this is defence in depth rather than the
    // only gate.
    if (isOperatorBlockedPersonPath(pathname)) {
        const memberships = token.memberships ?? [];
        const operatorOnly =
            token.membershipsTruncated !== true &&
            memberships.length > 0 &&
            memberships.every((m) => m.role === 'MECHANISATOR');

        if (operatorOnly) {
            if (isApiRoute(pathname)) {
                // Same code the tenant lockdown returns, so a client that
                // handles one handles both.
                return NextResponse.json({ error: 'operator_scope' }, { status: 403 });
            }
            return NextResponse.redirect(new URL('/', req.nextUrl.origin));
        }
    }

    // ── 5c. API read rate limit (GAP-17) ──
    // Tenant-scoped GETs go through a dedicated read-tier limiter
    // before reaching the route handler. Sits AFTER the tenant-access
    // gate so unauthorized cross-tenant reads still 403 (cheaper) and
    // BEFORE the route runs (so we don't burn a DB query when the
    // budget is exhausted). Health probes (`/api/health`, `/api/livez`,
    // `/api/readyz`) and `/api/docs` are excluded by
    // `isApiReadRateLimited`. Mutations + non-tenant routes are
    // unaffected — they have their own tiers.
    if (isApiReadRateLimited(req.method, pathname)) {
        const tenantSlug = extractTenantSlug(pathname);
        const userId = (token.sub as string | undefined) ?? null;
        const rl = await checkApiReadRateLimit(req, userId, tenantSlug);
        if (!rl.ok && rl.response) {
            return rl.response;
        }
    }

    // ── 6. Authenticated and authorized → proceed ──
    const res = NextResponse.next();
    seedLocaleCookie(req, res, token.uiLanguage);
    return res;
}

export default async function middleware(
    req: NextRequest,
    // Optional 2nd arg kept for back-compat with the v5 wrapper signature
    // and existing test fixtures that call `middleware(req, {})`. Unused
    // by the v4 implementation — the JWT is read via `getToken({ req })`.
    _ctx?: unknown,
): Promise<NextResponse> {
    void _ctx;
    const { pathname } = req.nextUrl;

    // ── CSP Nonce — generated once per request ──
    const nonce = generateNonce();
    const isDev = env.NODE_ENV === 'development';
    const cspHeader = buildCspHeader(nonce, isDev);
    const cspReportOnly = isCspReportOnly(process.env.CSP_REPORT_ONLY);
    const cspHeaderName = getCspHeaderName(cspReportOnly);

    // ── Request ID (reuse from upstream or generate) ──
    const requestId = req.headers.get('x-request-id') || crypto.randomUUID();

    // ── Pass nonce to server components via request header ──
    const requestHeaders = new Headers(req.headers);
    requestHeaders.set(CSP_NONCE_HEADER, nonce);
    requestHeaders.set('x-request-id', requestId);
    // For `lib/auth/session-holds`: a page has no request to read its path
    // from. SET unconditionally, so a client-sent value never survives.
    requestHeaders.set(REQUEST_PATHNAME_HEADER, pathname);
    // ── P6.4 (#1813): tell the root layout this render is for a stranger ──
    //
    // A layout cannot see the pathname — it receives only `children` — so the
    // middleware, which already knows, says so on the request. Exactly the
    // bridge the CSP nonce above uses, and the layout already awaits
    // `headers()`, so reading one more costs nothing.
    //
    // What it buys: the layout serialises `getMessages()` into the RSC
    // payload, and measured 2026-10-14 that is 404,981 bytes of Bulgarian for
    // a page that needs 475. On P6.5's LCP <= 2.5s over rural mobile data,
    // that payload is the difference between the target being reachable and
    // not.
    //
    // Set only when PRESENT, and an absent header means the operator app —
    // the safe default. A missing header ships the full catalogue, which costs
    // bytes; a wrongly-set one would strip copy from a real screen.
    if (isPublicSurface(pathname)) {
        requestHeaders.set(PUBLIC_SURFACE_HEADER, '1');
    }
    // The same contract for the pre-session surface (#2011): set only when
    // PRESENT, absent means the operator app. `/login` took the whole
    // catalogue until now — all 5787 keys serialised into the HTML a stranger
    // downloads before authenticating.
    //
    // The two are mutually exclusive by construction (`/f` and `/login` share
    // no prefix), and `bundlesFor` refuses to merge one surface's bundle into
    // the other regardless, so a future overlap costs bytes rather than
    // showing farm copy on the sign-in page.
    if (isAuthSurface(pathname)) {
        requestHeaders.set(AUTH_SURFACE_HEADER, '1');
    }
    // 2026-05-14 — Next.js 15 reads the FULL CSP policy from the
    // request headers (NOT just our `x-csp-nonce` request header)
    // to drive its internal auto-nonce-application. Specifically,
    // Next's chunk-preload `<link>` tags and the webpack runtime's
    // chunk-loader `<script>` tags get stamped with the nonce only
    // when the framework can extract it from a `Content-Security-
    // Policy` request header at SSR time.
    //
    // Without this, `strict-dynamic` blocks every chunk that
    // wasn't statically server-rendered with the matching nonce
    // — the failure mode that R16's visx + motion dynamic imports
    // surfaced.
    //
    // The canonical Next.js CSP-middleware pattern in the official
    // docs sets the policy as a request header for exactly this
    // reason; our middleware was setting it only on the response.
    // Add both — response for browser enforcement, request for
    // Next's auto-nonce machinery.
    requestHeaders.set(cspHeaderName, cspHeader);

    const origin = req.headers.get('origin') ?? '';

    // ── CORS Policy — environment-aware, fail-closed in production ──
    const corsConfig = resolveCorsConfig(env.CORS_ALLOWED_ORIGINS, env.NODE_ENV);
    const isAllowedOrigin = isOriginAllowed(origin, corsConfig);
    const isProduction = env.NODE_ENV === 'production';

    // ── CORS Preflight for APIs ──
    if (pathname.startsWith('/api/') && req.method === 'OPTIONS') {
        const preflightHeaders = new Headers();
        if (isAllowedOrigin && origin) {
            applyCorsHeaders(preflightHeaders, origin);
        }
        for (const [key, value] of Object.entries(CORS_PREFLIGHT_HEADERS)) {
            preflightHeaders.set(key, value);
        }
        preflightHeaders.set('x-request-id', requestId);
        preflightHeaders.set(cspHeaderName, cspHeader);
        applySecurityHeaders(preflightHeaders, isProduction);
        return new NextResponse(null, { status: 204, headers: preflightHeaders });
    }

    // ── Rate Limit Auth Endpoints ──
    if (pathname.startsWith('/api/auth/')) {
        const rlResult = await checkAuthRateLimit(req);
        if (!rlResult.ok && rlResult.response) {
            return rlResult.response;
        }
    }

    // ── Auth API routes bypass ──
    // /api/auth/* routes are public and self-authenticating (they manage their
    // own session/CSRF handling). Skip the JWT-checking middleware path
    // entirely so the request body stream isn't disturbed.
    let authRes: NextResponse | undefined;
    if (pathname.startsWith('/api/auth/')) {
        authRes = NextResponse.next();
    } else {
        authRes = await authMiddleware(req);
    }

    // If auth returned a redirect (3xx) or error (4xx/5xx), use it directly.
    // Otherwise create a NextResponse.next() that forwards the modified request
    // headers — critically including x-csp-nonce, which Next.js reads to stamp
    // its <script> tags with the matching nonce.
    //
    // For /api/auth/ routes we must NOT pass { request: { headers } } because
    // Next.js re-creates the Request to apply header overrides, which can
    // interfere with NextAuth's body-parsing path. API routes don't need the
    // x-csp-nonce request header anyway.
    const isAuthApi = pathname.startsWith('/api/auth/');
    const isPassThrough = !authRes
        || (authRes.status === 200 && !authRes.headers.get('location'));

    let res: NextResponse;
    if (!isPassThrough && authRes) {
        res = authRes;
    } else if (isAuthApi) {
        res = NextResponse.next();
    } else {
        res = NextResponse.next({ request: { headers: requestHeaders } });
    }

    // The pass-through branch re-creates `res` from scratch, which would
    // drop any cookies `authMiddleware` set on its own NextResponse
    // (notably the T00 `NEXT_LOCALE` seed). Copy them across so the seed
    // survives. Skipped when `res` IS `authRes` (nothing to copy).
    if (authRes && authRes !== res) {
        for (const cookie of authRes.cookies.getAll()) {
            res.cookies.set(cookie);
        }
    }

    // ── Security Headers — applied to ALL responses ──
    applySecurityHeaders(res.headers, isProduction);

    // ── Inject CSP + Report-To + request ID on every response ──
    res.headers.set(cspHeaderName, cspHeader);
    res.headers.set('x-request-id', requestId);

    // Report-To header for the modern Reporting API (report-to CSP directive)
    res.headers.set('Report-To', JSON.stringify({
        group: CSP_REPORT_GROUP,
        max_age: 86400,
        endpoints: [{ url: CSP_REPORT_PATH }],
    }));

    // Reporting-Endpoints header (newer alternative, Chrome 96+)
    res.headers.set('Reporting-Endpoints', `${CSP_REPORT_GROUP}="${CSP_REPORT_PATH}"`);

    // ── Apply CORS Headers to API responses (environment-locked) ──
    if (pathname.startsWith('/api/') && isAllowedOrigin && origin) {
        applyCorsHeaders(res.headers, origin);
    }

    return res;
}

/**
 * Matcher: run middleware on all routes EXCEPT static assets.
 * The public path check inside the middleware handles /login, /api/auth, etc.
 */
export const config = {
    matcher: [
        '/((?!_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.xml).*)',
    ],
};
