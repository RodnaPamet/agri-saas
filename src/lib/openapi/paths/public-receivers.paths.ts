/**
 * Every remaining ANONYMOUS surface — the invite flow and the signed
 * receivers (#3080).
 *
 * Seven paths, eight operations, and not one of them can be authenticated by
 * the Edge. `getToken()` understands only a NextAuth cookie, so each is in
 * `PUBLIC_PATH_PREFIXES`/`_EXACT` **and** authenticates itself in the handler —
 * the Epic C.1a/b/c contract, where both halves are required. #1745 is what an
 * argued-public route that was never added costs (an Art 16 notice form that
 * 401ed for seven weeks); an opened prefix with no handler check is the
 * inverse.
 *
 * Measured by CALLING `isPublicPath` over the whole remaining undocumented
 * set, not by reading the prefix list.
 *
 * ── FOUR WAYS TO AUTHENTICATE WITHOUT A SESSION, ON ONE SURFACE ──
 *
 *   | path | credential |
 *   |---|---|
 *   | `/api/invites/{token}*` | a single-use token in the PATH |
 *   | `/api/staging/seed` | a shared secret in `x-seed-token` |
 *   | `/api/stripe/webhook` | a provider signature over the raw body |
 *   | `/api/storage/av-webhook` | our own HMAC over the raw body |
 *   | `/api/webhooks/resend` | a svix signature triple over the raw body |
 *
 * ── THE RAW BODY IS THE SIGNED INPUT ──
 *
 * All three webhook receivers read `req.text()` and verify BEFORE parsing,
 * because the signature covers the bytes and any reserialisation invalidates
 * it. A client cannot re-send a pretty-printed copy of a payload and expect it
 * to verify.
 *
 * All three are bare `POST` exports **outside `withApiErrorHandling`**, which
 * is deliberate rather than an oversight: that wrapper applies the mutation
 * rate limiter, and throttling a provider's delivery feed would drop exactly
 * the notifications these endpoints exist to receive. The provider controls
 * the volume, not a caller we are defending against. The consequence is that
 * these operations do NOT carry the shared coded error envelope — each
 * answers its own raw `{ error: ... }` shape.
 *
 * ── THE SAME FOUR CONDITIONS GET FOUR DIFFERENT STATUSES ──
 *
 * This is the thing to read before writing a client or an alert against them:
 *
 *   | condition | stripe | av-webhook | resend |
 *   |---|---|---|---|
 *   | signature wrong or absent | **400** | **401** | **401** |
 *   | our secret not configured | n/a | **500** (production) | **503** |
 *   | body unparseable | 400 | 400 | **200**, `ignored` |
 *   | processing failed | 500 | 500 | 500 |
 *
 * Two of those are worth dwelling on.
 *
 * **`no-secret` is 503 on resend and 500 on the AV hook**, for the same
 * underlying state. The resend route argues the case explicitly — a missing
 * secret means "this deployment has not configured the feed" while a bad
 * signature means "something is posting that cannot sign", and collapsing them
 * would hide an unconfigured endpoint behind what looks like an attack. The AV
 * hook predates that reasoning and answers 500. Both fail CLOSED in
 * production, which is the part that matters; the status differs, and an alert
 * keyed on 5xx will see one and not the other.
 *
 * **Resend answers 200 to a payload it could not parse**, carrying
 * `ignored: 'unparseable'`. That is not laxity: a 4xx makes svix retry, and a
 * retry cannot fix a body that will not parse — it just repeats forever. The
 * same reasoning makes the integration-webhook receiver (documented
 * separately) answer 200 when PROCESSING fails. Stripe and the AV hook take
 * the other branch and answer 400/500, so a provider retries. **There is no
 * single retry contract across this API's receivers**, and the status is what
 * drives the provider's behaviour.
 *
 * ── A DEV BYPASS THAT FAILS CLOSED IN PRODUCTION ──
 *
 * With no `AV_WEBHOOK_SECRET`, the AV hook processes the payload UNVERIFIED
 * and logs a warning — but only outside production, where the same state is a
 * 500. So a local run needs no secret and a deployed one cannot proceed
 * without it. Read the branch, not the absence: "it worked on my machine" here
 * means "I was not authenticating".
 *
 * ── THE INVITE FLOW IS THE TENANT MIRROR OF THE ORG ONE ──
 *
 * Same three paths, same anti-enumeration 410, same cookie handoff — and
 * deliberately a DIFFERENT cookie name (`inflect_invite_token` versus
 * `inflect_org_invite_token`) so somebody holding both kinds of invite does
 * not lose one to the other.
 *
 * Three differences from the org flow that a client will notice:
 *
 *  1. **The redeem reports no provisioning.** An org invite can make somebody
 *     an ORG_ADMIN, which fans AUDITOR memberships into every farm, so that
 *     response carries a `provisioned` object. A tenant invite grants one
 *     membership in one farm, so there is nothing to report.
 *  2. **`accept-redirect` here now mirrors the org sibling** — POST redeems,
 *     GET 303s to the invite page (#3347). It was GET-ONLY, and the GET was
 *     the LIVE accept path: the invite page linked to it and the post-sign-in
 *     `callbackUrl` returned to it, which is why this route's fix needed the
 *     page's accept control to become a form in the same change. Measured
 *     first — 12 tenant invites, 7 accepted, against zero of either for the
 *     organization sibling, so the redemptions that actually happen go
 *     through here.
 *  3. The preview names a FARM (`tenantName`/`tenantSlug`) rather than an
 *     organization.
 *
 * **Every "not redeemable" state is one 410.** Expired, revoked, already
 * accepted and never-existed are indistinguishable, so a token is not an
 * enumeration oracle — and the preview deliberately proceeds for a SUSPENDED
 * account, because reading what you were sent discloses nothing and refusing
 * there would conceal rather than prevent. The POST is where the refusal is,
 * and it leaves the invite PENDING rather than consuming it, so it still works
 * after a lift. That refusal is recorded in the moderation chain and is the
 * only durable trace: the token is consumed or deleted later and a refusal
 * leaves nothing else behind.
 *
 * ── `start-signin` KEEPS THE TOKEN OUT OF THE REFERRER ──
 *
 * The invite page links here rather than to `/login` directly, so the token is
 * never in a URL after the OAuth round-trip. The whole effect is a `Set-Cookie`
 * a scripted client cannot act on, so **a non-browser client should call
 * `POST /api/invites/{token}` instead**, which does the same work and answers
 * JSON.
 *
 * ── `/api/staging/seed` REFUSES IN PRODUCTION, AND IS DESCRIBABLE BECAUSE OF
 *    HOW ──
 *
 * It answers **403** with a plain message when `NODE_ENV` is production — a
 * documented, explicable refusal, which is why it is described here while
 * `/api/docs` (which hard-404s in every deployed environment and serves no API
 * resource) is exempted instead. The discriminator is the SHAPE of the answer,
 * not merely that it is unavailable.
 *
 * Its token lives in `x-seed-token` and a wrong one is a 401; an unset
 * `STAGING_SEED_TOKEN` is a 503, which is the same unconfigured-versus-unauthorized
 * distinction the resend hook makes and the platform-admin gate makes.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { op, NO_AUTH } from './helpers';

const TAGS = ['Public receivers'];

const TokenParams = z.object({
    token: z.string().openapi({
        description:
            'The invite token from the emailed link. It is in the PATH, so it reaches '
            + 'access logs and browser history; it is single-use and burned on the first '
            + 'successful redemption.',
    }),
});

export function registerPublicReceiverPaths(registry: OpenAPIRegistry): void {
    // ── The tenant invite flow ───────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/invites/{token}',
        operationId: 'previewTenantInvite',
        summary: 'Preview a farm invite',
        description:
            'What the invite landing page calls before the invitee has signed in. '
            + 'Anonymous-friendly and it authenticates nothing.\n\n'
            + '**Every unusable state is the same 410** — expired, revoked, already '
            + 'accepted and never-existed are indistinguishable, so the token is not an '
            + 'enumeration oracle. Code `GONE`.\n\n'
            + 'Deliberately proceeds for a SUSPENDED account: this is a read of an invite '
            + 'the person was sent, it is already enumeration-safe, and hiding it would '
            + 'conceal what they are being told about rather than stop them acting on it. '
            + 'The POST is where the refusal lives.\n\n'
            + 'With a session, `matchesSession` says whether the signed-in address is the '
            + 'invited one — which is what lets the page warn before the redeem fails.',
        tags: TAGS,
        security: NO_AUTH,
        params: TokenParams,
        success: {
            status: 200,
            description: 'The invite is redeemable.',
            schema: z.object({
                tenantName: z.string(),
                tenantSlug: z.string(),
                role: z.string(),
                expiresAt: z.string().datetime(),
                matchesSession: z.boolean().openapi({
                    description:
                        "Whether the current session's email is the invited one. False with "
                        + 'no session at all, so it is not a sign-in check.',
                }),
            }),
        },
        extraResponses: {
            410: {
                description:
                    'Not redeemable, and deliberately not saying which of the four reasons '
                    + 'applies. Code `GONE`.',
            },
            429: {
                description:
                    'Rate limited per IP — the preview shares the redeem budget, so a '
                    + 'brute-force over tokens is bounded.',
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/invites/{token}',
        operationId: 'redeemTenantInvite',
        summary: 'Redeem a farm invite',
        description:
            'The JSON way in, and what a non-browser client should use. Requires a '
            + 'session; the signed-in email must be the invited one.\n\n'
            + '**Refused for a suspended account**, before the token is touched, so the '
            + 'invite is left PENDING and still works after a lift. Without that refusal a '
            + 'suspended person could join a SECOND farm and carry on there under a fresh '
            + 'membership. The refusal is recorded in the moderation chain and that record '
            + 'is the only durable trace — this token is consumed or deleted later, and a '
            + 'refusal leaves nothing else.\n\n'
            + 'Reports no provisioning object, unlike the organization sibling: a farm '
            + 'invite grants one membership in one farm, so there is nothing to fan out.\n\n'
            + '**A membership gained this way is invisible to the Edge until the token '
            + 're-mints**, because the gate reads the `memberships` JWT claim rather than '
            + 'the database. A client that offers the new farm immediately must re-mint '
            + 'the session first.',
        tags: TAGS,
        security: NO_AUTH,
        params: TokenParams,
        success: {
            status: 200,
            description: 'Redeemed. The caller is now a member of this farm.',
            schema: z.object({
                tenantId: z.string(),
                slug: z.string(),
                role: z.string(),
            }),
        },
        extraResponses: {
            401: { description: 'No session. You must be signed in to accept an invite.' },
            403: {
                description:
                    '`ACCOUNT_SUSPENDED`. The invite is left pending, and the refusal is '
                    + 'recorded.',
            },
            429: { description: 'Rate limited per IP.' },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/invites/{token}/start-signin',
        operationId: 'startTenantInviteSignin',
        summary: 'Stash the invite token in a cookie, then send the user to sign in',
        description:
            'A BROWSER step. The invite page links here rather than to `/login` directly '
            + 'so **the token is never in a URL or a referrer header after the OAuth '
            + 'round-trip**; NextAuth\'s sign-in callback reads the cookie afterwards and '
            + 'redeems.\n\n'
            + 'Cookie: `inflect_invite_token`, HttpOnly (so script cannot exfiltrate it), '
            + 'SameSite=Lax (so it survives the top-level OAuth redirect), Secure in '
            + 'production, 10 minutes, path `/` (so the callback under `/api/auth/*` can '
            + 'see it). Single-use in effect, because the redeem burns the token — a '
            + 'leaked cookie is worthless once the invite is consumed.\n\n'
            + 'The name differs from the organization flow\'s cookie on purpose, so '
            + 'somebody holding both kinds of invite does not lose one to the other.\n\n'
            + 'The whole effect is a `Set-Cookie` a scripted client cannot act on. **Use '
            + '`POST /api/invites/{token}` instead** if you are not a browser.',
        tags: TAGS,
        security: NO_AUTH,
        params: TokenParams,
        success: {
            status: 307,
            description: 'Redirect to `/login`, carrying the invite cookie. No body.',
        },
    });

    for (const method of ['get', 'post'] as const) {
        op(registry, {
            method,
            path: '/api/invites/{token}/accept-redirect',
            operationId: method === 'get'
                ? 'acceptTenantInviteRedirect'
                : 'acceptTenantInvitePost',
            summary: method === 'get'
                ? 'Send an invite link to the page that can accept it'
                : 'Redeem a farm invite and redirect into it',
            description: method === 'get'
                ? 'A `303` to `/invite/{token}`, and NOTHING else — it does not redeem, '
                    + 'since #3347.\n\n'
                    + 'This route was GET-ONLY and the GET was the live accept path: the '
                    + 'invite page linked to it, and `/login?callbackUrl=` returned here '
                    + 'after sign-in. A browser prefetching that link on a signed-in '
                    + 'machine burned the token with nobody clicking, and the person then '
                    + 'met the error page for an invite they had just accepted. '
                    + 'Redemption needs the invitee\'s own session cookie, so no unfurl '
                    + 'bot or third party could trigger it — that is what kept this '
                    + 'hygiene rather than a vulnerability.\n\n'
                    + 'A 303 rather than a 307 deliberately: a 307 preserves the method, '
                    + 'which for a prefetched GET is the navigation being redirected away '
                    + 'from.'
                : 'The form-submit target for the invite page, and the only redeemer '
                    + '(#3347).\n\n'
                    + 'Every outcome is a redirect, including failure, because a browser '
                    + 'is what lands here and a JSON refusal would be rendered as JSON. '
                    + 'Read the `Location`, never the status: success goes to '
                    + '`/invite/accepted?farm={slug}`, which refreshes the session cookie '
                    + 'and then opens the farm, a '
                    + 'suspended account and any other failure go back to the invite page '
                    + 'with an `error` parameter, and no session goes to `/login` with a '
                    + '`callbackUrl`.\n\n'
                    + 'That parameter is a CLOSED SET of codes since #3348 — '
                    + '`INVITE_NOT_FOUND`, `INVITE_REVOKED`, `INVITE_EXPIRED`, '
                    + '`INVITE_ALREADY_ACCEPTED`, `INVITE_EMAIL_MISMATCH`, '
                    + '`ACCOUNT_SUSPENDED`, and `INVITE_REDEMPTION_FAILED` for anything '
                    + 'else. It carried `err.message` on the generic branch, English '
                    + 'developer prose the page printed verbatim, while the suspended '
                    + 'branch beside it had always sent a code.',
            tags: TAGS,
            security: NO_AUTH,
            params: TokenParams,
            success: {
                status: 303,
                description: method === 'get'
                    ? 'Redirect to `/invite/{token}`. No body, and no state change.'
                    : 'Redirect. The `Location` says whether it worked — '
                        + '`/invite/accepted?farm={slug}` on success, `/invite/{token}?error=<CODE>` on failure. No body.',
            },
            extraResponses: {
                307: {
                    description:
                        'No session: redirect to `/login` with a `callbackUrl` back here.',
                },
                429: { description: 'Rate limited per IP.' },
            },
        });
    }

    // ── Signed receivers ─────────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/stripe/webhook',
        operationId: 'receiveStripeWebhook',
        summary: 'Stripe event receiver',
        description:
            'Verifies the `stripe-signature` header over the RAW body — `req.text()`, '
            + 'never `req.json()`, because the signature covers the bytes and any '
            + 'reserialisation invalidates it.\n\n'
            + '**A missing or invalid signature is a 400, not a 401**, which differs from '
            + 'both sibling receivers. The failure message is echoed in the body, so a '
            + 'misconfigured endpoint secret is diagnosable from the response.\n\n'
            + 'A processing failure is a **500**, deliberately: Stripe retries on 5xx, and '
            + 'a billing event that was authentic but not applied must not be dropped. '
            + 'Contrast the integration-webhook receiver, which answers 200 on a '
            + 'processing failure precisely because a retry cannot fix a handler bug — '
            + 'these two surfaces made opposite calls, and the status is what the provider '
            + 'acts on.\n\n'
            + 'Outside `withApiErrorHandling`, so it carries no mutation rate limit and '
            + 'no coded error envelope: throttling a provider feed would drop the events '
            + 'this endpoint exists to receive.',
        tags: TAGS,
        security: NO_AUTH,
        headers: z.object({
            'stripe-signature': z.string().openapi({
                description: 'Required. Absent is a 400, same as invalid.',
            }),
        }),
        body: z.unknown().openapi({
            description:
                "A Stripe event envelope. Shape is Stripe's; the raw bytes are the signed "
                + 'input.',
        }),
        success: {
            status: 200,
            description: 'Authentic and handled.',
            schema: z.object({ received: z.literal(true) }),
        },
        extraResponses: {
            400: {
                description:
                    'Missing or invalid `stripe-signature`. Raw `{ error }` carrying the '
                    + 'verification failure, not the coded envelope.',
            },
            500: {
                description:
                    '`processing_failed` — the event was authentic and could not be '
                    + 'applied. A 5xx ON PURPOSE, so Stripe retries.',
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/storage/av-webhook',
        operationId: 'receiveAntivirusResult',
        summary: 'Antivirus scan result receiver',
        description:
            'Verifies an HMAC in `x-av-signature` over the raw body, compared in constant '
            + 'time. **A bad signature is a 401 here and a 400 on the Stripe hook** — same '
            + 'condition, different status.\n\n'
            + '**With no `AV_WEBHOOK_SECRET` the behaviour SPLITS by environment**: in '
            + 'production it is a 500 and nothing is processed (fail-closed), and outside '
            + 'production the payload is processed UNVERIFIED with a warning. So a local '
            + 'run needs no secret and a deployed one cannot proceed without it — read the '
            + 'branch rather than the absence, because "it worked locally" here means "I '
            + 'was not authenticating". Note the sibling resend hook calls this same state '
            + 'a 503 rather than a 500.\n\n'
            + '`status` must be one of `clean`, `infected`, `skipped`; anything else is a '
            + '400 naming the three. The file is addressed by `fileId` OR `pathKey`.\n\n'
            + 'An `infected` verdict marks the record FAILED and writes an audit entry — '
            + 'the bytes are already stored by then, which is safe only because every '
            + 'download path asks `isDownloadAllowed` on the way out.',
        tags: TAGS,
        security: NO_AUTH,
        headers: z.object({
            'x-av-signature': z.string().optional().openapi({
                description:
                    'HMAC over the raw body. Required whenever a secret is configured; '
                    + 'absent or wrong is a 401.',
            }),
        }),
        body: z
            .object({
                fileId: z.string().optional().openapi({
                    description: 'The `FileRecord` id. Supply this or `pathKey`.',
                }),
                pathKey: z.string().optional().openapi({
                    description: 'The object key, as an alternative to `fileId`.',
                }),
                status: z.enum(['clean', 'infected', 'skipped']).openapi({
                    description: 'Anything else is a 400 naming the three.',
                }),
                details: z.string().optional().openapi({
                    description: 'Engine output or threat names. Recorded, never rendered raw.',
                }),
                engine: z.string().optional(),
                scannedAt: z.string().optional(),
            })
            .openapi('AntivirusScanResult'),
        success: {
            status: 200,
            description: 'Recorded.',
            schema: z.object({
                success: z.literal(true),
                fileId: z.string(),
                scanStatus: z.string(),
            }),
        },
        extraResponses: {
            400: {
                description:
                    'Unparseable JSON, an invalid `status`, or neither `fileId` nor '
                    + '`pathKey`.',
            },
            401: { description: 'Missing or invalid `x-av-signature`.' },
            404: { description: 'No such file.' },
            500: {
                description:
                    'Either `AV_WEBHOOK_SECRET` is unset IN PRODUCTION — fail-closed, and a '
                    + '503 on the sibling receiver — or the handler failed.',
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/webhooks/resend',
        operationId: 'receiveResendDeliveryEvent',
        summary: 'Email delivery-event receiver',
        description:
            'The half that logging cannot do. `sendEmail` records what the provider '
            + 'ACCEPTED, which is not what ARRIVED — delivery is asynchronous and a bounce '
            + 'comes back minutes later. Measured four times in one evening: three DSA Art '
            + '16 alerts resolved successfully, were stamped as alerted, and all three '
            + 'bounced with `550 … the account or domain may not exist`. No call-site '
            + 'change could have caught it; the provider has to tell us.\n\n'
            + 'Verifies the svix triple (`svix-id`, `svix-timestamp`, `svix-signature`) '
            + 'over the raw body.\n\n'
            + '**`no-secret` is a 503 and a bad signature is a 401**, and the split is '
            + 'deliberate: one means this deployment has not configured the feed, the other '
            + 'means something is posting to it that cannot sign. Collapsing them would '
            + 'hide an unconfigured endpoint behind what looks like an attack.\n\n'
            + '**An unparseable payload answers 200** with `ignored: "unparseable"`, not a '
            + '4xx — because a 4xx makes svix retry and a retry cannot fix a body that will '
            + 'not parse. The Stripe hook takes the other branch for a body it cannot read.',
        tags: TAGS,
        security: NO_AUTH,
        headers: z.object({
            'svix-id': z.string().openapi({ description: 'Required.' }),
            'svix-timestamp': z.string().openapi({ description: 'Required.' }),
            'svix-signature': z.string().openapi({ description: 'Required.' }),
        }),
        body: z.unknown().openapi({
            description: "A svix-wrapped Resend delivery event. The raw bytes are signed.",
        }),
        success: {
            status: 200,
            description:
                'Accepted — and ALSO the answer for a payload that could not be parsed, '
                + 'which carries `ignored`.',
            schema: z.object({
                ok: z.literal(true),
                ignored: z.string().optional().openapi({
                    description:
                        "Present when the event was accepted and NOT acted on — "
                        + '`unparseable` for a body that would not parse. Its presence is the '
                        + 'only way to tell that apart from a handled event.',
                }),
            }),
        },
        extraResponses: {
            400: { description: '`invalid-json` on a body that parsed as JSON but was not usable.' },
            401: { description: 'The signature did not verify.' },
            500: { description: '`action-failed` — authentic, and the handler failed.' },
            503: {
                description:
                    '`no-secret` — `RESEND_WEBHOOK_SECRET` is unset, so this deployment has '
                    + 'not configured the feed. Deliberately NOT a 401.',
            },
        },
    });

    // ── Staging seed ─────────────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/staging/seed',
        operationId: 'seedStagingData',
        summary: 'Seed a non-production deployment',
        description:
            '**Refuses with a 403 in production**, and that explicable refusal is why this '
            + 'path is described while `/api/docs` — which hard-404s in every deployed '
            + 'environment and serves no API resource — is exempted from the document '
            + 'instead. The discriminator is the shape of the answer, not merely being '
            + 'unavailable.\n\n'
            + 'Token-gated on `x-seed-token`. A wrong token is a 401 and an unset '
            + '`STAGING_SEED_TOKEN` is a 503 — the same unconfigured-versus-unauthorized '
            + 'distinction the resend receiver and the platform-admin gate both make.\n\n'
            + 'Deliberately outside the tenant route tree: it creates tenancies rather '
            + 'than operating within one.',
        tags: TAGS,
        security: NO_AUTH,
        headers: z.object({
            'x-seed-token': z.string().openapi({
                description: 'Must equal `STAGING_SEED_TOKEN`. A mismatch is a 401.',
            }),
        }),
        success: {
            status: 200,
            description:
                'Seeded. **The body contains sign-in CREDENTIALS** — see the `login` field.',
            schema: z
                .object({
                    success: z.literal(true),
                    message: z.string(),
                    counts: z
                        .object({
                            tenants: z.number().int().openapi({
                                description: 'Total farms in the deployment, not just seeded ones.',
                            }),
                            users: z.number().int().openapi({
                                description: 'Total users in the deployment.',
                            }),
                            memberships: z.number().int().openapi({
                                description:
                                    'Memberships in the SEEDED farm only — unlike the two counts '
                                    + 'above, which are deployment-wide. Easy to misread as three '
                                    + 'figures about one thing.',
                            }),
                        })
                        .openapi({
                            description:
                                'Counted AFTER the seed. Two are deployment-wide totals and one '
                                + 'is scoped to the seeded farm.',
                        }),
                    login: z
                        .object({ email: z.string(), password: z.string() })
                        .openapi({
                            description:
                                '**A usable password, returned in plaintext.** It is the seeded '
                                + "administrator's, fixed in the source rather than generated, so "
                                + 'it is the same on every deployment that runs this. No example '
                                + 'is given here deliberately — the value would then be in a '
                                + 'committed, published document.\n\n'
                                + 'This is the strongest reason the endpoint refuses in production '
                                + 'with a 403 rather than merely doing nothing, and a reason not to '
                                + 'proxy, log or screenshot the response: the credential is as live '
                                + 'as the deployment is.',
                        }),
                })
                .openapi('StagingSeedResult'),
        },
        extraResponses: {
            401: { description: 'Missing or wrong `x-seed-token`.' },
            403: {
                description:
                    'Refused because `NODE_ENV` is production. Raw '
                    + '`{ "error": "Seed endpoint is disabled in production" }`.',
            },
            503: {
                description:
                    '`STAGING_SEED_TOKEN` is unset, so the endpoint is unconfigured rather '
                    + 'than refusing a credential.',
            },
        },
    });
}
