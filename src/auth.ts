/**
 * Auth.js (NextAuth v4) configuration — single consolidated module.
 *
 * GAP-04 — migrated from `next-auth@5.0.0-beta.30` (where the auth
 * config was split into edge-safe `auth.config.ts` + node-only
 * `auth.ts`) to `next-auth@4.24.14` (stable). v4 doesn't need the
 * edge/node split because the middleware uses `getToken()` directly
 * rather than the v5 `auth()` async wrapper.
 *
 * Exports:
 *   - `authOptions` — the canonical config consumed by every server-
 *     side helper that needs the session (`getServerSession(authOptions)`)
 *     and by the catch-all route handler.
 *   - `auth` — back-compat alias for `() => getServerSession(authOptions)`
 *     so the migration doesn't churn the 15 server-component import
 *     sites in a single PR. The alias has the same return shape as
 *     v5's `auth()` (Session | null) but is sync-callable from server
 *     contexts. New code should call `getServerSession(authOptions)`
 *     directly.
 *
 * Architecture preserved from the v5-beta era:
 *   - JWT session strategy (no Session table writes).
 *   - PrismaAdapter for the Account-linking + User row lifecycle.
 *   - Three callbacks: signIn (account linking + invite redemption),
 *     jwt (MFA + session-tracking + token refresh + sessionVersion),
 *     session (selective field exposure to client).
 *   - Module augmentation in `next-auth` (Session.user) and
 *     `next-auth/jwt` (custom token fields) — eliminates the 8
 *     `as any` casts the v5-beta type drift required.
 */

import type { NextAuthOptions, Session } from 'next-auth';
import type { JWT } from 'next-auth/jwt';
import { getServerSession } from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import Google from 'next-auth/providers/google';
// GAP-04 — v5 renamed `azure-ad` → `microsoft-entra-id` to track
// Microsoft's product rename. v4 still ships under the original name.
// Same provider, same OAuth endpoints, same scopes.
import AzureAD from 'next-auth/providers/azure-ad';
import Apple, { type AppleProfile } from 'next-auth/providers/apple';
import { PrismaAdapter } from '@next-auth/prisma-adapter';
import type { Adapter } from 'next-auth/adapters';
import { refuseImplicitAccountLinks } from '@/lib/auth/refuse-implicit-links';
import prisma from '@/lib/prisma';
import { env } from '@/env';
import {
    SESSION_MAX_AGE_MS,
    SESSION_MAX_AGE_SECONDS,
} from '@/lib/auth/session-lifetime';
import { authenticateWithPassword } from '@/lib/auth/credentials';
import { DEFAULT_LOCALE } from '@/lib/i18n/locales';
import type { Role } from '@prisma/client';
import { edgeLogger } from '@/lib/observability/edge-logger';
import { hashForLookup, hashForLookupCandidates } from '@/lib/security/encryption';
import { mintAppleClientSecret } from '@/lib/auth/apple-client-secret';
import { secureCookiesEnabled } from '@/lib/auth/secure-cookies';
import { redeemPendingInvites } from '@/lib/auth/invite-redemption';
import { markEmailVerifiedByIdp } from '@/lib/auth/email-verified-by-idp';
import { farmsHeldByEntraGate } from '@/lib/auth/entra-gate';
import { NO_FACTORS } from '@/lib/auth/mfa-requirement';
import { isAccessPending } from '@/lib/auth/access-pending';
import { isAgeConfirmationPending } from '@/lib/legal/age';
import { isTermsPending } from '@/lib/legal/terms';
import { verifyPasskeySignIn } from '@/app-layer/usecases/passkeys';

/**
 * The two providers that are OURS rather than an identity provider's:
 * a password and a passkey (#3478). Everywhere this file asks "did an IdP
 * vouch for this sign-in" — account linking by email, `emailVerifiedByIdp`,
 * marking the email verified — a passkey is the same answer as a password:
 * no. Spelled as a set so a third first-party method cannot be forgotten at
 * one of the five sites and treated as an OAuth provider at it.
 */
const FIRST_PARTY_PROVIDERS = new Set(['credentials', 'passkey']);
const isIdpProvider = (provider: string) => !FIRST_PARTY_PROVIDERS.has(provider);

// ─── Type augmentation ──────────────────────────────────────────────
//
// GAP-04 — the v5-beta type instability that drove 8 `as any` casts
// across auth.ts/auth.config.ts/middleware.ts is resolved here by
// declaring both Session.user AND the JWT shape so middleware +
// server-component reads are typed end-to-end.

/**
 * Hard cap on how many membership entries are embedded in the JWT.
 *
 * A user in very many tenants/orgs would otherwise grow the session
 * cookie without bound — the JWT is a fixed-size credential, not a
 * data store. 50 is far above any realistic human workspace count, so
 * this is a safety valve rather than an everyday limit.
 *
 * When the real membership count exceeds this, the JWT carries the
 * first `MAX_JWT_MEMBERSHIPS` entries and `membershipsTruncated` /
 * `orgMembershipsTruncated` is set. The Edge middleware then defers a
 * slug-miss to the authoritative server-side gate (`TenantLayout` /
 * `getTenantCtx`, both DB-backed) instead of treating it as a
 * definitive cross-tenant denial. UI surfaces that need the COMPLETE
 * list (the `/tenants` picker) do their own server-side DB lookup.
 */
export const MAX_JWT_MEMBERSHIPS = 50;

/** One entry per active membership the user holds. */
export interface MembershipEntry {
    slug: string;
    role: Role;
    tenantId: string;
}

/**
 * One entry per active OrgMembership the user holds. Mirrors
 * `MembershipEntry` for the hub-and-spoke organization layer.
 * Threaded through the JWT so middleware can gate `/org/:slug/*`
 * routes against the user's org memberships in O(1) per request
 * with no DB hit — same pattern as the tenant access gate.
 */
export interface OrgMembershipEntry {
    slug: string;
    role: 'ORG_ADMIN' | 'ORG_READER';
    organizationId: string;
}

declare module 'next-auth' {
    interface Session {
        user: {
            id: string;
            email: string;
            name?: string | null;
            image?: string | null;
            tenantId?: string | null;
            role: Role;
            mfaPending?: boolean;
            /** Tenant IDs owing a second factor this session has not presented. */
            mfaPendingTenantIds?: string[];
            /** Slug of the first farm in the list above, for a refusal to name. */
            mfaOwingSlug?: string | null;
            /** True when `memberships` was capped, so the list above is incomplete. */
            membershipsTruncated?: boolean;
            /** P3.1 — no recorded terms acceptance; the Edge holds at /accept-terms. */
            termsPending?: boolean;
            /** #3463 — a new account not yet let in; the Edge holds at /access-key. */
            accessPending?: boolean;
            /** OD33 — an existing account owes the 18+ declaration; the Edge holds at /confirm-age. */
            agePending?: boolean;
            /**
             * The Epic C.3 `UserSession.sessionId` this session is tracked by.
             *
             * Carried onto the session (it was token-only) so a person-scoped
             * surface can tell THIS device from the others — `GET
             * /api/account/sessions` marks it `current` (#3271). No new
             * disclosure: that route returns the caller's own session ids
             * anyway, because revoking one is done by id.
             *
             * Undefined on a session minted before Epic C.3 and on the
             * legacy-cookie path, where no row marks as current rather than
             * the wrong one doing so.
             */
            userSessionId?: string;
            /** T00 — persisted UI language preference ('en' | 'bg'). */
            uiLanguage: string;
            /** R-1: all active memberships, for the tenant picker and middleware gate. */
            memberships?: MembershipEntry[];
            /** Org-layer memberships, for the org-route middleware gate. */
            orgMemberships?: OrgMembershipEntry[];
        };
        /**
         * The `jwt` callback's soft-error flag (`SessionRevoked`,
         * `MfaDependencyFailure`), surfaced so `auth()`
         * can refuse it in Node (#3200). Never sent to a client: `auth()`
         * returns null instead of a session carrying it.
         */
        error?: string;
    }
}

declare module 'next-auth/jwt' {
    interface JWT {
        userId?: string;
        sessionVersion?: number;
        sessionVersionCheckedAt?: number;
        tenantId?: string | null;
        tenantSlug?: string | null;
        role?: Role;
        /** T00 — persisted UI language preference ('en' | 'bg'). */
        uiLanguage?: string;
        mfaPending?: boolean;
        /** Tenant IDs owing a second factor this session has not presented. */
        mfaPendingTenantIds?: string[];
        /**
         * #3798 — slug of the first farm in `mfaPendingTenantIds`, where a
         * person path is sent for its code. Read from the database, so it is
         * known for a farm the capped `memberships` claim does not list.
         */
        mfaOwingSlug?: string | null;
        /**
         * #3478 — signed in with a passkey, which counts as the second factor
         * (owner ruling 2026-12-10). Set once at sign-in; every later pass
         * reads it instead of re-deriving MFA from the farms' policies.
         */
        mfaByPasskey?: boolean;
        /** P3.1 — no recorded terms acceptance; the Edge holds at /accept-terms. */
        termsPending?: boolean;
        /** #3463 — a new account not yet let in; the Edge holds at /access-key. */
        accessPending?: boolean;
        /** OD33 — an existing account owes the 18+ declaration; the Edge holds at /confirm-age. */
        agePending?: boolean;
        mfaFailClosed?: boolean;
        /** Active tenant memberships, capped at MAX_JWT_MEMBERSHIPS. */
        memberships?: MembershipEntry[];
        /** Active org memberships, capped at MAX_JWT_MEMBERSHIPS. */
        orgMemberships?: OrgMembershipEntry[];
        /** True when `memberships` is a capped subset of the real set. */
        membershipsTruncated?: boolean;
        /** True when `orgMemberships` is a capped subset of the real set. */
        orgMembershipsTruncated?: boolean;
        /**
         * P5.5a — `User.emailVerified` as epoch ms, or `null` when the address
         * was never confirmed. Read by the mutation limiter to decide slow
         * mode. ABSENT on any session minted before P5.5a, which
         * `isSlowModeAccount` reads as not-slow so existing sessions keep
         * their budget until natural re-mint.
         */
        emailVerifiedAt?: number | null;
        /**
         * P5.5a — `User.createdAt` as epoch ms. The raw timestamp rather than
         * a precomputed `slowMode` boolean on purpose: age is time-dependent,
         * so baking the verdict in would keep an account throttled past the
         * threshold until its token re-minted.
         */
        accountCreatedAt?: number;
        /** Provider name when the user signed in via OAuth. */
        provider?: string;
        /** EI-1/EI-3 — telemetry flag: the groups claim overflowed (>200 groups)
         *  and was resolved via a Microsoft Graph `/me/memberOf` fetch instead.
         *  The resolved group list itself is consumed in-callback by EI-3's role
         *  sync and is deliberately NOT persisted on the token — an unbounded
         *  array of group GUIDs would bloat the JWT cookie (worst for the very
         *  overage population this flag marks) with no downstream reader. */
        aadGroupsOverage?: boolean;
        /**
         * NO `accessToken`, `refreshToken` or `expiresAt` — removed in #1986.
         *
         * The same reasoning as `aadGroupsOverage` above, applied to the one
         * case that was also a CREDENTIAL: they were written at sign-in and
         * refreshed on expiry for a value nothing ever read. The provider
         * grant carries `openid email profile`, so it could never have served
         * Drive or Calendar — those come from their own consent flow and their
         * own store (`IntegrationConnection.secretEncrypted`, #2005).
         *
         * The `Account` row does not keep them either: `NEVER_STORED` in
         * `lib/security/pii-middleware.ts` nulls the provider tokens on every
         * write, because nothing read those. Whatever needs a provider token
         * asks for its own consent and keeps its own encrypted store.
         */
        /** Operational session row id (Epic C.3). */
        userSessionId?: string;
        /**
         * Soft-error flag — `SessionRevoked` / `MfaDependencyFailure`.
         * Middleware denies any non-empty value, and so does every route that
         * mints a credential from a token (`isUsableSessionToken`). It refuses the
         * WHOLE session, so a reason that concerns one farm does not belong here:
         * the Entra gate's verdict is on the membership.
         *
         * `RefreshTokenError` was a fourth producer until #1986 removed the
         * proactive OAuth refresh. Its removal is a user-facing improvement
         * worth naming: a revoked Google grant used to sign the person out of
         * agrent entirely, for a token no agrent code read.
         */
        error?: string;
    }
}

/**
 * Load the user's tenant + org membership claims into the JWT from the
 * database.
 *
 * Runs at sign-in AND on an explicit `useSession().update()`
 * (trigger === 'update'). The Edge tenant-access gate authorizes slugs
 * straight from these claims with NO DB hit, so a membership the user
 * gains AFTER sign-in — a freshly-created tenant, an accepted invite,
 * org auto-provisioning — is invisible to the gate until these claims
 * are refreshed. Without the update-trigger refresh the only way to
 * pick up a new membership is a full re-login. This is the single
 * source of truth for those claims; the sign-in path and the
 * update-trigger path both call it so they can never drift.
 *
 * `fallbackUserId` is consulted only when the email→User lookup misses
 * (a defensive sign-in edge case before the adapter commits the row);
 * on an update the user always exists so the lookup succeeds.
 */
async function applyMembershipClaims(
    token: JWT,
    fallbackUserId?: string,
): Promise<void> {
    const dbUser = await prisma.user.findFirst({
        where: { emailHash: { in: hashForLookupCandidates(token.email!) } },
        include: {
            tenantMemberships: {
                // Exclude soft-deleted (org-removed) tenants so they
                // never enter the JWT fast-path / tenant switcher.
                where: { status: 'ACTIVE', tenant: { deletedAt: null } },
                // The first is the farm a person lands in, so two joined at the
                // same moment need an order of their own (#3975).
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                include: { tenant: { select: { slug: true, id: true } } },
            },
            orgMemberships: {
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                include: { organization: { select: { slug: true, id: true } } },
            },
        },
    });

    if (dbUser) {
        token.userId = dbUser.id;
        token.sessionVersion = dbUser.sessionVersion;
        // T00 — persisted UI language preference. The `include` query
        // returns every scalar column, so `uiLanguage` is present.
        token.uiLanguage = dbUser.uiLanguage ?? DEFAULT_LOCALE;

        // P5.5a — the two facts slow mode is decided from. Same free ride as
        // `uiLanguage`: the `include` above returns every scalar, so neither
        // costs a query.
        //
        // This is the ONLY producer, and that matters: every hand-minted
        // session (SSO, token refresh, native exchange, webview adopt, Apple)
        // reaches `buildSessionClaims`, which calls this function — so a
        // credential cannot be minted without them. A second producer that
        // forgot one would be a silently more permissive path, which is the
        // `applyMembershipClaims` / `POST /api/auth/token` argument verbatim.
        //
        // Raw timestamps, not a `slowMode` boolean: the verdict depends on the
        // CURRENT time, so baking it in would keep an account throttled past
        // the age threshold until its token happened to re-mint.
        token.emailVerifiedAt = dbUser.emailVerified
            ? dbUser.emailVerified.getTime()
            // `null`, not `undefined`. `isSlowModeAccount` reads an explicit
            // null as "never confirmed" and an absent claim as "this session
            // predates the feature" — collapsing them would make every old
            // session look unverified.
            : null;
        token.accountCreatedAt = dbUser.createdAt.getTime();

        // A farm whose Entra group gate refused this person is not one a token
        // may name. The other farms stay.
        const heldFarms = await farmsHeldByEntraGate(dbUser.tenantMemberships);
        const openMemberships = dbUser.tenantMemberships.filter((m) => !heldFarms.has(m.tenantId));

        // Active tenant memberships, capped at MAX_JWT_MEMBERSHIPS so the
        // cookie stays bounded; `membershipsTruncated` flags the rare
        // over-cap case for the middleware gate.
        token.memberships = openMemberships
            .slice(0, MAX_JWT_MEMBERSHIPS)
            .map((m) => ({
                slug: m.tenant.slug,
                role: m.role,
                tenantId: m.tenantId,
            }));
        token.membershipsTruncated =
            openMemberships.length > MAX_JWT_MEMBERSHIPS;

        // Same pattern (and cap) for the org layer so the middleware can
        // gate `/org/:slug/*` with no DB hit.
        token.orgMemberships = dbUser.orgMemberships
            .slice(0, MAX_JWT_MEMBERSHIPS)
            .map((m) => ({
                slug: m.organization.slug,
                role: m.role,
                organizationId: m.organizationId,
            }));
        token.orgMembershipsTruncated =
            dbUser.orgMemberships.length > MAX_JWT_MEMBERSHIPS;

        // Backward-compat: keep tenantId/tenantSlug/role as the "primary"
        // membership (oldest by createdAt).
        const primary = token.memberships[0];
        if (primary) {
            token.tenantId = primary.tenantId;
            token.tenantSlug = primary.slug;
            token.role = primary.role;
        } else {
            token.tenantId = null;
            token.tenantSlug = null;
            token.role = 'READER';
        }
    } else {
        token.userId = fallbackUserId ?? token.userId;
        token.role = 'READER';
        token.uiLanguage = token.uiLanguage ?? DEFAULT_LOCALE;
        token.sessionVersion = 0;
        token.memberships = [];
        token.orgMemberships = [];
        token.membershipsTruncated = false;
        token.orgMembershipsTruncated = false;
    }
}

// ─── Providers ──────────────────────────────────────────────────────
//
// Edge-safe providers (Google, MicrosoftEntraID) used to live in a
// separate `auth.config.ts` because v5's middleware-side `auth()`
// wrapper bundled the full config into the Edge runtime. v4's
// middleware uses `getToken()` directly, which only verifies the JWT
// cookie — providers are never bundled into the Edge bundle. So the
// split is no longer required.

const providers: NextAuthOptions['providers'] = [
    Google({
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        authorization: {
            params: {
                access_type: 'offline',
                prompt: 'consent',
                scope: 'openid email profile',
            },
        },
    }),
    AzureAD({
        // Pin the provider id to `microsoft-entra-id`. The v4 package
        // `next-auth/providers/azure-ad` defaults its id to `azure-ad`,
        // but the rest of the app keys off `microsoft-entra-id` — the
        // login button (`signIn('microsoft-entra-id')`), the
        // token-refresh switch in `src/lib/auth/refresh.ts`, and the
        // security-event method union. Without this override the
        // Microsoft button hits an unregistered provider and the
        // refresh path never matches. Callback URL is therefore
        // `/api/auth/callback/microsoft-entra-id`.
        id: 'microsoft-entra-id',
        name: 'Microsoft',
        clientId: env.MICROSOFT_CLIENT_ID,
        clientSecret: env.MICROSOFT_CLIENT_SECRET,
        tenantId: env.MICROSOFT_TENANT_ID,
        authorization: {
            params: {
                // EI-1 — `GroupMember.Read.All` lets the >200-group overage path
                // call Graph `/me/memberOf` with the issued access token. The
                // `groups` ID-token claim itself is governed by the tenant's App
                // Registration Token Configuration (set by the tenant admin),
                // not by this scope.
                scope: 'openid email profile offline_access https://graph.microsoft.com/GroupMember.Read.All',
            },
        },
    }),
    // Credentials — production-grade email+password auth.
    //
    // The hardened path lives in `src/lib/auth/credentials.ts`
    // (account-enumeration-safe, timing-equalised, email-verification-
    // gate-ready, silent-rehash-on-verify). The provider is always
    // registered; whether the login UI shows the email/password *form*
    // is a separate decision made in `src/app/login/page.tsx` based on
    // `getProviders()`.
    Credentials({
        id: 'credentials',
        name: 'Email and password',
        credentials: {
            email: { label: 'Email', type: 'email' },
            password: { label: 'Password', type: 'password' },
        },
        async authorize(credentials) {
            const result = await authenticateWithPassword({
                email: (credentials?.email as string | undefined) ?? '',
                password: (credentials?.password as string | undefined) ?? '',
            });
            // NextAuth surfaces any non-null return as a successful sign-in
            // and dispatches the `signIn` + `jwt` callbacks. Returning null
            // collapses every OTHER failure reason into the same client-facing
            // `CredentialsSignin` error — the account-enumeration-safe shape.
            // (The one surfaced exception is handled just below.)
            if (!result.ok) {
                // ONE reason is surfaced: the only one the user can act
                // on. It is reachable only AFTER the password verified
                // (credentials.ts:300 → :320), so it tells an attacker
                // nothing they did not already know, and the login page
                // can point the user at the resend-verification form
                // instead of claiming their password is wrong.
                //
                // Everything else — unknown email, wrong password, rate
                // limited — stays collapsed into NextAuth's generic
                // CredentialsSignin, which is the account-enumeration-safe
                // shape. Do not add reasons here without re-reading that
                // argument.
                if (result.reason === 'email_not_verified') {
                    throw new Error('EmailNotVerified');
                }
                return null;
            }
            return {
                id: result.userId,
                email: result.email,
                name: result.name,
            };
        },
    }),
    // ── Passkey (#3478) ──
    //
    // A WebAuthn assertion the browser produced against a challenge from
    // `POST /api/auth/passkey/options`. Every failure is the same `null` —
    // unknown passkey, bad signature, spent challenge — so the page learns
    // nothing about which accounts exist. Existing accounts only: nothing
    // here creates a user, because a passkey is added by a signed-in person.
    Credentials({
        id: 'passkey',
        name: 'Passkey',
        credentials: {
            challengeId: { label: 'Challenge', type: 'text' },
            response: { label: 'Response', type: 'text' },
        },
        async authorize(credentials) {
            const challengeId = credentials?.challengeId;
            const raw = credentials?.response;
            if (typeof challengeId !== 'string' || typeof raw !== 'string') return null;
            let response: unknown;
            try {
                response = JSON.parse(raw);
            } catch {
                return null;
            }
            if (typeof response !== 'object' || response === null) return null;
            const who = await verifyPasskeySignIn({
                challengeId,
                response,
            });
            if (!who) return null;
            const user = await prisma.user.findUnique({
                where: { id: who.userId },
                select: { id: true, email: true, name: true },
            });
            if (!user?.email) return null;
            return { id: user.id, email: user.email, name: user.name };
        },
    }),
];

// ─── Sign in with Apple — web flow (P4.2) ───────────────────────────
//
// Pushed CONDITIONALLY, which is the one way this provider differs from its
// two neighbours above. Google and Microsoft are registered unconditionally
// and carry possibly-undefined credentials; that is survivable for them
// because both are configured in every environment this runs in.
//
// Apple is not configured yet. A registered provider with no secret does NOT
// fail closed — `next-auth` registers it, `getProviders()` returns it, the
// login page renders the button, and the failure arrives at the token
// exchange as an opaque `OAuthCallback` error. The user experiences a button
// that bounces them back to the login page; the operator gets a log line
// naming nothing. So the button exists only when it can work.
//
// `mintAppleClientSecret()` also returns null for a key that will not load,
// which collapses into the same "no button" state rather than a broken one.
const appleClientSecret = mintAppleClientSecret();
if (appleClientSecret && env.APPLE_SERVICES_ID) {
    providers.push(
        Apple({
            clientId: env.APPLE_SERVICES_ID,
            clientSecret: appleClientSecret,
            // Apple returns the user's name and email in a FORM POST body on
            // first authorisation, not in the ID token's query callback, so the
            // callback must accept a POST. `next-auth`'s Apple provider sets
            // `checks: ['pkce', 'state']` and the `form_post` response mode
            // itself; this is here to say the behaviour is deliberate, because
            // a `response_mode` added "for consistency" with Google breaks it.
            //
            // Scopes are deliberately absent: requesting `name email` forces
            // the form_post flow, and Apple then omits the email on every
            // subsequent sign-in. The account is keyed on `sub` for exactly
            // that reason — see `src/app/api/auth/native/apple/route.ts`.
            //
            // The provider's own `profile`, plus Apple's relay claim. The
            // adapter creates the row from it, so a first web sign-in records
            // the fact the native route already did, and the new account can be
            // told it may not be the person's first (#3741).
            profile: (profile: AppleProfile) => ({
                id: profile.sub,
                name: profile.name,
                email: profile.email,
                image: null,
                isPrivateRelay: String(profile.is_private_email) === 'true',
            }),
        }),
    );
} else if (env.APPLE_BUNDLE_ID) {
    // The native flow is on and the web flow is not. Legitimate — the bundle
    // id alone configures the app — but worth saying once, because "Apple
    // sign-in works in the app and not on the website" otherwise looks like a
    // bug rather than a missing Services ID.
    edgeLogger.info('Sign in with Apple: native flow only, no web button', {
        component: 'auth',
    });
}

// ─── Invite-redemption helpers ──────────────────────────────────────
//
// Sign-in alone grants AUTHENTICATION; tenant membership is created
// ONLY via redemption of a token-bound invite (Epic 1, GAP-01 closure).
//
// The redemption itself lives in `@/lib/auth/invite-redemption`
// (`redeemPendingInvites`) and runs from the `jwt` callback, NOT here in
// `signIn`. Reason: a first-time OAuth user's `signIn` `user.id` is the
// identity-provider subject, not our `User.id` (the adapter creates the
// row only after `signIn` returns) — redeeming there wrote a membership
// against a non-existent `User` FK and stranded the invitee on
// `/no-tenant`. `redeemPendingInvites` resolves the persisted id by email
// from the jwt callback, which fires after the row exists.

async function readInviteTokenFromCookies(): Promise<{
    tenantToken: string | null;
    orgToken: string | null;
}> {
    try {
        // GAP-05 — Next 15 made `cookies()` async (Promise<ReadonlyCookies>).
        const { cookies } = await import('next/headers');
        const cookieStore = await cookies();
        return {
            tenantToken: cookieStore.get('inflect_invite_token')?.value ?? null,
            orgToken: cookieStore.get('inflect_org_invite_token')?.value ?? null,
        };
    } catch {
        return { tenantToken: null, orgToken: null };
    }
}

// ─── NextAuthOptions ────────────────────────────────────────────────

export const authOptions: NextAuthOptions = {
    /**
     * Apple returns by a CROSS-SITE FORM POST, and a `SameSite=Lax` cookie is
     * not sent on one (#2096).
     *
     * This is why web Apple sign-in bounced to the login page with no message
     * after a SUCCESSFUL authorisation on Apple's side, measured by the owner
     * twice on 2026-10-20. Apple's `form_post` response mode means the
     * callback arrives as a cross-site POST rather than a top-level GET
     * navigation; Lax permits the latter and refuses the former. So
     * `next-auth.pkce.code_verifier` and `next-auth.state` — both `Lax` by
     * default (`next-auth/core/lib/cookie.js`) — simply are not there, the
     * PKCE/state check fails, and v4 redirects to the sign-in page. Nothing
     * was misconfigured and the error names nothing, which is why the
     * provider being correctly registered made this look like a bad key.
     *
     * Deterministic rather than flaky: a Lax cookie is never sent on a
     * cross-site POST, so it failed for every attempt and would have failed
     * for every user.
     *
     * `next-auth.callback-url` is lost the same way. Sign-in succeeds without
     * it, and the person lands on `/` instead of where they started: a farmer
     * registering at `/start` with Apple left the wizard. Its value is only
     * ever a path here, checked by the `redirect` callback.
     *
     * ## Only these three cookies, and only over HTTPS
     *
     * The session cookie keeps `Lax` — it is not part of an OAuth callback and
     * widening it would be a real loss. The first two are short-lived (15
     * minutes, next-auth's own `maxAge`, preserved below); all are `httpOnly`.
     *
     * `sameSite: 'none'` REQUIRES `Secure`, and a `Secure` cookie is not sent
     * over plain http — so on a local `http://` origin this stays `Lax`, which
     * is correct there anyway: nothing is cross-site. Keyed off
     * `secureCookiesEnabled()`, the same `NEXTAUTH_URL`-derived test next-auth
     * uses for the `__Secure-` prefix, because the name and the policy must
     * agree.
     *
     * ## What it does NOT weaken
     *
     * `state` still protects against login CSRF. An attacker can send a
     * cross-site POST, but cannot SET our cookie, so the value in the body and
     * the value in the cookie cannot be made to match — which is the whole
     * check. PKCE is unaffected: the verifier stays `httpOnly` and is still
     * compared server-side.
     *
     * It does apply to Google and Microsoft, which return by GET and would not
     * have needed it. v4's cookie config is global rather than per provider,
     * and the alternative — intercepting Apple's POST to re-issue it same-site
     * — is far more machinery in the most security-sensitive path we have.
     */
    cookies: (() => {
        const secure = secureCookiesEnabled();
        const prefix = secure ? '__Secure-' : '';
        // Every other option is next-auth's own default, copied so that
        // overriding `sameSite` does not silently drop `maxAge` or `path`.
        const crossSiteCallback = {
            httpOnly: true,
            sameSite: secure ? ('none' as const) : ('lax' as const),
            path: '/',
            secure,
            maxAge: 60 * 15,
        };
        return {
            callbackUrl: {
                name: `${prefix}next-auth.callback-url`,
                // next-auth's default: a browser-session cookie, no `maxAge`.
                options: { ...crossSiteCallback, maxAge: undefined },
            },
            pkceCodeVerifier: {
                name: `${prefix}next-auth.pkce.code_verifier`,
                options: crossSiteCallback,
            },
            state: {
                name: `${prefix}next-auth.state`,
                options: crossSiteCallback,
            },
        };
    })(),
    // Wrapped, not bare: next-auth 4 links an UNSEEN OAuth identity to
    // whoever the session cookie already names. See
    // `refuseImplicitAccountLinks` for the branch and why the refusal has to
    // be conditional — `linkAccount` is also how a legitimate first signup
    // attaches its identity.
    adapter: refuseImplicitAccountLinks(
        PrismaAdapter(prisma) as unknown as Adapter,
    ) as NextAuthOptions['adapter'],
    providers,
    pages: {
        signIn: '/login',
        error: '/login',
    },
    // `maxAge` is explicit because omitting it does not mean "no limit" — it
    // means NextAuth's own 30-day default, which is how the cookie came to
    // outlive a lifetime nobody had chosen (issue #618).
    session: { strategy: 'jwt', maxAge: SESSION_MAX_AGE_SECONDS },
    secret: env.AUTH_SECRET,
    events: {
        // Signing out ends the session, not only this browser's memory of it.
        // Best-effort: NextAuth clears the cookie whatever happens here, and a
        // person asking to leave must not be held by a database error.
        async signOut({ token }) {
            const userId = token?.userId ?? token?.sub;
            if (!token?.userSessionId || !userId) return;
            try {
                const { endSignedOutSession } = await import('@/lib/security/session-tracker');
                await endSignedOutSession({ sessionId: token.userSessionId, userId });
            } catch (err) {
                edgeLogger.warn('auth.sign_out_session_not_ended', {
                    component: 'auth',
                    userId,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        },
    },
    callbacks: {
        /**
         * signIn — runs on EVERY sign-in attempt. One responsibility:
         *
         *   Account linking: if the OAuth email matches a User row
         *   created by a different provider, link the new OAuth
         *   `Account` to the existing User rather than creating a
         *   duplicate.
         *
         * Invite redemption is DELIBERATELY not done here — a first-time
         * OAuth user's `user.id` in this callback is the identity-provider
         * subject, not our `User.id` (the adapter persists the row only
         * after `signIn` returns). It runs in the `jwt` callback via
         * `redeemPendingInvites`, which resolves the real id by email.
         *
         * Sign-in alone grants AUTHENTICATION, not tenant or org
         * membership. There is NO auto-join behaviour — see
         * `tests/guardrails/no-auto-join.test.ts`.
         */
        async signIn({ user, account, profile }) {
            if (!account) return true;

            // R-3: defensive email-verified check for OAuth.
            if (
                isIdpProvider(account.provider) &&
                profile &&
                'email_verified' in profile &&
                profile.email_verified === false
            ) {
                edgeLogger.warn('signIn rejected: provider reported email_verified=false', {
                    component: 'auth',
                    provider: account.provider,
                    email: user.email ?? undefined,
                });
                return false;
            }

            // 1. Account linking for OAuth (not credentials).
            //
            // The three queries below are wrapped because next-auth puts a
            // thrown error's MESSAGE into the redirect query string
            // (`core/routes/callback.js`, the catch around each
            // `callbacks.signIn` call). An unhandled Prisma failure here —
            // a pool timeout, a lost connection, a P2002 on the create —
            // would therefore land its text in a URL the person sees and
            // the browser keeps in history, and which travels in `Referer`
            // and any proxy log. Prisma messages name constraints and
            // fields.
            //
            // The sign-in still fails, exactly as it did before: an
            // unhandled throw failed it too. Only the message changes, and
            // `'Callback'` is chosen because the message IS the code in
            // that interpolation — `?error=Callback`, which
            // `lib/auth/redirect-error-codes.ts` maps to the generic copy.
            // The real error keeps its detail in our logs.
            if (isIdpProvider(account.provider) && user.email) {
                try {
                    const existingUser = await prisma.user.findFirst({
                        where: { emailHash: { in: hashForLookupCandidates(user.email) } },
                    });

                    if (existingUser && user.id !== existingUser.id) {
                        const existingAccount = await prisma.account.findUnique({
                            where: {
                                provider_providerAccountId: {
                                    provider: account.provider,
                                    providerAccountId: account.providerAccountId,
                                },
                            },
                        });

                        if (!existingAccount) {
                            await prisma.account.create({
                                data: {
                                    userId: existingUser.id,
                                    type: account.type,
                                    provider: account.provider,
                                    providerAccountId: account.providerAccountId,
                                    expires_at: (account.expires_at as number) ?? null,
                                    token_type: (account.token_type as string) ?? null,
                                    scope: (account.scope as string) ?? null,
                                    session_state: (account.session_state as string) ?? null,
                                },
                            });
                        }
                        // Invite redemption is NOT done here — a first-time
                        // OAuth user's `user.id` is the provider subject, not
                        // our User.id. It runs in the jwt callback below, which
                        // fires after the adapter has persisted the row.
                        return true;
                    }
                } catch (err) {
                    // No address in these fields: the log is the safe place
                    // for the cause, not for the person.
                    edgeLogger.error('signIn account-link step failed', {
                        component: 'auth',
                        provider: account.provider,
                        error: err instanceof Error ? err.message : String(err),
                    });
                    throw new Error('Callback');
                }
            }

            return true;
        },

        /**
         * jwt — enrich the token with custom fields, handle OAuth
         * token refresh, and gate MFA + sessionVersion + Epic C.3
         * session tracking.
         */
        async jwt({ token, user, account, profile, trigger }) {
            // Initial sign in.
            if (account && user) {
                // An OAuth sign-in confirms the address (#3178). Before the
                // claims are read, so this very session carries the timestamp
                // and is not held in slow mode for the age of its token, and
                // before an invite is redeemed, so no farm is granted to an
                // account whose earlier password still works.
                //
                // The first confirmation also retires a password chosen before
                // anybody proved the address, so it fails CLOSED: carrying on
                // would sign the owner in beside a credential they never set.
                // The thrown message is the fixed code `signIn` uses, because
                // next-auth copies it into the redirect URL.
                if (isIdpProvider(account.provider)) {
                    try {
                        await markEmailVerifiedByIdp(user.id);
                    } catch (err) {
                        edgeLogger.error('jwt address-verification step failed', {
                            component: 'auth',
                            provider: account.provider,
                            error: err instanceof Error ? err.message : String(err),
                        });
                        throw new Error('Callback');
                    }
                }

                // Redeem any pending invite BEFORE reading membership
                // claims, using the PERSISTED User.id resolved by email.
                // The adapter has created the row by now, so a first-time
                // OAuth invitee (whose signIn `user.id` was the provider
                // subject, not our User.id) gets their membership — and
                // applyMembershipClaims below reflects it in the token on
                // this same sign-in, so they land straight in the tenant.
                const inviteEmail = token.email ?? user.email ?? null;
                if (inviteEmail) {
                    const inviteTokens = await readInviteTokenFromCookies();
                    await redeemPendingInvites({
                        userEmail: inviteEmail,
                        tenantToken: inviteTokens.tenantToken,
                        orgToken: inviteTokens.orgToken,
                        // OAuth only. The credentials provider's email is
                        // self-asserted, so it must never satisfy an
                        // invite by address alone; signIn above has
                        // already rejected any provider reporting
                        // email_verified === false.
                        emailVerifiedByIdp: isIdpProvider(account.provider),
                    });
                }

                // ── EI-1 — extract AAD security-group membership from the ID
                //    token so the Epic EI-2 mapper has the raw group list. The
                //    `groups` claim is omitted for users in > ~200 groups
                //    (Entra sets `_claim_names.groups` instead) — fall back to
                //    a Graph `/me/memberOf` fetch in that overage case. A Graph
                //    failure is reported as incomplete and never blocks sign-in.
                if (account.provider === 'microsoft-entra-id') {
                    const { resolveEntraGroupClaims } = await import(
                        '@/lib/auth/entra-group-claims'
                    );
                    const { groups, overage, complete } = await resolveEntraGroupClaims({
                        profile,
                        accessToken: account.access_token as string | undefined,
                    });
                    // The resolved `groups` are consumed in-callback by EI-3's
                    // group sync (below) — NOT persisted on the token: an
                    // unbounded array of group GUIDs would bloat the JWT cookie
                    // for the overage population with no downstream reader. Only
                    // the bounded overage flag rides along.
                    token.aadGroupsOverage = overage;

                    // ── EI-3 — sync the role and record the group gate's
                    //    verdict for every farm this person belongs to. BEFORE
                    //    the claims are read, so this very token carries the
                    //    result: the synced role, and no farm whose gate
                    //    refused them. Not from an incomplete list: the
                    //    verdict outlives this session, so an outage would
                    //    keep a member out until their next good sign-in.
                    if (complete) {
                        const { syncEntraMembershipsAtSignIn } = await import(
                            '@/lib/auth/entra-group-sync'
                        );
                        await syncEntraMembershipsAtSignIn({ userId: user.id, aadGroups: groups });
                    }
                }

                await applyMembershipClaims(token, user.id);

                if (isIdpProvider(account.provider)) {
                    // The provider only. It names which identity minted this
                    // session, is not a credential, and costs a short string.
                    // The three token fields that stood here left with the
                    // refresh they existed for — see the JWT declaration.
                    token.provider = account.provider;
                }

                // ── Terms acceptance (P3.1 / #1376) ──
                //
                // Resolved ONCE here, at sign-in, and re-read below only
                // while it is still pending. That shape is not a style
                // choice: `jwt` runs on EVERY authenticated request, and
                // `tests/unit/jwt-update-trigger-refresh.test.ts` and
                // `auth-callbacks.test.ts` both assert this callback does not
                // touch the database on a normal subsequent pass. An
                // unconditional lookup here added a round trip to every
                // request in the product, and those two tests caught it.
                //
                // So: one read at sign-in to SET it, reads only while the
                // answer can still change, and ZERO reads once somebody has
                // consented — which is the steady state for everyone.
                //
                // FAILS CLOSED, and the asymmetry is what makes that cheap.
                // Holding at the consent page on a read error asks somebody to
                // accept again, which is harmless — they can. Failing open
                // grants access with no record, which is the thing this
                // exists to prevent. Note that is the OPPOSITE trade from
                // `mfaFailClosed` below, where failing closed locks a user out
                // of their own account.
                //
                // The access hold (#3463) rides the same read and the same
                // shape: set at sign-in, re-read only while pending, and held
                // on a read error — asking for a key again is harmless, letting
                // an account in that nobody let in is the thing it prevents.
                //
                // The age hold (OD33) rides the same read too, with one
                // difference: its flag lookup fails OPEN inside
                // `isAgeConfirmationPending` (see `@/lib/legal/age`). Only a
                // failed ROW read lands in the catch below, and that holds all
                // three — there is no row to say what anybody declared.
                try {
                    const consent = await prisma.user.findUnique({
                        where: { id: token.userId! },
                        select: {
                            acceptedTermsAt: true,
                            acceptedTermsVersion: true,
                            accessGrantedAt: true,
                            ageConfirmedAt: true,
                        },
                    });
                    // Never accepted, OR accepted a version no longer current
                    // (#3846): `isTermsPending` is the one spelling.
                    token.termsPending = isTermsPending(consent);
                    token.accessPending = await isAccessPending(prisma, token.userId!, consent?.accessGrantedAt);
                    token.agePending = await isAgeConfirmationPending(token.userId!, consent?.ageConfirmedAt);
                } catch (err) {
                    token.termsPending = true;
                    token.accessPending = true;
                    token.agePending = true;
                    edgeLogger.error('terms consent lookup failed — holding', {
                        component: 'auth',
                        error: err instanceof Error ? err.message : String(err),
                    });
                }

                // ── MFA enforcement ──
                token.mfaPending = false;
                const activeTenantId = token.tenantId ?? null;
                if (activeTenantId) {
                    try {
                        // SELECT is explicit and narrow on purpose (#2723).
                        //
                        // `TenantSecuritySettings.auditStreamSecretEncrypted` is
                        // in `ENCRYPTED_FIELDS` and the model is NOT in
                        // `GLOBAL_KEK_MODELS`, so it decrypts under the TENANT's
                        // DEK — which `resolveTenantDekPair` takes from the ALS
                        // audit context. Nothing in this callback binds one, so
                        // an unnarrowed read fetched that column as a `v2:`
                        // envelope with no error and no log.
                        //
                        // Not a live defect: only `mfaPolicy` and
                        // `mfaFailClosed` are read below. It is a worse place
                        // than most to leave one edit away, though — this is the
                        // `jwt` callback, where the lines immediately after
                        // copy fields ONTO the token, so the accident is a
                        // ciphertext secret in a cookie rather than a garbled
                        // string on a screen.
                        //
                        // Same shape and same fix as `usecases/mfa.ts` and
                        // `jobs/retention-notifications.ts`, both already
                        // narrowed. This was the last unmitigated reader in
                        // #2723's candidate set.
                        const secSettings = await prisma.tenantSecuritySettings.findUnique({
                            where: { tenantId: activeTenantId },
                            select: { mfaPolicy: true, mfaFailClosed: true },
                        });
                        const policy = secSettings?.mfaPolicy ?? 'DISABLED';
                        const failClosed = secSettings?.mfaFailClosed ?? false;
                        token.mfaFailClosed = failClosed;

                        if (policy === 'REQUIRED' || policy === 'OPTIONAL') {
                            const enrollment = await prisma.userMfaEnrollment.findUnique({
                                where: {
                                    userId_tenantId_type: {
                                        userId: token.userId!,
                                        tenantId: activeTenantId,
                                        type: 'TOTP',
                                    },
                                },
                            });

                            if (policy === 'REQUIRED') {
                                token.mfaPending = true;
                            } else if (policy === 'OPTIONAL' && enrollment?.isVerified) {
                                token.mfaPending = true;
                            }
                        }
                    } catch {
                        if (token.mfaFailClosed) {
                            token.mfaPending = true;
                            token.error = 'MfaDependencyFailure';
                        }
                    }
                }

                // #3478 — a passkey IS the second factor (owner ruling
                // 2026-12-10): user verification is required at both
                // ceremonies, so it is a device plus Face ID or its PIN.
                if (account.provider === 'passkey') {
                    token.mfaByPasskey = true;
                    token.mfaPending = false;
                    // Only the MFA lookup's own failure is moot; any other
                    // error stays.
                    if (token.error === 'MfaDependencyFailure') delete token.error;
                }

                // ── Every farm, not only the primary (#3798) ──
                // The check above answers for the PRIMARY farm alone. Without
                // this, the first cookie knew nothing of another farm that
                // asks for a code, and the Edge let its pages through until a
                // later pass re-minted the cookie. A fresh session has
                // presented nothing, so every farm whose policy asks for a
                // code is owed — the same rule as every later pass.
                if (token.mfaByPasskey === true) {
                    token.mfaPendingTenantIds = [];
                    token.mfaOwingSlug = null;
                } else if (token.userId) {
                    const { resolveMfaRequirementsForTenants } = await import(
                        '@/lib/auth/mfa-requirement'
                    );
                    const verdict = await resolveMfaRequirementsForTenants({
                        userId: token.userId,
                        factors: NO_FACTORS,
                    });
                    if (verdict.dependencyFailure) {
                        // As on every later pass: hold only where a farm
                        // asked to fail closed; otherwise the primary's
                        // answer above stands and the next pass asks again.
                        if (verdict.failClosed || token.mfaFailClosed) {
                            token.mfaPending = true;
                            token.error = 'MfaDependencyFailure';
                        }
                    } else {
                        token.mfaPendingTenantIds = verdict.pendingTenantIds;
                        token.mfaOwingSlug = verdict.owingSlug;
                        if (verdict.pendingTenantIds.length > 0) token.mfaPending = true;
                    }
                }

                // ── Epic C.3 — record operational session row ──
                try {
                    const { recordNewSession } = await import(
                        '@/lib/security/session-tracker'
                    );
                    const recorded = await recordNewSession({
                        userId: token.userId!,
                        tenantId: token.tenantId ?? null,
                        expiresAt: new Date(Date.now() + SESSION_MAX_AGE_MS),
                        mfaByPasskey: token.mfaByPasskey === true,
                    });
                    token.userSessionId = recorded.sessionId;
                } catch {
                    // Already swallowed in the helper.
                }

                return token;
            }

            // ── Subsequent requests ──

            // Explicit client-side session refresh (`useSession().update()`).
            // Re-reads the membership claims so a tenant the user gained
            // after sign-in — e.g. one they just created (OWNER) or were
            // invited / auto-provisioned into — becomes visible to the Edge
            // gate immediately, with no full re-login. Falls through to the
            // session-revocation + OAuth-refresh checks below.
            if (trigger === 'update' && token.email) {
                // Re-reading claims must not renew the credential.
                // `applyMembershipClaims` stamps the CURRENT `sessionVersion`,
                // which is right at sign-in and would here let a revoked
                // session adopt the version that revoked it. Keep the one it
                // was minted with, and compare on this very request rather
                // than within the throttle window.
                const mintedVersion = token.sessionVersion;
                await applyMembershipClaims(token);
                if (typeof mintedVersion === 'number') {
                    token.sessionVersion = mintedVersion;
                    token.sessionVersionCheckedAt = 0;
                }
            }

            // Epic C.3 — verify session row still exists + isn't revoked. The
            // same read says which second factors this session has presented;
            // a session with no row has presented none it can show.
            let factors = NO_FACTORS;
            let factorsUnavailable = false;
            if (typeof token.userSessionId === 'string' && token.userSessionId) {
                try {
                    const { verifyAndTouchSession } = await import(
                        '@/lib/security/session-tracker'
                    );
                    const result = await verifyAndTouchSession(
                        token.userSessionId,
                    );
                    if (result.revoked) {
                        return { ...token, error: 'SessionRevoked' };
                    }
                    factors = result.factors ?? NO_FACTORS;
                    factorsUnavailable = result.unavailable === true;
                } catch {
                    // Helper already logs; fail-open on telemetry-side
                    // failures so a transient DB blip doesn't sign every
                    // user out.
                    factorsUnavailable = true;
                }
            }

            /**
             * NO proactive OAuth token refresh — removed in #1986.
             *
             * A branch here refreshed the provider access token whenever the
             * cookie's `expiresAt` was stale: read the `Account` row, adopt it
             * if another request had already refreshed, otherwise redeem the
             * refresh token against Google or Entra, write the result back to
             * the row, and on failure set `token.error = 'RefreshTokenError'`
             * so middleware forced a re-auth.
             *
             * Every part of that worked. Nothing read the result. The sign-in
             * grant carries `openid email profile`, so it could not have
             * served Drive or Calendar even once those shipped — #2005 gave
             * them their own consent flow and their own store, which is the
             * half of the original premise that was false.
             *
             * So this spent a network round trip to Google, per session per
             * token lifetime, to keep a value no reader consumed. Owner
             * decision 2026-10-16: drop the schedule. The 2026-12-21 security
             * review then stopped storing the sign-in tokens on `Account` at
             * all; the SharePoint and Google integrations use their own store.
             *
             * Deliberately NOT removed: the `access_type=offline` grant and
             * `isTokenExpired` — the last is correct and is reused by both
             * integration token modules.
             *
             * One behaviour changes for the person, in the right direction. A
             * failed refresh used to stamp `RefreshTokenError`, which
             * middleware treats as a dead session — so a Google grant revoked
             * in Google's own settings signed the user out of agrent, over a
             * token agrent never read. It no longer does.
             */

            // Terms acceptance completion check — gated on it still being
            // pending, exactly like the MFA check below. A session that has
            // consented reads nothing here; one that has not needs to notice
            // when it does, because the accept route writes the column and the
            // client then asks for a fresh token.
            if (token.termsPending === true && token.userId) {
                try {
                    const consent = await prisma.user.findUnique({
                        where: { id: token.userId },
                        select: { acceptedTermsAt: true, acceptedTermsVersion: true },
                    });
                    if (!isTermsPending(consent)) {
                        token.termsPending = false;
                    }
                } catch {
                    // Keep holding. Same reasoning as the sign-in path: the
                    // safe failure here is asking again.
                }
            }

            // Access-key completion check (#3463): the terms check's shape. A
            // session let in reads nothing; one still held notices the key it
            // just spent, or the invitation it just accepted.
            if (token.accessPending === true && token.userId) {
                try {
                    const access = await prisma.user.findUnique({
                        where: { id: token.userId },
                        select: { accessGrantedAt: true },
                    });
                    if (!(await isAccessPending(prisma, token.userId, access?.accessGrantedAt))) {
                        token.accessPending = false;
                    }
                } catch {
                    // Keep holding; asking again is the safe failure.
                }
            }

            // Age-declaration completion check (OD33): the terms check's shape.
            // A declared session reads nothing; one still held notices the
            // declaration it just made. Clears on the COLUMN only — never on
            // the flag going off mid-session, because a hold that a flag flip
            // can release is not the record of a declaration.
            if (token.agePending === true && token.userId) {
                try {
                    const age = await prisma.user.findUnique({
                        where: { id: token.userId },
                        select: { ageConfirmedAt: true },
                    });
                    if (age?.ageConfirmedAt != null) {
                        token.agePending = false;
                    }
                } catch {
                    // Keep holding; asking again is the safe failure.
                }
            }

            // MFA challenge completion check, for the session's primary farm.
            // The factor has to be on THIS session's row: another session of
            // the same person presenting it says nothing about this one.
            const byPasskey = token.mfaByPasskey === true || factors.byPasskey;
            if (byPasskey) {
                token.mfaPending = false;
            } else if (token.mfaPending === true && token.userId && token.tenantId) {
                try {
                    if (factorsUnavailable) throw new Error('session factors unavailable');
                    const enrollment = await prisma.userMfaEnrollment.findUnique({
                        where: {
                            userId_tenantId_type: {
                                userId: token.userId,
                                tenantId: token.tenantId,
                                type: 'TOTP',
                            },
                        },
                        select: { id: true, isVerified: true },
                    });

                    if (enrollment?.isVerified && factors.enrollmentIds.includes(enrollment.id)) {
                        token.mfaPending = false;
                    }
                } catch {
                    if (token.mfaFailClosed) {
                        token.error = 'MfaDependencyFailure';
                    } else {
                        token.mfaPending = false;
                    }
                }
            }

            // ── Which FARMS owe a second factor ───────────────────────
            //
            // The block above answers that for ONE tenant — the session's
            // primary — because `mfaPending` is one boolean. The policy is per
            // farm, so a member of farm A (MFA off, primary) and farm B
            // (REQUIRED) carried "nothing owed" and reached B without B's
            // factor. On the web as much as a phone: the phone only changes
            // the slug in the URL.
            //
            // Computed HERE rather than at the two gates: `middleware.ts` has
            // no database, and a handler reads the verdict off the session.
            // Satisfaction is per SESSION, from the row read above, so
            // re-encoding the cookie (which NextAuth stamps with a new `iat`)
            // changes nothing.
            //
            // TWO queries regardless of how many farms: one for the settings,
            // one for the enrolments of only the farms whose policy can oblige
            // anything. A farm with MFA off — the common case — costs nothing.
            if (byPasskey) {
                // Every farm's factor was presented at sign-in (#3478).
                token.mfaPendingTenantIds = [];
                token.mfaOwingSlug = null;
            } else if (token.userId && !factorsUnavailable) {
                // Which farms is read from the database (#3798): the
                // `memberships` claim stops at 50 and still names a farm
                // the person has left.
                const { resolveMfaRequirementsForTenants } = await import(
                    '@/lib/auth/mfa-requirement'
                );
                const verdict = await resolveMfaRequirementsForTenants({
                    userId: token.userId,
                    factors,
                });

                if (verdict.dependencyFailure) {
                    // Leave the previous list in place rather than
                    // replacing it with an empty one: an empty list reads
                    // as "nothing owed", so a failed read would RELEASE
                    // every farm. Same direction as the single-tenant
                    // block above, which keeps holding on a failure.
                    if (verdict.failClosed || token.mfaFailClosed) {
                        token.error = 'MfaDependencyFailure';
                    }
                } else {
                    token.mfaPendingTenantIds = verdict.pendingTenantIds;
                    token.mfaOwingSlug = verdict.owingSlug;
                    // Keep the session-wide boolean in agreement: it still
                    // gates PERSON paths, which carry no slug and so have
                    // no tenant to test. A factor owed anywhere holds
                    // somebody's own account pages, which is the session a
                    // stolen first factor produces. BOTH directions: left
                    // set after the last farm was answered, it would hold
                    // those pages for the rest of the session. The list is
                    // complete — read from the database, not the capped
                    // claim — so "nothing owed" is the whole answer.
                    token.mfaPending = verdict.pendingTenantIds.length > 0;
                }
            }

            // Throttled sessionVersion check (5-minute interval).
            if (typeof token.sessionVersion === 'number' && token.userId) {
                const SESSION_CHECK_INTERVAL = 300; // seconds
                const now = Math.floor(Date.now() / 1000);
                const lastChecked = token.sessionVersionCheckedAt ?? 0;
                if (now - lastChecked >= SESSION_CHECK_INTERVAL) {
                    try {
                        const currentUser = await prisma.user.findUnique({
                            where: { id: token.userId },
                            select: { sessionVersion: true },
                        });
                        if (currentUser && currentUser.sessionVersion > token.sessionVersion) {
                            return { ...token, error: 'SessionRevoked' };
                        }
                        token.sessionVersionCheckedAt = now;
                    } catch {
                        // Still fails OPEN, and that is still right for THIS
                        // check — `src/middleware.ts` gives the reason:
                        // "failing closed there would turn a database blip into
                        // a fleet-wide sign-out of every operator mid-field",
                        // and the defect was never the fail-open on an UNKNOWN
                        // answer but ignoring a DEFINITE one.
                        //
                        // P5.9's "for a suspension, failing open is the wrong
                        // direction" (#1600) is addressed WITHOUT changing this
                        // line, because a suspension no longer depends on it.
                        // `getSessionOrThrow` checks `User.suspendedAt` on
                        // every request and fails CLOSED there — where failing
                        // closed is free, since a request that cannot read that
                        // row cannot do its own work either. Here the same
                        // strictness would cost a fleet-wide sign-out to
                        // re-close a window that is already closed.
                        //
                        // Do not "fix" this catch by reference to #1600: the
                        // two checks have different blast radii and the
                        // asymmetry is the design.
                    }
                }
            }

            return token;
        },

        /**
         * session — expose ONLY safe fields to the client.
         * NEVER include accessToken or refreshToken.
         */
        async session({ session, token }) {
            if (token) {
                session.user.id = token.userId ?? token.sub!;
                session.user.tenantId = token.tenantId ?? null;
                session.user.role = token.role ?? 'READER';
                session.user.uiLanguage = token.uiLanguage ?? DEFAULT_LOCALE;
                session.user.mfaPending = token.mfaPending ?? false;
                // Per-TENANT, because `mfaPending` above is one boolean and the
                // policy is per farm. Copied here for the same reason
                // `mfaPending` is: `getSession()` narrows the session and
                // anything not listed is simply unavailable to `getTenantCtx`.
                session.user.mfaPendingTenantIds = token.mfaPendingTenantIds ?? [];
                // The farm a `MFA_REQUIRED` on a person route names, so a client
                // knows where to send the code (#3792). The caller's own farm.
                session.user.mfaOwingSlug = token.mfaOwingSlug ?? null;
                // Carried so the gate can tell "no tenant owes one" from "the
                // list is capped and I cannot see all of them".
                session.user.membershipsTruncated = token.membershipsTruncated ?? false;
                session.user.termsPending = token.termsPending ?? false;
                session.user.accessPending = token.accessPending ?? false;
                session.user.agePending = token.agePending ?? false;
                // Token-only until #3271. Left UNDEFINED rather than defaulted:
                // an empty string would match no row and read as a value.
                if (typeof token.userSessionId === 'string' && token.userSessionId) {
                    session.user.userSessionId = token.userSessionId;
                }
                session.user.memberships = token.memberships ?? [];
                session.user.orgMemberships = token.orgMemberships ?? [];
                if (typeof token.error === 'string' && token.error.length > 0) {
                    session.error = token.error;
                }
            }
            return session;
        },
    },
};

// ─── Server-side session helper ─────────────────────────────────────
//
// Back-compat alias for v5's `auth()` so the 15+ server-component
// import sites don't all need to update in this PR. The name + return
// shape match v5: `Session | null`. Internally it calls v4's
// `getServerSession(authOptions)`.
//
// New code should call `getServerSession(authOptions)` directly to
// make the dependency explicit at each call site.

/**
 * Build the claims a NATIVE access token carries.
 *
 * Lives here, beside `applyMembershipClaims`, so that function can stay private
 * and there remains exactly ONE producer of `memberships` /
 * `membershipsTruncated` / `role`. A refresh endpoint that rebuilt those itself
 * would be a second producer, and one that missed the ACTIVE filter, the
 * deleted-tenant filter, the `createdAt` ordering or the MAX_JWT_MEMBERSHIPS
 * slice would be silently more (or less) permissive than the cookie — in a
 * population no fixture covers.
 *
 * Called on REFRESH rather than copying the presented token's claims, so a
 * refresh cannot keep stale authority alive: a role change, a removed
 * membership or a deleted tenant is reflected in the next access token.
 *
 * Returns null when the user no longer resolves, which the caller turns into
 * the same generic refusal every other refresh failure produces.
 */
/**
 * Build the full claim set for a session token.
 *
 * Named for the native path originally; it is the producer for ANY
 * hand-minted session now — native bearer tokens and the SSO callbacks
 * both use it, so every session carries byte-identical claims to a
 * password sign-in. Hand-listing claims at a call site drifts the first
 * time someone adds one, and the Edge tenant gate reads `memberships`,
 * which is exactly the claim a hand-written list forgets.
 */
/**
 * How this mint path knows whether the second factor is satisfied.
 *
 * REQUIRED, with no default, and that is the whole point. `mfaPending` was
 * simply absent from these claims, both gates that read it test `=== true`,
 * and an absent claim passes both — so every hand-minted session skipped the
 * farm's second factor while the web asked for it. A parameter with a safe
 * default would have been just as easy to not think about; this one cannot be
 * omitted, so a new mint path has to state which case it is.
 *
 *   'inherit-satisfied'
 *       The caller holds a credential that could only have been issued past
 *       the gate — an auth code from `native/complete`, a bearer minted from
 *       one, or a refresh token. The factor was presented when that credential
 *       was created, so the claim is written FALSE rather than left absent:
 *       absence is what hid this, and a present `false` says a decision was
 *       made.
 *
 *   'passkey'
 *       A fresh sign-in WITH a passkey (#3478). A passkey is the second
 *       factor by owner ruling (2026-12-10) — user verification is required —
 *       so the claim is written FALSE as for 'inherit-satisfied'; its own
 *       name so the reason is visible at the call site.
 *
 *   'evaluate'
 *       A fresh sign-in with no prior proof — the SSO callbacks, which mint a
 *       cookie session without going through the `jwt` callback at all. The
 *       requirement is resolved from the tenant's policy here.
 *
 * Why 'evaluate' is NOT simply the default for everything: it asks what the
 * policy wants and not what this session presented, so on a refresh it would
 * claim a factor owed that was already given. The live per-farm answer is
 * `resolveMfaRequirementsForTenants`, from the session's own row.
 */
export type MfaClaimSource = 'inherit-satisfied' | 'passkey' | 'evaluate';

export async function buildSessionClaims(input: {
    userId: string;
    tenantId: string | null;
    /** The EXTERNAL `UserSession.sessionId` claim, not the row id. */
    userSessionId: string;
    /** See `MfaClaimSource`. No default, deliberately. */
    mfa: MfaClaimSource;
}): Promise<JWT | null> {
    const dbUser = await prisma.user.findUnique({
        where: { id: input.userId },
        select: {
            email: true,
            acceptedTermsAt: true,
            acceptedTermsVersion: true,
            accessGrantedAt: true,
            ageConfirmedAt: true,
        },
    });
    if (!dbUser?.email) return null;

    const token: JWT = {
        email: dbUser.email,
        sub: input.userId,
        userId: input.userId,
        userSessionId: input.userSessionId,
        // The consent gate (P3.1 / #1376) reads `termsPending === true`, and an
        // ABSENT claim reads as not-pending — deliberately, so sessions minted
        // before that shipped are not locked out mid-session. That default is
        // right for an old cookie and WRONG for a token minted now: every
        // hand-minted session came through here without the claim, so SSO, the
        // native exchange, the webview adopt and every token refresh produced a
        // credential the gate could not hold. A session that refreshes while
        // pending lost the hold 15 minutes after sign-in.
        //
        // Set here rather than at each of those call sites because this is the
        // single producer — the same argument that keeps `memberships` out of
        // `POST /api/auth/token`. It costs no extra query: the row is already
        // being read for the email.
        //
        // No try/catch, unlike the `jwt` callback: a read failure propagates
        // and the caller refuses to mint. That is stricter than holding at the
        // consent page, and strictness is affordable on a path with no session
        // yet — there is nobody to lock out of their own account.
        termsPending: isTermsPending(dbUser),
        // #3463, the same argument: present on every hand-minted token (the
        // phone's exchange, Apple, refresh), a pure function of the row.
        accessPending: await isAccessPending(prisma, input.userId, dbUser.accessGrantedAt),
        // OD33, the same argument: every hand-minted token (the phone's
        // exchange, Apple, refresh) carries the claim, so a native session is
        // asked at its next refresh once the flag is on — not only at a fresh
        // web sign-in.
        agePending: await isAgeConfirmationPending(input.userId, dbUser.ageConfirmedAt),
        // Present, never absent — see `MfaClaimSource`. The same argument the
        // comment above makes for `termsPending` applies here and was missed:
        // this is the single producer, every hand-minted session comes through
        // it, and an absent claim passes a `=== true` gate. The difference is
        // that `termsPending` is a pure function of the row above and so is
        // safe to recompute on every refresh, while re-evaluating MFA on a
        // freshly-minted token produces a claim that can never clear.
        mfaPending: false,
    };

    // The single producer. Sets userId, sessionVersion, uiLanguage,
    // memberships(+Truncated), orgMemberships(+Truncated), and the primary
    // tenantId/tenantSlug/role.
    await applyMembershipClaims(token, input.userId);

    // AFTER membership claims, because the effective tenant is resolved there
    // and the policy is per tenant.
    if (input.mfa === 'evaluate') {
        const { resolveMfaRequirement } = await import('@/lib/auth/mfa-requirement');
        const effectiveTenantId =
            typeof token.tenantId === 'string' ? token.tenantId : input.tenantId;
        const requirement = await resolveMfaRequirement({
            userId: input.userId,
            tenantId: effectiveTenantId,
        });
        // A check that could not complete holds the session only when the
        // tenant asked for that. Same direction as the sign-in path: refusing
        // by default would disable sign-in for every tenant whenever the
        // settings read hiccups.
        if (requirement.required || (requirement.dependencyFailure && requirement.failClosed)) {
            token.mfaPending = true;
        }
        if (requirement.failClosed) token.mfaFailClosed = true;
        if (requirement.dependencyFailure && requirement.failClosed) {
            token.error = 'MfaDependencyFailure';
        }
    }

    // Preserve the session's own tenant when the user is a member of it, so a
    // native client stays on the tenant it signed in against rather than being
    // silently moved to the oldest membership.
    if (input.tenantId) {
        const match = (token.memberships ?? []).find(
            (m) => m.tenantId === input.tenantId,
        );
        if (match) {
            token.tenantId = match.tenantId;
            token.tenantSlug = match.slug;
            token.role = match.role;
        }
    }

    return token;
}

export async function auth(): Promise<Session | null> {
    // Cookie FIRST, and if one resolves this returns exactly what it always
    // did — the web client's behaviour is bit-for-bit unchanged.
    const cookieSession = await getServerSession(authOptions);
    // A revoked (or otherwise flagged) cookie session is NO session (#3200).
    //
    // The `jwt` callback runs on every `getServerSession` call and sets
    // `error: 'SessionRevoked'` when the `UserSession` row is revoked or
    // `sessionVersion` moved — but in the App Router a one-argument
    // `getServerSession` DISCARDS the rewritten cookie, and the Edge, the only
    // other reader, decodes the cookie as it stands. So the flag was computed
    // and thrown away on every request, and a password change, an admin
    // revoke or a concurrency eviction left a stolen cookie working until the
    // JWT's own 14-day expiry. Refusing here covers every handler and server
    // component, because they all reach `auth()`.
    //
    // It falls through to the bearer path rather than returning null, so a
    // request that ALSO carries a live native credential is judged on that.
    if (cookieSession && !cookieSession.error) return cookieSession;

    // Native bearer fallback.
    //
    // `getToken()` already accepts an `Authorization: Bearer` header, so
    // middleware authorises a bearer today; `getServerSession()` does NOT —
    // it reads `sessionStore.value`, i.e. cookies only. Without this fallback a
    // bearer clears the Edge and then 401s at every `/api/t/**` handler via
    // requirePermission -> getTenantCtx -> getSessionOrThrow -> auth().
    //
    // That divergence lands precisely on the case the native-auth work must
    // preserve: `checkTenantAccess` returns 'allow' when `membershipsTruncated`
    // and defers to the DB-backed server gate — which, under a bearer, would
    // have no principal to defer TO.
    //
    // Lazy import so the Edge/middleware bundle never pulls it in.
    const { resolveBearerSession } = await import('@/lib/auth/native/bearer-principal');
    return resolveBearerSession();
}

// Re-export `getServerSession` for ergonomics.
export { getServerSession };
