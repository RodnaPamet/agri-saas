import { auth } from '@/auth';
import prisma from '@/lib/prisma';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedForbidden } from '@/lib/errors/types';
import { parseBottomTabOrder } from '@/lib/account/bottom-tabs';
import { appPermissionsFor, wirePermissionsFor } from '@/lib/tenant-context';
import { hasPermission } from '@/lib/security/permission-middleware';
import { env } from '@/env';
import { resolveFlags } from '@/lib/feature-flags';
import { AGE_CONFIRMATION_FLAG } from '@/lib/legal/age';
import { aiConsentState } from '@/lib/legal/ai-consent';
import { voiceConsentState } from '@/lib/legal/voice-consent';
import { resolveObjectionRoute } from '@/app-layer/usecases/statement-body';
import {
    DELETION_GRACE_DAYS,
    subjectMayCancelErasure,
} from '@/app-layer/usecases/account-erasure';

export const GET = withApiErrorHandling(async () => {
    const session = await auth();
    if (!session?.user) {
        return jsonResponse({ error: 'Unauthorized' }, { status: 401 });
    }

    const user = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: {
            id: true,
            email: true,
            name: true,
            // The effective avatar, on the query this handler ALREADY runs —
            // see `avatarUrl` below for why one column answers all three cases.
            image: true,
            bottomTabOrder: true,
            // #2941 — the 07:15 channel-digest opt-in, on the query this
            // handler ALREADY runs. The write is `PUT
            // /api/account/channel-digest`, which has no GET of its own for
            // the `bottom-tabs` reason: a settings switch should not need a
            // second round-trip before it can be drawn.
            channelDigestOptIn: true,
            // «Напомняне за ЕПОРД» (#3654), for the switch in «Профил».
            epordReminderEnabled: true,
            // «Видяно» in direct messages (OD19), for the switch in «Профил».
            readReceiptsEnabled: true,
            // OD33 — the 18+ declaration, same query.
            ageConfirmedAt: true,
            // AI consent (App Store 5.1.2(i)), same query.
            aiConsentAt: true,
            aiConsentVersion: true,
            aiExtraDataConsentAt: true,
            aiExtraDataConsentVersion: true,
            // The voice agreement (#3902), same query.
            voiceConsentAt: true,
            voiceConsentVersion: true,
            // P5.6b / agrent-ios — the pending-deletion state, on the query
            // this handler ALREADY runs, so the field costs no extra round
            // trip. See `deletion` in the response for why it lives here
            // rather than on `/api/account/profile`.
            deletionRequestedAt: true,
            // #1671 — WHO asked, which decides whether the 403 below may offer
            // a cancel. Same query; no extra trip.
            deletionRequestedBy: true,
            // #1667 — the other two signals `subjectMayCancelErasure` reads.
            // This route had neither, so once `cancelAccountDeletion` grew a
            // `terminatedAt` refusal the 403 went on offering a cancel the
            // server would not honour. Selected here rather than derived,
            // because the whole point of the shared predicate is that the
            // route does not get to decide which signals matter.
            terminatedAt: true,
            pseudonymisedAt: true,
            // P5.9 / #1652 — likewise on the query this handler ALREADY runs.
            // See the refusal below for why it is read here and not through
            // `isAccountSuspended`.
            suspendedAt: true,
            tenantMemberships: {
                // `tenant: { deletedAt: null }` is #1389. Without it this
                // handler could name a SOFT-DELETED farm as the caller's
                // current one: removing a tenant sets only `Tenant.deletedAt`
                // and deliberately leaves memberships ACTIVE, so a removed
                // farm still has live memberships pointing at it.
                //
                // Every other consumer already filtered it — the JWT claims
                // (`auth.ts:192`), the tenant picker, the tenant resolver, the
                // portfolio and the org listing — and `deleteTenantUnderOrg`'s
                // docblock asserts the tenant "becomes inaccessible
                // immediately, everywhere". This was the one place that did
                // not, and it is the payload every client parses.
                //
                // The native client reads this for the starting farm on a
                // first sign-in (agrent-ios#180), so before this a person
                // whose oldest membership was to a removed farm opened it and
                // met 404s on every screen. `tenant: null` now, which is what
                // the comment below already says `null` means.
                where: { status: 'ACTIVE', tenant: { deletedAt: null } },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                take: 1,
                select: {
                    role: true,
                    // For `canExport`, which a custom role can switch.
                    customRole: { select: { baseRole: true, permissionsJson: true } },
                    tenant: { select: { id: true, name: true, slug: true } },
                },
            },
        },
    });

    // P5.9's suspension check, which this route was OUTSIDE (#1652).
    //
    // `getSessionOrThrow` is where P5.9 put the check, and all three ctx
    // resolvers reach it — but this route calls `auth()` directly, so it sat
    // outside the only caller `isAccountSuspended` had. Found by the native
    // client while building the deletion-recovery screen, and the consequence
    // was precisely the shape worth fixing: a TERMINATED person — suspended
    // AND erasure-pending — could sign in, get 200 with `deletion` set, be
    // shown «Възстанови профила», and then have the cancel refused with 403.
    // A recovery screen offering an action the server would never honour.
    //
    // **Read off the row above rather than through `isAccountSuspended`**, and
    // that is not a shortcut. This is the LAUNCH request, and
    // `auth-me-avatar-url.test.ts` pins it at ONE query with a docblock
    // predicting that "a later 'let me just check whether the object is really
    // there' would add a query and fail here" — which is exactly what calling
    // the helper did, on a mechanism that docblock did not anticipate. The
    // helper's cache exists to spare a Postgres read on routes that do not
    // already do one; this route must read the `User` row regardless, so the
    // cache saves nothing and the column is authoritative rather than up to
    // 30s stale. It also inherits P5.9's fail-CLOSED direction for free: a
    // request that cannot read this row cannot answer at all.
    //
    // **`codedForbidden`, the SAME throw `getSessionOrThrow` uses**, and that
    // matters more than it looks. Returning a bare `{ error:
    // 'ACCOUNT_SUSPENDED' }` here — which is what this route's own 401 does —
    // would make `/me` the one suspension refusal in the API shaped unlike
    // every other, so a client would need two decoder paths for one condition.
    // The #1228 breaking-change gate caught it: the bare form REPLACED the
    // documented envelope on this route's 403, and it scored 38 breaking
    // entries against the base, led by `error.code` being removed. Throwing
    // leaves the documented contract untouched.
    //
    // 403 and not 401: a suspended person must be told their account is
    // suspended, not that they are signed out, which sends them to a login
    // page that signs them back in and refuses again. No prose rides along —
    // `no-server-authored-user-copy` holds thrown sentences on a downward
    // ratchet and the client renders the code.
    //
    // The nine other routes that resolved a session with a bare `auth()` are
    // FIXED (#1652, closed by #1658 — `src/lib/auth/session-gate.ts`), and the
    // direct-`auth()` count under `src/app/api` is now held at zero by
    // `api-routes-resolve-sessions-through-the-gate.test.ts`. This route is in
    // that guard's allowlist on purpose: it reads `suspendedAt` off the
    // `findUnique` it already runs, where the gate would cost a second lookup.
    // Removing the check below therefore has to remove the allowlist entry too,
    // which is what keeps the exemption honest.
    // An ERASED account is refused the same way (2026-12-22): its `User` row
    // survives erasure on purpose, so a credential minted before it would
    // otherwise resolve here. The same rule as `isAccountSuspended`. No
    // `erasesAt` rides along — there is nothing left to stop.
    if (user?.suspendedAt || user?.pseudonymisedAt) {
        // The 403 carries `erasesAt` ONLY when the pending erasure is one the
        // person may actually stop (#1671, owner ruling 2026-10-12).
        //
        // Why conditional and not simply "when a deletion is pending": an
        // erasure `cancelAccountDeletion` will refuse means handing the person
        // a date for an action the server will not honour, and `erasesAt` is
        // what the phone turns into a «stop the deletion» button.
        //
        // This condition is NOT spelled here. It was, twice, and both times a
        // new refusal signal reached the usecase and missed this route — the
        // initiator in #1671, then `terminatedAt` in #1667. So the rule is one
        // exported function that the usecase itself enforces through, and
        // `tests/guards/erasure-cancellability-has-one-rule.test.ts` holds
        // this route to calling it rather than re-deriving it. Found by
        // agrent-ios both times, on PRs whose checks were green.
        const cancellable = subjectMayCancelErasure(user);
        // How to object, for the phone's suspended screen (#3863): the same
        // answer `/suspended` renders. `objectionAddress` is the operator's own
        // published contact point (`/dsa-contact`), never a person's address.
        // Nothing is said when nobody would read an objection, or to an erased
        // account, which has no decision left to look at again.
        const objection = resolveObjectionRoute();
        const params = {
            ...(cancellable && !user.pseudonymisedAt && user.deletionRequestedAt
                ? {
                      erasesAt: new Date(
                          user.deletionRequestedAt.getTime() +
                              DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000,
                      ).toISOString(),
                  }
                : {}),
            ...(user.pseudonymisedAt || objection.via === 'none'
                ? {}
                : objection.via === 'write'
                  ? { objection: 'write', objectionAddress: objection.address }
                  : { objection: 'reply' }),
        };
        throw codedForbidden(
            'ACCOUNT_SUSPENDED',
            // #1677 — the fallback was the code itself.
            'Your account is suspended.',
            Object.keys(params).length > 0 ? params : undefined,
        );
    }

    const membership = user?.tenantMemberships[0];

    // Flags resolved FOR THIS USER, on the launch request the client already
    // makes. Cohort-gated flags are therefore already narrowed — a client never
    // sees a flag that is enabled for someone else, so it cannot accidentally
    // render a surface it is not in the cohort for.
    /**
     * Is this caller an admin of the PLATFORM tenant — #1587 (e).
     *
     * ## Why it cannot be read off `membership` above
     *
     * That query is `take: 1` ordered by `createdAt: 'asc'`, so it returns the
     * caller's OLDEST active membership. A superuser who also farms would have
     * their own farm there and the platform tenant nowhere in the payload, so
     * deriving the flag from it would be false for exactly the person it exists
     * for. It needs its own lookup, by slug.
     *
     * ## It is a UI HINT, never a capability
     *
     * Nothing is authorised by this field. Every platform surface stays gated
     * server-side by `requirePermission('admin.manage')` plus
     * `assertPlatformSupport`, which 404s rather than 403s so the console does
     * not announce itself to other tenants. A client that forged `true` would
     * see a «Цени» button and a 404 behind it.
     *
     * What it buys is the opposite problem: without it no client can tell who
     * is superuser, so the phone would have to render the entry for everyone
     * and let most farmers discover a dead end.
     *
     * ## The permission is derived the way the GATE derives it
     *
     * `appPermissionsFor` + `hasPermission(..., 'admin.manage')` — the same two
     * calls `requirePermission` ends in, including a custom role's
     * `permissionsJson`. A role allowlist here would be a second definition of
     * "admin" and would drift from the first the day a custom role is given
     * `admin.manage`.
     *
     * ## No query at all when the console does not exist
     *
     * `PLATFORM_TENANT_SLUG` is unset in production today, and while it is
     * unset `assertPlatformSupport` 404s for everyone — so there is nothing to
     * ask. Skipping the lookup keeps the launch request's cost unchanged until
     * the var is set, and makes the flag fail CLOSED for the same reason the
     * gate does.
     */
    const platformSlug = env.PLATFORM_TENANT_SLUG?.trim();
    const platformMembership = platformSlug
        ? await prisma.tenantMembership.findFirst({
              where: {
                  userId: session.user.id,
                  status: 'ACTIVE',
                  tenant: { slug: platformSlug, deletedAt: null },
              },
              select: {
                  role: true,
                  customRole: { select: { baseRole: true, permissionsJson: true } },
              },
          })
        : null;
    const platformAdmin = platformMembership
        ? hasPermission(appPermissionsFor(platformMembership), 'admin.manage')
        : false;

    const featureFlags = await resolveFlags(session.user.id ?? null);

    return jsonResponse({
        user: {
            id: user?.id,
            email: user?.email,
            name: user?.name,
            /**
             * The caller's EFFECTIVE avatar, or `null` for none (#1299).
             *
             * A STRAIGHT PROJECTION of `User.image` — no fallback chain, no
             * existence check, no second query. The issue asked for "the
             * uploaded avatar route if one exists, else `User.image`, else
             * null"; those three cases are already collapsed into this one
             * column by the write path, so walking them here would be a second
             * implementation of a decision `src/lib/account/avatar.ts` has
             * already made:
             *
             *   uploaded  — `uploadOwnAvatar` writes `avatarServeUrl(userId)`,
             *               i.e. `/api/account/avatar/<id>`, INTO `User.image`
             *               (pinned by tests/unit/account-avatar.test.ts);
             *   OAuth     — the PrismaAdapter stores the provider's photo URL
             *               there at first sign-in;
             *   neither   — `removeOwnAvatar` clears it to `null`, and a user
             *               who never had one never had a value.
             *
             * That matters for COST as much as for correctness: `/api/auth/me`
             * is the launch request every client makes, and `image` rides the
             * `findUnique` above. A storage `head` probe per launch to decide
             * between two URLs would buy nothing — the column already says
             * which one it is.
             *
             * RETURNED AS STORED, deliberately: relative for an uploaded
             * avatar, ABSOLUTE and third-party for a provider photo. The
             * clients resolve the two shapes differently (and must not send a
             * bearer to someone else's CDN), so absolutising here would hide
             * which host is about to be contacted. The `avatarUrl` description
             * in `account.paths.ts` is where that contract is written down.
             *
             * Read from the DATABASE rather than from the session, so it is
             * current the moment an upload lands — `session.user.image` comes
             * from the token's `picture` claim, minted at sign-in and stale
             * until the session refreshes.
             */
            avatarUrl: user?.image ?? null,
            // `null` means "no active membership", which is exactly what the
            // adjacent `tenant: null` already says. It must NOT fall back to a
            // real role: READER carries real grants (`view` on evidence/tasks/
            // reports/knowledge plus evidence `download`), so a fallback answers
            // "who am I" with view access for a principal who has none, and a
            // role with no tenant has no referent anyway. The live gates are RLS,
            // `requirePermission` and the middleware tenant check — none read this
            // field — so this is contract honesty, not the authorization boundary.
            role: membership?.role ?? null,
            /**
             * The coarse permission tier for the membership above (#1768).
             *
             * ## What this replaces, and why it is not new authority
             *
             * `agrent-ios` was mirroring this server's role ladder on the
             * client to decide whether to render a write control — it knew
             * MECHANISATOR was out and asked whether READER was too (it is).
             * A second copy of an authorisation rule drifts the moment a
             * role's level changes, and a drift in the PERMISSIVE direction
             * shows a farmer a button whose request is refused after they have
             * typed a treatment into it.
             *
             * Every value but one is a pure function of `role`, which this
             * payload returns one line up; what it removes is the client's need
             * to reimplement the mapping. `canExport` is the exception: it is
             * the resolved `reports.export`, custom role included, because that
             * is what the export gate asks. It says only what the caller may do.
             *
             * ## ADVISORY, never the authority
             *
             * It decides whether to draw a control. It does not decide whether
             * a write is allowed — `assertCanWrite` does, and a client acting
             * on a cached `canWrite: true` after a role change is told why by
             * `WRITE_FORBIDDEN_FOR_ROLE` (#1767). The two shipped together for
             * that reason: an advisory hint is only safe when the refusal it
             * mispredicts is legible.
             *
             * ## The WHOLE object, not a curated subset
             *
             * `wirePermissionsFor`' output verbatim. #1768 named four fields;
             * this returns all five, because a hand-picked subset is a second
             * list to maintain and drifting lists are the defect being fixed.
             * A tier added server-side appears here automatically.
             *
             * ## `null`, not a set of falses
             *
             * Same rule as `role` above and for the same reason. A role with
             * no tenant has no referent, so neither does its permission tier;
             * an all-false object would read as "you are permitted nothing"
             * where the truth is "you have no farm" — and the adjacent
             * `tenant: null` already says which. Costs no query of its own: the
             * values are computed from what the membership select returned.
             */
            permissions: membership ? wirePermissionsFor(membership) : null,
            // Bottom-row arrangement, returned here so a client can draw its
            // tab bar from the launch request it already makes rather than a
            // second round-trip. `null` means "never chosen, use the default";
            // `[]` means deliberately cleared. It is a PREFERENCE — resolve it
            // against the surfaces the member may reach on every render.
            bottomTabOrder: parseBottomTabOrder(user?.bottomTabOrder),
            // #2941 — whether the person receives the 07:15 channel digest.
            // ADDITIVE: true means they ALSO get a morning recap, never that
            // per-event pushes are suppressed. Batching instead is the
            // separate `UserNotificationPreference.delivery = DAILY_DIGEST`,
            // which is per (user, farm) where this is per user — so a client
            // must not render the two as one switch. That one is
            // `/api/account/notification-preferences`.
            //
            // Defaults to `false` on an absent row rather than `null`: the
            // column is NOT NULL with a `false` default, so there is no
            // "never chosen" state to represent, and a nullable field here
            // would invite a client to draw a third, unreachable one.
            channelDigestOptIn: user?.channelDigestOptIn ?? false,
            // ON unless the person turned it off (#3654); the column's own default.
            epordReminder: user?.epordReminderEnabled ?? true,
            // ON unless the person turned it off (OD19); the column's own default.
            readReceipts: user?.readReceiptsEnabled ?? true,
            // ADR 0003 — the bottom-bar trial is RETIRED (owner ruling
            // 2026-12-21). The field stays, always `null`, so a shipped iOS
            // build that still mirrors the trial reads "the normal bar"
            // rather than failing to decode. It is removed together with the
            // `User.navTrialLayout` column once no shipped client reads it.
            navTrialLayout: null,
            // OD33 — when this person declared they are 18 or older, or
            // `null` for an account that predates the declaration and has not
            // made it. A declaration, not a verified age.
            ageConfirmedAt: user?.ageConfirmedAt ? user.ageConfirmedAt.toISOString() : null,
            // Whether the Edge holds this account for the declaration RIGHT
            // NOW — computed live from the column and the SAME `featureFlags`
            // map returned below, so it cannot disagree with it. The session
            // claim of the same name is fixed at sign-in; this is what a
            // client reads after a flag flip or a foreground return. True ⇒
            // present the declaration and `POST /api/auth/confirm-age`.
            agePending: user?.ageConfirmedAt == null && featureFlags[AGE_CONFIRMATION_FLAG] === true,
            // AI consent (App Store 5.1.2(i); owner ruling 2026-12-21). ADDITIVE:
            // an older client ignores it. `required: true` ⇒ show the one-time
            // screen naming `provider`, then `POST /api/account/ai-consent`
            // with `currentVersion`; until then every AI route answers
            // 403 `AI_CONSENT_REQUIRED`, which is the actual gate.
            aiConsent: aiConsentState(user),
            // The voice agreement (#3902). ADDITIVE, same shape and same use:
            // `required: true` ⇒ ask before recording, then
            // `POST /api/account/voice-consent` with `currentVersion`.
            voiceConsent: voiceConsentState(user),
            /**
             * A pending account deletion, or `null` (P5.6b, #1597).
             *
             * HERE rather than on `/api/account/profile`, at the native
             * client's request and for a better reason than I had: the phone
             * reads `/api/auth/me` right after every sign-in — before the
             * first screen is shown — and again on every return to the
             * foreground, and it never reads `/api/account/profile`. So this
             * is the one read guaranteed at the moment the recovery screen
             * needs it.
             *
             * `erasesAt` is computed from the SAME constant the sweep uses, so
             * the date a person is shown and the date their data goes cannot
             * disagree. The client renders it and derives nothing.
             *
             * `null` means nothing pending, and an ABSENT key means the same —
             * the client treats them alike, so an older server cannot lock
             * anyone into a recovery screen. The already-erased case needs no
             * field: nobody can sign in to see one.
             */
            deletion: user?.deletionRequestedAt
                ? {
                    requestedAt: user.deletionRequestedAt.toISOString(),
                    erasesAt: new Date(
                        user.deletionRequestedAt.getTime()
                        + DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000,
                    ).toISOString(),
                }
                : null,
        },
        tenant: membership?.tenant ?? null,
        /**
         * #1587 (e) — lets a client show the platform console's entry («Цени»)
         * only to the platform tenant's admins. A HINT for rendering, not a
         * grant: see the derivation above.
         */
        platformAdmin,
        /**
         * Runtime feature flags, already resolved for this caller.
         *
         * An ABSENT key means OFF. Do not treat a missing key as a default-on:
         * the whole point of the rail is that a surface nobody has enabled is
         * invisible, and the global kill switch (`FEATURE_FLAGS_FORCE_OFF`)
         * answers with an EMPTY OBJECT rather than a set of falses — so
         * "no keys at all" is a legitimate state meaning everything is off.
         *
         * Re-read it; do not cache across sessions. The server caches the table
         * for 30s, which is the propagation bound for a flip.
         */
        featureFlags,
    });
});
