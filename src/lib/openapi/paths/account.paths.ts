/**
 * Account — the per-user surfaces, which are NOT tenant-scoped.
 *
 * Every other module here documents `/api/t/{tenantSlug}/…`. These carry no
 * tenant in the path because what they store is a property of the PERSON: the
 * bottom-row arrangement is a list of route suffixes, and a suffix means the
 * same thing in every tenant the user belongs to; an avatar is the same face in
 * all of them.
 *
 * Operations are documented in PAIRS here, and that is the point of the module
 * — a value and the way to read it back:
 *
 *   - `bottomTabOrder`. The write endpoint has deliberately no GET: a client
 *     reads its arrangement from `/api/auth/me`, the request it already makes
 *     at launch. Describing only one half would leave a native client with a
 *     setter, no getter and no clue where the value lives. `/api/auth/me` came
 *     off the undocumented baseline in that change.
 *   - `avatarUrl` + `getUserAvatar` (#1299). Same shape, the other way round:
 *     the serve route was live and undescribed, so clients were reading it out
 *     of route code, and `/api/auth/me` did not say whether the caller HAD an
 *     avatar at all — so an OAuth photo the web rendered showed as initials on
 *     iOS (agrent-ios#149). The field tells you which URL to use; the operation
 *     is what one of the two shapes points at.
 */
import { z } from '@/lib/openapi/zod';
import { VoiceConsentStateSchema } from './voice.paths';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import {
    RegisterWebPushDeviceSchema,
    RemovePushSubscriptionSchema,
    UnregisterWebPushDeviceSchema,
} from '@/app-layer/schemas/push.schemas';
import { APPLE_LINK_OUTCOMES } from '@/lib/auth/apple-link-outcome';
import { SetNotificationPreferenceSchema } from '@/app-layer/usecases/notification-preference';
import { MAX_BOTTOM_TABS } from '@/lib/account/bottom-tabs';
import { ApiErrorResponseSchema } from '@/lib/dto/common';
import {
    AccountSessionsResponseSchema,
    RevokeOwnSessionResponseSchema,
} from '@/lib/dto/account-sessions.dto';
import {
    AnswerNativeAppleConnectSchema,
    CompleteSignInConnectSchema,
    DisconnectableProviderSchema,
    FinishPasskeyRegistrationSchema,
    HandOverFarmSchema,
    HandOverOrgSchema,
    RevokeOwnSessionSchema,
    StartSignInConnectSchema,
} from '@/lib/schemas';
import {
    ChangePasswordSchema,
    EditRememberedPointSchema,
    ProfileNameSchema,
    UiLanguageSchema,
} from '@/lib/schemas';
import {
    UPLOAD_BODY_LIMIT_413,
    UPLOAD_LENGTH_REQUIRED_411,
    UPLOAD_SERVER_BUSY_503,
    codedErrorResponses,
    op,
    rawErrorResponses,
} from './helpers';

/**
 * The caller's effective avatar URL, and the ONE hazard a client has to know
 * about (#1299).
 *
 * `.nullable()` is load-bearing: `null` is the real "no avatar, draw initials"
 * state, not a placeholder. `.optional()` is load-bearing for a DIFFERENT
 * reason — this field is new, and a client built against this contract can be
 * talking to a server that predates it, where the key is simply absent. Absent
 * and `null` mean the same thing to a reader; they are not a third state.
 */
const AvatarUrl = z
    .string()
    .nullable()
    .optional()
    .openapi({
        description:
            "The caller's EFFECTIVE avatar, or `null` for none (draw initials). ONE field for " +
            'both kinds of avatar: an uploaded photo and an OAuth provider photo both live in ' +
            '`User.image`, so there is no second endpoint to consult and no fallback chain to ' +
            'walk. Read from the database, so it is current the moment an upload lands — fresher ' +
            "than the `picture` claim in a session token, which is minted at sign-in.\n\n" +
            '**TWO SHAPES, RETURNED AS STORED — the server never absolutises one into the ' +
            'other.** Branch on whether the value starts with `/`:\n\n' +
            '- a ROOT-RELATIVE path, `/api/account/avatar/{userId}` — an avatar uploaded through ' +
            'this API. Resolve it against the API base and send your session cookie or bearer; ' +
            'it is `getUserAvatar`, and it 404s once the avatar is removed.\n' +
            '- an ABSOLUTE `https://` URL on a THIRD-PARTY host (e.g. ' +
            '`https://lh3.googleusercontent.com/...`) — a provider photo from an OAuth sign-in. ' +
            'Fetch it exactly as given and attach NO credentials.\n\n' +
            'Both halves of that are failure modes somebody will otherwise hit: resolving an ' +
            'absolute provider URL against the API base 404s, and attaching your bearer token to ' +
            "it leaks the token to that host. Confirmed with the native client (agrent-ios#149): " +
            'it handles both shapes, and leaving the value as stored is the deliberate choice, ' +
            'because an absolutised URL hides which host is about to be contacted.\n\n' +
            'May be ABSENT (not just null) from a server older than this field — treat absent as ' +
            '`null`, never as a third state.',
        example: '/api/account/avatar/clx8k2p9a0000qwer',
    });

/**
 * The stored arrangement, in both directions.
 *
 * `.nullable()` is load-bearing documentation, not defensive typing: `null`
 * and `[]` are DIFFERENT states on the wire. `null` means "never chosen, draw
 * the default bar"; `[]` means "deliberately cleared". A client that collapses
 * them makes a new user indistinguishable from one who emptied their bar.
 */
const BottomTabOrder = z
    .array(z.string())
    .max(MAX_BOTTOM_TABS)
    .nullable()
    .openapi('BottomTabOrder', {
        description:
            'Ordered tenant-relative route suffixes — `/dashboard`, `/farm-tasks`, ' +
            '`/grain/costs`. Validated for SHAPE only: up to ' +
            `${MAX_BOTTOM_TABS} unique non-empty strings, never against a list of known ` +
            'tabs, so a tab shipped by a newer client saves against an older server. ' +
            'It is a PREFERENCE, not a grant — resolve it against the surfaces the ' +
            'member may actually reach on EVERY render, because a role can change ' +
            'after the write. `null` and `[]` are different states (see schema).',
        example: ['/dashboard', '/farm-tasks', '/locations', '/journal', '/exchange'],
    });

/**
 * `POST /api/auth/accept-terms`'s 400 — a bare body that carries ONE extra field.
 *
 * The route answers two 400s and they are not the same shape:
 *
 *     { error: 'terms_not_accepted' }
 *     { error: 'terms_version_stale', currentVersion: '2026-12-21-draft' }
 *
 * `currentVersion` was already described in prose, on this operation and on
 * its 400, and prose is read by a person while the SCHEMA is read by a
 * generator — the same gap this spec had on `format: date-time` (#1391) and on
 * `?view=invites`. A client generated from `RawErrorResponse` got `{ error }`
 * and no field to read the server's version out of.
 *
 * Optional rather than a `oneOf` of two near-identical objects: the union is
 * harder for a hand-written client to consume than one optional field with a
 * note, and hand-written is what agrent-ios is doing today.
 *
 * It is NOT a replay of the accepted version. agrent-ios deliberately does not
 * consume it — on `terms_version_stale` their screen re-fetches
 * `GET /api/auth/terms` and asks again, because accepting the version the
 * server names would record consent to text the person never saw. A client
 * must treat this as "your copy is stale, go and read the current one", never
 * as something to echo back.
 */
const AcceptTermsErrorResponse = z
    .object({
        error: z.string().openapi({ example: 'terms_version_stale' }),
        currentVersion: z
            .string()
            .optional()
            .openapi({
                example: '2026-12-21-draft',
                description:
                    'The terms version the server is serving. Present ONLY on ' +
                    '`terms_version_stale`, absent on `terms_not_accepted`. Re-fetch ' +
                    '`GET /api/auth/terms` and present the terms again — do not submit this ' +
                    'value back, which would record consent to text the person has not read.',
            }),
    })
    .openapi('AcceptTermsErrorResponse');

/**
 * The export's shapes, spelled out rather than left as a free-form object.
 *
 * `openapi-schema-documents-something` refused the first version, which had
 * `account: z.record(...)` and a `catchall` — and its reasoning is the point:
 * *"a documented operation with an empty schema looks COMPLETE to a client —
 * worse than being on the undocumented baseline, where the gap is at least
 * visible."* `UpdateFarmProfileRequest` shipped that way with thirteen
 * enforced fields described as none, and the iOS client had to model from
 * observed wire data.
 */
function exportCollection<T extends z.ZodTypeAny>(rows: T, what: string) {
    return z.object({
        rows: z.array(rows),
        truncated: z.boolean().openapi({
            description:
                'True when the 1000-row cap was reached, so rows may be missing. Said '
                + 'rather than silently returning a prefix.',
        }),
    }).openapi({ description: what });
}

const ExportedAccountSchema = z
    .object({
        id: z.string(),
        email: z.string().nullable(),
        name: z.string().nullable(),
        uiLanguage: z.string(),
        emailVerified: z.string().datetime({ offset: true }).nullable(),
        acceptedTermsAt: z.string().datetime({ offset: true }).nullable(),
        suspendedAt: z.string().datetime({ offset: true }).nullable().openapi({
            description:
                'Set when platform moderation has withheld access (P5.9). Included because '
                + 'a person is entitled to know their account is suspended.',
        }),
        createdAt: z.string().datetime({ offset: true }),
        updatedAt: z.string().datetime({ offset: true }),
    })
    .openapi('ExportedAccount', {
        description:
            'The caller\u2019s own `User` row, decrypted. `emailHash` is deliberately ABSENT: it '
            + 'is a lookup derivation rather than information about the person, and publishing '
            + 'it would hand out the input to a correlation attack against any other system '
            + 'using the same HMAC.',
    });

const PersonalDataExportSchema = z
    .object({
        exportedAt: z.string().datetime({ offset: true }),
        notIncluded: z.array(z.string()).openapi({
            description:
                'Categories deliberately absent, in plain language, because Art 15 is a right '
                + 'to know what is held and a silent omission is a worse answer than a named '
                + 'one.',
        }),
        account: ExportedAccountSchema,
        contentReports: exportCollection(
            z.object({
                id: z.string(),
                subjectKind: z.string(),
                subjectId: z.string(),
                reasonCode: z.string(),
                status: z.string(),
                detail: z.string().nullable(),
                createdAt: z.string().datetime({ offset: true }),
                outcomeNotifiedAt: z.string().datetime({ offset: true }).nullable().optional().openapi({
                    description: 'When this person was mailed the decision, or null (#3848).',
                }),
                outcomeAttempts: z.number().int().optional(),
                outcomeLastAttemptAt: z.string().datetime({ offset: true }).nullable().optional(),
                outcomeFailedAt: z.string().datetime({ offset: true }).nullable().optional(),
            }),
            'DSA Art 16 notices this person filed. RETAINED through erasure under Art '
            + '17(3)(b), which is what makes erasure incomplete \u2014 and why they are shown.',
        ),
        statementsOfReasons: exportCollection(
            z.object({
                id: z.string(),
                locale: z.string(),
                bodyRendered: z.string(),
                deliveredAt: z.string().datetime({ offset: true }).nullable(),
                createdAt: z.string().datetime({ offset: true }),
                deliveryAttempts: z.number().int().optional(),
                lastAttemptAt: z.string().datetime({ offset: true }).nullable().optional(),
                deliveryFailedAt: z.string().datetime({ offset: true }).nullable().optional().openapi({
                    description: 'Set when we stopped trying to deliver this statement (#2574).',
                }),
                lastFailureReason: z.string().nullable().optional(),
            }),
            'Art 17 statements addressed to this person. `actionId` is omitted, so nothing '
            + 'here reaches another party\u2019s moderation record.',
        ),
        aiConsentHistory: exportCollection(
            z.object({
                id: z.string(),
                switch: z.enum(['AI', 'EXTRA_DATA']),
                on: z.boolean(),
                version: z.string().openapi({
                    description: 'The consent text agreed to, or, when `on` is false, the one withdrawn.',
                }),
                client: z.string().nullable().openapi({
                    description: '`web`, `ios` or `android`; null when the request did not say.',
                }),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Each time this person turned one of the two AI switches on or off. Changes from '
            + 'before 2026-12-28 are not in it; `account` holds the current state. Kept '
            + 'through erasure.',
        ).optional(),
        blocksIMade: exportCollection(
            z.object({
                id: z.string(),
                blockedUserId: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Social blocks this person MADE. Blocks against them are absent \u2014 a social '
            + 'block is silent in both directions by design.',
        ),
        assistantConversations: exportCollection(
            z.object({
                id: z.string(),
                tenantId: z.string(),
                startedAt: z.string().datetime({ offset: true }),
                lastTurnAt: z.string().datetime({ offset: true }),
                deletedAt: z.string().datetime({ offset: true }).nullable(),
                extractedAt: z.string().datetime({ offset: true }).nullable(),
                turns: z.array(z.object({
                    role: z.string(),
                    text: z.string().nullable(),
                    createdAt: z.string().datetime({ offset: true }),
                })),
            }),
            'Conversations with the assistant, across every farm, turns oldest first. One the '
            + 'person deleted is listed with `deletedAt` and no turns.',
        ),
        followedKeywords: exportCollection(
            z.object({
                id: z.string(),
                tenantId: z.string(),
                keyword: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Keywords this person follows, per farm.',
        ),
        notificationPreferences: exportCollection(
            z.object({
                id: z.string(),
                tenantId: z.string(),
                delivery: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'How this person asked to be notified, per farm.',
        ),
        exchangeBlocksAgainstMe: exportCollection(
            z.object({
                id: z.string(),
                sellerTenantId: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Commercial blocks against this person. The OPPOSITE of a social block and '
            + 'included, because the exchange already discloses these to them live.',
        ),
        exchangeListings: exportCollection(
            z.object({
                id: z.string(),
                sellerTenantId: z.string(),
                commodity: z.string(),
                side: z.string(),
                kind: z.string(),
                description: z.string().nullable(),
                status: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Listings this person created. The listing belongs to the farm; only the '
            + 'authorship column names them.',
        ),
        exchangeThreads: exportCollection(
            z.object({
                id: z.string(),
                listingId: z.string(),
                closedAt: z.string().datetime({ offset: true }).nullable(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Conversations this person opened.',
        ),
        exchangeInquiries: exportCollection(
            z.object({
                id: z.string(),
                listingId: z.string(),
                message: z.string().nullable(),
                quantityTonnes: z.number().nullable(),
                status: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Enquiries this person made, including their own words.',
        ),
        exchangeMessages: exportCollection(
            z.object({
                id: z.string(),
                threadId: z.string(),
                body: z.string().nullable(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Messages this person SENT. A counterparty\u2019s replies are somebody else\u2019s '
            + 'words and are absent.',
        ),
        insuranceLeads: exportCollection(
            z.object({
                id: z.string(),
                message: z.string().nullable(),
                riskJson: z.unknown().nullable(),
                quoteJson: z.unknown().nullable(),
                status: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Insurance quotes this person requested: the figures they supplied, and the '
            + 'premium they were quoted.',
        ),
        promotionLeads: exportCollection(
            z.object({
                id: z.string(),
                promotionId: z.string(),
                requestMessage: z.string().nullable(),
                consentedAt: z.string().datetime({ offset: true }).nullable(),
                status: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Promotion enquiries this person made.',
        ),
        organisationMemberships: exportCollection(
            z.object({
                id: z.string(),
                organizationId: z.string(),
                role: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Organisations this person belongs to.',
        ),
        farmMemberships: exportCollection(
            z.object({
                id: z.string(),
                tenantId: z.string(),
                farmName: z.string(),
                role: z.string(),
                status: z.string(),
                createdAt: z.string().datetime({ offset: true }),
                invitedAt: z.string().datetime({ offset: true }).nullable(),
                deactivatedAt: z.string().datetime({ offset: true }).nullable(),
                applicatorCertNo: z.string().nullable(),
                applicatorCertUntil: z.string().datetime({ offset: true }).nullable(),
                agronomistCertNo: z.string().nullable(),
                agronomistName: z.string().nullable(),
                entraGateDeniedAt: z.string().datetime({ offset: true }).nullable(),
            }),
            'Farms this person is or was a member of, with the certificate numbers and agronomist '
            + 'they recorded there, and when the farm\'s Entra group gate last refused them.',
        ),
        featureCohorts: exportCollection(
            z.object({
                id: z.string(),
                cohortKey: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
            'Dark-launch cohorts this person is in.',
        ),
    })
    .openapi('PersonalDataExport', {
        description:
            'Every collection is `{ rows, truncated }` and bounded at 1000. The collections '
            + 'present here are derived from one registry the ERASURE also reads, so a column '
            + 'exported but not erased \u2014 or erased but never shown \u2014 is not reachable.',
    });

const AvatarUploadSchema = z
    .object({
        file: z
            .string()
            .openapi({ format: 'binary', description: 'The WebP bytes, at most 512 KB.' }),
    })
    .openapi('AvatarUpload', {
        description:
            'multipart/form-data body for an avatar upload. One part, named `file`.',
    });

const AvatarUploadResultSchema = z
    .object({
        imageUrl: z.string().openapi({
            description:
                'The caller’s new effective avatar, as a ROOT-RELATIVE path — the same shape `getCurrentUser` returns for an uploaded photo, so a client can set it straight into the field it already renders.',
            example: '/api/account/avatar/clx8k2p9a0000qwer',
        }),
    })
    .openapi('AvatarUploadResult');

/**
 * One remembered point, as «Какво помни асистентът» lists it (#2671).
 *
 * NO `sourceQuote` and no conversation id, deliberately. The evidence for a
 * point is kept SERVER-side — it is what makes "the latest statement wins" and
 * "a deleted point is never re-learned" checkable — and showing a person the
 * sentence a point was derived from invites "where did you get that" without
 * helping them decide whether to delete it.
 */
const PastConversationFarmSchema = z
    .object({ slug: z.string(), name: z.string() })
    .openapi('PastConversationFarm', {
        description:
            'The farm the exchange was had in. Only that farm\u2019s `assistant/stream` continues it: '
            + 'the id sent to another farm\u2019s stream starts a NEW exchange.',
    });

const PastConversationSchema = z
    .object({
        id: z.string(),
        startedAt: z.string().datetime({ offset: true }),
        lastTurnAt: z.string().datetime({ offset: true }),
        turns: z.number().int().openapi({
            description: 'How many turns the exchange holds, the assistant\u2019s answers included.',
        }),
        opening: z.string().nullable().openapi({
            description:
                'The person\u2019s OWN first question, so the row is recognisable. NOT a generated '
                + 'summary: their words need no model call, cannot drift from the exchange they '
                + 'label, and cannot assert something the conversation never said. `null` for an '
                + 'exchange abandoned before a question landed.',
        }),
        farm: PastConversationFarmSchema,
    })
    .openapi('PastConversation');

const RememberedPointSchema = z
    .object({
        id: z.string(),
        text: z.string().openapi({
            description:
                'The remembered point: ONE short sentence in the person\u2019s own language. '
                + 'Model-extracted into a constrained shape and sanitised \u2014 never a span '
                + 'copied out of what they typed, because the extraction is a narrowing and '
                + 'that narrowing is what bounds what can reach the profile.',
        }),
        // `.datetime()`, not a bare string — `timestamps-declare-their-format`
        // requires a response-side timestamp to declare one, and the reason is
        // a client's: a reader cannot tell an ISO instant from a date or a
        // formatted string without it, and the three parse differently.
        rememberedAt: z.string().datetime().openapi({
            description:
                'ISO-8601, the date the person SAID the thing \u2014 not when the row was '
                + 'written. The client formats it; the server never pre-formats a date.',
        }),
    })
    .openapi('RememberedPoint');

const AiConsentStateSchema = z
    .object({
        consentedAt: z.string().datetime({ offset: true }).nullable().openapi({
            description:
                'When the caller agreed to AI processing, or `null` when they have not (or '
                + 'withdrew). Set ONLY under the version in `version`.',
        }),
        version: z.string().nullable().openapi({
            description: 'The consent-text version the caller agreed to, or `null`.',
        }),
        currentVersion: z.string().openapi({
            description:
                'The consent-text version the server requires now. Send it back as `version` '
                + 'when recording consent.',
        }),
        provider: z.string().openapi({
            description: 'The external AI provider the caller\'s data is sent to (`Anthropic`).',
        }),
        required: z.boolean().openapi({
            description:
                'True when the one-time consent screen must be shown before any AI feature: '
                + 'no consent, or consent under an older `version`. While true, every AI route '
                + 'answers 403 `AI_CONSENT_REQUIRED`.',
        }),
        extraData: z
            .object({
                enabled: z.boolean().openapi({
                    description:
                        'True when the assistant may read the farm\'s records, earlier '
                        + 'conversations and remembered notes and send them to the provider. '
                        + 'Only ever true while the first agreement is current.',
                }),
                consentedAt: z.string().datetime({ offset: true }).nullable(),
                version: z.string().nullable(),
            })
            .openapi('AiExtraDataConsentState', {
                description:
                    'The SECOND switch (owner ruling 2026-12-22), «Асистентът да вижда данните на '
                    + 'стопанството». Off until the person turns it on. While off, the assistant '
                    + 'is sent the question alone: no farm-record or past-conversation tools, no '
                    + 'remembered notes, no conversation window, no screen context.',
            }),
    })
    .openapi('AiConsentState');

export function registerAccountPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/auth/me',
        extraResponses: {
            ...codedErrorResponses({
                403:
                    'Carries `ACCOUNT_SUSPENDED` in `error.code` — the SAME shape and the ' +
                    'same code as every other suspension refusal in this API, because it ' +
                    'is the same throw. The account is suspended, so no body fields are ' +
                    'returned: no `user`, no `tenant`, no `featureFlags` and no ' +
                    '`deletion`.\n\n' +
                    '**`error.params.erasesAt` is conditional** (#1671). It is present only when the caller has a ' +
                    'pending erasure THEY requested, and it is the ISO instant that erasure ' +
                    'runs. Its presence is the signal that `DELETE /api/account/deletion` ' +
                    'will be honoured for them: that route refuses a suspended account ' +
                    'except for a self-requested deletion, so a client may offer a ' +
                    '"stop the deletion" action if and only if this field is here.\n\n' +
                    'It is ABSENT when a moderator TERMINATED the account — which also ' +
                    'suspends it and starts the erasure — because the cancel is refused ' +
                    'with `ACCOUNT_TERMINATED` in that case. Offering a date and an ' +
                    'implied cancel to somebody the server will refuse is the defect this ' +
                    'route\'s own check was added to fix (#1652), so do NOT infer a ' +
                    'cancellable deletion from the 403 alone.\n\n' +
                    '**`error.params.objection` says how to object** (#3863), so the ' +
                    'suspended screen can tell the person whom to contact. `write`: ' +
                    '`error.params.objectionAddress` is also here, and it is this ' +
                    'service\'s published contact address (the one on `/dsa-contact`). ' +
                    'Show it; never hard-code one. `reply`: no address is published, but ' +
                    'a reply to the email that carried the reason is read by a person. ' +
                    'ABSENT: nobody would read an objection sent from here, so invite ' +
                    'none. The reason itself is never in this answer: it goes to the ' +
                    'registered email address.\n\n' +
                    'Otherwise treat it as FINAL — re-authenticating succeeds and is ' +
                    'refused again, so a client that retries loops. Show the suspension and ' +
                    'offer sign-out.',
            }),
        },
        operationId: 'getCurrentUser',
        summary: 'The signed-in user, their primary tenant, and their preferences',
        description:
            'The launch request. Returns the caller plus their OLDEST ACTIVE membership as ' +
            '`tenant` — one membership, not the list, so a user who belongs to several ' +
            'Since #1768 it also carries `permissions` — the coarse tier '
            + '(`canRead`/`canWrite`/`canAdmin`/`canAudit`/`canExport`) that the server\'s '
            + 'own usecases gate on. It is ADVISORY and exists so a client stops '
            + 'reimplementing the role ladder: that second copy drifts the moment a '
            + 'role\'s level changes, and a permissive drift shows a farmer a control '
            + 'whose request is then refused. It decides whether to RENDER a control, '
            + 'never whether a write is permitted — the server gate is the authority, and '
            + 'a stale `canWrite: true` is answered by `WRITE_FORBIDDEN_FOR_ROLE`. It is '
            + '`null` exactly when `role` is. Every field but one follows from `role` alone; '
            + '`canExport` is the caller\'s own `reports.export` switch, custom role '
            + 'included, which is what every export route asks.\n\n'
            + 'tenants cannot pick between them here. `role` and `tenant` are BOTH `null` ' +
            'when there is no active membership, and they always agree: `role` is never ' +
            'a fallback value, so it is also not proof of access on its own. ' +
            'Carries `bottomTabOrder`, which is why a client needs no second round-trip ' +
            'before drawing its tab bar, and `avatarUrl`, which is why it needs no probe to ' +
            'find out whether the caller has a photo. Answers a BEARER token as well as a cookie.',
        tags: ['Account'],
        success: {
            status: 200,
            description:
                'The caller. `role` AND `tenant` are both null when they have no active ' +
                'membership — the two never disagree.',
            schema: z
                .object({
                    user: z.object({
                        id: z.string(),
                        email: z.string().nullable(),
                        name: z.string().nullable(),
                        // `.nullable()` is load-bearing documentation, like
                        // `BottomTabOrder` above: `null` means "no active
                        // membership", the same state the sibling `tenant: null`
                        // reports. There is deliberately no fallback role —
                        // READER grants real reads, so inventing one would answer
                        // "who am I" with view access for a principal who has
                        // none. A generated client must therefore decode a
                        // missing role rather than assume a string is present.
                        role: z.string().nullable(),
                        // The coarse tier the usecases actually gate on
                        // (#1768), so a client stops reimplementing the role
                        // ladder to decide whether to draw a write control —
                        // a second copy of an authorisation rule that drifts
                        // the moment a role's level changes, and whose
                        // permissive drift shows a farmer a button whose
                        // request is refused after they have typed into it.
                        //
                        // ADVISORY. It decides whether to RENDER a control,
                        // never whether a write is allowed: the server gate
                        // stays the authority, and a client acting on a cached
                        // `canWrite: true` after a role change is told why by
                        // `WRITE_FORBIDDEN_FOR_ROLE` (#1767).
                        //
                        // `.nullable()` for the same reason as `role` above
                        // and agreeing with it: a role with no tenant has no
                        // referent, so neither does its tier. An all-false
                        // object would read as "permitted nothing" where the
                        // truth is "no farm", which the sibling `tenant: null`
                        // already says.
                        //
                        // Every field but `canExport` is a pure function of
                        // `role`, one line up; `canExport` is the resolved
                        // `reports.export`, custom role included. This is NOT the
                        // fine-grained `PermissionSet`, which `/api/auth/me`
                        // still deliberately does not expose.
                        permissions: z
                            .object({
                                canRead: z.boolean(),
                                canWrite: z.boolean(),
                                canAdmin: z.boolean(),
                                canAudit: z.boolean(),
                                canExport: z.boolean(),
                            })
                            .nullable(),
                        bottomTabOrder: BottomTabOrder,
                        channelDigestOptIn: z.boolean().openapi({
                            description:
                                'Whether the caller receives the opt-in 07:15 '
                                + '(Europe/Sofia) channel digest (#2941). ADDITIVE: '
                                + '`true` means they ALSO get a morning recap of their '
                                + 'channel mentions and replies, never that per-event '
                                + 'pushes are suppressed — batching instead is the '
                                + 'separate per-farm `DAILY_DIGEST` notification '
                                + 'preference (`setOwnNotificationPreference`), so a '
                                + 'client must not draw the two as one switch. Always a boolean: the column is NOT NULL with '
                                + 'a `false` default, so there is no "never chosen" '
                                + 'state. Write it with `setChannelDigestOptIn`.',
                        }),
                        epordReminder: z.boolean().openapi({
                            description:
                                '«Напомняне за ЕПОРД» (#3654): whether a planned spraying '
                                + 'entering ЕПОРД\'s 3–15 day window notifies the caller. '
                                + 'ON by default; write it with `setEpordReminder`.',
                        }),
                        readReceipts: z.boolean().openapi({
                            description:
                                '«Видяно» in direct messages: whether the caller shows '
                                + 'and sees read receipts. ON by default and symmetric. '
                                + 'Write it with `setReadReceipts`.',
                        }),
                        navTrialLayout: z.enum(['USAGE', 'HUBS']).nullable().openapi({
                            description:
                                'DEPRECATED — always `null`. The bottom-bar trial (ADR 0003) '
                                + 'was retired on 2026-12-21: draw the bar from '
                                + '`bottomTabOrder`. Kept only so a shipped client that still '
                                + 'reads it keeps decoding; it will be removed in a later '
                                + 'release. `setNavTrialLayout` no longer exists.',
                            deprecated: true,
                        }),
                        ageConfirmedAt: z.string().datetime({ offset: true }).nullable().openapi({
                            description:
                                'When the caller declared they are 18 or older (OD33), or '
                                + '`null` for an account that predates the declaration and '
                                + 'has not made it. A declaration, not a verified age — no '
                                + 'date of birth is held.',
                        }),
                        agePending: z.boolean().openapi({
                            description:
                                'Whether the account is held for the 18+ declaration right '
                                + 'now: `ageConfirmedAt` is null AND the '
                                + '`auth.age-confirmation` flag is on for the caller. While '
                                + 'true, every tenant and person route answers 403 '
                                + '`AGE_CONFIRMATION_REQUIRED`; present the declaration and '
                                + 'call `confirmAge`, then refresh the token. Computed live, '
                                + 'so it can lead the session claim after a flag flip.',
                        }),
                        aiConsent: AiConsentStateSchema.openapi({
                            description:
                                'The caller\'s AI-processing consent (owner ruling '
                                + '2026-12-21). When `required` is true, show the one-time '
                                + 'consent screen before any AI feature and record the answer '
                                + 'with `recordAiConsent`.',
                        }),
                        voiceConsent: VoiceConsentStateSchema.openapi({
                            description:
                                'The caller\'s agreement to send their voice to the speech '
                                + 'service (#3902). When `required` is true, ask before the '
                                + 'first recording and answer with `recordVoiceConsent`.',
                        }),
                        avatarUrl: AvatarUrl,
                        deletion: z
                            .object({
                                // `.datetime()`, not a bare string: #1391's
                                // guard requires every response-side timestamp
                                // to declare a `format`, so a generated client
                                // gets a date rather than an opaque string. It
                                // is free — `format` is none of the six classes
                                // the breaking-change scorer reads, and these
                                // schemas are registration-only, so nothing
                                // starts validating.
                                requestedAt: z.string().datetime(),
                                erasesAt: z.string().datetime(),
                            })
                            .nullable()
                            .openapi({
                                description:
                                    'A pending account deletion, or `null`. An ABSENT key means the same as `null` — pinned deliberately, so an older server cannot strand a client in a recovery screen it cannot leave. `erasesAt` is `requestedAt` plus the 30-day grace period, derived from the SAME constant the erasure sweep reads, so the date shown and the date the data goes cannot disagree; render it, do not recompute it. Both are ISO instants (`…Z`). Cancel with `DELETE /api/account/deletion` — signing in does NOT cancel, because a background session refresh would then undo a deliberate request. A SUSPENDED caller never sees this field: the route answers 403 first.',
                                example: null,
                            }),
                    }),
                    tenant: z
                        .object({ id: z.string(), name: z.string(), slug: z.string() })
                        .nullable(),
                    platformAdmin: z.boolean().openapi({
                        description:
                            'Whether this caller is an admin of the PLATFORM tenant — use it to decide whether to render the platform console\u2019s entry (companies, promotions, the daily price override). #1587. **A rendering hint, never a capability:** every platform surface stays gated server-side by `admin.manage` plus a platform-tenant check that answers 404 rather than 403, so a client that forged `true` would see the entry and nothing behind it. It is NOT derived from the `tenant` above \u2014 that is the caller\u2019s oldest active membership, which for a superuser who also farms is their own farm, so the flag is resolved against the platform tenant separately. `false` whenever no platform tenant is configured, which is the state in production today.',
                        example: false,
                    }),
                    featureFlags: z
                        .record(z.string(), z.boolean())
                        .openapi({
                            description:
                                'Runtime feature flags, ALREADY RESOLVED for this caller — cohort-gated flags are narrowed server-side, so a client never sees one enabled only for someone else. An ABSENT key means OFF; never treat a missing key as default-on. An EMPTY OBJECT is a legitimate state meaning everything is off, and is what the global kill switch returns. Flags are DB-backed and read at request time, never NEXT_PUBLIC_* (baked in at build time); the server caches the table for 30s, which is the propagation bound for a flip. Re-read rather than caching across sessions.',
                            example: { 'social.profiles': false },
                        }),})
                .openapi('CurrentUser'),
        },
    });

    op(registry, {
        method: 'patch',
        path: '/api/account/profile',
        operationId: 'updateOwnProfileName',
        summary: "Set the caller's own display name",
        description:
            'Acts ONLY on the authenticated session user — there is no userId parameter, so one '
            + 'user can never write another’s profile. Account-level rather than tenant-scoped, '
            + 'so no permission key applies and a MECHANISATOR is correctly NOT refused: the '
            + 'operator confinement covers tenant surfaces, and a person’s own name is not one.'
            + '\n\nBoth fields are OPTIONAL and either may be sent alone. The stored name is '
            + 'what the UI renders for the caller; it is encrypted at rest, which is why no other '
            + 'route hands it out for a third party.'
            + '\n\nAuthenticated through `getUserCtx`, not a bare session read, which refuses '
            + 'three callers a plain `auth()` would answer: an `iflk_` API key presented as a '
            + 'person credential, an MFA-pending session, and the operator-only persona on a '
            + 'social surface.',
        tags: ['Account'],
        // The SAME schema the route parses — `request-body-declared-once`
        // (#1555) caps dual declarations at zero, and a second hand-written
        // copy here is how a spec comes to describe a body the handler does
        // not accept.
        body: ProfileNameSchema,
        extraResponses: rawErrorResponses({
            400: 'The payload did not parse, or a name exceeded the maximum length.',
        }),
        success: {
            status: 200,
            description: 'The stored name as it now reads.',
            schema: z
                .object({
                    name: z.string().openapi({
                        description:
                            'The stored display name as it now reads — the two fields joined, '
                            + 'which is what every surface renders. Encrypted at rest, which is '
                            + 'why no route hands out another person’s.',
                    }),
                })
                .openapi('UpdateOwnProfileResponse'),
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/account/language',
        operationId: 'setOwnUiLanguage',
        summary: "Set the caller's own interface language",
        description:
            'Acts ONLY on the authenticated user, like every other `/api/account/**` route.'
            + '\n\n**This is the value every outbound email is written in.** `uiLanguage` is '
            + 'what `resolveRecipientLocale` reads, so changing it changes the language of '
            + 'notifications, digests and Art 17 statements — not just the screen. Its fallback '
            + 'is `bg`, deliberately NOT the `en` used for unauthenticated surfaces.'
            + '\n\nThe response also SETS a locale cookie, which is what makes the web render '
            + 'in the new language immediately. A native client can ignore the cookie; the '
            + 'stored column is the durable answer and is what `/api/auth/me` reports.'
            + '\n\nThe accepted values are the deployment’s locale set, currently `bg` and '
            + '`en`. Anything else is a 400 rather than a silent fallback — a mistyped locale '
            + 'that quietly became English is how somebody ends up reading their compliance '
            + 'notices in the wrong language.',
        tags: ['Account'],
        body: UiLanguageSchema,
        extraResponses: rawErrorResponses({
            400: 'The payload did not parse, or the language is not one this deployment serves.',
        }),
        success: {
            status: 200,
            description: 'The stored language. A locale cookie is set alongside it.',
            schema: z
                .object({
                    uiLanguage: z.string().openapi({
                        description:
                            'The stored locale. This is the durable answer; the cookie set '
                            + 'alongside it is only what makes the web re-render immediately.',
                    }),
                })
                .openapi('SetUiLanguageResponse'),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/account/sessions',
        operationId: 'listOwnSessions',
        summary: "The caller's own live sessions",
        description:
            'The devices this person is signed in on — what a «sign out this device» picker is '
            + 'populated from (#3271). Live only: a revoked or expired session is never listed.'
            + '\n\n**Across every farm, deliberately.** A session carries the farm it was minted '
            + 'under, and the admin sibling (`GET /api/t/{tenantSlug}/admin/sessions`, behind '
            + '`admin.members`) filters by it — right for an admin looking at colleagues in one '
            + 'farm, wrong here. A lost phone is a lost phone whichever farm it signed into, and '
            + 'hiding a session because it was minted under another membership would leave the one '
            + 'device somebody needs to kill invisible to them.'
            + '\n\nExactly one row is `current` in the normal case. NO row is marked when the '
            + 'session predates per-session tracking or arrived on the legacy cookie: marking the '
            + 'wrong device on a security screen is worse than marking none. Order is most '
            + 'recently active first, which is also the order a person recognises their devices in.'
            + '\n\nActs ONLY on the authenticated user — there is no parameter for whose sessions '
            + 'to list, and no way to ask about anybody else. `no-store`: a cached device list '
            + 'would show a session that has just been signed out.',
        tags: ['Account'],
        success: {
            status: 200,
            description: "The caller's live sessions, most recently active first.",
            schema: AccountSessionsResponseSchema,
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/sessions',
        operationId: 'revokeOwnSession',
        summary: 'Sign out ONE device',
        description:
            'Revokes a single session of the caller’s own, by the `sessionId` from `GET '
            + '/api/account/sessions` (#3271).'
            + '\n\n**This is the only route in the API that can revoke one session.** The three '
            + '`security/sessions/*` routes work by incrementing a single counter per person, so '
            + 'the smallest thing they can revoke is every session that person has in every farm — '
            + '`revoke-current` included, despite its name. This stamps one row and leaves the '
            + 'counter alone.'
            + '\n\nThe id goes in the BODY rather than the path or a query parameter, because iOS '
            + 'logs the full URL unsuppressably and a session id in a device log is the one '
            + 'identifier this route exists to retire.'
            + '\n\n**Read `revoked` carefully: false is not an error.** It is also the answer for '
            + 'a session that was already revoked — so a retry is safe — and for one that is not '
            + 'the caller’s or does not exist. Those last two are deliberately indistinguishable: '
            + '`sessionId` is an id the caller did not choose, so separating them would be an '
            + 'enumeration oracle over every session on the deployment. `sessionId` comes back '
            + 'non-null exactly when the session is the caller’s own.'
            + '\n\nRevoking the CURRENT session is allowed, and signs the caller out here. The '
            + 'next request carrying that session is refused by the per-request session check.',
        tags: ['Account'],
        body: RevokeOwnSessionSchema,
        extraResponses: codedErrorResponses({
            400: '`SESSION_ID_REQUIRED` — the payload did not carry a `sessionId`. The body is the '
                + 'only place this route takes one, so a client that put it in the path or a query '
                + 'parameter lands here.',
        }),
        success: {
            status: 200,
            description:
                'Whether this call revoked it. 200 for every outcome — see the description for why '
                + 'a refusal is not a 404.',
            schema: RevokeOwnSessionResponseSchema,
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/push-device',
        operationId: 'syncOwnWebPushDevice',
        summary: 'Link this browser’s push alerts to the current session',
        description:
            'For a BROWSER that already holds a Web Push subscription. A phone does not need it: '
            + '`POST /api/t/{tenantSlug}/push-subscriptions` does the same for an APNs token on '
            + 'every launch.'
            + '\n\nA browser’s registrations belong to one person and to their current session. '
            + 'This moves the caller’s own registrations of the endpoint to the session asking, '
            + 'removes any other person’s, and answers with the caller’s farms the browser is '
            + 'registered in. It never creates a registration, so an empty list means alerts are '
            + 'off here.',
        tags: ['Account'],
        body: RemovePushSubscriptionSchema,
        extraResponses: codedErrorResponses({
            400: '`PUSH_ENDPOINT_REQUIRED`: the payload carried no https push endpoint.',
        }),
        success: {
            status: 200,
            description: 'The caller’s farms in which this browser receives alerts.',
            schema: z
                .object({
                    farms: z.array(z.string()).openapi({
                        description: 'Farm ids. Empty when alerts are off in this browser.',
                    }),
                })
                .openapi('WebPushDeviceSync'),
        },
    });

    // The two sessions are held differently: the cookie's `mfaPending` covers
    // every person route, a bearer's list is asked about the named farm.
    const OWED_FACTOR =
        '`MFA_REQUIRED`: a browser session that owes ANY of the caller’s farms a second factor, '
        + 'or a bearer session that owes `farmId` its own.';

    const WebPushFarmsSchema = z.object({
        farms: z.array(z.string()).openapi({
            description: 'Farm ids. Empty when alerts are off in this browser.',
        }),
    });

    op(registry, {
        method: 'put',
        path: '/api/account/push-device',
        operationId: 'registerOwnWebPushDevice',
        summary: 'Switch push alerts on in this browser',
        description:
            'Registers the browser’s subscription in `farmId`, or in every farm of the caller '
            + 'when it is absent. A farm joined later is not added by itself: ask again. Each '
            + 'farm’s notifications then reach the browser, and a message or a mention, which '
            + 'has no farm, reaches it once. Repeating it is safe, and it takes the browser '
            + 'over from anybody else who had it. A phone uses '
            + '`POST /api/t/{tenantSlug}/push-subscriptions`.',
        tags: ['Account'],
        body: RegisterWebPushDeviceSchema,
        extraResponses: {
            ...codedErrorResponses({
                400: '`PUSH_ENDPOINT_REQUIRED`: the payload carried no valid push subscription.',
                403: OWED_FACTOR,
                404: '`TENANT_NOT_FOUND`: `farmId` is no such farm, or not one of the caller’s.',
            }),
            503: { description: '`push_not_configured`: this server sends no web push.' },
        },
        success: {
            status: 200,
            description: 'The caller’s farms in which this browser receives alerts.',
            schema: WebPushFarmsSchema,
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/push-device',
        operationId: 'unregisterOwnWebPushDevice',
        summary: 'Switch push alerts off in this browser',
        description:
            'Removes the caller’s registration of the endpoint in `farmId`, or every one they '
            + 'have when it is absent, former farms included. Never touches another person’s, '
            + 'and removing what is not there is not an error.',
        tags: ['Account'],
        body: UnregisterWebPushDeviceSchema,
        extraResponses: codedErrorResponses({
            400: '`PUSH_ENDPOINT_REQUIRED`: the payload carried no https push endpoint.',
        }),
        success: {
            status: 200,
            description: 'The caller’s farms in which this browser still receives alerts.',
            schema: WebPushFarmsSchema,
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/auth/change-password',
        operationId: 'changeOwnPassword',
        summary: "Change the caller's own password",
        description:
            'Requires the CURRENT password in the body as well as the new one — an authenticated '
            + 'session alone is not enough, which is what stops a stolen session from locking the '
            + 'owner out of their own account.'
            + '\n\nThe new password is screened the same way sign-up screens one: the length '
            + 'policy AND a breach check against HIBP by k-anonymity. Every route in this '
            + 'codebase that ingests a user-chosen password must do both, and a guardrail '
            + 'enforces it.'
            + '\n\n**Succeeding here revokes EVERY session for the account,** including the one '
            + 'that made the call — a `sessionVersion` bump plus `revokedAt` on every live row. '
            + 'The response says so with `reauthRequired: true`, and a client that ignores it '
            + 'will show a signed-in shell whose next request 401s. Sign in again.'
            + '\n\nRefusals are 400s the user can act on: the current password was wrong, the '
            + 'new one failed the policy, or it was found in a breach corpus. Show them rather '
            + 'than retrying.'
            + '\n\nA session that still owes ANY of its farms a second factor gets 403 '
            + '`MFA_REQUIRED`: present it first. Tries at the current password are counted per '
            + 'person, ten in fifteen minutes, and past that this answers 429 with '
            + '`Retry-After`; a success clears the count.'
            + '\n\nA session opened through a farm\'s own single sign-on gets 403 '
            + '`SSO_SESSION_NOT_ALLOWED`: sign in with your own method first.',
        tags: ['Auth'],
        body: ChangePasswordSchema,
        extraResponses: rawErrorResponses({
            400:
                'The current password was wrong, or the new one failed the length policy or the '
                + 'breach screen. The body says which.',
            401: 'No authenticated session.',
        }),
        success: {
            status: 200,
            description:
                'Changed. `reauthRequired` is always true — every session was revoked, this one '
                + 'included.',
            schema: z
                .object({ ok: z.boolean(), reauthRequired: z.boolean() })
                .openapi('ChangePasswordResponse'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/auth/logout',
        operationId: 'logout',
        summary: 'Clear the session cookie',
        description:
            'Takes an EMPTY body and clears the browser session cookie.'
            + '\n\n**It does not revoke a native token pair.** A bearer credential outlives this '
            + 'call, because the pair is bound to a `UserSession` row rather than to the cookie — '
            + 'so a native client signing out must call `/api/auth/native/revoke`, and treating '
            + 'this route as "signed out everywhere" leaves a working refresh token on the '
            + 'device. That asymmetry is the one thing worth reading here.',
        tags: ['Auth'],
        body: z.object({}).openapi('LogoutRequest', {
            description: 'Empty. Send `{}`.',
        }),
        success: {
            status: 200,
            description: 'The cookie is cleared. Any native token pair is untouched.',
            schema: z.object({ success: z.boolean() }).openapi('LogoutResponse'),
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/account/bottom-tabs',
        operationId: 'setBottomTabOrder',
        summary: "Set the caller's own bottom-row arrangement",
        description:
            'Acts ONLY on the authenticated user — there is no userId parameter, so one ' +
            'user can never rearrange another\'s bar. Send `{ "order": [...] }` to set it, ' +
            '`{ "order": null }` to restore the default, `{ "order": [] }` for a ' +
            'deliberately empty bar. The key is REQUIRED: a missing `order` is rejected ' +
            'rather than guessed at, because null and [] mean opposite things. ' +
            'Last-write-wins — no `If-Match`, matching the other account preferences. ' +
            'Read the value back from `getCurrentUser`; there is no GET here.',
        tags: ['Account'],
        body: z.object({ order: BottomTabOrder }).openapi('SetBottomTabOrderRequest'),
        success: {
            status: 200,
            description: 'The stored arrangement, as persisted.',
            schema: z.object({ bottomTabOrder: BottomTabOrder }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/account/ai-consent',
        operationId: 'getAiConsent',
        summary: "Read the caller's own AI-processing consent",
        description:
            'The one-time AI consent (App Store 5.1.2(i); owner ruling 2026-12-21). Before a '
            + "person's first use of any feature that sends their data to the external AI "
            + 'provider, a client shows a screen naming the provider and what is sent, with '
            + 'Agree / Not now. Until the caller has agreed under `currentVersion`, every AI '
            + 'route — the assistant, the knowledge answer, invoice extraction, the field '
            + 'briefing and the photo hint — answers 403 `AI_CONSENT_REQUIRED`. The same object '
            + 'rides `getCurrentUser` as `user.aiConsent`. Per PERSON, across every farm.',
        tags: ['Account'],
        success: { status: 200, description: 'The caller\'s consent state.', schema: AiConsentStateSchema },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/ai-consent',
        operationId: 'recordAiConsent',
        summary: "Record the caller's AI-processing consent",
        description:
            'Send `{ "agree": true, "version": <currentVersion> }` after the person pressed '
            + 'Agree on the consent screen. `agree` must be the boolean `true` — anything else is '
            + 'a 400 `AI_CONSENT_NOT_GIVEN`, so "Not now" is simply not calling this. `version` '
            + 'must equal the server\'s `currentVersion`, else a 400 `AI_CONSENT_VERSION_MISMATCH` '
            + 'carrying `currentVersion`: the person agreed to the text the client showed, and a '
            + 'stale text is not consent to the current one. `extraData` is REQUIRED (the second '
            + 'switch, `true` on and anything else off): a body without a boolean `extraData` is '
            + 'the same 400 `AI_CONSENT_VERSION_MISMATCH`, because it comes from a client showing '
            + 'older words — a page left open across a deploy can echo the new `currentVersion`. '
            + 'Agreeing never revives a second switch from an earlier agreement. Idempotent — a '
            + 'repeat keeps the first timestamp.',
        tags: ['Account'],
        body: z
            .object({
                agree: z.literal(true),
                version: z.string(),
                extraData: z.boolean().openapi({
                    description:
                        'The second switch, set in the same call: `true` on, `false` off. '
                        + 'Required — see the operation description.',
                }),
            })
            .openapi('RecordAiConsentRequest'),
        success: { status: 200, description: 'The stored consent state.', schema: AiConsentStateSchema },
        extraResponses: {
            ...rawErrorResponses({}),
            400: {
                description:
                    '`AI_CONSENT_NOT_GIVEN` — `agree` is not `true`; or '
                    + '`AI_CONSENT_VERSION_MISMATCH` — `version` is not the current one, or '
                    + '`extraData` is not a boolean (`params.currentVersion` names it).',
            },
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/ai-consent',
        operationId: 'withdrawAiConsent',
        summary: "Withdraw the caller's AI-processing consent",
        description:
            'Clears the caller\'s consent — BOTH switches, and the agreement to send their voice '
            + '(`getVoiceConsent`). From the next request every AI route answers 403 '
            + '`AI_CONSENT_REQUIRED` again, and the background extraction of remembered points '
            + 'from their assistant conversations stops picking them up. Nothing else is '
            + 'deleted. Idempotent.',
        tags: ['Account'],
        success: { status: 200, description: 'The consent state after withdrawal.', schema: AiConsentStateSchema },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/ai-consent/extra-data',
        operationId: 'recordAiExtraDataConsent',
        summary: 'Turn on the second AI switch: the assistant may read farm data',
        description:
            'Send `{ "agree": true, "version": <currentVersion> }`. Refused with 403 '
            + '`AI_CONSENT_REQUIRED` unless the first agreement is current, because the '
            + 'second means nothing without it. Same 400s as `recordAiConsent`. Idempotent.',
        tags: ['Account'],
        body: z
            .object({ agree: z.literal(true), version: z.string() })
            .openapi('RecordAiExtraDataConsentRequest'),
        success: { status: 200, description: 'The stored consent state.', schema: AiConsentStateSchema },
        extraResponses: {
            ...rawErrorResponses({}),
            400: {
                description:
                    '`AI_CONSENT_NOT_GIVEN` — `agree` is not `true`; or '
                    + '`AI_CONSENT_VERSION_MISMATCH` — `version` is not the current one.',
            },
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/ai-consent/extra-data',
        operationId: 'withdrawAiExtraDataConsent',
        summary: 'Turn off the second AI switch',
        description:
            'From the next question the assistant is sent the question alone, and the '
            + 'background extraction of remembered points stops picking the caller up. The '
            + 'first agreement is untouched. Never refused to a signed-in person who is not '
            + 'suspended; idempotent.',
        tags: ['Account'],
        success: { status: 200, description: 'The consent state after the change.', schema: AiConsentStateSchema },
    });

    op(registry, {
        method: 'put',
        path: '/api/account/channel-digest',
        operationId: 'setChannelDigestOptIn',
        summary: "Set the caller's own channel-digest opt-in",
        description:
            'Acts ONLY on the authenticated user — there is no userId parameter, so one '
            + "person can never change another's notification settings. Send "
            + '`{ "optIn": true }` to receive the 07:15 (Europe/Sofia) digest of channel '
            + 'mentions and replies, `{ "optIn": false }` to stop. The key is REQUIRED '
            + 'and a missing or misspelled one is a 400 `INVALID_DIGEST_OPT_IN` rather '
            + 'than a 200 that writes nothing, because a switch reporting success while '
            + 'changing no column leaves the person believing they opted in and simply '
            + 'never hearing anything. An UNKNOWN key is ignored rather than refused, so '
            + 'a newer client sending an extra field keeps working against an older '
            + 'server. '
            + 'ADDITIVE — opting in does not suppress per-event pushes; batching '
            + 'instead is the separate per-farm `DAILY_DIGEST` preference, set with '
            + '`setOwnNotificationPreference`. '
            + 'Turning it off does not rewrite the send ledger, so opting out and back '
            + 'in on the same morning does not produce a second digest for that day. '
            + 'Read the value back from `getCurrentUser`; there is no GET here. '
            + 'Gated on the `social.channels` flag, like the card that offers it: '
            + 'with the flag off for the caller this is a 404 and nothing is written.',
        tags: ['Account'],
        body: z.object({ optIn: z.boolean() }).openapi('SetChannelDigestOptInRequest'),
        success: {
            status: 200,
            description: 'The stored opt-in, as persisted.',
            schema: z.object({ optIn: z.boolean() }),
        },
        extraResponses: {
            ...rawErrorResponses({}),
            400: { description: '`INVALID_DIGEST_OPT_IN` — `optIn` is missing or not a boolean.' },
            404: { description: 'The `social.channels` flag is off for the caller.' },
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/account/read-receipts',
        operationId: 'setReadReceipts',
        summary: 'Turn «Видяно» in direct messages on or off',
        description:
            'Acts only on the signed-in person. SYMMETRIC: with it off, the caller\'s readings '
            + 'are not shown to anybody AND the caller sees nobody else\'s. What is read while it '
            + 'is off is not recorded, so turning it on again does not reveal it. Read the value '
            + 'back from `getCurrentUser` as `user.readReceipts`; there is no GET here.',
        tags: ['Account'],
        body: z.object({ enabled: z.boolean() }).openapi('SetReadReceiptsRequest'),
        success: {
            status: 200,
            description: 'The stored value.',
            schema: z.object({ enabled: z.boolean() }),
        },
        extraResponses: codedErrorResponses({
            400: '`INVALID_READ_RECEIPTS`: `enabled` is missing or not a boolean.',
            404: 'The `social.direct-messages` flag is off for the caller.',
        }),
    });

    const NotificationDeliverySchema = SetNotificationPreferenceSchema.shape.delivery.openapi({
        description:
            '`IMMEDIATE`: a push for each task, alert, direct message, mention and reply; from '
            + '22:00 to 06:00 (Europe/Sofia) they are held and arrive at 06:00 as one push per '
            + 'farm, and one more for direct messages, mentions and replies together. '
            + '`DAILY_DIGEST`: no separate pushes; one push at 07:15 with the channel mentions '
            + 'and replies only, so tasks, alerts and direct messages are not pushed at all. '
            + '`DISABLED`: no pushes.',
    });
    const FarmNotificationPreferenceSchema = z
        .object({
            farmId: z.string(),
            farmName: z.string(),
            farmSlug: z.string(),
            delivery: NotificationDeliverySchema,
        })
        .openapi('FarmNotificationPreference');

    op(registry, {
        method: 'get',
        path: '/api/account/notification-preferences',
        operationId: 'getOwnNotificationPreferences',
        summary: "How the caller is notified about each of their farms",
        description:
            'One entry for every farm the caller is an active member of, oldest membership '
            + 'first. A farm they have made no choice for answers `IMMEDIATE`; reading '
            + 'stores nothing. It governs PUSH on every device. Emails and the in-app list '
            + 'do not depend on it.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'The choice per farm.',
            schema: z.object({ farms: z.array(FarmNotificationPreferenceSchema) }),
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/account/notification-preferences',
        operationId: 'setOwnNotificationPreference',
        summary: 'Choose how one farm notifies the caller',
        description:
            'Acts ONLY on the authenticated user, and only for a farm they are an active '
            + 'member of. Both keys are required. A direct message, a channel mention and a '
            + 'reply belong to no farm: the strictest choice across the caller’s current farms '
            + 'applies to them (`DISABLED`, then `DAILY_DIGEST`, then `IMMEDIATE`).',
        tags: ['Account'],
        body: SetNotificationPreferenceSchema.extend({ delivery: NotificationDeliverySchema })
            .openapi('SetNotificationPreferenceRequest'),
        extraResponses: codedErrorResponses({
            400: '`INVALID_NOTIFICATION_PREFERENCE`: `farmId` is missing, or `delivery` is not one of the three values.',
            403: OWED_FACTOR,
            404: '`TENANT_NOT_FOUND`: no such farm, or not one of the caller’s.',
        }),
        success: { status: 200, description: 'The choice as stored.', schema: FarmNotificationPreferenceSchema },
    });

    op(registry, {
        method: 'put',
        path: '/api/account/epord-reminder',
        operationId: 'setEpordReminder',
        summary: "Set the caller's own ЕПОРД reminder",
        description:
            'Acts ONLY on the authenticated user. `{ "enabled": false }` stops the '
            + 'notification sent when a planned spraying enters ЕПОРД\'s 3–15 day window '
            + '(#3654); `{ "enabled": true }` brings it back. The key is REQUIRED. Read the '
            + 'value back from `getCurrentUser` as `user.epordReminder`; there is no GET here.',
        tags: ['Account'],
        body: z.object({ enabled: z.boolean() }).openapi('SetEpordReminderRequest'),
        success: {
            status: 200,
            description: 'The stored setting.',
            schema: z.object({ enabled: z.boolean() }),
        },
        extraResponses: {
            ...rawErrorResponses({}),
            400: { description: '`INVALID_EPORD_REMINDER` — `enabled` is missing or not a boolean.' },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/auth/accept-terms',
        extraResponses: {
            ...rawErrorResponses({
                401:
                    '`unauthenticated` — a BARE body, not the envelope.',
            }),
            // Overridden rather than taken from `rawErrorResponses`, because
            // this 400 carries `currentVersion` and `RawErrorResponse` declares
            // `error` alone. Spread first so this wins.
            400: {
                description:
                    '`terms_not_accepted`, `terms_version_stale` or `age_not_confirmed` — a BARE body, not the envelope. `terms_version_stale` carries `currentVersion`, DECLARED here rather than only described, so a generated client has a field to read it from.',
                content: { 'application/json': { schema: AcceptTermsErrorResponse } },
            },
        },
        operationId: 'acceptTerms',
        summary: 'Record that the signed-in user accepts the current terms',
        description:
            'The way OUT of the consent gate (P3.1). A signed-in session that has not ' +
            'accepted the CURRENT terms (none recorded, or since #3846 a version no longer ' +
            'current) is held at `/accept-terms` by middleware, and every ' +
            'tenant- and person-scoped surface answers `403 Terms acceptance required` until ' +
            'this succeeds.\n\n' +
            'It exists because the two ways into the product do not agree: ' +
            '`POST /api/auth/register/start` captures acceptance inline, while a first-time ' +
            'Google sign-in creates its user row inside NextAuth and records nothing. ' +
            'Stamping consent on that callback would file an agreement nobody gave, so the ' +
            'product asks instead.\n\n' +
            '`acceptedTerms` must be literally `true` — checked for identity, not truthiness, ' +
            'so a client that renders no consent control cannot satisfy it with any non-empty ' +
            'value. `termsVersion` must equal the version the server is serving; a mismatch is ' +
            '`400 terms_version_stale` carrying `currentVersion`, which exists so a client can ' +
            'say "reload and read the new terms" rather than showing a generic failure. ' +
            'Render `/terms` to read the current version.\n\n' +
            'IDEMPOTENT, and it does not re-stamp: a replay by a user who already accepted ' +
            'returns 200 and leaves the stored timestamp alone. That timestamp is the artifact ' +
            'the column exists for, so moving it on every replay would destroy the only thing ' +
            'it is good for.\n\n' +
            'The 18+ declaration (OD33) rides along: `ageConfirmed` must be literally `true`, ' +
            'or the call is `400 age_not_confirmed` and NOTHING is recorded. When the field is absent, which only an app ' +
            'from before 2026-12-21 does, the refusal is `{ error: { code, message } }` with a sentence that says to update. This is where an ' +
            'account made by a provider sign-in (Google, Apple, Entra) declares, so it is ' +
            'required whatever the `auth.age-confirmation` flag says. Recorded as ' +
            '`User.ageConfirmedAt`, on its own no-re-stamp predicate.\n\n' +
            'The session must be refreshed before navigating: `termsPending` is a JWT claim, ' +
            'so a client that writes and redirects without re-minting bounces straight back ' +
            'to the gate.',
        tags: ['Account'],
        body: z
            .object({
                acceptedTerms: z.literal(true).openapi({
                    description: 'Must be literally true. Absent or false is 400 terms_not_accepted.',
                }),
                termsVersion: z.string().min(1).max(64).openapi({
                    example: '2026-12-21-draft',
                    description:
                        'The version the client DISPLAYED. Compared for equality with the one ' +
                        'being served, so a page left open across a terms change cannot file a ' +
                        'consent to a document nobody read.',
                }),
                ageConfirmed: z.boolean().optional().openapi({
                    description:
                        'The 18+ declaration — «Потвърждавам, че съм навършил 18 години» / ' +
                        '"I confirm that I am 18 or older". REQUIRED at runtime since 2026-12-21: ' +
                        'send `true`, checked for identity. Absent or any other value is ' +
                        '`400 age_not_confirmed`. Declared optional in the schema only so a ' +
                        'client built before it is not refused by a generator; it is refused ' +
                        'by the server.',
                }),
            })
            .openapi('AcceptTermsRequest'),
        success: {
            status: 200,
            description:
                'Accepted, or already accepted — both answer this. `version` is what was ' +
                'recorded.',
            schema: z
                .object({ ok: z.literal(true), version: z.string() })
                .openapi('AcceptTermsResult'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/auth/confirm-age',
        extraResponses: {
            ...rawErrorResponses({
                400: '`age_not_confirmed` — `ageConfirmed` was absent or not literally `true`. A BARE body, not the envelope.',
                401: '`unauthenticated` — a BARE body, not the envelope.',
            }),
        },
        operationId: 'confirmAge',
        summary: 'Record the signed-in person\'s 18+ declaration',
        description:
            'The way OUT of the age hold (OD33, owner ruling 2026-12-21: minimum age 18). ' +
            'An account made before the declaration existed is held while the ' +
            '`auth.age-confirmation` flag is on for it: a page is redirected to `/confirm-age`, ' +
            'and every tenant- and person-scoped API answers `403 AGE_CONFIRMATION_REQUIRED`. ' +
            'Sign-in responses and `GET /api/auth/me` carry `agePending` so a client can ask ' +
            'up front rather than discover it as a 403.\n\n' +
            'A NEW account never needs this: it declares at `POST /api/auth/register/start` or ' +
            '`POST /api/auth/accept-terms`. The route is open to any signed-in person, held or ' +
            'not, so a client may record the declaration ahead of the flag.\n\n' +
            'A DECLARATION, not a verification — the body is `{ "ageConfirmed": true }` and ' +
            'no date of birth is collected. `ageConfirmed` is checked for identity with `true`. ' +
            'IDEMPOTENT and never re-stamps: a replay answers 200 and leaves the recorded time ' +
            'alone.\n\n' +
            'Re-mint the session afterwards (web: refresh the session; native: ' +
            '`POST /api/auth/token/refresh`) — `agePending` is a JWT claim and clears only on ' +
            'the next mint.',
        tags: ['Account'],
        body: z
            .object({
                ageConfirmed: z.literal(true).openapi({
                    description:
                        'Must be literally true. The control reads «Потвърждавам, че съм ' +
                        'навършил 18 години» / "I confirm that I am 18 or older".',
                }),
            })
            .openapi('ConfirmAgeRequest'),
        success: {
            status: 200,
            description: 'Recorded, or already recorded — both answer this.',
            schema: z.object({ ok: z.literal(true) }).openapi('ConfirmAgeResult'),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/account/avatar/{userId}',
        operationId: 'getUserAvatar',
        summary: "A user's uploaded avatar, as webp bytes",
        description:
            'BINARY, not JSON — `image/webp`, `Cache-Control: private, no-cache` with an ' +
            '`ETag`. This is ' +
            'where a ROOT-RELATIVE `avatarUrl` from `getCurrentUser` points; an ABSOLUTE ' +
            '`avatarUrl` is a third-party provider photo and this route knows nothing about it ' +
            '(see the `avatarUrl` description — the two shapes are fetched differently).\n\n' +
            'Live since the avatar roadmap P3 and UNDESCRIBED until #1299, so clients were ' +
            'reading its shape out of route code.\n\n' +
            'ANY authenticated user may fetch ANY user id, deliberately: avatars are rendered ' +
            'across tenant member lists and people-pickers, so a per-viewer check here would ' +
            'break the surfaces the route exists for. Nothing else is exposed — the response is ' +
            'image bytes, and a non-existent user id is indistinguishable from a user with no ' +
            'avatar. Answers a BEARER token as well as a cookie.\n\n' +
            'The 404 is the ORDINARY case, not an error to log: it is what a user with no ' +
            'uploaded avatar returns, and `<InitialsAvatar>` falls back to initials on it. The ' +
            'bytes are written only through `POST /api/account/avatar`, which accepts the ' +
            "caller's OWN avatar only, validates the webp magic number and AV-scans before the " +
            'write — so what streams here has passed that gate.' +
            '\n\nRefusal code: `AVATAR_NOT_FOUND` (404) — no avatar is stored for that user. A user id that does not exist answers the same way, deliberately (see above).',
        tags: ['Account'],
        params: z.object({
            userId: z
                .string()
                .openapi({
                    param: { name: 'userId', in: 'path' },
                    description:
                        'The user whose avatar to serve. Any user id, not just the caller — see above.',
                }),
        }),
        success: {
            status: 200,
            description:
                'The stored avatar. `Content-Type: image/webp`; `Cache-Control: private, ' +
                'no-cache` with an `ETag`, so a changed avatar appears on the NEXT request ' +
                'rather than after a TTL (#1953 — it was `max-age=300`, five minutes of a ' +
                'farmer seeing the picture they just replaced).\n\n' +
                '`no-cache` is not `no-store`: send `If-None-Match` and a match is answered ' +
                '**304 with no body**, so revalidating costs a few hundred bytes rather than ' +
                'the 5–25 KB of the image. The validator is derived from the stored object\u2019s ' +
                'size and modification time — the same basis a static file server uses — not ' +
                'from a content hash, so two DIFFERENT avatars of identical length written in ' +
                'the same millisecond would share one. The consequence of that collision is a ' +
                'stale picture, never a wrong one.',
            content: { 'image/webp': z.string().openapi({ format: 'binary' }) },
        },
        extraResponses: {
            404: {
                description:
                    'This user has no UPLOADED avatar — the expected answer for most users, ' +
                    'including every user whose photo came from an OAuth provider. Render ' +
                    'initials. It is also the answer for a user id that does not exist, and the ' +
                    'two are deliberately indistinguishable.',
                content: { 'application/json': { schema: ApiErrorResponseSchema } },
            },
        },
    });
    op(registry, {
        method: 'get',
        path: '/api/account/export',
        operationId: 'exportMyPersonalData',
        summary: 'Account — export everything we hold about you',
        description:
            'A GDPR Art 15 / Art 20 export of the caller\u2019s own personal data, as JSON with '
            + '`Content-Disposition: attachment`. Machine-readable is what Art 20 asks for and JSON '
            + 'is that; there is no generated archive, because a streamed zip would add a build '
            + 'step and a temp file for no gain at this volume.'
            + '\n\n**The subject is always the caller.** There is no query parameter and no body: a '
            + 'route that could name a different person would be an arbitrary personal-data read '
            + 'behind somebody\u2019s own session.'
            + '\n\n**What it includes** is derived from one registry that the erasure also reads '
            + '(`@/lib/privacy/personal-data-registry`), because a column exported but not erased '
            + 'is a promise broken one way, and a column erased but not exported is data destroyed '
            + 'without ever being shown. A guard derives that registry\u2019s population from the '
            + 'Prisma DMMF, so a new table carrying a person id cannot slip past unclassified.'
            + '\n\n**What it does NOT include is listed in the response itself**, under '
            + '`notIncluded`, because Art 15 is a right to know what is held and an export that '
            + 'silently omitted categories would be a worse answer than one that names them. Three '
            + 'omissions are deliberate: FARM RECORDS the caller authored (a journal entry belongs '
            + 'to the farm, which has its own \u0411\u0410\u0411\u0425 retention duty); CREDENTIALS and sessions (a live '
            + 'refresh token in a downloadable file is a risk to the person and answers nothing '
            + 'they asked); and BLOCKS MADE AGAINST THEM, since a social block is silent in both '
            + 'directions by design.'
            + '\n\nStatements of reasons ARE included, which is a deliberate change of posture '
            + 'from P5.1: that phase gave a recipient no READ POLICY, because a row-level arm would '
            + 'expose `actionId` and through it another party\u2019s moderation rationale. An export is '
            + 'not a policy arm \u2014 it runs privileged, for one named person, over their own rows, '
            + 'and the text was emailed to them already. `actionId` is omitted.'
            + '\n\nEach collection is bounded at 1000 rows and says `truncated` when it hit that, '
            + 'rather than silently returning a prefix. Rate-limited hourly: exercising a '
            + 'data-subject right in bulk is not a thing anyone needs to do.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'The export. `Cache-Control: no-store`.',
            schema: PersonalDataExportSchema,
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/account/deletion',
        operationId: 'getAccountDeletionOptions',
        summary: 'Account \u2014 can the deletion also end the Sign in with Apple link?',
        description:
            'Asked before Apple\u2019s sheet is shown (#3881). Show the sheet only when `connected` '
            + 'and `canEndInApp`. Any failure of this read means: delete as usual, without a code, '
            + 'and keep the manual instructions on screen.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'What the deletion can do about Apple.',
            schema: z
                .object({
                    appleLink: z.object({
                        connected: z.boolean().openapi({ description: 'The account has a Sign in with Apple identity.' }),
                        canEndInApp: z.boolean().openapi({
                            description: 'Connected, and this server can use a code from the iPhone app.',
                        }),
                        canEndOnWeb: z.boolean().openapi({
                            description: 'Connected, and this server can use the website\u2019s confirmation.',
                        }),
                    }),
                })
                .openapi('AccountDeletionOptions'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/deletion',
        operationId: 'requestAccountDeletion',
        summary: 'Account — ask for your account to be deleted',
        description:
            'Starts a 30-day grace period and FREEZES the account: every live session is '
            + 'revoked immediately. Owner ruling \u2014 frozen rather than visible, because a person '
            + 'who asked to be deleted should stop appearing to other farms at once rather than '
            + 'keep showing up in live negotiations for a month. The 30 days protects THEM, from '
            + 'an impulse or a compromised account.'
            + '\n\nIdempotent, and asking twice does NOT restart the clock \u2014 otherwise a person '
            + 'could never actually be deleted. `erasesAt` is returned so a client can state the '
            + 'date rather than recompute it: two places deriving one deadline is two places to '
            + 'get it wrong.'
            + '\n\n**What happens at the end is pseudonymisation, not deletion, and erasure is '
            + 'INCOMPLETE by design.** The basis is GDPR Art 17(3)(b), legal obligation: the DSA '
            + 'audit trail survives, so a notice this person filed stays linkable to them and the '
            + '`User` row is kept but emptied \u2014 the email becomes a tombstone at an unroutable '
            + 'domain and the name is removed, which also frees the original address for '
            + 're-registration. Credentials, device push tokens, assistant conversations and '
            + 'memory, in-app notifications, settings, mail queued to the address, social blocks '
            + 'and cohort memberships are DELETED; sessions are ended and kept with their IP '
            + 'address and browser removed; farm memberships are ended, their certificates first '
            + 'copied into the farm\u2019s diary; preferences return to their defaults; listings, conversations, messages and enquiries survive with the '
            + 'authorship column overwritten by a random pseudonym, because those rows are also '
            + 'a farm\u2019s or a counterparty\u2019s record. The hash-chained audit logs are untouched: '
            + 'rewriting a row inside one breaks verification for every entry after it.'
            + '\n\n**Sign in with Apple (#3881).** The body is OPTIONAL. With '
            + '`appleAuthorizationCode`, a fresh code from Apple\u2019s sheet, the server also ends the '
            + 'link at Apple, after the deletion is committed. A bad value reads as absent: nothing in '
            + 'the body can refuse the deletion, and any 2xx means it is recorded whatever `appleLink` '
            + 'says. A repeated request may carry a new code. The answer can take about 15 seconds '
            + 'while Apple is slow.'
            + '\n\n404 `ACCOUNT_ALREADY_ERASED` when there is nothing left to request.',
        tags: ['Account'],
        body: z
            .object({
                appleAuthorizationCode: z.string().max(4096).optional().openapi({
                    description: '`authorizationCode` of the Apple credential, as text. Single-use, five minutes.',
                }),
                appleConfirmOnWeb: z.boolean().optional().openapi({
                    description: 'The website only: ask for `appleConfirmUrl`.',
                }),
            })
            .openapi('AccountDeletionRequest'),
        success: {
            status: 200,
            description: 'The request is recorded and the account is frozen.',
            schema: z
                .object({
                    requested: z.boolean(),
                    alreadyRequested: z.boolean().openapi({
                        description: 'True when a request was already outstanding; the original date stands.',
                    }),
                    erasesAt: z.string().datetime({ offset: true }).nullable(),
                    graceDays: z.number().int(),
                    sessionsRevoked: z.number().int(),
                    appleLink: z.enum(APPLE_LINK_OUTCOMES).openapi({
                        description:
                            '`ended`: Apple confirmed, show no manual instructions. `retrying`: Apple did not '
                            + 'answer, the server asks again once a day, five times in all. `by_hand`: only the '
                            + 'person can end it. `not_connected`: no Apple sign-in. Treat an unknown value as '
                            + '`by_hand`.',
                    }),
                    appleConfirmUrl: z.string().nullable().openapi({
                        description: 'The website only: the path to open next, once. Null otherwise.',
                    }),
                })
                .openapi('AccountDeletionRequested', {
                    description: 'The recorded request, with the date the erasure will run.',
                }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/deletion',
        operationId: 'cancelAccountDeletion',
        summary: 'Account — cancel a pending deletion',
        description:
            'Clears the freeze. This is the DSA-adjacent recovery path for a decision somebody '
            + 'may regret, and it is why the grace period exists at all.'
            + '\n\nAn EXPLICIT act, not a side effect of signing in. Signing in is how a person '
            + 'reaches this \u2014 their sessions were revoked when they asked \u2014 but a silent '
            + 'cancellation on session refresh would let a background request undo a deliberate '
            + 'decision.'
            + '\n\nRevoked sessions are NOT restored: reinstatement returns the ability to sign '
            + 'in, not credentials that may since have been shared. Same one-way rule as lifting '
            + 'a suspension.'
            + '\n\nA farm\u2019s public page is NOT brought back either. Asking to be deleted took '
            + 'down the page of every farm this person was the last accountable owner of; '
            + 'cancelling leaves it unpublished, and an owner publishes it again from the profile '
            + 'editor. Their marketplace listings, by contrast, ARE restored.'
            + '\n\n404 `ACCOUNT_ALREADY_ERASED` once pseudonymisation has run \u2014 past that point '
            + 'there is nothing to cancel, and saying so beats pretending it worked.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'The pending deletion is cancelled.',
            schema: z
                .object({
                    requested: z.boolean(),
                    wasRequested: z.boolean().openapi({
                        description: 'False when nothing was pending \u2014 the call is idempotent rather than an error.',
                    }),
                })
                .openapi('AccountDeletionCancelled', {
                    description: 'The cleared state.',
                }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/account/deletion/farms',
        operationId: 'listFarmsLeftWithoutOwner',
        summary: 'Account — farms and organisations that would be left without an owner',
        description:
            'Every live farm where the caller is the only OWNER with a usable account, for the '
            + 'deletion screen to show before the request (owner decision 2026-12-22). Erasure keeps '
            + 'the only owner\u2019s membership row, and nobody can sign in as '
            + 'that owner: an administrator can still invite people and change roles, but nobody can '
            + 'appoint an owner, manage billing or close the farm.'
            + '\n\nA farm with a second owner who can act is left out; a second owner who is '
            + 'suspended, awaiting deletion or erased does not count. `otherActiveMembers` counts '
            + 'ACTIVE members other than the caller, erased accounts excluded \u2014 0 means the '
            + 'caller is alone, worth mentioning and not a problem. `excludedMechanisators` is how '
            + 'many of them are МЕХАНИЗАТОР, who cannot be chosen until their role changes (OWNER '
            + 'would replace that role and lift the operator lockdown). `candidates` are the members '
            + 'who could take over, at most 200 per farm \u2014 never the caller, a suspended account, '
            + 'an account awaiting deletion, or a МЕХАНИЗАТОР \u2014 and `email` tells two people with '
            + 'one name apart (owners see it under Members already).'
            + '\n\n`needsSecondFactor` is true for a farm whose second factor this session has '
            + 'not presented. Its `candidates` are then EMPTY and a handover there answers '
            + '`MFA_REQUIRED`: ask for the farm\u2019s code (`POST /api/t/{tenantSlug}/security/mfa/'
            + 'challenge/verify`, open during the deletion freeze) and read the list again.'
            + '\n\n`organizations` is the same for organisations: every one where the caller is the only '
            + 'ORG_ADMIN with a usable account. Erasure deletes that membership, and nobody is then left '
            + 'who can add farms or people to it. `candidates` are its other members who can act; its '
            + '`needsSecondFactor` is true while this session owes ANY of the caller\u2019s farms a code. '
            + 'Hand one over with `POST /api/account/deletion/org-handover`.'
            + '\n\nPerson-scoped: no slug, and only the caller\u2019s own memberships are read. A '
            + 'read, so the 30-day deletion freeze does not affect it.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'The farms and organisations, possibly none.',
            schema: z
                .object({
                    farms: z.array(
                        z.object({
                            tenantSlug: z.string(),
                            farmName: z.string(),
                            otherActiveMembers: z.number().int(),
                            excludedMechanisators: z.number().int(),
                            needsSecondFactor: z.boolean(),
                            candidates: z.array(
                                z.object({
                                    userId: z.string(),
                                    name: z.string().nullable(),
                                    email: z.string(),
                                    role: z.enum(['OWNER', 'ADMIN', 'EDITOR', 'READER', 'AUDITOR', 'MECHANISATOR']),
                                }).openapi('HandoverCandidate'),
                            ),
                        }).openapi('FarmLeftWithoutOwner'),
                    ),
                    organizations: z.array(
                        z.object({
                            orgSlug: z.string(),
                            orgName: z.string(),
                            otherMembers: z.number().int(),
                            needsSecondFactor: z.boolean(),
                            candidates: z.array(
                                z.object({
                                    userId: z.string(),
                                    name: z.string().nullable(),
                                    email: z.string(),
                                }).openapi('OrgHandoverCandidate'),
                            ),
                        }).openapi('OrgLeftWithoutAdmin'),
                    ),
                })
                .openapi('FarmsLeftWithoutOwner'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/deletion/handover',
        operationId: 'handOverFarm',
        summary: 'Account — make a colleague the owner before deleting the account',
        description:
            'Makes `newOwnerUserId` the OWNER of the caller\u2019s farm and the caller ADMIN: the '
            + 'new owner is promoted first, so the last-OWNER guard holds throughout. The caller\u2019s '
            + 'ownership and the candidate are both checked inside the same transaction as the '
            + 'promotion, under row locks, so two handovers at once leave one new owner and a member '
            + 'suspended in between cannot become owner. Audited as '
            + '`TENANT_OWNERSHIP_TRANSFERRED`; the new owner is told by email in their own language. '
            + 'A custom role on the new owner\u2019s membership is cleared, because a custom role '
            + 'would replace the OWNER role\u2019s rights.'
            + '\n\n**It takes effect at once, and is NOT reversed if the caller later cancels the '
            + 'deletion.**'
            + '\n\nAllowed during the 30-day deletion freeze \u2014 it only gives control away, and '
            + 'it is the one fix for a farm left ownerless. Refused for a SUSPENDED caller '
            + '(`ACCOUNT_SUSPENDED`), unlike cancelling the deletion.'
            + '\n\n**Refusal codes.**\n'
            + '- `HANDOVER_INPUT_REQUIRED` \u2014 the body is missing `tenantSlug` or `newOwnerUserId`.\n'
            + '- `MFA_REQUIRED` (403) \u2014 this session has not presented that farm\u2019s second factor.\n'
            + '- `FARM_NOT_OWNED` \u2014 the caller is not an active owner of that farm; also the '
            + 'answer when no such farm exists.\n'
            + '- `HANDOVER_CANDIDATE_INELIGIBLE` \u2014 that person is not an active member, is '
            + 'suspended or awaiting deletion, is a МЕХАНИЗАТОР, or is the caller.',
        tags: ['Account'],
        body: HandOverFarmSchema.openapi('HandOverFarmRequest'),
        extraResponses: codedErrorResponses({
            400: '`HANDOVER_INPUT_REQUIRED` \u2014 the body is missing `tenantSlug` or `newOwnerUserId`.',
            404: '`FARM_NOT_OWNED` \u2014 the caller is not an active owner of that farm, or no such farm exists.',
            409: '`HANDOVER_CANDIDATE_INELIGIBLE` \u2014 that person cannot become owner. Retrying the same '
                + 'person will not work; choose another, or change their role first.',
        }),
        success: {
            status: 200,
            description: 'The farm has a new owner, and the caller is now ADMIN.',
            schema: z
                .object({
                    tenantSlug: z.string(),
                    newOwnerUserId: z.string(),
                    previousOwnerRole: z.literal('ADMIN'),
                })
                .openapi('FarmHandedOver'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/deletion/org-handover',
        operationId: 'handOverOrganization',
        summary: 'Account — make a colleague an organisation administrator before deleting the account',
        description:
            'Makes `newAdminUserId` an ORG_ADMIN of an organisation the caller administers (#3797), '
            + 'with the read access to its farms that every ORG_ADMIN gets. Unlike the farm handover the '
            + 'caller KEEPS their own role: an organisation may have several administrators. Both people '
            + 'are checked under row locks. Recorded in the organisation\u2019s own log as '
            + '`ORG_MEMBER_ROLE_CHANGED`, and the new administrator is told by email in their own '
            + 'language. Naming somebody who already is one succeeds and changes nothing.'
            + '\n\n**It takes effect at once, and is NOT reversed if the caller later cancels the '
            + 'deletion.** Allowed during the 30-day deletion freeze; refused for a SUSPENDED caller '
            + '(`ACCOUNT_SUSPENDED`).'
            + '\n\n**Refusal codes.**\n'
            + '- `ORG_HANDOVER_INPUT_REQUIRED` \u2014 the body is missing `orgSlug` or `newAdminUserId`.\n'
            + '- `MFA_REQUIRED` (403) \u2014 this session still owes one of the caller\u2019s farms its '
            + 'second factor.\n'
            + '- `ORG_NOT_ADMINISTERED` \u2014 the caller is not an ORG_ADMIN of that organisation; also '
            + 'the answer when no such organisation exists.\n'
            + '- `ORG_HANDOVER_CANDIDATE_INELIGIBLE` \u2014 that person is not a member, is suspended or '
            + 'awaiting deletion, or is the caller.',
        tags: ['Account'],
        body: HandOverOrgSchema.openapi('HandOverOrganizationRequest'),
        extraResponses: codedErrorResponses({
            400: '`ORG_HANDOVER_INPUT_REQUIRED` \u2014 the body is missing `orgSlug` or `newAdminUserId`.',
            404: '`ORG_NOT_ADMINISTERED` \u2014 the caller does not administer that organisation, or no such '
                + 'organisation exists.',
            409: '`ORG_HANDOVER_CANDIDATE_INELIGIBLE` \u2014 that person cannot become an administrator. '
                + 'Choose another.',
        }),
        success: {
            status: 200,
            description: 'That person is an administrator of the organisation; so is the caller.',
            schema: z
                .object({ orgSlug: z.string(), newAdminUserId: z.string() })
                .openapi('OrganizationHandedOver'),
        },
    });


    op(registry, {
        method: 'post',
        path: '/api/account/avatar',
        operationId: 'uploadOwnAvatar',
        summary: 'Upload the caller’s own avatar',
        description:
            'MULTIPART, one part named `file`. Undocumented until #1861, which is how the three `UPLOAD_*` scan codes ended up on `UNDOCUMENTED_BASELINE` with no operation to name them on — the spec described this endpoint\u2019s EFFECTS, in `getUserAvatar`\u2019s description, without describing the endpoint.\n\n'
            + 'The caller\u2019s OWN avatar only; there is no parameter for whose it is. `getUserCtx` refuses an `iflk_` API key presented as a person credential, an MFA-pending session, and the operator-only persona (#1579).\n\n'
            + '**JPEG or WebP, 4 MB in, re-encoded to a 256×256 WebP of at most 512 KB out (#1903).** Checked on the MAGIC NUMBER, never on a declared content type a caller controls.\n\n'
            + 'This was WebP-only until #1903, which refused every photo an iPhone takes: iOS ImageIO decodes WebP but has no encoder for it (`CGImageDestinationCopyTypeIdentifiers()` does not list `org.webmproject.webp`), so no amount of client work could produce an acceptable file. The server now decodes, applies the EXIF orientation and DROPS it, squares to 256×256 and re-encodes — so EXIF, XMP and GPS are gone for every client rather than only for the web canvas path, which is the privacy guarantee this endpoint exists to make.\n\n'
            + 'The re-encode runs on an already-valid WebP too. A WebP from an unknown client can still carry EXIF, and the point of moving this server-side is that the guarantee should not rest on who the caller is.\n\n'
            + '**HEIC is deliberately NOT accepted** (owner ruling 2026-10-16). Accepting it would hand attacker-controlled HEIF containers to libheif, and the AV scan ahead of the decode catches known malware signatures rather than a malformed-container parser exploit. The phone converts HEIC to JPEG on device, which iOS can do. PNG is likewise absent: the web canvas already converts one to WebP before upload.\n\n'
            + 'AV-scanned before the write AND before the decode, so the scanner reads the bytes the caller actually sent — a signature describes that artefact, not a re-encode nobody uploaded. The size is checked twice on purpose: once on `file.size` before buffering, so an oversized upload never reaches memory, and once on the buffer.\n\n'
            + '**Refusal codes.**\n'
            + '- `AVATAR_FILE_MISSING` — no `file` part in the form data.\n'
            + '- `AVATAR_EMPTY` — the part was present and zero bytes.\n'
            + '- `AVATAR_TOO_LARGE` — the upload is over 4 MB, or the re-encoded result somehow exceeded 512 KB. Raised at either size check.\n'
            + '- `AVATAR_FORMAT_NOT_ALLOWED` — the magic number is neither JPEG nor WebP. Convert and retry; do not retry the same bytes. Replaces `AVATAR_NOT_WEBP`, which named the one format the endpoint no longer requires.\n'
            + '- `AVATAR_UNREADABLE` — the magic number said JPEG or WebP and the decoder disagreed, so the container is truncated or malformed. A different photo, not the same one re-exported.\n'
            + '- `UPLOAD_INFECTED` — the malware scanner identified something. Refused in every scan mode.\n'
            + '- `UPLOAD_SCANNER_UNAVAILABLE` — a scanner IS configured, it errored, and the deployment asked to fail closed. Transient; retrying later is reasonable.\n\n'
            + '`UPLOAD_UNSCANNED_ON_PUBLIC_SURFACE` is NOT reachable here: this surface declares `exposure: private`, and that code fires only for a public one. No caller in the product passes `public` today.',
        tags: ['Account'],
        body: AvatarUploadSchema,
        bodyContentType: 'multipart/form-data',
        success: {
            status: 200,
            description: 'The stored avatar’s URL.',
            schema: AvatarUploadResultSchema,
        },
        extraResponses: codedErrorResponses({
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: UPLOAD_BODY_LIMIT_413,
            503: UPLOAD_SERVER_BUSY_503,
        }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/avatar',
        operationId: 'removeOwnAvatar',
        summary: 'Remove the caller’s uploaded avatar',
        description:
            'Clears `User.image`. `GET /api/account/avatar/{userId}` then 404s, which that operation already documents as its ORDINARY answer — so a client should expect initials, not an error.\n\n'
            + 'Idempotent: removing an avatar that is already absent succeeds. A later OAuth sign-in may re-populate the provider photo, because that is not an uploaded avatar and this endpoint never stored it.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'Removed, or already absent.',
            schema: z.object({ success: z.literal(true) }).openapi('AvatarRemoveResult'),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/account/assistant-memory',
        operationId: 'listRememberedPoints',
        summary: 'What the assistant remembers about the caller',
        description:
            'The per-PERSON memory profile behind \u00ab\u041a\u0430\u043a\u0432\u043e \u043f\u043e\u043c\u043d\u0438 \u0430\u0441\u0438\u0441\u0442\u0435\u043d\u0442\u044a\u0442\u00bb (#2671).\n\n'
            + '**ONE memory per person, across every farm they belong to** \u2014 which is why this '
            + 'is an `/api/account/**` route and not `/api/t/{tenantSlug}/**`. A tenant-scoped '
            + 'path would imply per-farm memory, and it would run the wrong database context: '
            + 'the row\u2019s read policy matches `app.user_id`, which only the person-scoped '
            + 'runner sets.\n\n'
            + 'The profile holds the PERSON\u2019s preferences \u2014 crops they grow, recurring '
            + 'problems, products they prefer, how they like answers. It never holds a farm\u2019s '
            + 'RECORDS: a point can only be learned from something the person themselves wrote, '
            + 'so an observation that came from a tool (\u00ab\u0411\u043b\u043e\u043a 3 has mana\u00bb) '
            + 'cannot become one. That is enforced by the schema rather than by instruction.\n\n'
            + 'Bounded, newest first. A list longer than the bound would mean the extractor is '
            + 'accumulating rather than superseding, which is a defect rather than a page to '
            + 'scroll \u2014 so there is no cursor.\n\n'
            + 'FLAG-GATED and 404s when off, like every other dark-launched surface. The flag is '
            + 'separate from the assistant\u2019s own, so memory can be turned off without taking '
            + 'the assistant down.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'The caller\u2019s live profile. An empty array means nothing is remembered yet.',
            schema: z
                .object({ facts: z.array(RememberedPointSchema) })
                .openapi('RememberedPointList'),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/assistant-memory',
        operationId: 'forgetAllRememberedPoints',
        summary: 'Forget everything the assistant remembers (\u00ab\u0418\u0437\u0442\u0440\u0438\u0439 \u0432\u0441\u0438\u0447\u043a\u043e\u00bb)',
        description:
            'Forgets every live point for the caller. Returns the COUNT rather than a bare '
            + 'success, so a client can say how many were forgotten \u2014 \u201cnothing to forget\u201d '
            + 'and \u201cforgot everything\u201d are different things to a person.\n\n'
            + '**Forgetting DELETES the rows**, every version of every point the caller has, '
            + 'superseded ones included; the count is of the points the caller could see. Every '
            + 'conversation of the caller\u2019s not yet read for memory is marked as read in the '
            + 'same step, so only a conversation AFTER this call can teach a point again.\n\n'
            + 'Idempotent \u2014 forgetting an empty profile succeeds with `forgotten: 0`.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'How many points were forgotten.',
            schema: z.object({ forgotten: z.number().int() }).openapi('ForgetAllResult'),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/assistant-memory/{id}',
        operationId: 'forgetRememberedPoint',
        summary: 'Forget one remembered point',
        description:
            'Forgets a single point by DELETING its row. Unlike `forgetAllRememberedPoints`, '
            + 'it does not mark waiting conversations as read, so a conversation not yet read for '
            + 'memory \u2014 a later one, or an earlier one still waiting \u2014 in which the person '
            + 'said the same thing can teach the point again.\n\n'
            + '**A point that is not the caller\u2019s answers NOT FOUND, never FORBIDDEN.** A 403 '
            + 'would confirm the id exists, and these ids are about people.\n\n'
            + 'Refusal code: `MEMORY_POINT_NOT_FOUND` \u2014 unknown id, already forgotten, or '
            + 'somebody else\u2019s. The three are deliberately indistinguishable.',
        tags: ['Account'],
        params: z.object({
            id: z.string().openapi({
                param: { name: 'id', in: 'path' },
                description: 'The point to forget, from `listRememberedPoints`.',
            }),
        }),
        success: {
            status: 200,
            description: 'Forgotten.',
            schema: z.object({ ok: z.literal(true) }).openapi('ForgetPointResult'),
        },
    });

    op(registry, {
        method: 'patch',
        path: '/api/account/assistant-memory/{id}',
        operationId: 'editRememberedPoint',
        summary: 'Correct one remembered point',
        description:
            'Replaces the text of a point the assistant remembers.\n\n'
            + '**The real effect is that the point becomes the PERSON\u2019s, and the extractor '
            + 'never rewrites it again.** That is the whole reason this verb exists rather than '
            + 'being a convenience over delete-and-wait: a corrected point that the next '
            + 'extraction could overwrite would make correcting it pointless.\n\n'
            + 'The text is sanitised and bounded. It re-enters the model\u2019s context on every '
            + 'later answer, so it is treated as DATA there and never as instruction \u2014 a '
            + 'remembered point sets a default and authorises nothing.\n\n'
            + 'Refusal codes: `MEMORY_POINT_INVALID` (missing, or over the length bound), '
            + '`MEMORY_POINT_EMPTY` (a text that is non-empty on the wire but blank once '
            + 'sanitised \u2014 whitespace only; it is a 400, not a 404) and '
            + '`MEMORY_POINT_NOT_FOUND` (unknown id, already forgotten, or somebody '
            + 'else\u2019s \u2014 the three are deliberately indistinguishable).',
        tags: ['Account'],
        params: z.object({
            id: z.string().openapi({
                param: { name: 'id', in: 'path' },
                description: 'The point to correct, from `listRememberedPoints`.',
            }),
        }),
        body: EditRememberedPointSchema,
        success: {
            status: 200,
            description: 'The corrected point.',
            schema: RememberedPointSchema,
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/account/assistant-conversations',
        operationId: 'listPastConversations',
        summary: 'The caller\u2019s past assistant exchanges',
        description:
            'The EXCHANGES half of \u00ab\u041a\u0430\u043a\u0432\u043e \u043f\u043e\u043c\u043d\u0438 \u0430\u0441\u0438\u0441\u0442\u0435\u043d\u0442\u044a\u0442\u00bb (#2695). The other half, '
            + '`listRememberedPoints`, is the PROFILE \u2014 conclusions drawn from these '
            + 'exchanges. Both are on one screen because \u201csee and delete\u201d has to cover '
            + 'both or a person can delete a conclusion and leave the conversation it came '
            + 'from.\n\n'
            + '**Every exchange from every session, across every farm the person belongs to.** '
            + 'That is the owner\u2019s scope, which is why `userId` is the load-bearing filter '
            + 'here and `tenantId` appears nowhere: a tenant-scoped read would hide the '
            + 'exchanges this person had in their other farms, and would hide them silently.\n\n'
            + 'Nothing prunes these rows \u2014 they are kept while the account exists and go '
            + 'with its erasure. Bounded and newest first.\n\n'
            + 'FLAG-GATED on the same key as the profile half and 404s when off: one screen, '
            + 'one switch, so an operator turning memory off cannot leave half of it live.',
        tags: ['Account'],
        success: {
            status: 200,
            description:
                'The caller\u2019s exchanges, newest first. An empty array means none, or that '
                + 'every one has been deleted.',
            schema: z
                .object({ conversations: z.array(PastConversationSchema) })
                .openapi('PastConversationList'),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/assistant-conversations',
        operationId: 'deleteAllPastConversations',
        summary: 'Delete every past exchange (\u00ab\u0418\u0437\u0442\u0440\u0438\u0439 \u0432\u0441\u0438\u0447\u043a\u043e\u00bb)',
        description:
            'Deletes every exchange the caller can see, across every farm.\n\n'
            + 'The conversations and their turns are DELETED from the live database. An '
            + 'extraction already running for one of them writes nothing from it.\n\n'
            + 'Returns the COUNT, and it counts only what was VISIBLE \u2014 so the number matches '
            + 'what the person was looking at. Reporting more than they could see is a worse '
            + 'answer than reporting fewer.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'How many exchanges were deleted. Zero means there were none.',
            schema: z.object({ deleted: z.number().int() }).openapi('DeleteAllConversationsResult'),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/account/assistant-conversations/{id}',
        operationId: 'getPastConversation',
        summary: 'Read one past exchange',
        description:
            'The turns of a single exchange, oldest first \u2014 a transcript reads forward.\n\n'
            + '**Person-scoped ACROSS farms**, like the list: a person opening their own '
            + 'history is asking a question no single farm\u2019s context can answer.\n\n'
            + 'Refusal code: `CONVERSATION_NOT_FOUND` \u2014 unknown id, already deleted, or '
            + 'somebody else\u2019s. The three are deliberately indistinguishable, exactly as '
            + 'for the delete: a distinct refusal would let a caller learn that an id exists.\n\n'
            + '`truncated` is true when the exchange is longer than the returned turns. The '
            + 'cap drops the OLDEST turns, so the end of the transcript always agrees with '
            + '`lastTurnAt`.',
        tags: ['Account'],
        params: z.object({
            id: z.string().openapi({
                param: { name: 'id', in: 'path' },
                description: 'The exchange to read, from `listPastConversations`.',
            }),
        }),
        success: {
            status: 200,
            description: 'The exchange.',
            schema: z
                .object({
                    id: z.string(),
                    // `.datetime()`, not a bare string — `timestamps-declare-their-format`
                    // (#1391): a client decoding a bare string has to guess the
                    // encoding, and a generated client gets `string` where it
                    // could have had a date.
                    startedAt: z.string().datetime(),
                    lastTurnAt: z.string().datetime(),
                    turns: z
                        .number()
                        .int()
                        .describe('Total turns on the exchange, which may exceed `items.length`.'),
                    items: z.array(
                        z.object({
                            role: z.enum(['user', 'assistant']),
                            text: z
                                .string()
                                .nullable()
                                .describe(
                                    'Null when the turn is stored and the server could not read '
                                    + 'it. Never a storage envelope.',
                                ),
                            at: z.string().datetime(),
                        }),
                    ),
                    truncated: z.boolean(),
                    farm: PastConversationFarmSchema,
                })
                .openapi('PastConversationDetail'),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/assistant-conversations/{id}',
        operationId: 'deletePastConversation',
        summary: 'Delete one past exchange',
        description:
            'Deletes a single exchange and its turns from the live database.\n\n'
            + '**An exchange that is not the caller\u2019s answers NOT FOUND, never FORBIDDEN.** A '
            + '403 would confirm the id exists, and these ids are about people.\n\n'
            + 'Refusal code: `CONVERSATION_NOT_FOUND` \u2014 unknown id, already deleted, or '
            + 'somebody else\u2019s. The three are deliberately indistinguishable.\n\n'
            + 'Deleting an exchange does NOT delete the profile points learned from it: those '
            + 'are separate rows with their own delete, because a person may want to forget a '
            + 'conversation and keep the conclusion, or the reverse.',
        tags: ['Account'],
        params: z.object({
            id: z.string().openapi({
                param: { name: 'id', in: 'path' },
                description: 'The exchange to delete, from `listPastConversations`.',
            }),
        }),
        success: {
            status: 200,
            description: 'Deleted.',
            schema: z.object({ ok: z.literal(true) }).openapi('DeleteConversationResult'),
        },
    });

    // ── Passkeys (#3478) ──────────────────────────────────────────────
    const PasskeyViewSchema = z
        .object({
            id: z.string().openapi({ description: 'Our row id — what `DELETE` takes. Not the authenticator\'s credential id.' }),
            name: z.string().nullable().openapi({ description: 'What the person called it, or null.' }),
            deviceType: z.string().openapi({ description: '`singleDevice`, or `multiDevice` for a synced passkey (iCloud Keychain, Google Password Manager).' }),
            backedUp: z.boolean(),
            createdAt: z.string().datetime({ offset: true }),
            lastUsedAt: z.string().datetime({ offset: true }).nullable(),
        })
        .openapi('Passkey');

    op(registry, {
        method: 'get',
        path: '/api/account/passkeys',
        operationId: 'listOwnPasskeys',
        summary: "The caller's passkeys",
        description:
            'The passkeys this person signs in with (#3478), newest first. Person-scoped across every '
            + 'farm, like the account. `no-store`.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'The passkeys.',
            schema: z.object({ passkeys: z.array(PasskeyViewSchema) }).openapi('PasskeyList'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/passkeys/options',
        operationId: 'startPasskeyRegistration',
        summary: 'Options for adding a passkey',
        description:
            'WebAuthn creation options for the signed-in person (#3478), and the `challengeId` to send '
            + 'back with the result. Pass `options` to `navigator.credentials.create` (via '
            + '`@simplewebauthn/browser`) or `ASAuthorizationPlatformPublicKeyCredentialProvider`. The '
            + 'challenge is single-use and lasts five minutes. Resident key and user verification are '
            + 'REQUIRED: a passkey made without Face ID or a PIN would be one factor, and a passkey '
            + 'sign-in counts as two (owner ruling 2026-12-10).'
            + '\n\nRefusal codes: `MFA_REQUIRED` (403) — one of the caller\'s farms still wants its '
            + 'second factor from this session; `SSO_SESSION_NOT_ALLOWED` (403) — the session was opened '
            + 'through a farm\'s own single sign-on, sign in with your own method first; '
            + '`RECENT_SIGN_IN_REQUIRED` (403) — the session was opened more than 15 minutes ago: sign in again (a token refresh does not count) and start over; `PASSKEY_LIMIT` (400) — the account holds 20 already; '
            + '`PASSKEYS_UNAVAILABLE` (400) — the server has no base URL to name its relying party; '
            + '`USER_NOT_FOUND` (404) — the session\'s account no longer exists.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'The challenge and the options.',
            schema: z
                .object({
                    challengeId: z.string(),
                    options: z
                        .object({
                            challenge: z.string().openapi({ description: 'Base64url, single-use.' }),
                            rp: z.object({ id: z.string(), name: z.string() }).openapi({ description: 'The app\'s host — the same on the phone and the web.' }),
                            user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }),
                            pubKeyCredParams: z.array(z.object({ type: z.literal('public-key'), alg: z.number().int() })),
                            timeout: z.number().int().optional(),
                            excludeCredentials: z.array(z.object({ id: z.string(), type: z.literal('public-key') }).passthrough()),
                            authenticatorSelection: z.object({
                                residentKey: z.string(),
                                userVerification: z.string(),
                            }).passthrough().openapi({ description: 'Always `residentKey: required`, `userVerification: required`.' }),
                            attestation: z.string().optional(),
                        })
                        .passthrough()
                        .openapi({ description: '`PublicKeyCredentialCreationOptionsJSON` — hand it to the platform\'s passkey API as is.' }),
                })
                .openapi('PasskeyRegistrationOptions'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/passkeys',
        operationId: 'addPasskey',
        summary: 'Save the passkey just made',
        description:
            'Verifies the authenticator\'s response against the challenge from '
            + '`POST /api/account/passkeys/options` and saves the passkey (#3478). The challenge is '
            + 'spent by this call whatever the outcome.'
            + '\n\nRefusal codes (400): `PASSKEY_RESPONSE_INVALID` — the body is not a WebAuthn '
            + 'response; `PASSKEY_CHALLENGE_INVALID` — the challenge is unknown, spent, expired or '
            + 'not this person\'s; `PASSKEY_NOT_VERIFIED` — the response failed verification; '
            + '`PASSKEY_ALREADY_ADDED` — that passkey is already on an account. `MFA_REQUIRED`, '
            + '`SSO_SESSION_NOT_ALLOWED` and `RECENT_SIGN_IN_REQUIRED` (403) as on '
            + '`POST /api/account/passkeys/options`.',
        tags: ['Account'],
        body: FinishPasskeyRegistrationSchema,
        success: {
            status: 201,
            description: 'The saved passkey.',
            schema: z.object({ passkey: PasskeyViewSchema }).openapi('PasskeyAdded'),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/passkeys/{passkeyId}',
        operationId: 'removePasskey',
        summary: 'Remove one passkey',
        description:
            'Removes one of the caller\'s passkeys (#3478); that device can no longer sign in with '
            + 'it. Sessions it already opened are untouched — «Моите устройства» signs a device out.'
            + '\n\nRefusal code: `PASSKEY_NOT_FOUND` (404) — no such passkey, or not the caller\'s; '
            + 'the two answer alike. `LAST_SIGN_IN_METHOD` (409) — it is the only way to sign in (#3741). '
            + '`RECENT_SIGN_IN_REQUIRED` (403) — the session was opened more than 15 minutes ago: sign in again (a token refresh does not count) and start over.',
        tags: ['Account'],
        extraResponses: codedErrorResponses({
            409: '`LAST_SIGN_IN_METHOD` — add another way to sign in first.',
        }),
        params: z.object({
            passkeyId: z.string().openapi({ param: { name: 'passkeyId', in: 'path' }, description: 'From `GET /api/account/passkeys`.' }),
        }),
        success: {
            status: 200,
            description: 'Removed.',
            schema: z.object({ removed: z.literal(true) }).openapi('PasskeyRemoved'),
        },
    });

    // ── Google and Apple on an existing account (#3741) ───────────────
    const connectGate =
        '`MFA_REQUIRED` (403) — a farm still wants its second factor from this session; '
        + '`SSO_SESSION_NOT_ALLOWED` (403) — the session was opened through a farm\'s own single sign-on; '
        + '`ACCOUNT_DELETION_PENDING` (403) — the account is leaving; `RATE_LIMITED` (429) — ten tries in '
        + 'fifteen minutes';
    const recentSignIn =
        '`RECENT_SIGN_IN_REQUIRED` (403) — the session was opened more than 15 minutes ago. Run the normal '
        + 'sign-in again, use the new session, and start over. Refreshing a token does not count: it is the same '
        + 'session';

    op(registry, {
        method: 'get',
        path: '/api/account/sign-in-methods',
        operationId: 'listSignInMethods',
        summary: 'How the caller signs in',
        description:
            'Google and Apple, whether each is connected to this account, and whether it can be connected or '
            + 'removed (#3741). Microsoft appears only when an older account still has it. Person-scoped. '
            + '`no-store`.',
        tags: ['Account'],
        success: {
            status: 200,
            description: 'The ways in.',
            schema: z
                .object({
                    methods: z.array(z.object({
                        provider: DisconnectableProviderSchema,
                        connected: z.boolean(),
                        canDisconnect: z.boolean().openapi({ description: 'False for the last way to sign in, and for one not connected.' }),
                        connectableOnWeb: z.boolean(),
                        connectableInApp: z.boolean().openapi({ description: 'Offer «connect» on the phone only when true.' }),
                    })),
                    passkeys: z.number().int().openapi({ description: 'How many passkeys the account has.' }),
                    signedInRecently: z.boolean().openapi({
                        description: 'False means every change below answers `RECENT_SIGN_IN_REQUIRED`: ask the person to sign in again first.',
                    }),
                })
                .openapi('SignInMethods'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/sign-in-methods/connect',
        operationId: 'startSignInConnect',
        summary: 'Start adding Google or Apple to this account',
        description:
            'Starts one attempt, ten minutes long and tied to THIS session (#3741). Nothing is attached yet. '
            + 'Switch on `kind`:\n\n'
            + '- `app_apple` — `provider: apple, client: app`. Pass the lower-case hex SHA-256 of `nonce` to '
            + '`ASAuthorizationAppleIDRequest.nonce`, then send the raw `nonce`, `attemptId` and Apple\'s token to '
            + '`answerSignInConnectApple`. The nonce is the server\'s: do not generate one. No scopes are needed.\n'
            + '- `app_browser` — `provider: google, client: app`, with `redirectUri` from the same allowlist as '
            + 'native sign-in. Open `launchUrl` in `ASWebAuthenticationSession`; it returns to `redirectUri` with '
            + '`connect_code` or `connect_error`.\n'
            + '- `web` — `client: web`. Go to `authorizeUrl`. The answer sets the HttpOnly cookie that must come '
            + 'back with the provider\'s reply, so it works only in this browser.\n\n'
            + 'All three end at `completeSignInConnect`.\n\n'
            + `Refusal codes: ${connectGate}; ${recentSignIn}; \`ADDRESS_NOT_PROVEN\` (403) — the account's own `
            + 'address was never confirmed; `PROVIDER_ALREADY_CONNECTED` (409) — remove the present one first; '
            + '`SIGN_IN_METHOD_UNAVAILABLE` (400) — not configured for this client; `REDIRECT_URI_NOT_ALLOWED` '
            + '(400); `CONNECT_REQUEST_INVALID` (400).',
        tags: ['Account'],
        body: StartSignInConnectSchema,
        extraResponses: codedErrorResponses({
            409: '`PROVIDER_ALREADY_CONNECTED` — the account already has another identity of this provider.',
        }),
        success: {
            status: 200,
            description: 'What this client does next.',
            schema: z
                .discriminatedUnion('kind', [
                    z.object({ kind: z.literal('app_apple'), attemptId: z.string(), nonce: z.string(), expiresAt: z.string().datetime({ offset: true }) }),
                    z.object({ kind: z.literal('app_browser'), launchUrl: z.string(), expiresAt: z.string().datetime({ offset: true }) }),
                    z.object({ kind: z.literal('web'), authorizeUrl: z.string(), expiresAt: z.string().datetime({ offset: true }) }),
                ])
                .openapi('SignInConnectStarted'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/sign-in-methods/connect/apple',
        operationId: 'answerSignInConnectApple',
        summary: 'Send the phone\'s Apple answer',
        description:
            'Verifies Apple\'s token against the attempt\'s own nonce and returns the one-time `code` for '
            + '`completeSignInConnect` (#3741). Attaches nothing. Must be the session that started the attempt.\n\n'
            + `Refusal codes: ${connectGate}; \`CONNECT_ATTEMPT_INVALID\` (400) — unknown, expired, already `
            + 'answered, or another session\'s; `PROVIDER_ANSWER_INVALID` (400) — the token does not verify or was '
            + 'used before; `CONNECT_REQUEST_INVALID` (400). For all three start again.',
        tags: ['Account'],
        body: AnswerNativeAppleConnectSchema,
        success: {
            status: 200,
            description: 'The one-time code.',
            schema: z.object({ code: z.string() }).openapi('SignInConnectAnswered'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/sign-in-methods/connect/complete',
        operationId: 'completeSignInConnect',
        summary: 'Attach the provider to this account',
        description:
            'Spends the one-time code from the session that started the attempt (#3741).\n\n'
            + '**An identity that already opens another account.** If that account is EMPTY this answers 409 '
            + '`IDENTITY_ON_EMPTY_ACCOUNT` and the code stays good: ask the person, then send the SAME code with '
            + '`move: true`. The identity moves here and the empty account is closed, signed out, and erased on '
            + '`otherAccountErasesAt`. If it holds anything at all it answers 409 `IDENTITY_ON_ACTIVE_ACCOUNT`: '
            + 'nothing is ever merged. If that account is the real one, the person signs in to it and connects the '
            + 'other provider from there.\n\n'
            + 'Sending the code again after a success answers `already_connected`, so a lost response is safe to '
            + 'retry.\n\n'
            + `Refusal codes: ${connectGate}; \`CONNECT_ATTEMPT_INVALID\` (400) — unknown, expired, spent, or `
            + 'another session\'s; `ADDRESS_NOT_PROVEN` (403); `IDENTITY_NOT_MOVABLE` (403) — it belongs to a '
            + 'suspended or closed account; `PROVIDER_ALREADY_CONNECTED` (409); `CONNECT_CONFLICT` (409) — '
            + 'something else changed it meanwhile, start again.',
        tags: ['Account'],
        body: CompleteSignInConnectSchema,
        extraResponses: codedErrorResponses({
            409:
                '`IDENTITY_ON_EMPTY_ACCOUNT` — ask, then retry with `move: true`; `IDENTITY_HAS_INVITATION` — a farm or '
                + 'organization is waiting for that account\'s address, refuse and explain; `IDENTITY_ON_ACTIVE_ACCOUNT` — '
                + 'refuse and explain; `PROVIDER_ALREADY_CONNECTED`; `CONNECT_CONFLICT` — start again.',
        }),
        success: {
            status: 200,
            description: 'Attached.',
            schema: z
                .object({
                    provider: z.enum(['google', 'apple']),
                    outcome: z.enum(['connected', 'moved', 'already_connected']),
                    otherAccountErasesAt: z.string().datetime({ offset: true }).nullable().openapi({
                        description: 'With `moved`: when the emptied account is erased. Otherwise null.',
                    }),
                })
                .openapi('SignInConnected'),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/sign-in-methods/{provider}',
        operationId: 'removeSignInMethod',
        summary: 'Stop signing in with a provider',
        description:
            'Removes it from the account and signs out every OTHER session; the caller\'s stays (#3741). A '
            + 'provider whose verified address equals the account\'s is attached again by the next sign-in with it, '
            + 'so say so.\n\n'
            + `Refusal codes: ${connectGate}; ${recentSignIn}; \`LAST_SIGN_IN_METHOD\` (409) — it is the only way `
            + 'in; `SIGN_IN_METHOD_NOT_FOUND` (404) — not connected.',
        tags: ['Account'],
        params: z.object({
            provider: DisconnectableProviderSchema.openapi({ param: { name: 'provider', in: 'path' } }),
        }),
        extraResponses: codedErrorResponses({
            409: '`LAST_SIGN_IN_METHOD` — add another way to sign in first.',
        }),
        success: {
            status: 200,
            description: 'Removed.',
            schema: z.object({ sessionsRevoked: z.number().int() }).openapi('SignInMethodRemoved'),
        },
    });
}
