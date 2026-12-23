/**
 * Tenant identity administration — TOTP enrolment, the MFA policy, and the
 * Entra provider with its group mappings (#3080).
 *
 * Eight paths, thirteen operations, two surfaces that only look alike. MFA is
 * a MEMBER's own second factor with an admin-set policy over it; Entra is an
 * ADMIN wiring this farm to a directory it does not own. They share a chunk
 * because they are the same question — who may sign in and as what — and
 * nothing else.
 *
 * ── The Entra half was NOT in the dormant-SSO ruling ──
 *
 * Owner ruling 2026-12-03 (#3326). The baseline's `_README` recorded "the nine
 * SAML/OIDC/SCIM paths" as deliberately undocumented because they answer 404
 * while `auth.tenant-sso` / `auth.scim` are off. There were FOURTEEN, and
 * these three are not among the dormant ones: measured against every symbol
 * `tenant-sso-availability.ts` exports, plus the indirection through
 * `authenticateScimRequest`, eleven paths gate and these three carry only
 * `requirePermission('admin.manage')`. CLAUDE.md says so in terms — "Entra is
 * NOT behind either flag". So they are a live admin surface, and the `_README`
 * is corrected in this diff to say eleven dormant and name these three as
 * live.
 *
 * ── `allowOwedSecondFactor` splits the MFA routes in two ──
 *
 * Three of them pass it to `getTenantCtx` and are therefore reachable while
 * the caller still OWES a second factor, i.e. mid-sign-in: the status read,
 * the enrolment start and the enrolment verify. That is necessary — a tenant
 * on `REQUIRED` policy would otherwise have no way to enrol, because enrolling
 * is what clears the debt. The policy read and the enrolment DELETE do NOT
 * pass it, so they need a completed second factor. The split is stated per
 * operation because a client cannot discover it from a 403.
 *
 * ── The TOTP secret leaves the server exactly once ──
 *
 * `POST /mfa/enroll/start` is the only response that ever carries it. It is
 * encrypted at rest and there is no read path, so a client that loses it
 * before the user scans the QR has to start again — there is no "show it to me
 * again" route, by design.
 *
 * ── The challenge route deliberately does NOT refuse a suspended account ──
 *
 * `POST /mfa/challenge/verify` resolves its session with a bare `auth()`
 * rather than through the suspension gate, and it is the one route under
 * `src/app/api` allowlisted for that besides `/api/auth/me`. Owner ruling,
 * #1652: refusing a suspended account at the code-entry step reads as "your
 * code is wrong". The challenge succeeds and the first real request refuses
 * with the sentence that explains why.
 *
 * ── Raw error envelopes, not coded ones ──
 *
 * Four of these operations answer `{ error }` or `{ success: false, error }`
 * rather than the coded envelope, and one interpolates a retry delay into
 * English prose. Declared with `rawErrorResponses` so a generated client is
 * not told to expect a `code` that is not there.
 *
 * #3330 IS FIXED, and the note here said it was filed rather than patched.
 * `DELETE /mfa/enroll` read `targetUserId` out of an optional body inside an
 * empty `catch`, with the usecase resolving `targetUserId || ctx.userId`, so
 * every way of mistyping it removed the CALLER's own second factor and
 * answered `200 { removed: true }`. The body is parsed strictly now: an ABSENT
 * body is still the self-removal case, and a body that is present and wrong is
 * a 400.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import {
    RemoveMfaEnrollmentSchema,
    UpdateMfaPolicyInput,
    VerifyMfaInput,
} from '@/app-layer/schemas/mfa.schemas';
import { EntraProviderConfigSchema } from '@/app-layer/schemas/entra-provider.schemas';
import {
    EntraGroupMappingCreateSchema,
    EntraGroupMappingUpdateSchema,
} from '@/app-layer/schemas/entra-group-mapping.schemas';
import { codedErrorResponses, rawErrorResponses, op } from './helpers';

const MFA_TAGS = ['Security'];
const ENTRA_TAGS = ['SSO'];

const ADMIN_403 =
    'Requires ADMIN. `requirePermission` denials additionally write an '
    + '`AUTHZ_DENIED` audit row (Epic C.1), so a refusal here is recorded.';

const MEMBER_403 = 'The caller is not a member of this farm, or owes a second factor.';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm this applies to.' }),
});

const MappingParams = TenantParams.extend({
    mappingId: z.string().openapi({ description: 'The group-mapping id.' }),
});

// ─── MFA shapes ────────────────────────────────────────────────────

const MfaPolicy = z.enum(['DISABLED', 'OPTIONAL', 'REQUIRED']);

const MfaStatusSchema = z
    .object({
        isEnrolled: z.boolean().openapi({
            description: 'An enrolment row exists — verified or not.',
        }),
        isVerified: z.boolean().openapi({
            description:
                'The enrolment completed. `isEnrolled: true` with this false is the '
                + 'abandoned-mid-setup state, and starting again replaces that row '
                + 'rather than colliding with it.',
        }),
        enrolledAt: z.string().datetime().nullable(),
        verifiedAt: z.string().datetime().nullable(),
        tenantMfaPolicy: MfaPolicy.openapi({
            description: "The farm's policy, echoed so one read drives the whole screen.",
        }),
        mfaRequired: z.boolean().openapi({
            description:
                'Whether THIS caller must enrol — the policy combined with their own '
                + 'state, not a copy of the policy.',
        }),
        secondFactorOwed: z.boolean().openapi({
            description:
                'Whether THIS session still owes this farm\'s code, read from the '
                + 'database rather than from the session credential. `false` while '
                + 'the credential still says a code is owed means the hold is stale: '
                + 'refresh the session and continue. A check that could not complete '
                + 'answers `true`.',
        }),
    })
    .openapi('MfaStatus');

const MfaPolicySchema = z
    .object({
        mfaPolicy: MfaPolicy,
        sessionMaxAgeMinutes: z.number().int().nullable().openapi({
            description:
                'The farm\'s session cap, or `null` for none. Defaults answer '
                + '`DISABLED` / `null` when the farm has no settings row at all, so an '
                + 'absent row and an explicitly disabled policy read alike.',
        }),
    })
    .openapi('MfaPolicySettings');

const MfaEnrollStartSchema = z
    .object({
        otpauthUrl: z.string().openapi({
            description:
                'The `otpauth://` URI to render as a QR code. Carries the secret, so '
                + 'it is as sensitive as `secret` and must not be logged.',
            example: 'otpauth://totp/Agrent:ivan%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Agrent',
        }),
        secret: z.string().openapi({
            description:
                'The Base32 TOTP secret, for manual entry. **Returned here and '
                + 'nowhere else, ever** — it is encrypted at rest and there is no read '
                + 'path. A client that loses it must call this operation again, which '
                + 'replaces the unverified enrolment.',
        }),
        enrollmentId: z.string(),
    })
    .openapi('MfaEnrollmentStart');

const MfaEnrollVerifySchema = z
    .object({
        success: z.boolean().openapi({
            description:
                'THE field to branch on. A wrong code is also a 200, with this false.',
        }),
        enrollmentId: z.string().openapi({
            description: 'Present on both outcomes.',
        }),
        message: z.string().optional().openapi({
            description:
                'Server-authored English, present on SUCCESS only. Not a translation '
                + 'key — compose your own copy.',
        }),
        error: z.string().optional().openapi({
            description:
                'Server-authored English, present on FAILURE only. The two prose '
                + 'fields are mutually exclusive and neither is a code.',
        }),
    })
    .openapi('MfaEnrollmentVerifyResult', {
        description:
            'One 200 for both outcomes. `success` discriminates; `message` and `error` '
            + 'are the prose halves of each.',
    });

const MfaChallengeSchema = z
    .object({
        success: z.boolean(),
        message: z.string().openapi({
            description:
                'Server-authored English prose, not a translation key and not a code. '
                + 'A client that shows it to a Bulgarian-speaking operator is showing '
                + 'them English; compose your own copy from `success` and `remaining`.',
        }),
        remaining: z.number().int().optional().openapi({
            description:
                'Attempts left before the limiter refuses, when the server chooses to '
                + 'disclose it. Absent is not zero.',
        }),
    })
    .openapi('MfaChallengeResult');

// ─── Entra shapes ──────────────────────────────────────────────────

const EntraProviderSchema = z
    .object({
        id: z.string(),
        isEnabled: z.boolean(),
        config: EntraProviderConfigSchema,
    })
    .openapi('EntraProvider');

const EntraGroupMappingSchema = z
    .object({
        id: z.string(),
        tenantId: z.string(),
        aadGroupId: z.string(),
        aadGroupName: z.string().nullable(),
        role: z.enum(['ADMIN', 'EDITOR', 'READER', 'AUDITOR']),
        priority: z.number().int(),
        createdByUserId: z.string().nullable(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
    })
    .openapi('EntraGroupMapping');

export function registerIdentityAdminPaths(registry: OpenAPIRegistry): void {
    // ─── MFA enrolment ─────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/security/mfa/enroll',
        operationId: 'getMfaStatus',
        summary: "The caller's own MFA state on this farm",
        description:
            'Everything a security screen needs in one read: whether this caller has '
            + 'enrolled, whether they finished, the farm\'s policy, and whether THEY '
            + 'must enrol.\n\n'
            + '**Reachable while the caller still owes a second factor**, which is what '
            + 'lets a client on a `REQUIRED` farm show the enrolment prompt during '
            + 'sign-in.\n\n'
            + 'Always about the caller — there is no `targetUserId` on this read, so an '
            + 'admin cannot inspect another member\'s enrolment state here.',
        tags: MFA_TAGS,
        params: TenantParams,
        success: { status: 200, description: 'The caller\'s state.', schema: MfaStatusSchema },
        extraResponses: codedErrorResponses({ 403: MEMBER_403 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/security/mfa/enroll/start',
        operationId: 'startMfaEnrollment',
        summary: 'Begin TOTP enrolment',
        description:
            'Generates a TOTP secret, stores it encrypted as an UNVERIFIED enrolment, '
            + 'and returns the secret and `otpauth://` URI.\n\n'
            + '**The secret is in this response and in no other, ever.** There is no '
            + 'read path for it. Calling this again while an unverified enrolment '
            + 'exists REPLACES that enrolment — so an abandoned setup is recoverable by '
            + 'starting over, and any QR already on screen stops working.\n\n'
            + 'Refuses once an enrolment is **verified**: remove it first. That refusal '
            + 'is a 409 in the raw `{ error }` shape, not the coded envelope.\n\n'
            + 'Reachable while the caller owes a second factor.',
        tags: MFA_TAGS,
        params: TenantParams,
        success: {
            status: 201,
            description: 'The enrolment to scan.',
            schema: MfaEnrollStartSchema,
        },
        extraResponses: {
            ...rawErrorResponses({
                409:
                    'MFA is already enrolled AND verified. Body is `{ "error": "..." }` '
                    + 'with server-authored English prose and no `code`.',
            }),
            ...codedErrorResponses({ 403: MEMBER_403 }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/security/mfa/enroll/verify',
        operationId: 'verifyMfaEnrollment',
        summary: 'Complete TOTP enrolment with a code',
        description:
            'Confirms the user can produce codes from the secret, which is what marks '
            + 'the enrolment verified.\n\n'
            + '**A wrong code is a 200, not a 4xx** — the body carries '
            + '`success: false`. Branch on `success`, never on the status.\n\n'
            + 'Rate-limited per USER (`MFA_ENROLL_VERIFY_LIMIT`), keyed '
            + '`mfa-enroll:<userId>` rather than by IP, so one member cannot burn '
            + 'another\'s budget and a shared egress is not punished. A success RESETS '
            + 'the counter. Exhausting it is a 429 whose body is '
            + '`{ success: false, error }` with the remaining seconds interpolated into '
            + 'English prose — not a `Retry-After` header and not a code.\n\n'
            + 'Reachable while the caller owes a second factor.',
        tags: MFA_TAGS,
        params: TenantParams,
        body: VerifyMfaInput,
        success: {
            status: 200,
            description:
                'The code matched. A MISMATCH is also 200, with `success: false` and no '
                + '`enrollmentId` guarantee — read `success`.',
            schema: MfaEnrollVerifySchema,
        },
        extraResponses: {
            ...rawErrorResponses({
                429:
                    'Too many attempts for this user. Body `{ success: false, error }`, '
                    + 'the delay in prose.',
            }),
            ...codedErrorResponses({
                400: 'The code is not exactly six digits.',
                403: MEMBER_403,
            }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/security/mfa/enroll',
        operationId: 'removeMfaEnrollment',
        summary: 'Remove a TOTP enrolment',
        description:
            'Removes the TOTP enrolment for the caller, or — with `targetUserId` and '
            + 'ADMIN — for another member, which is how a locked-out person is reset.\n\n'
            + '**Unlike the three operations above, this one requires a COMPLETED '
            + 'second factor**: it does not pass `allowOwedSecondFactor`, so somebody '
            + 'mid-challenge cannot delete the enrolment they are being challenged on.\n\n'
            + '**An ABSENT body means "remove mine"; a body that is present and wrong '
            + 'is a 400** — the schema is strict, so a mistyped key, an unknown key, an '
            + 'empty `targetUserId`, or unparseable JSON are each refused rather than '
            + 'retargeted.\n\n'
            + 'That distinction is the #3330 fix and it is worth knowing what it '
            + 'replaced: the field was read inside an empty `catch` with the subject '
            + 'resolved as `targetUserId || ctx.userId`, so EVERY one of those cases '
            + 'silently removed the CALLER\'s own second factor and answered '
            + '`200 { removed: true }`. An admin resetting a locked-out member could '
            + 'remove their own factor, read the response as success, and find out at '
            + 'their next sign-in.\n\n'
            + '**There is no `removed: false` response.** The usecase answers a boolean '
            + 'and the route translates it: a row removed is `200 { success: true, '
            + 'message }`, and nothing matched is a **404** carrying '
            + '`MFA_ENROLLMENT_NOT_FOUND`. So "already had no MFA" and "no such '
            + 'member" are the same answer.',
        tags: MFA_TAGS,
        params: TenantParams,
        // IMPORTED, so the route and the document cannot disagree about which
        // keys are accepted — which is the whole subject of #3330.
        body: RemoveMfaEnrollmentSchema.openapi('MfaEnrollmentRemoveRequest', {
            description:
                'The whole body is optional and NO BODY AT ALL means "remove mine". A '
                + 'body that is present must match exactly: an unknown or misspelled key '
                + 'is a 400, not a silent self-removal (#3330).',
        }),
        success: {
            status: 200,
            description: 'An enrolment was removed.',
            schema: z
                .object({
                    success: z.literal(true),
                    message: z.string().openapi({
                        description: 'Server-authored English, not a translation key.',
                    }),
                })
                .openapi('MfaEnrollmentRemoved'),
        },
        extraResponses: codedErrorResponses({
            400:
                '`INVALID_JSON` — a body was sent and the bytes are not JSON. '
                + '`INVALID_BODY` — the JSON parsed and is not this request: a '
                + 'misspelled or unknown key, or an empty `targetUserId`. Two codes '
                + 'rather than one because a transport mistake and a field mistake are '
                + 'fixed by different people, and NEITHER is reachable by sending no '
                + 'body at all, which is the self-removal case (#3330).',
            403:
                'A `targetUserId` other than the caller was sent without ADMIN, or '
                + 'the caller owes a second factor.',
            404:
                '`MFA_ENROLLMENT_NOT_FOUND` — no TOTP enrolment matched. So "this '
                + 'member never enrolled" and "no such member" are the same answer, '
                + 'deliberately: the alternative discloses membership to somebody '
                + 'guessing ids. This refusal was a bare `{ error: string }` until '
                + '#3080 documented the path and '
                + '`error-bodies-match-their-declared-schema` refused the mismatch '
                + 'against the coded 404 the tenant resolver already raises here.',
        }),
    });

    // ─── MFA policy ────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/security/mfa/policy',
        operationId: 'getMfaPolicy',
        summary: "The farm's MFA policy and session cap",
        description:
            'Readable by any member, so a client can tell a person what their farm '
            + 'requires without holding ADMIN.\n\n'
            + 'A farm with no settings row answers the defaults — `DISABLED` and '
            + '`null` — so "never configured" and "deliberately off" are the same '
            + 'response.\n\n'
            + 'This read requires a COMPLETED second factor; it does not pass '
            + '`allowOwedSecondFactor`.',
        tags: MFA_TAGS,
        params: TenantParams,
        success: { status: 200, description: 'The policy.', schema: MfaPolicySchema },
        extraResponses: codedErrorResponses({ 403: MEMBER_403 }),
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/security/mfa/policy',
        operationId: 'updateMfaPolicy',
        summary: "Set the farm's MFA policy",
        description:
            '`mfaPolicy` is REQUIRED on every call — this is not a partial update of '
            + 'the policy field. `sessionMaxAgeMinutes` is optional and tri-state: '
            + 'omitted leaves the stored value, `null` clears the cap, a number sets '
            + 'it.\n\n'
            + 'Moving to `REQUIRED` does not sign anybody out. It makes `mfaRequired` '
            + 'true on the status read for members who have not enrolled, and the '
            + 'challenge is applied on their next sign-in — so the policy takes effect '
            + 'forward, not retroactively.',
        tags: MFA_TAGS,
        params: TenantParams,
        body: UpdateMfaPolicyInput,
        success: {
            status: 200,
            description: 'The stored policy.',
            schema: MfaPolicySchema,
        },
        extraResponses: codedErrorResponses({
            400:
                '`mfaPolicy` is absent or not one of the three values, or '
                + '`sessionMaxAgeMinutes` is outside 5-43200.',
            403: ADMIN_403,
        }),
    });

    // ─── The sign-in challenge ─────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/security/mfa/challenge/verify',
        operationId: 'verifyMfaChallenge',
        summary: 'Answer the MFA challenge during sign-in',
        description:
            'The second step of signing in on a farm whose policy challenges the '
            + 'caller. On success the factor is recorded on THIS session (the cookie or '
            + 'bearer that called), and on no other session of the same person. The '
            + 'next token mint clears `mfaPending` from it — so the session becomes usable on '
            + 'the NEXT request, not in this response.\n\n'
            + '**A wrong code is a 200 with `success: false`**, like the enrolment '
            + 'verify. Rate-limited with `MFA_VERIFY_LIMIT`; a success resets it.\n\n'
            + '**This route deliberately does not refuse a suspended account.** It '
            + 'resolves its session with a bare `auth()` rather than through the '
            + 'suspension gate, and is one of only two routes under `src/app/api` '
            + 'allowlisted for that. Owner ruling #1652: a refusal here would surface '
            + 'on the code entry and read as "your code is wrong" rather than "your '
            + 'account is suspended", so the challenge is allowed to succeed and the '
            + 'first real request refuses with the sentence that explains it.\n\n'
            + 'An unauthenticated caller gets a raw `401 { error }`, not the coded '
            + 'envelope — this route predates that convention.',
        tags: MFA_TAGS,
        params: TenantParams,
        body: VerifyMfaInput,
        success: {
            status: 200,
            description:
                'The challenge was evaluated. Read `success` — a wrong code is also 200.',
            schema: MfaChallengeSchema,
        },
        extraResponses: rawErrorResponses({
            400:
                'Either `{ "error": "No tenant context" }` — the farm slug resolves to '
                + 'no tenant this user belongs to — or `{ "error": "Invalid request" }` '
                + 'for a malformed body. Both are the raw shape with no `code`, and the '
                + 'two causes are not distinguishable by a client. A third 400 IS coded: '
                + '`MFA_NOT_CONFIGURED` in `error.code` (the standard envelope) when the caller '
                + 'has no verified authenticator for this farm — set one up first; no code can '
                + 'succeed until then.',
            401:
                'No session, body `{ "error": "Not authenticated" }`; or a session that '
                + 'cannot record a factor, body `{ "success": false, "error": '
                + '"session_not_tracked" }`. Sign in again for either; no `code`.',
            429: 'Too many attempts. Body carries `success: false` and prose.',
        }),
    });

    // ─── Entra provider ────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/sso/entra',
        operationId: 'getEntraProvider',
        summary: "The farm's Entra provider configuration",
        description:
            '**Answers `null` when no provider is configured** — a 200 with a null '
            + 'body, not a 404. A client must handle that before reading `.config`.\n\n'
            + 'The config is returned VERBATIM. That is safe because it holds no '
            + 'secret: an app registration\'s client ID is public by design and the '
            + 'client secret is not stored on this model. Two comments in the source '
            + 'claimed masking that does not exist, and this diff corrects them — if a '
            + 'secret is ever added to the shape, masking has to be added with it.\n\n'
            + 'Unlike the eleven dormant SAML/OIDC/SCIM paths, **this surface is live**: '
            + 'it is behind `admin.manage` and behind no feature flag, so an Entra '
            + 'provider keeps working while tenant SSO and SCIM are turned off (#3326).',
        tags: ENTRA_TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The provider, or `null` if none is configured.',
            /**
             * `EntraProviderSchema.nullable()` SILENTLY LOST THE NULL.
             *
             * `.nullable()` on a schema that carries a component name collapses
             * to a bare `$ref` in the emitted document — measured: the 200 came
             * out as `{"$ref": "#/components/schemas/EntraProvider"}` with no
             * trace of the null, which is a documented lie about a route whose
             * commonest answer on an unconfigured farm IS null. A generated
             * client would have no null branch at all.
             *
             * The union keeps both arms, so the ref is still reused and the null
             * is stated. The counter-example was a sibling
             * `AutomationRuleSchema.nullable()` that DID survive as an `allOf`
             * — so this is not a reliable property of `.nullable()` either way,
             * and the only thing that settles it is reading the generated spec.
             * That schema went with «Процеси» (#3470); the measurement stands,
             * and there is no longer a live case to compare against.
             */
            schema: z
                .union([EntraProviderSchema, z.null()])
                .openapi('EntraProviderOrNull', {
                    description:
                        'The configured provider, or `null` when this farm has none. '
                        + 'Check for null before reading `config`.',
                }),
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/sso/entra',
        operationId: 'upsertEntraProvider',
        summary: 'Create or replace the Entra provider',
        description:
            '**An UPSERT, despite the 201 and the verb.** There is one Entra provider '
            + 'per farm under a fixed internal name, so a second POST updates the first '
            + 'rather than creating a sibling or conflicting. The response is 201 '
            + 'either way.\n\n'
            + 'The whole config is REPLACED, not merged — `configJson` is written '
            + 'wholesale, so a field omitted from the body reverts to its schema '
            + 'default rather than keeping its stored value. Send the complete config.\n\n'
            + '`allowedDomains` is mirrored onto the provider row as well as stored in '
            + 'the config, and a new provider is created `isEnabled: true` and '
            + '`isEnforced: false`.\n\n'
            + '`groupClaimMode: "applicationRole"` is accepted by the schema and read '
            + 'by NOTHING — the resolver always reads the `groups` claim. It is kept '
            + 'for stored-config back-compatibility; setting it has no effect, and App '
            + 'Role handling has to be wired before it means anything.',
        tags: ENTRA_TAGS,
        params: TenantParams,
        body: EntraProviderConfigSchema,
        success: {
            status: 201,
            description:
                'The stored provider. 201 on an update too — see above.',
            schema: z
                .object({ id: z.string(), config: EntraProviderConfigSchema })
                .openapi('EntraProviderUpserted'),
        },
        extraResponses: codedErrorResponses({
            400:
                '`aadTenantId` or `clientId` is not a GUID, or `groupClaimMode` is not '
                + 'one of the two values.',
            403: ADMIN_403,
        }),
    });

    // ─── Entra group mappings ──────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/sso/entra/group-mappings',
        operationId: 'listEntraGroupMappings',
        summary: 'Directory group → farm role mappings',
        description:
            'Highest `priority` first, then oldest first — which is the order the '
            + 'resolver applies, so the first entry a client renders is the one that '
            + 'wins for a user in several groups.\n\n'
            + 'Bounded at 500 and unpaginated: there is no cursor and no total, so a '
            + 'farm past 500 mappings would silently see a truncated list. Nothing '
            + 'reports that, which is worth knowing rather than relying on.',
        tags: ENTRA_TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The mappings, resolution order first.',
            schema: z.array(EntraGroupMappingSchema),
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/sso/entra/group-mappings',
        operationId: 'createEntraGroupMapping',
        summary: 'Map a directory group to a farm role',
        description:
            'One mapping per Entra group per farm — a second mapping for the same '
            + '`aadGroupId` is a coded 409, not a silent update.\n\n'
            + '**OWNER and MECHANISATOR cannot be mapped.** The role enum admits ADMIN, '
            + 'EDITOR, READER and AUDITOR only: ownership is not grantable by a group '
            + 'claim out of a directory this product does not control, and MECHANISATOR '
            + 'is a confined operator persona that is never an SSO target. Sending '
            + 'either is a 400, not a 403.\n\n'
            + 'When `enforceGroupGate` is on in the provider config, a user matching no '
            + 'mapping is DENIED a membership rather than defaulting to a low role — so '
            + 'creating the first mapping on an enforced provider is the act that lets '
            + 'anybody in.',
        tags: ENTRA_TAGS,
        params: TenantParams,
        body: EntraGroupMappingCreateSchema,
        success: {
            status: 201,
            description: 'The created mapping.',
            schema: EntraGroupMappingSchema,
        },
        extraResponses: codedErrorResponses({
            400:
                '`aadGroupId` is not a GUID, `role` is not one of the four mappable '
                + 'roles, or `priority` is outside 0-1000.',
            403: ADMIN_403,
            409:
                '`ENTRA_GROUP_MAPPING_EXISTS` — this farm already maps that Entra '
                + 'group. Retrying the same body never succeeds; update or delete the '
                + 'existing mapping instead. Distinct from `STALE_DATA`, which means '
                + 're-read and retry.',
        }),
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/sso/entra/group-mappings/{mappingId}',
        operationId: 'updateEntraGroupMapping',
        summary: 'Change a mapping\'s role, priority or cached name',
        description:
            'At least one of `role`, `priority` or `aadGroupName`; an empty body is a '
            + '400 rather than a 200 that changed nothing.\n\n'
            + '**`aadGroupId` is not updatable** and is not in the request schema — a '
            + 'mapping names one directory group for its life. Point at a different '
            + 'group by deleting this mapping and creating another, which also keeps '
            + 'the audit trail honest about what was mapped when.\n\n'
            + 'Changing a role does NOT re-sync existing members: the mapping is '
            + 'applied at sign-in, so somebody already holding a membership keeps '
            + 'their current role until they sign in again.\n\n'
            + 'Audits before and after values for `role`, `priority` and '
            + '`aadGroupName`.',
        tags: ENTRA_TAGS,
        params: MappingParams,
        body: EntraGroupMappingUpdateSchema,
        success: {
            status: 200,
            description: 'The updated mapping.',
            schema: EntraGroupMappingSchema,
        },
        extraResponses: codedErrorResponses({
            400: 'No field was sent, or a value is out of range.',
            403: ADMIN_403,
            404: 'No such mapping on this farm.',
        }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/sso/entra/group-mappings/{mappingId}',
        operationId: 'deleteEntraGroupMapping',
        summary: 'Remove a group mapping',
        description:
            'A hard delete — there is no soft-delete column on this model, so the row '
            + 'is gone and only the audit entry records that it existed.\n\n'
            + 'Existing memberships are NOT revoked. A person who received ADMIN '
            + 'through this mapping keeps it until their next sign-in, when they will '
            + 'match no mapping — and on an enforced provider that is when they lose '
            + 'access. So deleting a mapping is not a way to remove somebody now; '
            + 'change their membership for that.',
        tags: ENTRA_TAGS,
        params: MappingParams,
        success: {
            status: 204,
            description:
                'The mapping is gone. **204 with NO body** — this is the one write on '
                + 'this surface that answers nothing, so do not parse the response.',
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403, 404: 'No such mapping on this farm.' }),
    });
}
