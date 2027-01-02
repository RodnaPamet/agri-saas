/**
 * Zod schemas for all API request bodies.
 * All schemas use .strip() to remove unknown fields.
 *
 * Naming convention:
 *   Create<Entity>Schema — for POST (required fields)
 *   Update<Entity>Schema — for PUT (partial or full updates)
 *
 * GAP-10 — these schemas are also the single source of truth for the
 * generated OpenAPI spec. The `.openapi('Name', { description })` calls
 * below register each schema as a named component. Component naming
 * convention is documented in `src/lib/openapi/registry.ts`. Add
 * `.openapi(...)` to every NEW request schema when you add it.
 */
import { SLOW_MODE_STEPS } from '@/lib/channels/slow-mode';
import { z } from '@/lib/openapi/zod';
import { httpsUrl } from '@/lib/schemas/url';
import { normaliseTechnique } from '@/lib/agro/application-techniques';
import { REGULATORY } from '@/app-layer/schemas/catalog.schemas';
import { instantTimestamp, clearableTimestamp, requestTimestamp } from './timestamp';
import { MAX_ASSET_MONEY, MAX_JOURNAL_QUANTITY, MAX_METER, MAX_MONEY, MAX_STOCK_QUANTITY } from './column-limits';
import { FARM_NAME_MAX } from './farm-limits';
import { REMEMBERED_POINT_MAX_CHARS } from './assistant-memory-limits';
import { DISPLAY_NAME_MAX } from './profile-limits';
import { LOCALES } from '@/lib/i18n/locales';

/**
 * Parcels one record may name. The same number as the largest import
 * (`MAX_PARCEL_COUNT`), so no farm's whole-farm record is ever refused: this
 * bounds a list that is not a farm at all.
 */
export const MAX_PARCELS_PER_RECORD = 10_000;

export const EmptyBodySchema = z.object({}).strip().openapi('EmptyBody', {
    description: 'Empty request body. Used by mutation endpoints whose semantics live entirely in the URL (e.g. POST /restore on a soft-deleted resource).',
});

// ─── Account and credentials ───
//
// Declared HERE rather than in each route, so the route that parses the body
// and the spec that describes it cannot drift — `request-body-declared-once`
// (#1555) holds that at a cap of zero, and these five were the last dual
// declarations. Every one keeps `.strip()`, so an unknown key is dropped
// rather than rejected: a newer client sending an extra field keeps working,
// which is the posture `bottom-tabs` already takes.

export const ProfileNameSchema = z
    .object({
        firstName: z.string().max(DISPLAY_NAME_MAX).optional(),
        lastName: z.string().max(DISPLAY_NAME_MAX).optional(),
    })
    .strip()
    .openapi('UpdateOwnProfileRequest', {
        description:
            "The caller's own display name. Either field alone is valid, and both omitted is "
            + 'accepted and changes nothing. There is no userId — this route acts only on the '
            + 'authenticated session user.',
    });

export const UiLanguageSchema = z
    .object({
        language: z.enum(LOCALES),
    })
    .strip()
    .openapi('SetUiLanguageRequest', {
        description:
            "The caller's own interface language, and the language every outbound email to them "
            + 'is written in — `resolveRecipientLocale` reads this column. One of the '
            + "deployment's locales; anything else is a 400 rather than a silent fallback.",
    });

export const ChangePasswordSchema = z
    .object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(1),
    })
    .strip()
    .openapi('ChangePasswordRequest', {
        description:
            'The CURRENT password is required as well as the new one: an authenticated session '
            + 'alone is not enough, which is what stops a stolen session locking the owner out. '
            + 'The new password is screened against the length policy AND a breach corpus.',
    });

export const ForgotPasswordSchema = z
    .object({
        email: z.string().trim().email(),
    })
    .strip()
    .openapi('ForgotPasswordRequest', {
        description:
            'The address to send a reset link to. The response is identical whatever this '
            + 'contains, so it cannot be used to learn whether an address is registered.',
    });

export const ResetPasswordSchema = z
    .object({
        token: z.string().min(1),
        newPassword: z.string().min(1),
    })
    .strip()
    .openapi('ResetPasswordRequest', {
        description:
            'The token from the emailed link, plus the new password. A reset link is single-use '
            + 'and lasts an hour; an address-confirmation link, which leads here when the account '
            + 'already has a password, is single-use and lasts a day. '
            + 'Succeeding revokes every session for the account.',
    });

export const VerifyEmailSchema = z
    .object({ token: z.string().min(1).max(256) })
    .strip()
    .openapi('VerifyEmailRequest', {
        description: 'The token from the emailed address-confirmation link. Single-use.',
    });

// ─── Assets ───

export const CreateAssetSchema = z.object({
    name: z.string().min(1, 'Name is required'),
    /**
     * The `AssetType` enum, not a bare string — #2950.
     *
     * `Asset.type` is a Prisma ENUM column, so `type: 'TRAKTOR'` passed
     * validation, reached `createAsset`, and failed at Prisma as a
     * `PrismaClientValidationError` — a 500 where the caller had earned a 400.
     * The two fields immediately below were already enums; this one was the
     * oversight.
     *
     * Harmless until now because the web form picks from a fixed list. #2948
     * puts an iOS client on this endpoint, and a mobile client building a
     * machine-creation screen is exactly the caller that sends a typo, a
     * lowercased value or a localised label — and a 500 gives it nothing to
     * show the user.
     *
     * SPELLED OUT rather than `z.nativeEnum(AssetType)`, and that is a bundle
     * decision rather than a style one: this module does not import
     * `@prisma/client` and is imported by two CLIENT components
     * (`NewTaskFields`, `ReportDialog`), so pulling the generated client in as
     * a VALUE here would risk Prisma's runtime reaching the browser bundle —
     * the class `check-public-chunk-payload.mjs` exists to catch. The drift
     * that spelling invites is held by
     * `tests/guards/asset-schema-enums-match-prisma.test.ts`, which derives the
     * expected members from the schema file.
     */
    type: z.enum([
        'TRACTOR', 'HARVESTER', 'IMPLEMENT', 'VEHICLE', 'IRRIGATION',
        'BUILDING', 'STORAGE', 'LIVESTOCK_EQUIPMENT', 'TOOL', 'OTHER',
    ]),
    status: z.enum(['ACTIVE', 'IN_MAINTENANCE', 'RETIRED']).optional(),
    criticality: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional().nullable(),
    owner: z.string().optional(),                     // Free-text keeper (the person physically holding the asset)
    ownerUserId: z.string().optional().nullable(),    // Real user reference — "Assigned to" (people picker)
    externalRef: z.string().optional().nullable(),    // External system / registry reference
    location: z.string().optional(),
    locationId: z.string().min(1).optional().nullable(), // Structured location (Location.id)
    usefulLifeYears: z.coerce.number().int().min(1).max(100).optional().nullable(),
    manufacturer: z.string().optional().nullable(),
    model: z.string().optional().nullable(),
    serialNumber: z.string().optional().nullable(),
    year: z.coerce.number().int().min(1900).max(2100).optional().nullable(),
    purchaseDate: clearableTimestamp().optional().nullable(),
    purchaseCost: z.coerce.number().min(0).max(MAX_ASSET_MONEY).optional().nullable(),
}).strip().openapi('AssetCreateRequest', {
    description: 'Payload for creating a tenant agricultural asset (machine, building, equipment). Manufacturer / model / serial / location are free-text; criticality is LOW/MEDIUM/HIGH.',
});

export const UpdateAssetSchema = z.object({
    name: z.string().min(1).optional(),
    /**
     * Same narrowing as `CreateAssetSchema.type`, and NOT an afterthought:
     * #2950 named only the create schema, so fixing that alone would have left
     * the identical 500 reachable by `PATCH`. `count-the-routes-a-gate-covers`.
     */
    type: z.enum([
        'TRACTOR', 'HARVESTER', 'IMPLEMENT', 'VEHICLE', 'IRRIGATION',
        'BUILDING', 'STORAGE', 'LIVESTOCK_EQUIPMENT', 'TOOL', 'OTHER',
    ]).optional(),
    status: z.enum(['ACTIVE', 'IN_MAINTENANCE', 'RETIRED']).optional(),
    criticality: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional().nullable(),
    owner: z.string().optional(),                     // Free-text keeper
    ownerUserId: z.string().optional().nullable(),    // Real user reference — "Assigned to"
    externalRef: z.string().optional().nullable(),    // External system / registry reference
    location: z.string().optional(),
    locationId: z.string().min(1).optional().nullable(), // Structured location (Location.id)
    usefulLifeYears: z.coerce.number().int().min(1).max(100).optional().nullable(),
    manufacturer: z.string().optional().nullable(),
    model: z.string().optional().nullable(),
    serialNumber: z.string().optional().nullable(),
    year: z.coerce.number().int().min(1900).max(2100).optional().nullable(),
    purchaseDate: clearableTimestamp().optional().nullable(),
    purchaseCost: z.coerce.number().min(0).max(MAX_ASSET_MONEY).optional().nullable(),
}).strip().openapi('AssetUpdateRequest', {
    description: 'Partial update for an agricultural asset. Every field is optional; only provided fields are persisted.',
});


// ─── Practices ───

export const CreatePracticeSchema = z.object({
    code: z.string().optional().nullable(),
    name: z.string().min(1, 'Name is required'),
    description: z.string().optional().nullable(),
    intent: z.string().optional().nullable(),
    category: z.string().optional().nullable(),
    status: z.enum(['NOT_STARTED', 'IN_PROGRESS', 'IMPLEMENTED', 'NEEDS_REVIEW']).optional().default('NOT_STARTED'),
    frequency: z.enum(['AD_HOC', 'DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'ANNUALLY']).optional().nullable(),
    ownerUserId: z.string().optional().nullable(),
    evidenceSource: z.enum(['MANUAL', 'INTEGRATION']).optional().nullable(),
    automationKey: z.string().optional().nullable(),
    mitigationType: z.enum(['PREVENTIVE', 'DETECTIVE', 'DETERRENT', 'CORRECTIVE', 'COMPENSATING']).optional().nullable(),
    isCustom: z.boolean().optional().default(true),
}).strip().openapi('PracticeCreateRequest', {
    /**
     * DEPRECATED, pending removal (#1386).
     *
     * There is no practice route — `find src/app/api -ipath '*practice*'`
     * returns nothing — and no path `$ref`s this component. It is published
     * only because `openapi-build` registers components by walking the
     * `@/lib/schemas` namespace, so the export IS the registration.
     *
     * Deprecated rather than deleted because `docs/api-compatibility.md`
     * classes a removed schema as breaking: a generated client emits a type
     * per component whether a path references it or not, so deletion can fail
     * a client's BUILD even though no endpoint changes and the server sends
     * exactly what it sent before. `deprecated` is not one of the six classes
     * `scripts/openapi-breaking.ts` scores, so marking it is additive.
     *
     * Delete this schema, and the `deprecated` flag with it, once a client
     * build has shipped against a spec carrying this marker.
     */
    deprecated: true,
    description: 'Payload for creating a practice. Status defaults to NOT_STARTED. `code` carries the framework reference where one applies (e.g. ISO 27001:2022 A.5.1) and is minted as `CTL-N` for custom practices. Custom practices (isCustom=true) are tenant-specific.',
});











// ─── Evidence ───

// Shared internal base — no .openapi() metadata, so derived schemas
// (e.g. CreateEvidenceFormSchema) don't inherit a colliding component
// id. zod 4's metadata system propagates `.openapi(id)` through
// `.extend()` whereas zod 3 dropped it; building both schemas from
// this base prevents a duplicate-component-id collision in the
// OpenAPI document.
const _CreateEvidenceBase = z.object({
    type: z.enum(['TEXT', 'FILE', 'LINK', 'SCREENSHOT']).optional().default('TEXT'),
    title: z.string().min(1, 'Title is required'),
    content: z.string().optional(),
    fileName: z.string().optional().nullable(),
    fileSize: z.coerce.number().optional().nullable(),
    category: z.string().optional().nullable(),
    // B8 follow-up — free-text folder label, capped at 120 chars to
    // match VendorDocument.folder. Sanitised + null-coerced at the
    // usecase boundary.
    folder: z.string().max(120).optional().nullable(),
    owner: z.string().optional().nullable(),          // Legacy free-text
    ownerUserId: z.string().optional().nullable(),    // Real user reference (preferred)
    reviewCycle: z.string().optional().nullable(),
    nextReviewDate: clearableTimestamp().optional().nullable(),
});

export const CreateEvidenceSchema = _CreateEvidenceBase.strip().openapi('EvidenceCreateRequest', {
    description: 'Create an evidence record. type=FILE expects a paired multipart upload via /evidence/uploads; type=TEXT/LINK can use this JSON body directly. content is encrypted at rest for TEXT type.',
});


export const UpdateEvidenceSchema = z.object({
    title: z.string().min(1).optional(),
    // The free-text body. The UI LABELS this "description", and the edit modal
    // used to send it under that name — which `.strip()` silently discarded,
    // so editing an evidence description saved nothing and reported success.
    // The wire name matches the column; the user-facing label is a translation
    // string and can say whatever reads best.
    content: z.string().optional(),
    category: z.string().optional().nullable(),
    // B8 follow-up — folder is editable post-create so a tenant
    // can re-organise their evidence library after the fact.
    folder: z.string().max(120).optional().nullable(),
    owner: z.string().optional().nullable(),          // Legacy free-text
    ownerUserId: z.string().optional().nullable(),    // Real user reference (preferred)
    reviewCycle: z.string().optional().nullable(),
    nextReviewDate: clearableTimestamp().optional().nullable(),
}).strip().openapi('EvidenceUpdateRequest', {
    description: 'Partial update for an evidence record (metadata only — file content is immutable post-upload).',
});

export const EvidenceReviewSchema = z.object({
    action: z.enum(['SUBMITTED', 'APPROVED', 'REJECTED']),
    comment: z.string().optional().nullable(),
}).strip().openapi('EvidenceReviewRequest', {
    description: 'Lifecycle transition for an evidence record. SUBMITTED is the request-for-review state; APPROVED/REJECTED are reviewer decisions.',
});

/**
 * The evidence bulk-delete body, declared HERE rather than in its route
 * (#1555, #3080).
 *
 * Same move as the asset bulk-delete beside it: documenting the path would
 * otherwise put a SECOND hand-written declaration of this body in
 * `evidence.paths.ts`, which `request-body-declared-once` caps at zero.
 */
/**
 * The evidence RETENTION bodies, declared here rather than in their routes
 * (#1555, #3080).
 *
 * Both were route-local `z.object`s parsed with a bare
 * `Schema.parse(await req.json())` rather than through `withValidatedBody`,
 * so documenting their paths would have put a second hand-written
 * declaration of each in `evidence-retention.paths.ts`.
 */
/**
 * Knowledge-base article bodies, declared HERE rather than in their routes
 * (#1555, #3080).
 *
 * Four route-local `z.object`s became dual declarations the moment their
 * paths were documented, which `request-body-declared-once` caps at zero.
 *
 * BBCH is a 00-99 ordinal growth-stage scale. These schemas bound the WIRE
 * shape only: both-or-neither and `min <= max` are enforced at the usecase
 * (`assertValidBbchRange`), because a cross-field rule belongs where the
 * stored row is known rather than in a shape that cannot see it.
 */
const BbchStageField = z.number().int().min(0).max(99).nullable().optional().openapi({
    description:
        'A BBCH growth stage, 0-99. Both `bbchStageMin` and `bbchStageMax` must be given '
        + 'together and min must not exceed max — enforced at the usecase, so a violation '
        + 'is a 400 from there rather than a schema error.',
});

export const AskKnowledgeBaseSchema = z.object({
    query: z
        .string()
        .trim()
        .min(1, 'query is required')
        .max(500, 'query must be 500 characters or fewer')
        .openapi({
            description:
                'A question for the knowledge base. BOUNDED at 500 characters — a question, '
                + 'not a document paste — which keeps the grounding prompt and therefore the '
                + 'per-call cost small and predictable. Trimmed, so whitespace alone is a 400.',
        }),
}).strip().openapi('KnowledgeAskRequest', {
    description:
        'Ask the knowledge base a question, answered ONLY from retrieved sources. The query '
        + 'is sanitised before it reaches the grounding prompt — a user-supplied question is '
        + 'exactly the kind of untrusted input a prompt-injection line would ride in on.',
});

export const CreateKnowledgeArticleSchema = z.object({
    title: z.string().min(1, 'Title is required').max(500),
    summary: z.string().max(2000).nullable().optional(),
    category: z.string().max(120).nullable().optional().openapi({
        description:
            'FREE TEXT, not an enum — `GET /knowledge/categories` returns the distinct '
            + 'values in use rather than a fixed list, so a new category is created by '
            + 'typing one.',
    }),
    ownerUserId: z.string().nullable().optional(),
    language: z.string().max(8).nullable().optional(),
    source: z.string().max(120).nullable().optional(),
    cropTags: z.array(z.string().max(60)).max(20).optional(),
    regions: z.array(z.string().max(60)).max(20).optional(),
    bbchStageMin: BbchStageField,
    bbchStageMax: BbchStageField,
    contentType: z.enum(['HTML', 'MARKDOWN']).optional(),
    content: z.string().max(100000).nullable().optional().openapi({
        description:
            'Optional. Supplying it creates the article AND its first version in one call; '
            + 'omitting it creates an article with no version, which cannot be published '
            + 'until `POST /{id}/versions` gives it one.',
    }),
}).strip().openapi('KnowledgeArticleCreateRequest', {
    description: 'Create a knowledge-base article. Only `title` is required.',
});

export const UpdateKnowledgeArticleSchema = z.object({
    title: z.string().min(1, 'Title is required').max(500).optional(),
    summary: z.string().max(2000).nullable().optional(),
    category: z.string().max(120).nullable().optional(),
    ownerUserId: z.string().nullable().optional(),
    language: z.string().max(8).nullable().optional(),
    cropTags: z.array(z.string().max(60)).max(20).optional(),
    regions: z.array(z.string().max(60)).max(20).optional(),
    bbchStageMin: BbchStageField,
    bbchStageMax: BbchStageField,
}).strip().openapi('KnowledgeArticleUpdateRequest', {
    description:
        'METADATA only — it carries no `content` and no `contentType`. Article text is '
        + 'versioned, so changing it means creating a new version rather than editing the '
        + 'article, which is why `source` is absent here too.',
});

export const PublishKnowledgeArticleSchema = z.object({
    versionId: z.string().min(1, 'versionId is required').openapi({
        description:
            'WHICH version to publish — required, and deliberately not defaulted to the '
            + 'latest. Publishing is the act that makes text visible to a farm, so the '
            + 'caller names the text rather than inheriting whatever was written last.',
    }),
}).strip().openapi('KnowledgeArticlePublishRequest');

export const CreateKnowledgeVersionSchema = z.object({
    contentType: z.enum(['HTML', 'MARKDOWN']).default('HTML'),
    contentText: z.string().min(1, 'Content is required').max(100000),
    changeSummary: z.string().max(500).nullable().optional().openapi({
        description: 'An optional note about what changed, for the version list.',
    }),
}).strip().openapi('KnowledgeVersionCreateRequest', {
    description:
        'Add a version to an article. Creating a version does NOT publish it — see '
        + '`POST /{id}/publish`.',
});

export const EvidenceRetentionSchema = z.object({
    retentionUntil: z.string().datetime().nullable().optional().openapi({
        description:
            'An explicit expiry instant, or null to clear it. **IGNORED when the effective '
            + 'policy is `DAYS_AFTER_UPLOAD`** — see the policy field.',
    }),
    retentionPolicy: z.enum(['NONE', 'FIXED_DATE', 'DAYS_AFTER_UPLOAD']).optional().openapi({
        description:
            'How the expiry is decided. `FIXED_DATE` honours `retentionUntil` as sent. '
            + '`DAYS_AFTER_UPLOAD` DERIVES it as `createdAt + retentionDays` and overwrites '
            + 'anything you sent in `retentionUntil` in the same request — the derived value '
            + 'wins silently, so do not send both and expect yours to stick. `NONE` leaves '
            + 'the record with no expiry.\n\n'
            + 'The derivation also fires when the STORED policy is already '
            + '`DAYS_AFTER_UPLOAD` and you send only `retentionDays`, which is how a change '
            + 'of cadence re-dates an existing record.',
    }),
    retentionDays: z.number().int().min(1).max(36500).nullable().optional().openapi({
        description:
            'Days after upload, 1–36500 (a century). Only consulted under '
            + '`DAYS_AFTER_UPLOAD`; stored but inert under the other two policies.',
    }),
}).strip().openapi('EvidenceRetentionRequest', {
    description:
        'Set or clear retention on one evidence record. Every field is optional and only '
        + 'the fields present are written.',
});

export const EvidenceRetentionSweepSchema = z.object({
    dryRun: z.boolean().optional().openapi({
        description:
            'When true, report what WOULD be archived and write nothing. Note the response '
            + 'still carries `archived`, equal to `scanned` — it means "would archive", so '
            + 'read `dryRun` alongside it.',
    }),
}).strip().openapi('EvidenceRetentionSweepRequest', {
    description: 'Run the retention sweep for this farm. ADMIN.',
});

export const BulkDeleteEvidenceSchema = z.object({
    evidenceIds: z.array(z.string().min(1)).min(1).max(100).openapi({
        description: '1-100 evidence ids. An empty array is a 400; more than 100 is a 400.',
    }),
}).openapi('EvidenceBulkDeleteRequest', {
    description:
        'Soft-delete up to 100 evidence records. Ids that do not exist, belong to another '
        + 'farm, or were already deleted are SKIPPED rather than refused, so the call is '
        + 'idempotent.',
});

// ─── Findings ───



// ─── Tasks (Unified Work Items) ───

export const CreateTaskSchema = z.object({
    title: z.string().min(1).max(500),
    // GRC teardown phase 2 (operator decision A6): AUDIT_FINDING /
    // PRACTICE_GAP / INCIDENT removed. The WorkItemType Prisma enum keeps
    // the values until phase 3 — dropping an enum value needs a migration
    // plus a deploy/rollback/*.down.sql — but nothing can create one.
    type: z.enum(['IMPROVEMENT', 'TASK']).optional().default('TASK'),
    description: z.string().max(10000).nullable().optional(),
    severity: z.enum(['INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
    source: z.enum(['MANUAL', 'TEMPLATE', 'POLICY_REVIEW', 'AUDIT', 'INTEGRATION']).optional(),
    dueAt: instantTimestamp().nullable().optional(),
    assigneeUserId: z.string().nullable().optional(),
    reviewerUserId: z.string().nullable().optional(),
    metadataJson: z.any().optional(),
}).strip().openapi('TaskCreateRequest', {
    description: 'Create a task (unified work-item type covering improvements and ad-hoc tasks). The type discriminator gates which UI surfaces this work item appears in.',
});

export const UpdateTaskSchema = z.object({
    title: z.string().min(1).max(500).optional(),
    description: z.string().max(10000).nullable().optional(),
    type: z.enum(['TASK', 'IMPROVEMENT']).optional(),
    severity: z.enum(['INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
    dueAt: instantTimestamp().nullable().optional(),
    reviewerUserId: z.string().nullable().optional(),
    metadataJson: z.any().optional(),
}).strip().openapi('TaskUpdateRequest', {
    description: 'Partial update for a task. Status changes and assignment go through their own focused endpoints.',
});

export const SetTaskStatusSchema = z.object({
    /**
     * Seven of `WorkItemStatus`'s eight members. `PENDING_REVIEW` is
     * deliberately absent and was silently absent until #1391: a client that
     * READ `PENDING_REVIEW` off a task and tried to set it back got a 400 with
     * nothing in the spec to explain why.
     *
     * It is absent because nothing sets it directly. A FIELD_OPERATION whose
     * parcels are all marked DONE lands there on its own, and a reviewer leaves
     * it through the field-operation review endpoint — approve to RESOLVED, or
     * request changes to IN_PROGRESS. Accepting it here would let a client skip
     * the gate the status exists to impose.
     *
     * So the asymmetry is the design: `PENDING_REVIEW` is receivable and not
     * settable. The dashboard's task schema declares it for that reason and
     * says so.
     */
    status: z.enum(['OPEN', 'TRIAGED', 'IN_PROGRESS', 'BLOCKED', 'RESOLVED', 'CLOSED', 'CANCELED']),
    resolution: z.string().max(5000).nullable().optional(),
}).strip().openapi('TaskSetStatusRequest', {
    description: 'Lifecycle transition for a task. resolution is required (by convention) when moving to RESOLVED/CLOSED to provide context for the audit trail.',
});

export const AssignTaskSchema = z.object({
    assigneeUserId: z.string().nullable(),
}).strip().openapi('TaskAssignRequest', {
    description: 'Reassign or unassign a task. Pass null to clear the assignee.',
});

export const LinkTaskEvidenceSchema = z.object({
    url: httpsUrl(),
    note: z.string().max(2000).nullable().optional(),
}).strip().openapi('TaskEvidenceLinkRequest', {
    description: 'Attach a URL as evidence on a task. File uploads use the multipart /evidence/uploads endpoint with a taskId.',
});

export const LinkAssetEvidenceSchema = z.object({
    url: httpsUrl(),
    note: z.string().max(2000).nullable().optional(),
}).strip().openapi('AssetEvidenceLinkRequest', {
    description: 'Attach a URL as evidence on an asset. File uploads use the multipart /evidence/uploads endpoint with an assetId.',
});

/**
 * The asset maintenance + bulk-delete bodies, declared HERE rather than in
 * their route files (#1555, #3080).
 *
 * All three were local `z.object` declarations inside their handlers, and
 * documenting those paths put a SECOND hand-written declaration of each in
 * `assets.paths.ts` — two schemas for one body, neither importing the other
 * and nothing comparing them. `request-body-declared-once` caps that at zero,
 * so the schema moved instead of being mirrored.
 *
 * The published component names are unchanged from the spec that first
 * described them: renaming a component is a contract change, and these are
 * what a generated client already calls them.
 */
export const CreateAssetMaintenanceSchema = z.object({
    kind: z.enum(['SERVICE', 'REPAIR', 'INSPECTION', 'BREAKDOWN']),
    openedAt: z.string().datetime().optional().openapi({
        description: 'Defaults to now. Set it to backdate work already done.',
    }),
    closedAt: z.string().datetime().nullable().optional().openapi({
        description:
            'Present ⇒ the record is created already closed. Omitted or null ⇒ the work is '
            + 'open, which is what makes `suggestStatus` non-null on an ACTIVE asset.',
    }),
    meterAtService: z.coerce.number().min(0).max(MAX_METER).nullable().optional().openapi({
        description:
            'A NUMBER on the way in; it comes back as a decimal STRING. Engine hours or '
            + 'odometer at the time of service, stored per record so "hours since last '
            + 'service" stays answerable after the meter has moved on.',
    }),
    description: z.string().max(5000).nullable().optional().openapi({
        description: 'Free text, sanitised at the usecase layer before storage.',
    }),
    cost: z.coerce.number().min(0).max(MAX_ASSET_MONEY).nullable().optional(),
    nextDueAt: z.string().datetime().nullable().optional(),
    nextDueMeter: z.coerce.number().min(0).max(MAX_METER).nullable().optional(),
}).openapi('AssetMaintenanceCreateRequest', {
    description:
        'Open a maintenance record, or log work already completed by sending `closedAt`.',
});

export const CloseAssetMaintenanceSchema = z.object({
    closedAt: z.string().datetime().nullable().optional().openapi({
        description: 'When the work finished. Defaults to now.',
    }),
}).openapi('AssetMaintenanceCloseRequest', {
    description:
        'Close a maintenance record. Closing is the only mutation the record supports — '
        + 'there is no general edit.',
});

export const BulkDeleteAssetSchema = z.object({
    assetIds: z.array(z.string().min(1)).min(1).max(100).openapi({
        description: '1-100 asset ids. An empty array is a 400; more than 100 is a 400.',
    }),
}).openapi('AssetBulkDeleteRequest', {
    description:
        'Soft-delete up to 100 assets. Ids that do not exist, belong to another farm, or '
        + 'were already deleted are SKIPPED rather than refused, so the call is idempotent.',
});

export const AddTaskLinkSchema = z.object({
    // Mirrors the Prisma `TaskLinkEntityType` enum, minus the GRC members
    // deleted in the teardown (PRACTICE / FRAMEWORK_REQUIREMENT / POLICY /
    // AUDIT_PACK / VENDOR).
    //
    // The four agri members are ADDED here, not merely kept: they exist in
    // Prisma (enums.prisma) and `FarmTaskDetailClient` has been offering
    // LOCATION / PARCEL / EQUIPMENT in its link picker — DEFAULTING to
    // LOCATION — while this zod enum omitted all four. `withValidatedBody`
    // calls `schema.parse`, so the farm-task manual-link form has been
    // returning 400 on its own default selection. It went unnoticed because
    // every AUTOMATIC link writer (farm-task.ts, field-operation.ts,
    // crop-planning.ts) calls addTaskLink / TaskLinkRepository.link directly
    // and never crosses this boundary.
    entityType: z.enum(['ASSET', 'EVIDENCE', 'FILE', 'LOCATION', 'PARCEL', 'EQUIPMENT', 'PLANTING']),
    entityId: z.string().min(1),
    relation: z.enum(['RELATES_TO', 'EVIDENCE_FOR', 'BLOCKED_BY', 'CAUSED_BY', 'MITIGATED_BY']).optional(),
}).strip().openapi('TaskLinkAddRequest', {
    description: 'Link a task to another domain entity. The relation field captures semantic intent for downstream traceability views.',
});

export const AddTaskCommentSchema = z.object({
    body: z.string().min(1).max(10000),
}).strip().openapi('TaskCommentAddRequest', {
    description: 'Append a comment to a task. body is sanitized server-side (rich-text allowlist) and encrypted at rest (Epic B field-encryption manifest).',
});

// ─── Task Bulk Actions ───

export const BulkTaskAssignSchema = z.object({
    taskIds: z.array(z.string().min(1)).min(1).max(100),
    assigneeUserId: z.string().nullable(),
}).strip();

export const BulkTaskStatusSchema = z.object({
    taskIds: z.array(z.string().min(1)).min(1).max(100),
    status: z.enum(['OPEN', 'TRIAGED', 'IN_PROGRESS', 'BLOCKED', 'RESOLVED', 'CLOSED', 'CANCELED']),
    resolution: z.string().max(5000).optional(),
}).strip();

/**
 * Bulk delete. It lived INLINE in its own route while its three siblings
 * above were shared here — so the spec had nothing real to reference and the
 * documented body could drift from the one the handler validates with, which
 * is the drift `tasks.paths.ts` exists to prevent.
 *
 * The cap matches its siblings at 100 deliberately: all four back one
 * multi-select on one screen, so a farmer who can assign a hundred rows and
 * not delete a hundred would be meeting an arbitrary edge.
 */
export const BulkTaskDeleteSchema = z.object({
    taskIds: z.array(z.string().min(1)).min(1).max(100),
}).strip();

export const BulkTaskDueDateSchema = z.object({
    taskIds: z.array(z.string().min(1)).min(1).max(100),
    dueAt: instantTimestamp().nullable(),
}).strip();

// ─── Agro streams / farms / farm-tasks (#1555 batch 3) ───
//
// Four more bodies declared twice. Unlike batches 1 and 2, one pair had ACTIVE
// drift rather than latent — the first in this issue's population:
//
//     readings   route .min(1).max(1000)   spec: no bounds published at all
//     value      route .finite()           spec: z.number()
//
// The route's "~1000" limit lived only in the spec's PROSE, so a client reading
// the schema could not discover it and learned the bound from a 400. Sharing
// the declaration publishes it.
//
// Where the two disagreed the ROUTE is taken as the truth: it is what executes.
// The spec's descriptions are documentation and are carried over verbatim.

/** `POST /agro/data-streams/{streamId}/ingest` — a device batch plus its token. */
export const IngestReadingsSchema = z
    .object({
        token: z.string().min(16).max(512),
        readings: z
            .array(
                z.object({
                    recordedAt: instantTimestamp(),
                    value: z.number().finite(),
                    unit: z.string().max(32).nullable().optional(),
                }),
            )
            .min(1)
            .max(1000),
    })
    .strip()
    .openapi('IngestReadings', {
        description:
            'A batch of readings plus the stream’s raw ingest token. The batch is bounded server-side (~1000).',
    });

/**
 * `POST /me/farms` — create a farm owned by the caller.
 *
 * Every description and example below is carried over VERBATIM from the spec's
 * former declaration. The first version of this schema was written from the
 * ROUTE's copy, which had none of them, and the regenerated spec silently lost
 * two field descriptions and both examples — a documentation regression inside
 * a change whose purpose is to make the contract more reliable. The diff is
 * what caught it.
 *
 * `name` takes the spec's `.trim()`, which the route's copy lacked. That is
 * behaviourally equivalent — `farm-creation.ts:106` trims anyway — but it
 * moves the rejection of an all-whitespace name to the boundary, where the
 * other refusals already are.
 */
export const CreateFarmSchema = z
    .object({
        name: z.string().trim().min(1).max(FARM_NAME_MAX).openapi({
            description:
                'The farm name as the farmer writes it, Cyrillic included. The web address is derived from it by transliteration and is NOT this value — read `farm.slug` from the response rather than deriving one.',
            example: 'ЗК ПОБЕДА',
        }),
        eik: z
            .string()
            .trim()
            .max(13)
            .nullable()
            .optional()
            .openapi({
                description:
                    'The farm\'s ЕИК, 9 or 13 digits. OMIT it for «Земеделски стопанин — физическо лице», who has none. Two refusals are specific and worth handling in the form: `EIK_LOOKS_LIKE_EGN` (a personal identity number was typed — say so, do not say "invalid") and `EIK_INVALID` (checksum). Both are decided before the value is hashed or stored, so a number that cannot exist leaves no trace.',
                example: '831641791',
            }),
        urn: z
            .string()
            .trim()
            .max(40)
            .nullable()
            .optional()
            .openapi({
                description:
                    'The farm\'s УРН, its registration number as an agricultural producer, for a farmer who has no ЕИК. It may be sent beside `eik` too: each is checked by itself. Digits; spaces are ignored. The refusals are `URN_LOOKS_LIKE_EGN` (a personal identity number was typed: say so, do not say "invalid") and `URN_INVALID`, both decided before anything is created. The person receives an email asking for a document that shows the number.',
                example: '123456',
            }),
    })
    .strip()
    .openapi('CreateFarmRequest', {
        description:
            'Create a farm owned by the caller. The owner is taken from the session and can never be named in the body.',
    });

/**
 * `POST /t/{tenantSlug}/farm-tasks` — create a FARM_TASK.
 *
 * `dueAt` takes the ROUTE's `instantTimestamp()` and not the spec's former
 * `z.string().datetime()`. Both render `format: date-time`, but Zod's bare
 * `.datetime()` refuses an offset while RFC 3339 — which is what that format
 * MEANS — permits one. Same reading as #1556: the spec's Zod was stricter than
 * the format it published, so the route was already the correct one.
 */
export const CreateFarmTaskSchema = z
    .object({
        title: z.string().min(1, 'Title is required').max(500),
        farmTaskType: z.string().min(1, 'A task type is required').openapi({
            description:
                'A key from the LiteFarm-derived farm-task-type catalog ' +
                '(`src/lib/agriculture/farm-task-types`). An unknown key is a 400 ' +
                '`INVALID_FARM_TASK_TYPE`.',
        }),
        description: z.string().max(5000).nullable().optional(),
        priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
        dueAt: instantTimestamp().nullable().optional(),
        assigneeUserId: z.string().nullable().optional().openapi({
            description: 'Assigning fires the existing TASK_ASSIGNED notification.',
        }),
        locationIds: z.array(z.string().min(1)).max(100).optional(),
        parcelIds: z.array(z.string().min(1)).max(100).optional(),
        equipmentIds: z.array(z.string().min(1)).max(100).optional(),
    })
    .strip()
    .openapi('FarmTaskCreateRequest', {
        description:
            'Create a FARM_TASK. Every id in locationIds/parcelIds/equipmentIds is checked for ' +
            'tenant ownership BEFORE the task is written, so a bad link is a 400 `INVALID_LINK` ' +
            'and never leaves an orphan task. Unknown properties are stripped.',
    });

/** `POST /t/{tenantSlug}/agro/data-streams` — register a device stream. */
export const CreateDataStreamSchema = z
    .object({
        key: z.string().min(1).max(120),
        name: z.string().min(1).max(200),
        kind: z.enum([
            'TEMPERATURE',
            'SOIL_MOISTURE',
            'HUMIDITY',
            'RAINFALL',
            'WIND',
            'LEAF_WETNESS',
            'CUSTOM',
        ]),
        unit: z.string().max(32).nullable().optional(),
        locationId: z.string().nullable().optional(),
    })
    .strip()
    .openapi('CreateDataStream');

// ─── БАБХ farm record (#1555 batch 4 — the last one) ───

/**
 * `POST /t/{tenantSlug}/locations/{id}/farm-record` — generate the ДНЕВНИК.
 *
 * The last of the fourteen. Its spec copy said so out loud, exactly as
 * batch 1's bulk-delete did: "Mirrors the schema declared inside the
 * farm-record route handler."
 *
 * Two halves came from opposite sides, which is the whole argument for sharing
 * them:
 *
 *   - `from`/`to` take the ROUTE's `requestTimestamp()`. The spec's copy was a
 *     bare `z.string().min(1)`, and that unvalidated pair was a 500 via a
 *     Prisma date filter until #1577 fixed the route — the spec copy would
 *     still be wrong today.
 *   - `save`'s description comes from the SPEC. It is the media-type switch and
 *     the route carries no note of it at all, so writing this from the route's
 *     copy would have dropped the most important sentence in the schema.
 *
 * The period is day-typed (`BgDate.isoDay` from iOS), and `.min(1)` is kept
 * after the refinement for the field-specific message.
 */
export const FarmRecordGenerateSchema = z
    .object({
        from: requestTimestamp().min(1, 'from is required'),
        to: requestTimestamp().min(1, 'to is required'),
        save: z.boolean().optional().default(false).openapi({
            description:
                'THE MEDIA TYPE SWITCH. Omitted or false → the response is `application/pdf` ' +
                'bytes. True → it is `application/json` `{ fileRecordId, fileName }` and the PDF ' +
                'is filed in the location’s Farm-records register instead of being returned.',
        }),
    })
    .strip()
    .openapi('FarmRecordGenerateRequest', {
        description:
            'Generate the БАБХ ДНЕВНИК for a location over a period. Declared once in `src/lib/schemas/index.ts` and imported by both the route handler and this spec entry, so the two cannot disagree (#1555).',
    });

/**
 * The period for a per-location Drive export — #2019.
 *
 * Separate from `FarmRecordGenerateSchema` rather than reused, because that
 * one carries `save`, the media-type switch. There is no media type to switch
 * here: the response is always JSON describing where the file landed, and the
 * bytes go to Drive rather than to the caller. Accepting a `save` this route
 * must ignore would be a parameter that looks like it does something.
 *
 * The treatment-scoped export takes no body at all — its only input is the
 * handle, which is a path segment. That is also the right place for it:
 * iOS writes the full URL including the query string to the device log,
 * unsuppressably.
 */
export const FarmRecordDriveExportSchema = z
    .object({
        from: requestTimestamp().min(1, 'from is required'),
        to: requestTimestamp().min(1, 'to is required'),
    })
    .strip()
    .openapi('FarmRecordDriveExportRequest', {
        description:
            'The period for exporting a location’s БАБХ ДНЕВНИК to Google Drive. Declared once in `src/lib/schemas/index.ts` and imported by both the route handler and this spec entry, so the two cannot disagree (#1555).',
    });

/**
 * What a Drive export answers — #2019. Shared by both export routes and by
 * both spec entries, for the same reason the request schema is: a response
 * mirrored in two paths files is a mirror nobody checks.
 */
export const FarmRecordDriveExportResultSchema = z
    .object({
        fileId: z.string().openapi({
            description: 'Google’s file id. The only handle for asking Drive what was sent.',
        }),
        fileName: z.string().openapi({
            description:
                'The name in Drive, which carries the export DATE and so differs from the '
                + 'download filename. `drive.file` cannot overwrite and Drive permits duplicate '
                + 'names, so without the date a re-export leaves two identically named files and '
                + 'no way to tell which is newer without opening both.',
        }),
        webViewLink: z.string().nullable().openapi({
            description: 'Google’s own link to the file, or null when the upload response omitted it.',
        }),
        folderCreated: z.boolean().openapi({
            description:
                'True when THIS export created the folder — the first export, or because the '
                + 'previous folder had been deleted or moved to the bin. Lets the UI explain an '
                + 'apparently empty folder instead of leaving someone to wonder where earlier '
                + 'exports went.',
        }),
    })
    .openapi('FarmRecordDriveExportResult');

// ─── Admin members / invites / field-op review (#1555 batch 2) ───
//
// Five more bodies that were declared twice. Unlike batch 1 these carried
// published DESCRIPTIONS on the spec side and none on the route side, so the
// move has to bring the prose with it or the contract silently loses
// documentation — which is the opposite of the intended effect.
//
// Checked for drift before moving, and there was NONE: all five pairs matched
// shape for shape. That is worth stating plainly, because "they agree today"
// is the argument FOR removing the duplication rather than against it. They
// agree by diligence, and nothing keeps them agreeing.
//
// The role enum is written inline rather than reaching for the paths files'
// `TenantRole` const: that const is unnamed (the generated spec renders the
// enum inline, not as a `$ref`), and importing a schema from the openapi layer
// into a route would drag the registry into the request path.

const TENANT_ROLE_VALUES = [
    'OWNER',
    'ADMIN',
    'EDITOR',
    'AUDITOR',
    'READER',
    'MECHANISATOR',
] as const;

/** `POST /admin/members` — invite a member at a built-in role. */
export const InviteMemberSchema = z
    .object({
        email: z.string().email('Valid email required'),
        role: z.enum(TENANT_ROLE_VALUES),
    })
    .openapi('InviteMemberRequest');

/** `PATCH /admin/members/{membershipId}` — change role and/or custom role. */
export const UpdateAdminMemberSchema = z
    .object({
        role: z.enum(TENANT_ROLE_VALUES).optional(),
        customRoleId: z.string().nullable().optional().openapi({
            description:
                '`null` UNASSIGNS the custom role. Omitting the field leaves it unchanged — the two are different.',
        }),
    })
    .openapi('UpdateAdminMemberRequest');

/** `PUT /admin/members/{membershipId}/certificates` — ПРЗ / agronomist details. */
export const UpdateMemberCertificatesSchema = z
    .object({
        applicatorCertNo: z.string().max(120).nullable().optional(),
        applicatorCertUntil: requestTimestamp().max(40).nullable().optional(),
        agronomistCertNo: z.string().max(120).nullable().optional(),
        agronomistName: z.string().max(200).nullable().optional(),
    })
    .openapi('UpdateMemberCertificatesRequest');

/** `POST /admin/invites` — invite by email at a built-in role. */
export const CreateAdminInviteSchema = z
    .object({
        email: z.string().email('Valid email required'),
        role: z.enum(TENANT_ROLE_VALUES),
    })
    .openapi('CreateAdminInviteRequest');

/** `POST /field-operations/{taskId}/review` — reviewer decision. */
export const FieldOperationReviewSchema = z
    .object({
        action: z.enum(['APPROVE', 'REQUEST_CHANGES']),
        comment: z.string().max(2000).nullable().optional().openapi({
            description:
                'Sanitised server-side, then reused three ways — Task.resolution (APPROVE only), ' +
                'the audit detail, and the operator notification.',
        }),
    })
    .openapi('FieldOperationReviewRequest', {
        description:
            'Reviewer decision on a completed field operation. ADMIN-gated, and deliberately ' +
            'separate from evidence review: this finalises the Task.',
    });

// ─── Bulk membership / invite / location ids (#1555) ───
//
// These four were declared TWICE — once inside the route handler and once in
// `src/lib/openapi/paths/*.ts` as the spec's `body:` — with byte-identical
// shapes and nothing comparing them. `locations.paths.ts` said so out loud:
// its description read "Mirrors the schema declared inside the bulk-delete
// route handler". A mirror nobody checks is the problem, not the solution.
//
// Now declared once here and imported by both, which is the pattern the five
// routes that already got this right use (`CreateTaskSchema`,
// `CreateLocationSchema`, …): the shared object carries its own `.openapi()`
// registration and the paths file passes it straight to `body:`.
//
// The two membership schemas have IDENTICAL shapes and are deliberately NOT
// collapsed into one. `BulkMembershipIdsRequest` and `BulkDeactivateRequest`
// are both PUBLISHED component names, so merging them would rename a component
// in the spec — a contract change, to tidy a duplicate that costs nothing.
// Same shape, two names, one declaration each.

/** `POST /admin/members/bulk/remove` — 1–100 membership ids. */
export const BulkRemoveMembershipsSchema = z
    .object({ membershipIds: z.array(z.string().min(1)).min(1).max(100) })
    .openapi('BulkMembershipIdsRequest');

/** `POST /admin/members/bulk/delete` — 1–100 membership ids to DEACTIVATE. */
export const BulkDeactivateMembershipsSchema = z
    .object({ membershipIds: z.array(z.string().min(1)).min(1).max(100) })
    .openapi('BulkDeactivateRequest');

/** `POST /admin/invites/bulk/delete` — 1–100 invite ids to withdraw. */
export const BulkRevokeInvitesSchema = z
    .object({ inviteIds: z.array(z.string().min(1)).min(1).max(100) })
    .openapi('BulkRevokeInvitesRequest');

/** `POST /locations/bulk/delete` — 1–100 location ids. */
export const BulkDeleteLocationsSchema = z
    .object({ locationIds: z.array(z.string().min(1)).min(1).max(100) })
    .openapi('LocationBulkDeleteRequest', {
        description:
            'Declared once in `src/lib/schemas/index.ts` and imported by both the route handler and this spec entry, so the two cannot disagree (#1555).',
    });

// ─── Issue Compatibility Aliases (deprecated — use Task schemas) ───

/** @deprecated Use CreateTaskSchema */ export const CreateIssueSchema = CreateTaskSchema;
/** @deprecated Use UpdateTaskSchema */ export const UpdateIssueSchema = UpdateTaskSchema;
/** @deprecated Use SetTaskStatusSchema */ export const SetIssueStatusSchema = SetTaskStatusSchema;
/** @deprecated Use AssignTaskSchema */ export const AssignIssueSchema = AssignTaskSchema;
/** @deprecated Use AddTaskLinkSchema */ export const AddIssueLinkSchema = AddTaskLinkSchema;
/** @deprecated Use AddTaskCommentSchema */ export const AddIssueCommentSchema = AddTaskCommentSchema;
/** @deprecated Use BulkTaskAssignSchema */ export const BulkAssignSchema = BulkTaskAssignSchema;
/** @deprecated Use BulkTaskStatusSchema */ export const BulkStatusSchema = BulkTaskStatusSchema;
/** @deprecated Use BulkTaskDueDateSchema */ export const BulkDueDateSchema = BulkTaskDueDateSchema;

// ─── Clauses ───


// ─── Auth ───

/**
 * `POST /api/auth/register/start` — registration v2 step 1 (P3.5b).
 *
 * ## Why this schema exists at all
 *
 * The route parsed its body with six hand-rolled `typeof` checks, which worked
 * and was invisible to the HIBP guardrail (#1378): the structural scan looks
 * for a password-shaped ZOD field, so the product's only signup route scored
 * zero matches and sat in neither half of the guard. A future edit removing
 * `checkPasswordAgainstHIBP` from it would have failed nothing.
 *
 * ## Every field the handler reads MUST be declared here
 *
 * The object is `.strip()`ed, so an undeclared field is silently dropped before
 * the handler sees it — which for `acceptedTerms` would mean every signup
 * refused as `terms_not_accepted`, a total outage that looks like a client bug.
 * That trap is already recorded on `turnstileToken` below; it applies to all
 * six.
 *
 * ## The constraints are deliberately LOOSE, and that is the whole design
 *
 * Each field below is validated only for SHAPE. Every semantic rule stays in
 * the handler, because each one answers with its own error code and a Zod
 * failure collapses them all into `invalid_request`:
 *
 *   - `password` is `min(1)`, NOT `min(8)` — `validatePasswordPolicy` returns a
 *     distinct `too_short`, and a client needs to tell "too short" from
 *     "malformed request";
 *   - `email` is not `.email()` — the route answers an identical 200 for every
 *     address to stay enumeration-safe, and a format refusal is a different
 *     statement from that uniform answer;
 *   - `acceptedTerms` and `termsVersion` are `unknown` — they carry
 *     `terms_not_accepted` and `terms_version_stale` (the latter with
 *     `currentVersion`, which is how a client knows to reload rather than
 *     retry). Declaring `acceptedTerms: z.literal(true)` would turn a missing
 *     acceptance into `invalid_request` and lose the distinction the consent
 *     gate exists to make.
 *
 * So this schema buys guard VISIBILITY and one parse in place of six casts. It
 * deliberately does not buy stricter validation, and tightening any field here
 * silently changes a response code a client routes on.
 */
/**
 * `POST /api/auth/register/verify` (#3206). `password` is what the person who
 * holds the mailbox chose, and it REPLACES whatever an earlier
 * `register/start` for the same unverified address stored. REQUIRED: without
 * it the code would confirm an address on behalf of whoever typed the first
 * password. The only caller is the web wizard, which has always sent it since
 * #3206; the phone app does not register accounts.
 */
export const AuthRegisterVerifySchema = z.object({
    email: z.string().min(1).max(320),
    code: z.string(),
    password: z.string().min(1),
});

export const AuthRegisterStartSchema = z
    .object({
        email: z.string().min(1).max(320).openapi({ example: 'ivan@example.bg' }),
        password: z.string().min(1).openapi({
            description:
                'Checked against the password policy and against Have I Been Pwned. The HIBP screen fails OPEN: an outage there must not block signups, so a breached password may occasionally be accepted when the service is unreachable. **No minimum is declared here on purpose** — `validatePasswordPolicy` answers a distinct `too_short`, and a schema-level minimum would collapse that into `invalid_request`.',
        }),
        name: z.string().min(1).max(200).openapi({ example: 'Иван Иванов' }),
        /**
         * Cloudflare Turnstile token (P3.5c).
         *
         * OPTIONAL in the schema and REQUIRED at runtime whenever
         * `TURNSTILE_SECRET_KEY` is set — the two are not in conflict. A
         * deployment with no secret renders no widget and has no token to
         * send, so a required field would break signup for that configuration.
         * Enforcement belongs where the secret is visible: `verifyTurnstile`
         * refuses a missing token once configured rather than treating absence
         * as a skip.
         *
         * It must be declared at all because the object is `.strip()`ed — an
         * undeclared field is dropped before the handler sees it, which would
         * look exactly like a client bug.
         */
        turnstileToken: z.string().max(2048).optional(),
        /**
         * Checked for IDENTITY with `true` in the handler — see the docblock.
         *
         * `z.unknown()` at RUNTIME and `boolean` in the SPEC, deliberately
         * (#1465). The runtime stays permissive so a wrong value answers
         * `terms_not_accepted`, which a client can act on, rather than
         * `invalid_request`, which it cannot. The published type still tells a
         * client what to send — `z.unknown()` publishes no type at all, which
         * is the one option that helps nobody.
         */
        acceptedTerms: z.unknown().optional().openapi({
            type: 'boolean',
            description:
                'Consent to the terms of use and the privacy notice (P3.1). Send `true`. Checked for IDENTITY with `true` rather than truthiness, so no other value satisfies it. Absent or false is `400 terms_not_accepted`, refused before the password is hashed. **Not declared required**, because a schema-level rejection would lose that code — see #1393.',
        }),
        /** Compared for equality with the served version in the handler. */
        termsVersion: z.unknown().optional().openapi({
            type: 'string',
            example: '2026-12-21-draft',
            description:
                'The terms version the client DISPLAYED. Compared for equality with the version the server is serving; a mismatch is `400 terms_version_stale`, whose body carries `currentVersion`. This exists so a page left open across a terms change cannot file a consent to a document nobody read — the stored record is of what the person actually saw. Read the current value by rendering `/terms`, or from the `currentVersion` field of a stale refusal.',
        }),
        /**
         * The 18+ declaration (OD33). Checked for IDENTITY with `true` in the
         * handler, for `acceptedTerms`'s reasons: permissive at runtime so a
         * wrong value answers `age_not_confirmed` rather than
         * `invalid_request`, typed `boolean` in the spec.
         */
        ageConfirmed: z.unknown().optional().openapi({
            type: 'boolean',
            description:
                'The person\'s declaration that they are 18 or older (OD33, owner ruling 2026-12-21) — the control is a checkbox reading «Потвърждавам, че съм навършил 18 години» / "I confirm that I am 18 or older". Send `true`. Checked for IDENTITY with `true`; absent or any other value is `400 age_not_confirmed`, refused before the password is hashed. Recorded as `User.ageConfirmedAt`. No date of birth is collected. **Not declared required** for the reason `acceptedTerms` is not — a schema-level rejection would lose the code — but REQUIRED at runtime since 2026-12-21: a client built before then is refused until it renders the control.',
        }),
    })
    .strip()
    .openapi('AuthRegisterStartRequest', {
        description:
            'Registration step 1: creates an UNVERIFIED user and emails a 6-digit code. Every address gets an identical 200, so nothing here reveals whether an account exists. Field constraints are shape-only — the password policy, the HIBP breach check, the Turnstile screen and the consent/version checks all run in the handler and answer with their own error codes.',
    });



// ─── Vendor Management ───







// ─── Practice Test Schemas ───

// ─── Epic G-3 — Vendor Assessment Template Authoring ──────────────
//
// Per-answerType cross-field validation (e.g. SCALE requires
// scaleConfigJson, SINGLE_SELECT requires optionsJson) is enforced
// at the usecase boundary so the error message can name the
// answer type rather than report a generic "missing field".





// ─── Agriculture: Locations (Feature 1 — spray-prescription map) ───

export const CreateLocationSchema = z.object({
    name: z.string().min(1, 'Name is required').max(255),
    description: z.string().max(10000).nullable().optional(),
    status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
    ownerUserId: z.string().optional().nullable(),
}).strip().openapi('LocationCreateRequest', {
    description: 'Create a Location (a farm/field block). Parcels are populated by importing a spatial file (shapefile/KML/GeoJSON).',
});

export const UpdateLocationSchema = z.object({
    name: z.string().min(1).max(255).optional(),
    description: z.string().max(10000).nullable().optional(),
    status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
    ownerUserId: z.string().optional().nullable(),
}).strip().openapi('LocationUpdateRequest', {
    description: 'Partial update for a Location. Only provided fields are persisted.',
});

// ─── Agriculture: Field Operations (spray jobs) ───

export const CreateFieldOperationSchema = z.object({
    title: z.string().min(1).max(255).optional(),
    /**
     * Deliberately NARROWER than `FieldOperationType`, which #2316 widened
     * with `PRUNE`, `CULTIVATE` and `HARVEST`.
     *
     * This schema creates a field operation that APPLIES AN INPUT — the
     * `superRefine` below requires exactly one of product/fertiliser, never
     * neither. A bare activity has neither by definition, so accepting the
     * value here would admit a payload the same schema then refuses, and the
     * caller would read a confusing 400 about a missing product on a pruning
     * job.
     *
     * Bare activities are recorded through the diary write path instead,
     * which already takes per-parcel areas and a date — the shape the phone
     * asked for — rather than assigning a job to an operator.
     */
    operationType: z.enum(['SPRAY', 'FERTILIZE', 'SEED', 'OTHER']).optional(),
    assigneeUserId: z.string().min(1, 'An operator must be assigned'),
    parcelIds: z.array(z.string().min(1)).min(1, 'Select at least one parcel').max(MAX_PARCELS_PER_RECORD),
    // A field operation applies EXACTLY ONE input — a product OR a fertilizer,
    // never both and never neither (#3, the exclusive on-screen selector).
    // Each kind's fields are individually optional; the superRefine below
    // enforces the XOR + that the chosen kind's dose + unit are present.
    productItemId: z
        .string()
        .min(1)
        .optional()
        .openapi({
            description:
                "An existing product by id. Still fully supported — but the web no longer sends it: the owner removed the product and fertiliser dropdowns on 2026-10-09 in favour of `productName`, because 22 of 24 catalogue items on a seeded farm are archetypes and a picker mostly offered things #1078 refuses at completion.\n\nSend this OR `productName`, never both — an id AND a name for the same kind is `OPERATION_INPUT_AMBIGUOUS`, because preferring one silently would make the other field look honoured and send the operator's typed name nowhere.\n\n**Any category is accepted here, `FERTILIZER` included.** This sentence used to say the opposite — that a fertiliser id is refused with `PRODUCT_EXPECTED` — and it was wrong in both halves (#2362): the permissiveness is deliberate, and `PRODUCT_EXPECTED` is raised by nothing in the server. A liquid fertiliser applied through a sprayer is a legitimate SPRAY, and `prisma/fixtures/ag-demo.ts` files «Aqua Ammonium 28%» exactly that way at 3 L/ha. Refusing it would have refused real agronomy, which is why the owner ruled the rule one-sided on 2026-10-09: the FERTILISER field requires a `FERTILIZER` (`FERTILIZER_EXPECTED`), and the product field requires nothing.\n\n**One exception, and it is not about this field's category but about the KIND.** With `operationType: SEED` the item must be a `SEED`, or the call is refused `SEED_EXPECTED`. That lock exists because #2316 excludes сеитба from the БАБХ register, so without it a real plant-protection product recorded as a sowing would leave the regulated document altogether.\n\nNote that `ParcelDetailSheet.tsx` still filters fertilisers out of its product picker. That is a UI convenience and deliberately NOT enforced here — the picker narrows what is easy to choose, the server refuses only what is incoherent.",
        }),
    /**
     * A typed product name instead of an id — owner decision, 2026-10-09.
     *
     * 22 of 24 catalogue items on the owner's farm are seeded archetypes, so
     * "pick from the catalogue" is in practice "pick something that will be
     * refused at completion" (#1078). The server resolves this to the farm's
     * own product of that name, case-insensitively, or creates it.
     *
     * Exactly one of `productItemId` / `productName` — not both. `max(200)`
     * matches `CreateItemSchema.name`, since the same string ends up there.
     */
    productName: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .openapi({
            description:
                "A typed product name INSTEAD of `productItemId` — send one or the other, never both. Resolved to the farm's own product of that name (case-insensitive, soft-deleted rows ignored) or created.\n\n**If it has to create one, `newProductRegistration` is required**, because a new product on this path is a PESTICIDE and a ПРЗ without its registration number and quarantine period cannot produce a complete ДНЕВНИК. The refusal is `PESTICIDE_REGULATORY_FIELDS_REQUIRED` and names which field is missing in `params.missing`.\n\nIf the name MATCHES an existing product, `newProductRegistration` is ignored — this call creates an operation, not an edit, and an operation payload must not silently rewrite a stored ПРЗ №.",
            example: 'Карате Зеон 050 CS',
        }),
    doseValue: z.coerce.number().positive('Dose must be greater than zero').optional(),
    doseUnitId: z.string().min(1).optional(),
    fertilizerItemId: z
        .string()
        .min(1)
        .optional()
        .openapi({
            description:
                'An existing fertiliser by id. Still supported; the web now sends `fertilizerName` instead. Send this OR `fertilizerName`, never both. The item MUST be category `FERTILIZER` or the call is refused with `FERTILIZER_EXPECTED` — previously nothing checked this, so a pesticide passed here was filed as a fertilisation.',
        }),
    fertilizerName: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .openapi({
            description:
                'The fertiliser counterpart of `productName`, with one difference: a fertiliser created this way needs NO regulatory fields. `assertPesticideIsFilable` constrains PESTICIDE only — a fertiliser has no ЗЗР registration and demanding one would invent a rule the product form does not have.',
            example: 'Амониев нитрат 34.4%',
        }),
    fertilizerDoseValue: z.coerce.number().positive('Fertilizer dose must be greater than zero').optional(),
    fertilizerDoseUnitId: z.string().min(1).optional(),
    /**
     * БАБХ fields for a product this call has to CREATE, and only then.
     *
     * `assertPesticideIsFilable` requires `pppRegistrationNo` and
     * `quarantinePeriodDays` for a PESTICIDE, because they print in ДНЕВНИК
     * columns 8–9 and produce the earliest-harvest date — a ПРЗ without them
     * stores a row guaranteed to file badly, which is why that guard exists.
     *
     * NOT validated here, deliberately. Whether they are needed depends on
     * whether `productName` matched an existing product, which only the usecase
     * knows after it has looked. Requiring them at the boundary would demand
     * them for every typed name, including one that matches a product created
     * last season.
     */
    newProductCategory: z
        .enum(['PESTICIDE', 'FERTILIZER'])
        .optional()
        .openapi({
            description:
                'What a `productName` that matches NOTHING should be created as. Defaults to `PESTICIDE`, which is what a typed spray name usually means.\n\n**Send `FERTILIZER` for a liquid fertiliser applied through a sprayer.** That is a legitimate spray (`FERTILIZER_EXPECTED` is deliberately one-sided), but without this field such a product would be created as a PESTICIDE — and a PESTICIDE cannot be created without a ПРЗ registration number it does not have, so the farmer would be asked to invent one and the item would sit in the wrong category for every later record.\n\nIgnored when the name matches an existing product, and ignored entirely on the `fertilizerName` path, which always creates a `FERTILIZER`.\n\n**Also ignored on a sowing** (`operationType: SEED`), which always creates a `SEED` item. A sowing cannot opt into another category: the register exclusion for сеитба would otherwise let a plant protection product out of the farm record by being recorded as a seed.',
        }),
    newProductRegistration: z
        .object({ ...REGULATORY })
        .strip()
        .optional()
        .openapi({
            description:
                'БАБХ fields for a product this call has to CREATE, and only then. Required alongside a `productName` that matches nothing; ignored when it matches. `pppRegistrationNo` makes the trade name in ДНЕВНИК column 4 checkable and `quarantinePeriodDays` feeds column 8 plus the earliest-harvest date in column 9.',
        }),
    // Optional water-carrier rate (per-decare) for the spray tank — only
    // meaningful for a product spray. Persisted on the line so the per-parcel
    // water total (rate × parcel dca) can be recomputed wherever the job shows.
    waterRateValue: z.coerce.number().positive('Water rate must be greater than zero').nullable().optional(),
    waterRateUnitId: z.string().min(1).nullable().optional(),
    targetNote: z.string().max(2000).nullable().optional(),
    dueAt: instantTimestamp().nullable().optional(),
    // БАБХ farm-record — "Техника за приложение" (one rig per job).
    // Normalised on write so the column cannot accumulate `Dron` beside
    // `dron` again — it did, twice, in two casings, on the legally-filed
    // register. `undefined` is preserved deliberately: the usecase treats it
    // as "leave the field alone", so collapsing it to null here would clear
    // the technique on every unrelated update.
    applicationTechnique: z
        .string()
        .max(255)
        .nullable()
        .optional()
        .transform((v) => (v === undefined ? undefined : normaliseTechnique(v))),
}).strip().superRefine((val, ctx) => {
    // The XOR is now over the KIND, and each kind may be named either way.
    // Keeping it keyed on the kind rather than on the four fields is what makes
    // the dose rules below unchanged: a dose belongs to the input, not to how
    // the input was identified.
    const hasProduct = !!val.productItemId || !!val.productName;
    const hasFertilizer = !!val.fertilizerItemId || !!val.fertilizerName;
    if (hasProduct === hasFertilizer) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['productItemId'],
            message: 'Choose exactly one input — a product OR a fertilizer.',
        });
        return;
    }
    // An id AND a name for the same kind is a client bug, not a preference to
    // resolve. Silently preferring one would make the other field look honoured
    // and send the operator's typed name nowhere.
    if (val.productItemId && val.productName) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['productName'],
            message: 'Send either productItemId or productName, not both.',
        });
    }
    if (val.fertilizerItemId && val.fertilizerName) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['fertilizerName'],
            message: 'Send either fertilizerItemId or fertilizerName, not both.',
        });
    }
    if (hasProduct && (val.doseValue == null || !val.doseUnitId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['doseValue'], message: 'A product dose and unit are required.' });
    }
    if (hasFertilizer && (val.fertilizerDoseValue == null || !val.fertilizerDoseUnitId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['fertilizerDoseValue'], message: 'A fertilizer dose and unit are required.' });
    }
}).openapi('FieldOperationCreateRequest', {
    description: 'Create a spray/field-operation job over selected parcels of a location, assigned to an operator. Applies exactly one input — a product OR a fertilizer — writing one FIELD_OPERATION Task plus one OperationParcel line per parcel.',
});

export const UpdateOperationParcelSchema = z.object({
    status: z.enum(['PENDING', 'DONE', 'SKIPPED']),
    note: z.string().max(2000).nullable().optional(),
    occurredAt: instantTimestamp().optional().openapi({
        description:
            'When “Done” was pressed, by the device’s clock: a mark made offline can arrive hours or days later. Used with `DONE` only; omitted means now, and so does a time that cannot be right — later than the server’s, or earlier than the job was created. '
            + 'It dates the line, its journal entry, and so which harvest the applied lot is linked to in the lot trace.',
    }),
}).strip().openapi('OperationParcelUpdateRequest', {
    description: 'Operator updates one per-parcel prescription line. The job auto-resolves when every line is DONE or SKIPPED.',
});

// ─── Agriculture: Field Journal (LogEntry + quantities/links/photos) ───

// Exported for #2578: the assistant's propose tool lists these in the
// JSON-Schema the MODEL sees, so it is told the real values rather than
// guessing and being refused. Hand-writing them there is how three of five
// status values came out wrong earlier in that issue.
export const LOG_ENTRY_TYPE_VALUES = [
    'ACTIVITY',
    'OBSERVATION',
    'INPUT_APPLICATION',
    'SEEDING',
    'TRANSPLANTING',
    'HARVEST',
    'IRRIGATION',
    'MAINTENANCE',
    'LAB_TEST',
    'GRAZING',
] as const;

const QUANTITY_MEASURE_VALUES = [
    'COUNT',
    'WEIGHT',
    'VOLUME',
    'AREA',
    'LENGTH',
    'RATE',
    'OTHER',
] as const;

/** One measure+value+unit line on a LogEntry (farmOS Quantity). */
const LogQuantitySchema = z.object({
    measure: z.enum(QUANTITY_MEASURE_VALUES),
    value: z.coerce.number().finite().min(-MAX_JOURNAL_QUANTITY).max(MAX_JOURNAL_QUANTITY),
    unitId: z.string().min(1, 'A unit is required'),
    label: z.string().max(255).nullable().optional(),
}).strip();

/** One plan-vs-actual link on a LogEntry — the Planting + lifecycle
 *  stage this entry realises. Mirrors LogLocation/LogEquipment: each
 *  becomes a LogPlanting row so a sow/transplant/harvest journal entry
 *  records the ACTUAL date against the planned Planting (PLANNING module,
 *  server-validated per-tenant). */
const LogPlantingLinkSchema = z.object({
    plantingId: z.string().min(1, 'A planting is required'),
    stage: z.enum(['SOW', 'TRANSPLANT', 'HARVEST']),
}).strip();

/** Optional output-lot payload on a HARVEST entry — mints a HARVEST_IN
 *  inventory lot + DERIVATION genealogy (INVENTORY-module gated
 *  server-side; silently no-ops when inventory is off). */
const HarvestLotPayloadSchema = z.object({
    itemId: z.string().min(1, 'A harvested item is required'),
    quantity: z.coerce.number().positive('Harvest quantity must be positive').max(MAX_STOCK_QUANTITY),
    lotCode: z.string().max(120).optional().nullable(),
    locationId: z.string().optional().nullable(),
    expiresAt: instantTimestamp().optional().nullable(),
    parcelId: z.string().optional().nullable(),
    sourceLotIds: z.array(z.string().min(1)).max(100).optional(),
    costAmount: z.coerce.number().nonnegative().max(MAX_MONEY).optional().nullable(),
    costCurrency: z.string().max(8).optional().nullable(),
    /**
     * Also record this harvest as PRODUCTION — a YieldRecord linked to the
     * entry, so the yield figure and the stock come from one farmer action
     * instead of two unreconciled ones.
     *
     * Opt-in by design: the server refuses to invent a tonnage it cannot
     * derive (the quantity's unit must be a mass), and the UI only offers
     * the checkbox when it is derivable. Absent/false leaves the previous
     * behaviour exactly as it was.
     */
    recordYield: z.coerce.boolean().optional(),
}).strip();

/**
 * Record a treatment already carried out, across parcels in any number of
 * blocks (#1740).
 *
 * The body the two-step «Нов запис» sends. `parcelIds` is ONE flat list over
 * the whole farm — the server groups it by block, because which block a parcel
 * sits in is not something a client should have to know to describe what it
 * sprayed.
 */
/**
 * The structural `parcels[]` rules, shared by the treatment and the activity
 * write (#2316).
 *
 * Extracted rather than copied: both writes refine the same list in the same
 * way, and two copies of "an area must name a parcel you listed" is how two
 * documents start disagreeing about which parcel a number belongs to.
 *
 * Structural ONLY. The area bound against the parcel's own `areaHa` lives in
 * the usecase, because it needs the parcel row; these two need nothing but the
 * request, so refusing here keeps them out of the coded-refusal vocabulary and
 * names the offending INDEX rather than just the request.
 */
export function refineParcelAreaList(
    val: { parcelIds: string[]; parcels?: { parcelId: string }[] },
    ctx: z.RefinementCtx,
): void {
    if (!val.parcels) return;
    const allowed = new Set(val.parcelIds);
    const seen = new Set<string>();
    val.parcels.forEach((p, i) => {
        if (!allowed.has(p.parcelId)) {
            // Silently dropping it would lose an area the user typed, and print
            // the whole parcel instead — a bigger number than they recorded, on
            // a document they submit.
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['parcels', i, 'parcelId'],
                message: 'Every parcels[].parcelId must also appear in parcelIds',
            });
        }
        if (seen.has(p.parcelId)) {
            // Two areas for one parcel has no defined meaning, and whichever
            // won would be an arbitrary choice over a number that reaches the
            // register.
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['parcels', i, 'parcelId'],
                message: 'A parcel may carry only one treated area',
            });
        }
        seen.add(p.parcelId);
    });
}

const StartTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time of day, HH:MM');

export const RecordDiaryTreatmentSchema = z
    .object({
        kind: z.enum(['SPRAY', 'FERTILIZE', 'SEED']).openapi({
            description:
                'Spraying fills the ДНЕВНИК\u2019s химични обработки table; fertilising fills торове. '
                + 'Each carries its own columns, which is why this is a kind rather than a free label.'
                + '\n\n**`SEED` fills NEITHER** (#2316). Сеитба applies a seed product at a rate, so it '
                + 'belongs on this route rather than `/journal/activities` — the form\u2019s «Продукт» '
                + 'column gets the sown variety. But the БАБХ register covers «РАСТИТЕЛНОЗАЩИТНИ '
                + 'МЕРОПРИЯТИЯ И ТОРЕНЕ» and a sowing is neither, so a SEED row prints in «ДНЕВНИК НА '
                + 'СТОПАНСТВОТО» and is excluded from both БАБХ tables. The per-treatment farm-record '
                + 'refuses for a SEED handle with `NOT_IN_BABH_REGISTER`.'
                + '\n\n**A SEED record requires a `SEED`-category item** (`SEED_EXPECTED` otherwise). '
                + 'That restriction exists because the exclusion above would otherwise be an escape '
                + 'hatch: a real plant-protection treatment recorded as a sowing would never reach '
                + 'the register. `SPRAY` stays permissive about category because its row still prints.',
        }),
        occurredOn: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a calendar day, YYYY-MM-DD')
            .openapi({
                description:
                    'The calendar DAY the treatment happened — a day, not an instant, because that is what the register records and what a farmer knows. It dates both the journal entries and the completed lines. **A future day is refused** (`TREATMENT_DATE_IN_FUTURE`), and a day that does not exist, such as 2026-02-31, is refused rather than rolled forward (`TREATMENT_DATE_INVALID`).',
            }),
        parcelIds: z.array(z.string().min(1)).min(1).max(MAX_PARCELS_PER_RECORD).openapi({
            description:
                'The parcels treated, as one flat list that may span blocks. The server groups them and writes one field operation per block — the ДНЕВНИК resolves a treatment\u2019s block through the task\u2019s location link, so a single task spanning blocks would print a parcel under a block it was never on. Empty is refused with `TREATMENT_NO_PARCELS`; a parcel of another farm with `REFERENCE_NOT_IN_TENANT` and `params.reference: parcels`, as a 400 rather than a 404 so the refusal does not confirm the row exists somewhere.',
        }),
        parcels: z
            .array(
                z.object({
                    parcelId: z.string().min(1),
                    treatedAreaHa: z.number().positive().openapi({
                        description:
                            'The area treated on this parcel, in HECTARES.\n\n'
                            + '**Send a whole parcel as its own exact area, not as an omission.** '
                            + 'Owner ruling 2026-10-25 (#2308): the register keeps the area as it '
                            + 'was, so a later re-measure of the parcel cannot change an old '
                            + '\u0414\u041d\u0415\u0412\u041d\u0418\u041a row. A stored NULL means \u201cthe whole parcel\u201d and therefore '
                            + 'FOLLOWS the parcel\u2019s current area \u2014 which is right for a parcel whose '
                            + 'area is unknown and wrong for a historical record of one that is '
                            + 'known.\n\n'
                            + 'So omit a parcel from this list only when it has no recorded area. '
                            + 'This is documented rather than enforced: a NULL is still accepted, '
                            + 'because refusing it would break installed builds that send one, and '
                            + 'it still prints correctly today.\n\n'
                            + 'Compared against the parcel at the register\u2019s own resolution \u2014 '
                            + '\u0434\u043a\u0430 to two decimals \u2014 so typing the displayed figure back is accepted '
                            + 'and only a difference the document could print is refused with '
                            + '`TREATMENT_AREA_EXCEEDS_PARCEL`.',
                    }),
                }),
            )
            .max(MAX_PARCELS_PER_RECORD)
            .optional()
            .openapi({
                description:
                    'Per-parcel TREATED area in hectares, for parcels only partly covered (#2072). A REFINEMENT of `parcelIds`, not a replacement: `parcelIds` still says which parcels were treated, and any parcel absent from this list means the WHOLE parcel — which is what the register printed before this field existed. Every `parcelId` here must appear in `parcelIds`, and none may repeat, or the request is refused as a validation error naming the index. Bounded server-side at the parcel\u2019s own area with `TREATMENT_AREA_EXCEEDS_PARCEL`, because only the server holds the parcel row. A parcel whose own `areaHa` is unrecorded has nothing to bound against, so any positive value is accepted and printed for it.',
            }),
        productItemId: z.string().min(1).optional(),
        productName: z.string().min(1).max(255).optional().openapi({
            description:
                'A typed product name, resolved to the farm\u2019s own product of that name or created. Send this OR `productItemId`.',
        }),
        fertilizerItemId: z.string().min(1).optional(),
        fertilizerName: z.string().min(1).max(255).optional(),
        pppRegistrationNo: z.string().min(1).max(64).optional().openapi({
            description:
                'ЗЗР рег. № — consulted only when a typed product name has to CREATE a product the farm does not have.',
        }),
        quarantinePeriodDays: z.number().int().min(0).max(365).optional().openapi({
            description:
                'Карантинен срок in days, AS IT APPLIED ON THE DAY. Stored on each line this treatment records (#1775), so a reprinted \u0414\u041d\u0415\u0412\u041d\u0418\u041a shows the waiting period that applied then \u2014 and the \u00ab\u043d\u0430\u0439-\u0440\u0430\u043d\u043d\u0430 \u0434\u0430\u0442\u0430 \u0437\u0430 \u043f\u0440\u0438\u0431\u0438\u0440\u0430\u043d\u0435\u00bb computed from it \u2014 even after the product\u2019s own period is later edited. Applies whether the product is one the farm already has or one this call creates; previously it reached only a newly created product\u2019s registration and was dropped for a known product. Omit it and the line stores NULL, which means \u201cnot captured\u201d and makes the register fall back to the product \u2014 never zero, which would print a waiting period nobody gave. When a typed `productName` has to CREATE a product it ALSO lands on that product\u2019s registration; on a name that MATCHES an existing product the product is not rewritten, because an operation payload must not silently change a stored \u0417\u0417\u0420 registration.',
        }),
        startTime: StartTimeSchema.optional().openapi({
            description:
                'When the work began, `07:30` on the farm\u2019s clock (#4146). Regulation (EU) 2023/564 asks for it where the time matters for the product. Printed in the yearly file (`GET /reports/spray-records`) and not in the \u0414\u041d\u0415\u0412\u041d\u0418\u041a. Omit it when it is not known.',
        }),
        phenophase: z.string().min(1).max(64).optional().openapi({
            description:
                'Фенофаза/BBCH — the crop\u2019s growth stage as observed on the day, stored on every line this treatment records (#2072). Free text, because the register\u2019s own column admits a BBCH code OR a Bulgarian stage name and PRZ\u2019s field is free text; an enum would refuse an entry a farmer is entitled to write. Omit it and the line stores NULL, which means \u201cnot captured\u201d \u2014 never a guessed stage, because this is a regulated document. Accepted on a FERTILIZE record as well as a SPRAY: the line is shared by both kinds and a fertilisation also happens at a growth stage, so refusing it there would need a coded refusal to express something that is not actually wrong. **It does not print in the treatments table, and cannot:** the 12-column \u00abПРОВЕДЕНИ ХИМИЧНИ ОБРАБОТКИ\u00bb table is fixed by заповед РД 11-3194/31.12.2021 and has no phenophase cell. It prints in the separate scouting table, where \u00abФенофаза/BBCH\u00bb is column 2: since #2089 the journal PDF derives one scouting row per treatment line that carries a phenophase, marked with an asterisk and a caption (#1740 Q2). A line with no phenophase still prints as a treatment, it just derives no observation row.',
        }),
        newProductCategory: z.enum(['PESTICIDE', 'FERTILIZER']).optional(),
        targetNote: z.string().max(500).optional().openapi({
            description: 'Вредител — the pest or disease treated.',
        }),
        doseValue: z.number().openapi({
            description: 'Доза на приложение. Per-decare for the register; the unit says which.',
        }),
        doseUnitId: z.string().min(1),
        applicationTechnique: z.string().max(120).optional().openapi({
            description: 'Техника за приложение — one rig per treatment, as the field reality is.',
        }),
        title: z.string().min(1).max(255).optional(),
    })
    .superRefine(refineParcelAreaList)
    .openapi('RecordDiaryTreatment', {
        description:
            'A treatment a farmer already carried out. Recorded as DONE — handing work to an operator stays in Задачи.',
    });

export type RecordDiaryTreatmentBody = z.infer<typeof RecordDiaryTreatmentSchema>;

/**
 * «Нов запис» for a NON-chemical activity — #2316 / agrent-ios #439.
 *
 * The treatments schema minus its product half, which is the whole difference:
 * pruning, cultivation, sowing and harvest apply nothing. Owner-confirmed
 * 2026-10-25, directly rather than through the relay that proposed it.
 *
 * ## It is a sibling, not a widening of RecordDiaryTreatmentSchema
 *
 * That schema has seven product fields and a mirror —
 * `CorrectDiaryTreatmentSchema` tracks it field for field by design — and both
 * feed a regulated document with a correction trail and a CAS version. Making
 * seven fields conditionally valid across two mirrored schemas is a lot of new
 * ways to admit a half-filled chemical record, which is exactly what #2316's
 * CHECK exists to prevent. The shared MACHINERY is what gets reused:
 * `refineParcelAreaList` here, and `parseRecordedDay` plus `exceedsParcel` in
 * the usecase.
 */
export const RecordFarmActivitySchema = z
    .object({
        kind: z.enum(['PRUNE', 'CULTIVATE', 'HARVEST']).openapi({
            description:
                'The activity. Exactly the kinds that apply NOTHING, which is what this route exists '
                + 'for.\n\n'
                + 'Three absences, each deliberate:\n\n'
                + '`SPRAY` and `FERTILIZE` apply a product and belong on `POST /journal/treatments`, '
                + 'which takes the dose, the ЗЗР registration and the quarantine period this route '
                + 'has nowhere to put.\n\n'
                + '**`SEED` too** — сеитба applies a seed product at a rate, and always has here: '
                + '`CreateFieldOperationSchema` admits `SEED` alongside `SPRAY` and `FERTILIZE`, and '
                + '`ItemCategory.SEED` exists for the varieties. So a sowing goes through the field '
                + 'operation path, where the form\u2019s «Продукт» column gets the sown variety — a '
                + 'cell this route would have left permanently empty. Owner decision 2026-10-25, '
                + 'after agrent-ios spotted that an earlier draft listed `SEED` here while '
                + '`BARE_ACTIVITY_KINDS` did not, which would have refused every sowing with '
                + '`OPERATION_INPUT_AMBIGUOUS`.\n\n'
                + '`OTHER` is absent because existing rows under it carry a product, so admitting it '
                + 'would make one value mean both things.',
        }),
        occurredOn: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a calendar day, YYYY-MM-DD')
            .openapi({
                description:
                    'The calendar DAY the activity happened — ONE day, not a range (owner, '
                    + '2026-10-25). The template\u2019s «01-05.02.2025» is not carried; an activity '
                    + 'spanning several days is dated as one.\n\n'
                    + 'Refusals are shared with the treatments route and keep its prefix: a future '
                    + 'day is `TREATMENT_DATE_IN_FUTURE`, and a day that does not exist such as '
                    + '2026-02-31 is `TREATMENT_DATE_INVALID` rather than rolled forward. The prefix '
                    + 'is historical \u2014 the codes describe the DATE, and renaming them would make '
                    + 'a client handle two codes for one condition.',
            }),
        parcelIds: z.array(z.string().min(1)).min(1).max(MAX_PARCELS_PER_RECORD).openapi({
            description:
                'The parcels worked, as one flat list that may span blocks. The server groups them '
                + 'and writes one field operation per block, for the reason the treatments route '
                + 'documents: the ДНЕВНИК resolves a block through the task\u2019s location link, so '
                + 'one task spanning blocks would print a parcel under a block it was never on.',
        }),
        parcels: z
            .array(
                z.object({
                    parcelId: z.string().min(1),
                    treatedAreaHa: z.number().positive(),
                }),
            )
            .max(MAX_PARCELS_PER_RECORD)
            .optional()
            .openapi({
                description:
                    'Per-parcel worked area in HECTARES, for parcels only partly covered. A '
                    + 'REFINEMENT of `parcelIds`, not a replacement, and bounded server-side at the '
                    + 'parcel\u2019s own area with `TREATMENT_AREA_EXCEEDS_PARCEL` at the register\u2019s '
                    + 'own дка resolution.\n\n'
                    + '**Send a whole parcel as its exact area, not as an omission** \u2014 the same '
                    + 'rule as treatments (#2308): a stored NULL means \u201cthe whole parcel\u201d and '
                    + 'therefore FOLLOWS the parcel\u2019s current area, which is right for a parcel '
                    + 'whose area is unknown and wrong for a historical record of one that is known. '
                    + 'Omit a parcel here only when it has no recorded area.',
            }),
        harvestKg: z.number().positive().optional().openapi({
            description:
                'ONE total for the whole harvest, in kilograms \u2014 what the form prints as '
                + '«Продукция» (owner, 2026-10-25).\n\n'
                + '**Not per parcel, and not apportioned.** Splitting a measured total across '
                + 'parcels by area would write figures nobody measured into a document a farmer '
                + 'signs. Stored as a single `LogQuantity` on one line\u2019s journal entry, labelled '
                + 'as the activity\u2019s total.\n\n'
                + '`HARVEST` only. Sent with any other kind it is refused as a validation error '
                + 'rather than ignored, because a quantity silently dropped is a farmer believing '
                + 'they recorded a yield they did not.',
            example: 12400,
        }),
        title: z.string().min(1).max(255).optional().openapi({
            description: 'Defaults to the activity name and the block, as the treatments route does.',
        }),
    })
    .superRefine((val, ctx) => {
        refineParcelAreaList(val, ctx);
        if (val.harvestKg !== undefined && val.kind !== 'HARVEST') {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['harvestKg'],
                message: 'harvestKg belongs to a HARVEST activity only',
            });
        }
    })
    .openapi('RecordFarmActivity', {
        description:
            'A non-chemical activity a farmer already carried out \u2014 pruning, cultivation or '
            + 'harvest. Recorded as DONE, like a treatment: handing work to an operator stays in '
            + 'Задачи.\n\n'
            + '**NOT sowing**, though an earlier draft of this sentence said so. Сеитба applies a '
            + 'seed product at a rate and goes through `POST /journal/treatments` (owner, '
            + '2026-10-25) \u2014 see `kind`, whose enum has always been the three kinds here.',
    });

export type RecordFarmActivityBody = z.infer<typeof RecordFarmActivitySchema>;

/**
 * A correction to an already-recorded bare activity (#2373).
 *
 * Two fields, and the absences are the design rather than an increment that ran
 * out of time:
 *
 *   - **no `kind`.** Changing резитба into прибиране is a different record, not
 *     a correction — the same reason `CorrectDiaryTreatment` has no `kind`,
 *     where it would move which БАБХ table a record prints in.
 *   - **no `title`.** The journal row's title for a bare activity is
 *     SERVER-composed from the kind and the parcel (`titleKey` plus params, re-
 *     rendered per locale). `Task.title` is a different string on a different
 *     surface, so a corrected title would not appear in «Дневник» — a control
 *     that looks honoured and changes nothing the farmer is looking at.
 *   - **no `parcelIds`.** Deferred on #2373: adding or dropping a parcel needs
 *     new per-block tasks and freshly marked lines.
 *
 * Every field optional, and an absent field is not a change — so sending the
 * same body twice leaves ONE correction on the record, because the second send
 * finds nothing changed and writes nothing at all.
 */
export const CorrectFarmActivitySchema = z
    .object({
        occurredOn: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a calendar day, YYYY-MM-DD')
            .optional()
            .openapi({
                description:
                    'The corrected calendar DAY \u2014 the commonest mistake, and what this route '
                    + 'mostly exists for: work done yesterday recorded today.\n\n'
                    + 'Refusals keep the treatments prefix because they are the same parser: a '
                    + 'future day is `TREATMENT_DATE_IN_FUTURE` and an impossible one such as '
                    + '2025-02-30 is `TREATMENT_DATE_INVALID`. The prefix is the code\u2019s name, '
                    + 'not a claim that this is a treatment.\n\n'
                    + 'Moves BOTH the journal entry\u2019s day and the recorded line\u2019s, which '
                    + 'the list and the printed record read respectively \u2014 leaving one would '
                    + 'have two surfaces disagree about when the work happened.',
                example: '2026-10-24',
            }),
        harvestKg: z
            .number()
            .positive()
            .nullable()
            .optional()
            .openapi({
                description:
                    'The corrected total in kilograms, for a HARVEST. ONE figure for the activity, '
                    + 'never apportioned across parcels.\n\n'
                    + '**`null` CLEARS it** \u2014 a weight recorded by mistake has to be removable, '
                    + 'and an absent field already means "unchanged", so there would otherwise be '
                    + 'no way to say it.\n\n'
                    + 'Sent on an activity that is not a HARVEST it is refused with '
                    + '`HARVEST_TOTAL_NOT_APPLICABLE` rather than ignored: a quantity silently '
                    + 'dropped is a farmer believing they recorded a yield they did not. The '
                    + 'refusal is server-side here, where the record schema does it in a '
                    + '`superRefine`, because this body carries no `kind` to compare against \u2014 '
                    + 'the stored one decides.',
                example: 12400,
            }),
        parcelIds: z
            .array(z.string().min(1))
            .min(1)
            .max(MAX_PARCELS_PER_RECORD)
            .optional()
            .openapi({
                description:
                    'The CORRECTED set of parcels \u2014 the whole set, not a delta. Absent means '
                    + 'unchanged.\n\n'
                    + 'Parcels in this list that the activity does not have are ADDED; ones it has '
                    + 'that are missing from this list are DROPPED. Sending the set the definition '
                    + 'returned is therefore a no-op, which is what lets an editor submit the whole '
                    + 'form back.\n\n'
                    + '**A parcel in a block the activity never covered IS accepted** (owner, '
                    + '2026-10-26), unlike the treatment correction, which refuses it because the '
                    + '\u0411\u0410\u0411\u0425 register prints one table per block and a new block would appear as '
                    + 'its own sheet. Activities are not in that register: the whole-farm '
                    + '\u00ab\u0414\u041d\u0415\u0412\u041d\u0418\u041a\u00bb prints ONE row per activity summing its parcels\u2019 areas, so a '
                    + 'new block changes nothing about the document\u2019s shape. The server mints '
                    + 'that block\u2019s task.\n\n'
                    + '**Dropping every parcel is refused** with '
                    + '`ACTIVITY_CORRECTION_WOULD_EMPTY`: that is a withdrawal, which has its own '
                    + 'route, its own audit event and releases the handle so it stays resumable \u2014 '
                    + 'none of which a correction does.',
            }),
        parcels: z
            .array(
                z.object({
                    parcelId: z.string().min(1),
                    treatedAreaHa: z.number().positive(),
                }),
            )
            .max(MAX_PARCELS_PER_RECORD)
            .optional()
            .openapi({
                description:
                    'Per-parcel worked area in HECTARES \u2014 a REFINEMENT of `parcelIds`, not a '
                    + 'replacement, and every `parcelId` here must also appear there. Applies to '
                    + 'retained parcels as well as added ones, so a mistyped area is correctable.\n\n'
                    + '**Send a whole parcel as its exact area, not as an omission**: a stored NULL '
                    + 'means \u201cthe whole parcel\u201d and the diary prints '
                    + '`treatedAreaHa ?? parcel.areaHa`, so omitting it to mean \u201call of it\u201d and '
                    + 'omitting it to mean \u201cunchanged\u201d would be the same request.\n\n'
                    + 'Requires `parcelIds`; sent without it the areas would have no set to refine.',
            }),
    })
    .superRefine((val, ctx) => {
        // The shared refinement wants a REQUIRED `parcelIds`; here both are
        // optional, so it only applies once a set has been sent.
        if (val.parcelIds) {
            refineParcelAreaList({ parcelIds: val.parcelIds, parcels: val.parcels }, ctx);
        } else if (val.parcels) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['parcels'],
                message: 'parcels refines parcelIds — send parcelIds too, or omit both',
            });
        }
    })
    .openapi('CorrectFarmActivity', {
        description:
            'A correction to a recorded field activity. Send `If-Match` with the version from the '
            + 'definition read.',
    });

export type CorrectFarmActivityBody = z.infer<typeof CorrectFarmActivitySchema>;

/**
 * A correction to an already-recorded treatment (#2172).
 *
 * ## `.strip()`, deliberately, and every field declared
 *
 * The phone's editor PUTs the WHOLE definition on every save — including the
 * fields it only displays (`productName`, `pppRegistrationNo`, `version`,
 * `kind`, the per-line `parcelName`). `.strict()` would therefore 400 every
 * correction, which is #1352 exactly: an unconditional refusal of a field the
 * editor always sends broke every farm-profile save from the owner's phone.
 *
 * The corollary is that `.strip()` makes an UNDECLARED field vanish silently,
 * so every field a correction could plausibly change is declared here even when
 * the usecase refuses it — the dose, the product, the water rate and the parcel
 * list included. Declared, they reach `correctDiaryTreatment` and come back as
 * through to the usecase and corrected; stripped, they would be dropped and
 * answered 200, and the operator would reopen the form to find the dose they
 * corrected still showing the old value.
 *
 * Bounds mirror `RecordDiaryTreatmentSchema` field for field, so a value the
 * record path accepted cannot be rejected by the path that corrects it.
 */
export const CorrectDiaryTreatmentSchema = z
    .object({
        title: z.string().min(1).max(255).optional(),
        applicationTechnique: z.string().max(120).optional().nullable(),
        targetNote: z.string().max(500).optional().nullable(),
        quarantinePeriodDays: z.number().int().min(0).max(365).optional().nullable(),
        phenophase: z.string().max(64).optional().nullable(),
        startTime: StartTimeSchema.optional().nullable(),
        occurredOn: z
            .string()
            .optional()
            .openapi({
                description:
                    'The corrected calendar day, `YYYY-MM-DD`. Validated by the usecase, which '
                    + 'refuses a day that does not exist with `TREATMENT_DATE_INVALID` rather '
                    + 'than letting `new Date(string)` resolve it against the server zone.',
            }),
        productItemId: z.string().min(1).optional(),
        doseValue: z.number().optional(),
        doseUnitId: z.string().min(1).optional(),
        waterRateValue: z.number().optional().nullable(),
        waterRateUnitId: z.string().min(1).optional().nullable(),
        parcels: z
            .array(
                z.object({
                    parcelId: z.string().min(1),
                    treatedAreaHa: z.number().positive().nullable().openapi({
                        description:
                            'The corrected area for this parcel, in HECTARES. Same convention as '
                            + 'the record path: send a whole parcel as its own exact area so the '
                            + 'row stays a snapshot, and reserve `null` for a parcel with no '
                            + 'recorded area (#2308). Compared at the register\u2019s own resolution.',
                    }),
                }),
            )
            .max(500)
            .optional(),
    })
    .strip()
    .openapi('CorrectDiaryTreatment', {
        description:
            'A correction to a recorded treatment. Every field here is corrected, the parcel '
            + 'list included: `parcels` is the SET, so a parcel absent from it is dropped and one '
            + 'not already on the treatment is added. Two shapes are refused \u2014 a list that '
            + 'empties the treatment (`TREATMENT_CORRECTION_WOULD_EMPTY`; that is a withdrawal, '
            + 'which has its own route) and a parcel in a block the treatment never recorded '
            + '(`TREATMENT_CORRECTION_NEW_BLOCK`). An unchanged list is accepted, so a client may '
            + 'safely send the whole definition back on every save.',
    });

export type CorrectDiaryTreatmentBody = z.infer<typeof CorrectDiaryTreatmentSchema>;

export const CreateLogEntrySchema = z.object({
    type: z.enum(LOG_ENTRY_TYPE_VALUES),
    status: z.enum(['PLANNED', 'DONE']).optional(),
    occurredAt: instantTimestamp().optional().nullable(),
    title: z.string().min(1, 'Title is required').max(500),
    notes: z.string().max(20000).optional().nullable(),
    quantities: z.array(LogQuantitySchema).max(50).optional(),
    locationIds: z.array(z.string().min(1)).max(100).optional(),
    equipmentIds: z.array(z.string().min(1)).max(100).optional(),
    operationParcelId: z.string().optional().nullable(),
    costAmount: z.coerce.number().nonnegative().max(MAX_MONEY).optional().nullable(),
    costCurrency: z.string().max(8).optional().nullable(),
    harvest: HarvestLotPayloadSchema.optional().nullable(),
    plantingLinks: z.array(LogPlantingLinkSchema).max(100).optional(),
}).strip().openapi('LogEntryCreateRequest', {
    description: 'Create a field-journal entry (LogEntry). title is sanitized as plain text; notes is sanitized as rich-text HTML (TipTap). quantities carry the farmOS measure+value+unit lines (an INPUT_APPLICATION entry records the applied amount); locationIds / equipmentIds link the entry to field blocks and equipment. occurredAt defaults to now. plantingLinks record plan-vs-actual: each links the entry to a Planting + lifecycle stage (SOW/TRANSPLANT/HARVEST), writing a LogPlanting row (the entry becomes the ACTUAL for that milestone) and advancing the Planting status. On a HARVEST entry, an optional harvest payload mints a HARVEST_IN inventory lot of the harvested item and records lot genealogy: the input lots consumed on `harvest.parcelId` during this harvest’s season become DERIVATION parents. The season runs from the field’s previous recorded harvest up to the end of this entry’s farm day (Europe/Sofia), so `occurredAt` decides which lots are linked; loads of the same item from the same field, each within 30 days of the load before it, are ONE harvest and share the season’s inputs. Without `harvest.parcelId` the field of `operationParcelId` is used, when the entry has one. With no field and no `harvest.sourceLotIds` nothing is linked and a trace of the lot can name no input. The payload needs a DONE entry: on a PLANNED one it is refused with 400 `HARVEST_OUTPUT_NEEDS_DONE` and nothing is written. A `harvest.itemId` that names no product of the farm is refused with 404 `PRODUCT_NOT_FOUND`, and nothing is written.',
});

export const UpdateLogEntrySchema = z.object({
    type: z.enum(LOG_ENTRY_TYPE_VALUES).optional(),
    status: z.enum(['PLANNED', 'DONE']).optional(),
    occurredAt: instantTimestamp().optional().nullable(),
    title: z.string().min(1).max(500).optional(),
    notes: z.string().max(20000).optional().nullable(),
    quantities: z.array(LogQuantitySchema).max(50).optional(),
    locationIds: z.array(z.string().min(1)).max(100).optional(),
    equipmentIds: z.array(z.string().min(1)).max(100).optional(),
    operationParcelId: z.string().optional().nullable(),
    costAmount: z.coerce.number().nonnegative().max(MAX_MONEY).optional().nullable(),
    costCurrency: z.string().max(8).optional().nullable(),
    harvest: HarvestLotPayloadSchema.optional().nullable(),
}).strip().openapi('LogEntryUpdateRequest', {
    description: 'Partial update for a field-journal entry. Every field optional. When quantities / locationIds / equipmentIds are supplied they fully REPLACE the existing set (full-replace semantics, matching the create shape). A `harvest` payload puts a finished harvest in stock ONCE, exactly as it does on create, for an entry made without it (from the planting board, or as a field activity). The entry must be a HARVEST that is DONE once this edit is applied, else 400 `HARVEST_OUTPUT_NEEDS_DONE`; an entry whose lot is in stock answers 409 `JOURNAL_HARVEST_LOT_EXISTS`, and nothing of the edit is written. Once that lot is withdrawn the real harvest may be sent: it gets its own lot (numbered `-2` when it asks for the same `lotCode`), and with `recordYield` its yield replaces the one the withdrawn harvest left. Omit it to leave stock alone. A `type` or `status` that makes the entry something other than a DONE HARVEST is refused with 409 `JOURNAL_HARVEST_LOT_STANDS` while its lot is in stock and the farm has INVENTORY on: withdraw the harvest on that lot first. Correcting `occurredAt` also moves the date of the yield record made from the entry, unless somebody changed that date. Correcting `occurredAt`, `type`, `status` or `operationParcelId` re-reads the lot genealogy of the harvests it affects: missing source lots are linked, and links that no longer belong to the season are labelled in the lot trace (they are append-only and stay).',
});

export const AttachLogEntryFileSchema = z.object({
    fileRecordId: z.string().min(1, 'fileRecordId is required'),
    caption: z.string().max(500).optional().nullable(),
}).strip().openapi('LogEntryFileAttachRequest', {
    description: 'Attach an already-uploaded FileRecord (photo / document) to a journal entry. Upload the file first via /journal/{id}/files (multipart) or /evidence/uploads, then reference its id here.',
});

// ─── Trust & safety — DSA Art 16 notices and reports (P5.2, #1593) ───
//
// ONE schema for both the anonymous notice (`POST /api/public/notices`) and
// the signed-in report (`POST /api/social/reports`), because the bodies are
// identical. What differs is where `reporterUserId` comes from, and it never
// comes from here: the anonymous route writes NULL, the signed-in route takes
// it from the verified session.
//
// `.strip()` is load-bearing rather than conventional on this one. A client
// sending `reporterUserId` has it DROPPED rather than rejected, so a caller
// cannot attribute a notice to someone else and cannot learn from an error
// whether the field exists. Same for `status` — the pipeline sets that.

/** The surfaces a notice can name. Mirrors the `ReportSubjectKind` enum. */
export const REPORT_SUBJECT_KINDS = [
    'LISTING',
    'MESSAGE',
    'PROFILE',
    'THREAD',
    /**
     * A DIRECT message (#2833). Reportable, unlike `ACCOUNT` — which is a
     * moderation ACTION subject and is the recorded exclusion that keeps this
     * list a strict SUBSET of the Prisma enum.
     *
     * Reportable only by a PARTICIPANT, and the anonymous Art 16 route refuses
     * it: that route has no principal to check participation against, and
     * `captureSnapshot` runs privileged, so a crafted id would otherwise
     * capture a stranger's private message. Enforced at the route, because the
     * schema cannot see which route parsed it.
     */
    'DIRECT_MESSAGE',
    /**
     * A post in a CHANNEL — P9.3c (#2937).
     *
     * Reportable by ANYBODY, which is the opposite of `DIRECT_MESSAGE` above:
     * a channel is public, so there is no participation to assert and no
     * disclosure in capturing the body. The anonymous Art 16 route therefore
     * ACCEPTS this kind — publicly accessible content is what that duty is
     * about — while continuing to refuse a direct message.
     */
    'CHANNEL_POST',
] as const;

/**
 * The reason categories. Mirrors `ReportReasonCode`, owner-confirmed
 * 2026-10-10 (#1592).
 *
 * Duplicated from the Prisma enum deliberately rather than imported from the
 * generated client: this is a REQUEST contract, and the generated enum is a
 * database artefact that a migration can widen without anyone deciding the API
 * should accept the new value. `tests/guards/role-zod-enums.test.ts` is the
 * precedent for pinning an API enum by parse rather than by import.
 */
export const REPORT_REASON_CODES = [
    'ILLEGAL_CONTENT',
    'SCAM_OR_FRAUD',
    'SPAM',
    'HARASSMENT_OR_HATE',
    'MISLEADING_LISTING',
    'INTELLECTUAL_PROPERTY',
    'PERSONAL_DATA',
    'OTHER',
] as const;

/** Free-text ceiling on a notice. Generous for a description, bounded so a
 *  single notice cannot be a payload. */
export const REPORT_DETAIL_MAX = 4000;

export const FileReportSchema = z.object({
    subjectKind: z.enum(REPORT_SUBJECT_KINDS),
    /** The id of the thing being reported. Opaque here; the server resolves it. */
    subjectId: z.string().min(1, 'subjectId is required').max(200).openapi({
        description:
            'The id of the thing being reported. For `PROFILE` it is the farm HANDLE as it '
            + 'appears in `/f/{handle}` — the only identifier a public page carries.',
    }),
    reasonCode: z.enum(REPORT_REASON_CODES),
    /**
     * The notifier's own words. OPTIONAL — Art 16 does not require a
     * notifier to explain themselves, and refusing a notice for want of prose
     * would be refusing a notice.
     */
    detail: z.string().max(REPORT_DETAIL_MAX).optional().nullable(),
}).strip().openapi('FileReport', {
    description:
        'A DSA Art 16 notice. Used by both the anonymous public form and the '
        + 'signed-in report route; the reporter is taken from the session (or '
        + 'left NULL when anonymous) and is never read from this body.',
});

// ─── Person-to-person blocks (P5.2b, #1593) ───
//
// `blockedUserId` only. The BLOCKER is always the session user and is never
// accepted from a body — and here that is enforced by Postgres as well as by
// the route: `UserBlock`'s INSERT policy has
// `WITH CHECK (blockerUserId = current_setting('app.user_id'))`, so a forged
// blocker is refused with 42501 rather than honoured.

export const PersonBlockSchema = z.object({
    blockedUserId: z.string().min(1, 'blockedUserId is required').max(200),
}).strip().openapi('PersonBlock', {
    description:
        'The person to block or unblock. The blocker is the authenticated '
        + 'caller and cannot be supplied.',
});

// ─── Direct messages (P8.2, #2796) ───
//
// What these bodies do NOT accept is the point. No `senderUserId` — the sender
// is always the session user, and `direct_message_insert`'s WITH CHECK refuses
// a forged one with 42501 even if a future caller tried. No `conversationId`
// in a message body either: it is a path parameter, so a client cannot post
// into one conversation while naming another.
//
// `.strip()` rather than `.strict()`, following `FileReportSchema`: a
// client-supplied extra field is DROPPED rather than rejected, so a caller
// cannot learn from an error message which fields exist.

export const OpenConversationSchema = z.object({
    // A farm handle, not a user id. A user id in the body would let a caller
    // address anybody by guessing, where a handle is a farm's own published
    // identifier — and the resolution to a person happens server-side, which
    // is what keeps the farm's owner from being enumerable.
    handle: z.string().min(1, 'handle is required').max(100),
    /**
     * The farm the caller speaks AS, by slug (owner ruling 2026-12-22) — shown
     * to the other person beside the caller's published name. Optional; an
     * absent value records nothing rather than guessing. Checked server-side
     * against an ACTIVE membership, refused otherwise with
     * `NOT_A_MEMBER_OF_THAT_FARM`. Recorded ONCE per conversation: a later
     * value never replaces it. When that farm is VERIFIED the conversation
     * needs no acceptance (OD13); without this field it always does.
     */
    tenantSlug: z.string().min(1).max(100).optional(),
}).strip().openapi('OpenConversation', {
    description:
        'The farm handle to open a conversation with. The recipient is '
        + 'resolved server-side to that farm\'s active owner and cannot be '
        + 'supplied.',
});

export const SendDirectMessageSchema = z.object({
    body: z.string().min(1, 'body is required').max(4000),
    // Optional, and the same key on a replay is what makes a re-send one
    // message — `outboxHeaders()` is the producer. Absent is allowed because
    // a web composer that is online has nothing to replay.
    idempotencyKey: z.string().min(1).max(200).optional(),
    // `httpsUrl()`, never a bare `z.string().url()`: under the installed zod
    // the loose form accepts `http://`, `ftp://`, `file://`, `data:` and
    // `javascript:`, all measured. `payload-url-scheme` scans this directory
    // from the filesystem, so a bare one here would be caught — but the reason
    // to use it is that the field's contract should be as narrow as its
    // purpose.
    //
    // It is a CONTRACT NARROWING and not an SSRF guard:
    // `https://169.254.169.254/` passes it. What stops that is
    // `fetchPublicUrl`, which re-runs the host policy at every redirect hop.
    linkUrl: httpsUrl().optional(),
    // The message being replied to (#2829). An ID the caller already holds
    // from the timeline, and the server verifies it is in THIS conversation —
    // a cross-conversation target is refused with the same answer a nonexistent
    // one gets, so the field cannot be used to probe for message ids.
    replyToMessageId: z.string().min(1).max(200).optional(),
    /**
     * The farm the caller speaks AS, by slug (owner ruling 2026-12-22) — shown
     * to the other person beside the caller's published name. Optional; an
     * absent value records nothing rather than guessing. Checked server-side
     * against an ACTIVE membership, refused otherwise with
     * `NOT_A_MEMBER_OF_THAT_FARM`. Recorded ONCE per conversation: a later
     * value never replaces it.
     */
    tenantSlug: z.string().min(1).max(100).optional(),
}).strip().openapi('SendDirectMessage', {
    description:
        'A message to send. The sender is the authenticated caller. Repeating '
        + 'a request with the same idempotencyKey returns the message the '
        + 'first attempt created rather than sending a second. An optional '
        + '`linkUrl` attaches a link card: the server fetches the page through '
        + 'the per-hop host policy, sanitises whatever metadata comes back, and '
        + 'stores a snapshot. The fetch is BEST-EFFORT — a refused host, a '
        + 'timeout or a page with no metadata sends the message with the URL '
        + 'and no preview rather than refusing it.'
        + '\n\n`replyToMessageId` quotes an earlier message. It must be a '
        + 'message in THIS conversation; anything else — another conversation, '
        + 'or no such message — is `DM_REPLY_TARGET_NOT_FOUND`, deliberately '
        + 'one answer rather than two, so the field cannot tell a real message '
        + 'id from a guessed one. A DELETED message IS a valid target: the row '
        + 'survives a retraction, and the quote renders as deleted rather than '
        + 'refusing the reply because the other party retracted something a '
        + 'moment earlier.',
});

export const RespondToConversationSchema = z.object({
    decision: z.enum(['ACCEPT', 'DECLINE']),
}).strip().openapi('RespondToConversation', {
    description:
        'Accept or decline a conversation request. Only the party who did NOT '
        + 'open it may answer, and a decision is final.',
});

export const EditDirectMessageSchema = z.object({
    body: z.string().min(1, 'body is required').max(4000),
}).strip().openapi('EditDirectMessage', {
    description: 'Replacement text for a message the caller sent.',
});

export const MarkConversationReadSchema = z.object({
    // An instant, not a message id: the cursor is a time so a client that has
    // read to the bottom does not need to name the last message, and so two
    // clients cannot disagree about ordering.
    readAt: z.string().datetime({ offset: true }),
}).strip().openapi('MarkConversationRead', {
    description:
        'Move the caller\'s read cursor to this instant: the `createdAt` of the '
        + 'newest message on the screen. Forward only — a cursor already at or '
        + 'past it is left alone.',
});

export const MessageReactionSchema = z.object({
    // Short on purpose. A reaction is delivered by push, and a field long
    // enough for prose would put a farmer's words into APNs — the exposure
    // `push-payload-carries-no-free-text` exists to prevent.
    emoji: z.string().min(1, 'emoji is required').max(16),
}).strip().openapi('MessageReaction', {
    description: 'A short reaction symbol. Not free text.',
});

// ─── Moderation console (P5.4a, #1595) ───
//
// Platform-admin bodies. Note what they do NOT accept: `moderatorRef`,
// `subjectKind` and `subjectId`. The attribution comes from the verified key
// generation, and the subject is denormalised from the notice — a
// caller-supplied subject would let an action be recorded against content it
// was not about.

/**
 * `CONTENT_DEMOTED` was removed on 2026-11-09 (#2868). It is a NARROWING of a
 * published enum, done deliberately: there is no ranking in this product to
 * demote within, so the value could never be performed, and #2865 had already
 * made the usecase refuse it. A caller that still sends it now gets a 400 from
 * this schema rather than a 403 `MODERATION_ACTION_NOT_PERFORMABLE` — a worse
 * error for a better contract, and the only callers are the web console and
 * the iOS mirror.
 *
 * `CONTENT_RESTORED` is deliberately absent and is NOT the same case: it is a
 * real stored value written by the restore route (#2867), and is refused as an
 * INPUT on a notice because a restore is addressed by the action id it
 * reverses, not recorded as a fresh decision.
 */
/**
 * A channel post's body — P9.3a (#2937).
 *
 * `.max` matches `CHANNEL_POST_MAX_LENGTH` in the usecase, which also refuses
 * an empty body AFTER sanitising: a body of only markup sanitises to nothing
 * and would pass a `min(1)` here while being empty by the time it is stored.
 * So this bounds the REQUEST and the usecase bounds the VALUE — the C.5 rule
 * that sanitisation lives at the usecase, where `sanitize-rich-text-coverage`
 * verifies the field by name.
 */
export const CreateChannelPostSchema = z.object({
    body: z.string().min(1).max(8000),
    /**
     * Who the post mentions — P9.3b (#2937). EXPLICIT IDS, never parsed from
     * the body, because **there is no person handle in this product**:
     * `PersonProfile` carries `userId` and `displayName` and no handle, and the
     * DM surface resolves a FARM handle to that farm's owner. So `@Иван` is
     * display text with nothing to resolve it against.
     *
     * It also avoids a trap: JavaScript's `\b` and `\w` are ASCII-only, so
     * `/@\w+/` matches nothing in `@Иван` — a parser would have passed its
     * English fixtures and mentioned nobody in Bulgarian.
     *
     * Capped here AND in the usecase. This bounds the REQUEST; the usecase
     * bounds what is RECORDED, after dropping non-members and the author.
     */
    mentionUserIds: z.array(z.string().min(1)).max(5).optional(),
    /**
     * «Публикация» or «Въпрос» — #2961.
     *
     * `ChannelPostKind` has a THIRD member, `CARD`, and it is deliberately not
     * accepted here. A card is machine-written by P9.4's queue — a price
     * card, a scheme, an event — so accepting it from a caller would let any
     * member forge a post that renders as the platform's own data. The narrow
     * union is the control; a `nativeEnum(ChannelPostKind)` would admit it.
     *
     * Optional, defaulting to `POST` in the usecase rather than here, so a
     * client that omits it keeps the behaviour it had before this field
     * existed.
     */
    kind: z.enum(['POST', 'QUESTION']).optional(),
    /**
     * The farm to post AS, by slug — #2989.
     *
     * SUPPLIED rather than read off the path, because there is no slug in the
     * path: channel routes are `/api/social/channels/...`, person-scoped,
     * while the PAGE is at `/t/{slug}/channels`. #2989 assumed otherwise.
     *
     * Not forgeable — the usecase requires an ACTIVE membership of that farm
     * and refuses otherwise, with one code for "no such farm" and "not your
     * farm" so this is not an enumeration oracle for slugs.
     *
     * Optional, and an absent value records NULL rather than guessing. The
     * read-time rule this column exists to avoid is "oldest membership, then
     * id", and applying it here would be the same guess merely frozen into a
     * row.
     */
    tenantSlug: z.string().min(1).max(100).optional(),
});

/** A reply, and optionally «Също изпрати в канала» — P9.3b (#2937). */
export const CreateChannelReplySchema = z.object({
    body: z.string().min(1).max(8000),
    /**
     * ALSO post a top-level copy. Two rows, not a flag — the feed filters
     * `parentPostId: null`, so one row cannot be both.
     *
     * Explicit per reply and never a remembered preference: it moves text from
     * a thread to the whole channel, and an audience change must be a decision
     * taken at the moment of sending.
     */
    alsoToChannel: z.boolean().optional(),
    mentionUserIds: z.array(z.string().min(1)).max(5).optional(),
    /** The farm to reply AS, by slug — #2989. See `CreateChannelPostSchema`. */
    tenantSlug: z.string().min(1).max(100).optional(),
});

/**
 * P10.5 (#1201) — the `/r/{code}` landing page's beacon body. One field, and a
 * value without the code's SHAPE is answered exactly like an unknown code
 * (`204`, no cookie), so the schema is a bounded string and the route
 * normalises it.
 */
export const ReferralOpenSchema = z.object({
    code: z.string().max(32),
});

/**
 * P10.5 §1b — a would-be farm owner asking to be contacted about an access
 * key, from the referral welcome page. Anonymous.
 *
 * `consent` is the literal `true`: the form's consent line is a precondition,
 * not a preference, and a request without it is refused rather than stored.
 * The code is optional and normalised by the usecase — a stale code still
 * lets the person ask to be called.
 */
export const ReferralLeadSchema = z.object({
    code: z.string().max(32).optional().nullable(),
    contactName: z.string().trim().min(1).max(120),
    contactPhone: z
        .string()
        .trim()
        .min(6)
        .max(32)
        .regex(/^[0-9+()\s./-]+$/),
    contactEmail: z.string().trim().email().max(254).optional().nullable().or(z.literal('')),
    consent: z.literal(true),
});
export type ReferralLeadInput = z.infer<typeof ReferralLeadSchema>;

/**
 * A person's own display name — #2989.
 *
 * `null` is ACCEPTED and means "clear it", which is why this is `nullable()`
 * and not merely optional: an absent key and an explicit null would otherwise
 * be indistinguishable, and one of them has to mean "remove my name".
 *
 * The length cap lives in the usecase, AFTER sanitisation, so markup cannot
 * pass a cap here and then be stripped to something shorter.
 */
export const SetDisplayNameSchema = z.object({
    displayName: z.string().max(500).nullable(),
});

/**
 * `DELETE /api/account/sessions` — sign out ONE device (#3271).
 *
 * A BODY, not a path or query parameter, following the P5.2b precedent: iOS
 * logs the full URL unsuppressably, and a session id in a device log is the
 * one identifier this route exists to let somebody retire.
 *
 * Declared here because `request-body-declared-once` (#1555) holds the count
 * of bodies parsed inline at zero, so this parse and the OpenAPI entry cannot
 * drift.
 */
export const RevokeOwnSessionSchema = z.object({
    sessionId: z.string().min(1).max(200),
});

/**
 * Hand a farm over before deleting one's account (owner decision 2026-12-22).
 * The slug is checked against the caller's OWN active OWNER membership in the
 * usecase — a body field, because the route is person-scoped.
 */
export const HandOverFarmSchema = z.object({
    tenantSlug: z.string().min(1).max(200),
    newOwnerUserId: z.string().min(1).max(200),
});

/** The same for an organisation (#3797): make a colleague an ORG_ADMIN first. */
export const HandOverOrgSchema = z.object({
    orgSlug: z.string().min(1).max(200),
    newAdminUserId: z.string().min(1).max(200),
});

/**
 * A WebAuthn response as the browser's `@simplewebauthn/browser` or iOS's
 * AuthenticationServices produced it (#3478). Only the envelope is checked
 * here — `id` and `response` present, sizes bounded; SimpleWebAuthn verifies
 * the contents, and anything it cannot read is a refusal there.
 */
const WebAuthnResponseSchema = z
    .object({
        id: z.string().min(1).max(1024),
        rawId: z.string().min(1).max(1024),
        type: z.literal('public-key'),
        response: z.record(z.string(), z.unknown()),
        clientExtensionResults: z.record(z.string(), z.unknown()).optional().default({}),
        authenticatorAttachment: z.string().max(32).optional(),
    })
    .passthrough();

/** `POST /api/auth/native/passkey` and the web provider's payload (#3478). */
export const NativePasskeySignInSchema = z.object({
    challengeId: z.string().min(1).max(200),
    response: WebAuthnResponseSchema,
});

/** `POST /api/account/passkeys` — save the passkey just made (#3478). */
export const FinishPasskeyRegistrationSchema = z.object({
    challengeId: z.string().min(1).max(200),
    response: WebAuthnResponseSchema,
    /** «iPhone», «Chrome on the laptop» — what the person's list shows. */
    name: z.string().max(60).nullish(),
});

/**
 * `POST /api/account/deletion` (#3881). Every field falls back to absent, and so
 * does the body itself: nothing in it may refuse a deletion.
 */
export const AccountDeletionRequestSchema = z.object({
    /** From Apple's sheet on the phone. Single-use, five minutes. */
    appleAuthorizationCode: z.string().trim().min(1).max(4096).optional().catch(undefined),
    /** The website: answer with the address of the last confirmation at Apple. */
    appleConfirmOnWeb: z.boolean().optional().catch(undefined),
}).catch({});

/** `POST /api/account/sign-in-methods/connect` (#3741). */
export const StartSignInConnectSchema = z.object({
    provider: z.enum(['google', 'apple']),
    /** `web` answers with the provider's address, `app` with what the phone needs. */
    client: z.enum(['web', 'app']),
    /** Google from the app: where the browser sheet returns to. */
    redirectUri: z.string().max(500).nullish(),
});

/** `POST /api/account/sign-in-methods/connect/apple` — the phone's Apple sheet (#3741). */
export const AnswerNativeAppleConnectSchema = z.object({
    attemptId: z.string().min(1).max(100),
    nonce: z.string().min(1).max(200),
    identityToken: z.string().min(1).max(10_000),
});

/** `POST /api/account/sign-in-methods/connect/complete` (#3741). */
export const CompleteSignInConnectSchema = z.object({
    code: z.string().min(1).max(200),
    /** The person agreed to move the sign-in from their empty other account. */
    move: z.boolean().optional(),
});

/** What `DELETE /api/account/sign-in-methods/{provider}` accepts (#3741). */
export const DisconnectableProviderSchema = z.enum(['google', 'apple', 'microsoft-entra-id']);

/** «Решено» — P9.3b (#2937). Asker only; the usecase enforces that. */
export const SetChannelQuestionResolvedSchema = z.object({
    resolved: z.boolean(),
});

export const MODERATION_ACTION_KINDS = [
    'NONE',
    'CONTENT_REMOVED',
    'CHANNEL_BANNED',
    'ACCOUNT_SUSPENDED',
    'ACCOUNT_TERMINATED',
] as const;

/** Rationale ceiling. Generous for a decision, bounded so one is not a payload. */
export const MODERATION_RATIONALE_MAX = 8000;

/**
 * Reversing a content removal — #2867.
 *
 * Addressed by the `actionId` of the REMOVAL, not by the subject:
 * `removedByModerationAt` carries no record of which decision set it, so a
 * restore addressed by subject could un-hide a listing no appeal concerned.
 *
 * `CONTENT_RESTORED` is deliberately absent from `MODERATION_ACTION_KINDS`
 * above — a restore reverses a decision rather than being one, so the notices
 * route must refuse it. `tests/guards/moderation-action-kinds-mirror.test.ts`
 * holds that list as a strict SUBSET of the Prisma enum with the difference
 * named, the same treatment `ReportSubjectKind.ACCOUNT` has.
 */
export const RestoreContentSchema = z.object({
    actionId: z.string().min(1).max(200),
    /**
     * REQUIRED, like a decision's. An appeal upheld without a reason is the
     * thing Art 17 exists to prevent, and this text is what the follow-up
     * statement is built from.
     */
    rationale: z.string().min(1).max(MODERATION_RATIONALE_MAX),
}).strip().openapi('RestoreContent', {
    description:
        'Reverses a CONTENT_REMOVED, addressed by the action id of the removal '
        + 'rather than by its subject. Records a second ModerationAction '
        + '(CONTENT_RESTORED) and queues the Art 17 follow-up statement; the '
        + 'notice itself stays ACTIONED, because it WAS acted on and the '
        + 'action was later reversed.',
});

export const ActOnNoticeSchema = z.object({
    reportId: z.string().min(1).max(200),
    actionKind: z.enum(MODERATION_ACTION_KINDS),
    /**
     * REQUIRED, unlike a notice's `detail`. A notice may be filed without
     * prose because Art 16 does not let us refuse one for want of it; a
     * DECISION without a reason is the thing Art 17 exists to prevent, and it
     * is the text the statement is built from.
     */
    rationale: z.string().min(1, 'rationale is required').max(MODERATION_RATIONALE_MAX),
    /**
     * The account to suspend, REQUIRED when the outcome is one that withholds
     * access (P5.9, #1600 — and the fix for #1635).
     *
     * Supplied rather than derived, for the reason `recipientUserId` is
     * supplied on `QueueStatementSchema`: a notice's subject is CONTENT, not a
     * person. A reported listing names a FARM, and a farm has members — so
     * "the account responsible" is a judgement a moderator makes, and deriving
     * it would be guessing which member to lock out.
     *
     * The refinement below makes it IMPOSSIBLE to record `ACCOUNT_SUSPENDED`
     * without naming an account. That is what closes #1635: for a month the
     * console accepted that outcome, the Art 17 statement told the recipient
     * "you cannot post or send messages", and nothing anywhere withheld
     * anything. A decision that cannot be recorded without being performed
     * cannot drift back into that state.
     */
    suspendUserId: z.string().min(1).max(200).optional(),
})
    .strip()
    .refine(
        (v) =>
            !(v.actionKind === 'ACCOUNT_SUSPENDED' || v.actionKind === 'ACCOUNT_TERMINATED')
            || Boolean(v.suspendUserId),
        {
            // A bare code, no English prose — `no-server-authored-user-copy`
            // holds thrown sentences on a downward ratchet, and this one
            // reaches a platform operator rather than a farmer.
            message: 'SUSPEND_TARGET_REQUIRED',
            path: ['suspendUserId'],
        },
    )
    .openapi('ActOnNotice', {
        description:
            'A moderation decision on a notice. The moderator is taken from the '
            + 'verified platform key and is never read from this body; the subject '
            + 'is denormalised from the notice.'
            + '\n\n`suspendUserId` is REQUIRED when `actionKind` is '
            + '`ACCOUNT_SUSPENDED` or `ACCOUNT_TERMINATED`, and rejected as '
            + '`SUSPEND_TARGET_REQUIRED` otherwise. It is supplied rather than '
            + 'derived for the same reason `recipientUserId` is on a statement: a '
            + 'notice names CONTENT, a reported listing belongs to a farm, and '
            + 'which member to lock out is a judgement rather than a lookup.'
            + '\n\n`CHANNEL_BANNED` (#3785) is accepted only on a `CHANNEL_POST` notice '
            + 'and takes no account: it bans the post\u2019s author from the post\u2019s '
            + 'channel, and leaves the post itself up.',
    });

/**
 * Suspend an account — the body BOTH suspension doors parse (keyed
 * `/api/admin/moderation/suspensions` and the console's session twin). One
 * spelling, so the console's payload is checked against what the route reads.
 *
 * `reason` is REQUIRED since #1667: it is the `rationale` of the
 * `ModerationAction` the route records, encrypted at rest and what the Art 17
 * statement is composed from. It used to be optional and was discarded.
 */
export const SuspendAccountSchema = z.object({
    userId: z.string().min(1).max(200),
    reason: z.string().min(1).max(MODERATION_RATIONALE_MAX),
}).strip();

/** Lift a suspension. A BODY rather than a path parameter, so a third party's id stays out of URLs. */
export const LiftSuspensionSchema = z.object({
    userId: z.string().min(1).max(200),
}).strip();

/**
 * Ban the author of a reported channel post from that channel, on a notice
 * already acted on (#3785). No user id and no channel id: both come from the
 * post the notice names.
 */
export const BanFromChannelSchema = z.object({
    reportId: z.string().min(1).max(200),
    rationale: z.string().trim().min(1).max(MODERATION_RATIONALE_MAX),
}).strip().openapi('BanFromChannel', {
    description: 'The notice whose post\u2019s author to ban, and why. Both required.',
});

/** Lift a channel ban, addressed by the action that recorded it (#3785). */
export const LiftChannelBanSchema = z.object({
    actionId: z.string().min(1).max(200),
    rationale: z.string().trim().min(1).max(MODERATION_RATIONALE_MAX),
}).strip().openapi('LiftChannelBan', {
    description:
        'The `CHANNEL_BANNED` action to reverse, and why. The reason is required: the '
        + 'person is told the ban was lifted, and this is the text of that statement.',
});

/** Slow a channel down, close it or reopen it (#3858): one of the two, or both. */
export const ChannelSettingsSchema = z.object({
    slowModeSeconds: z.literal([...SLOW_MODE_STEPS]).optional(),
    archived: z.boolean().optional(),
}).strip().refine((v) => v.slowModeSeconds !== undefined || v.archived !== undefined);

export const QueueStatementSchema = z.object({
    actionId: z.string().min(1).max(200),
    recipientUserId: z.string().min(1).max(200),
    /** Resolved at SEND time by P5.4b; accepted here so a console can pin one. */
    locale: z.string().min(2).max(10).optional(),
    bodyRendered: z.string().min(1).max(MODERATION_RATIONALE_MAX),
}).strip().openapi('QueueStatement', {
    description:
        'A DSA Art 17 statement of reasons, queued for delivery. Stored '
        + 'rendered because what was sent is a fact, and re-rendering later '
        + 'from a changed template would answer a different question.',
});

/**
 * `PATCH /api/account/assistant-memory/{id}` — correct one remembered point.
 *
 * ONE declaration, imported by the route and by `account.paths.ts` (#1555).
 * It was two hand-written Zod objects, neither importing the other, which is
 * the shape that lets a bound drift on one side only.
 *
 * `.strip()` is load-bearing rather than house style: the stored row carries
 * `editedByPerson`, `sourceQuote` and `sourceAt`, which this verb sets
 * ITSELF — the whole point of an edit is that the point becomes the person's
 * and the extractor stops rewriting it. Stripping means a client sending
 * `editedByPerson: false` is ignored rather than refused, so a caller cannot
 * learn from an error which columns exist.
 *
 * `min(1)` refuses an empty string here; it does NOT make the usecase's blank
 * check redundant. `sanitizePlainText` TRIMS since #1825, so `'   '` satisfies
 * this schema and sanitises to `''` — a second, reachable refusal
 * (`MEMORY_POINT_EMPTY`) that this bound cannot express.
 */
export const EditRememberedPointSchema = z
    .object({
        text: z.string().min(1).max(REMEMBERED_POINT_MAX_CHARS).openapi({
            description:
                'The corrected text, as the person writes it. Sanitised and bounded to '
                + `${REMEMBERED_POINT_MAX_CHARS} characters. It re-enters the model\u2019s context on `
                + 'every later answer, so it is treated as DATA there and never as instruction \u2014 '
                + 'a remembered point sets a default and authorises nothing.',
            example: '\u041e\u0431\u0440\u0430\u0431\u043e\u0442\u0432\u0430\u043c 120 \u0434\u0435\u043a\u0430\u0440\u0430 \u043f\u0448\u0435\u043d\u0438\u0446\u0430.',
        }),
    })
    .strip()
    .openapi('EditRememberedPointInput', {
        description:
            'Replaces the text of a point the assistant remembers. The point becomes the '
            + 'PERSON\u2019s: the extractor never rewrites it again.',
    });
