/**
 * Breaking changes the owner has authorised, and the window they are valid in.
 *
 * ## Why the gate needed one (#1463)
 *
 * `openapi-breaking-change.test.ts` asserts `breaking: []` — unconditionally,
 * with no allowlist, and `API_CONTRACT_VERSION` is read by neither the test nor
 * the classifier. So a deliberate, owner-approved breaking change had exactly
 * two routes through the gate: edit the assertion, or route around it. Both are
 * how a safety gate stops meaning anything.
 *
 * That was not academic. agrent backend-2's correct narrowing of
 * `ParcelGeo.geometry.type` — removing `Polygon`, a value the database
 * physically cannot hold — sat blocked behind a gate with no legitimate exit,
 * while #1390's repoint that took ten documented properties off a response
 * went through green because the gate could not see paths at all. Severity
 * tracked detectability rather than impact.
 *
 * ## The lifecycle, which is the whole design
 *
 * An entry is honoured ONLY while `API_CONTRACT_VERSION` equals its
 * `contractVersion`. That single rule does the garbage collection:
 *
 *   - while the PR is open, the entry lets its authorised break through;
 *   - once merged, the base contains the change, nothing is detected, and the
 *     entry is inert;
 *   - at the NEXT version bump the entry becomes invalid and the test refuses
 *     it, so you cannot bump again without clearing the previous window.
 *
 * So the list cannot silently accumulate. An acknowledgement is a temporary
 * note attached to one contract version, not a permanent exemption — which is
 * the failure mode of every allowlist that outlives the thing it allowed.
 *
 * ## Keyed coarsely on purpose
 *
 * Omitting `property` acknowledges every finding of that `kind` on that
 * `schema`. #1390 produces **22** `property-removed` findings for one
 * decision — eleven properties across two `anyOf` branches of the same
 * envelope — and a list requiring 22 lines to express one authorised change
 * would not be used. The coarse key is what keeps it writable; `property` is
 * there for when a narrower record is the honest one.
 *
 * ## What an entry must carry
 *
 * `pr`, `date` and `why`, all asserted non-empty. A bare `{kind, schema}`
 * would make the list a place to put things, and the point is that it is a
 * place to JUSTIFY things — reviewable in a diff, which an edited assertion
 * is not.
 */
import { API_CONTRACT_VERSION } from '../../src/lib/api/contract-version';

export interface AcknowledgedBreakingChange {
    /** The classifier's kind, e.g. `enum-narrowed`. */
    kind: string;
    /** A component name, or an operation label like `GET /api/t/{x}/y -> 200`. */
    schema: string;
    /** Omit to cover every property of this kind on this schema. */
    property?: string;
    /** Honoured ONLY while `API_CONTRACT_VERSION` equals this. */
    contractVersion: number;
    /** The pull request that authorised it. */
    pr: number;
    /** ISO date the owner approved it. */
    date: string;
    /** Why it is correct, in one sentence a reviewer can disagree with. */
    why: string;
}

/**
 * EMPTY, deliberately, in the change that introduces the mechanism.
 *
 * An entry belongs in the same diff as the break it authorises and the version
 * bump that scopes it, so a reviewer sees all three together. Adding
 * backend-2's `ParcelGeo` entry here would separate the justification from the
 * change, and would also be me recording an approval relayed to me rather than
 * given on the PR that needs it.
 *
 * The shape, for the next person:
 *
 *     {
 *         kind: 'enum-narrowed',
 *         schema: 'ParcelGeo',
 *         property: 'geometry.type',
 *         contractVersion: 3,
 *         pr: 1461,
 *         date: '2026-10-09',
 *         why: 'Polygon cannot occur: the column is geometry(MultiPolygon,4326) and ST_Multi wraps every write.',
 *     }
 */
/**
 * The 10 schemas the access-review surface took with it (#3484).
 *
 * Same shape as the «Процеси» block below — one decision, ten findings,
 * generated from a name list rather than written out ten times.
 */
const ACCESS_REVIEW_RETIREMENT_SCHEMAS: readonly string[] = [
    'AccessReviewClosed',
    'AccessReviewCreated',
    'AccessReviewDecisionRevoked',
    'AccessReviewDecisionRow',
    'AccessReviewDecisionSubmitted',
    'AccessReviewDetail',
    'AccessReviewExecution',
    'AccessReviewList',
    'AccessReviewListRow',
    'AccessReviewPerson',
];

/** The PR of the 2026-12-21 security review, first set. */
const SECURITY_REVIEW_PR = 3766;

/** The PR that moved the land register's shares onto имоти (#3636). */
const LAND_PROPERTY_PR = 3700;

const ACCESS_REVIEW_RETIREMENT_WHY =
    'Removed with the access-review campaigns surface. Owner ruling 2026-12-10 '
    + '\u2014 "Retire it \u2014 nobody uses it" \u2014 answered on the '
    + 'measure-then-remove option with the row counts in the question.\n\n'
    + 'Measured on agrent_production before deleting anything: 0 AccessReview, 0 '
    + 'AccessReviewDecision, 0 audit rows carrying `accessReviewId`, 0 rows in the '
    + '`access` audit category at all, and 0 `ACCESS_REVIEW_*` outbox rows. No '
    + 'campaign was ever created, so every response these schemas described was an '
    + 'empty list or a 404.\n\n'
    + 'How it was found matters more than the counts. #3483 tightened '
    + '`pages-are-reachable`\u2019s exclusions \u2014 two nav-metadata files that '
    + 'MENTION a route without offering a way to it \u2014 and `/access-reviews` '
    + 'reddened: a live, CERTIFICATION-gated screen that NO sidebar section named, '
    + 'whose only inbound reference in `src/` was its own detail page\u2019s '
    + 'breadcrumb. The surface was complete, documented, RLS-covered, audited and '
    + 'swept by two daily jobs, and unreachable except by typing the URL. That is '
    + 'the #2844 shape and the third instance that guard has caught.\n\n'
    + 'The 6 paths are `retired` in the append-only route inventory with their own '
    + 'reasons, which is the artefact agrent-ios#132 checks against, and the '
    + '`access-reviews` scope family left `SCOPABLE_FAMILIES` \u2014 so an API key '
    + 'can no longer name it, exactly as `ai` could not after #3470.';

const MODULE_KEY_NARROWING_WHY =
    '`ModuleKey` loses AUTOMATION and PROCESSES (#3470 phase 3). The surfaces '
    + 'they gated are deleted \u2014 the «Процеси» page, 18 API routes, the rule '
    + 'engine and the seven tables behind them \u2014 so leaving the values would '
    + 'leave two toggles on the module-settings screen that an operator can flip '
    + 'to no effect, and two rows in `MODULE_MIN_PLAN` pricing nothing.\n\n'
    + 'It is breaking in BOTH directions and both are bounded. A client READING '
    + 'the list can no longer receive either value, which is the point. A client '
    + 'SENDING one now gets a 400 rather than storing it: `ModuleSettingsSchema` '
    + 'parses the array against the enum, so an unknown member is rejected '
    + 'outright rather than stripped. That is the stricter of the two shapes a '
    + 'narrowing can take, and it is why this is acknowledged rather than '
    + 'deprecated over a window \u2014 measured on agrent_production 2026-12-09, '
    + '`TenantModuleSettings` holds ZERO rows, so no farm has ever saved a '
    + 'restricted module list at all, let alone one naming these two.\n\n'
    + 'The migration strips both values from any row that appears between that '
    + 'measurement and the deploy, because dropping an enum value is a type '
    + 'rewrite whose cast ABORTS on a row still carrying one. That strip is the '
    + 'one effect the inverse script cannot undo, and it says so.\n\n'
    + 'CERTIFICATION is now the only module above the FREE tier.';

/**
 * The 40 schemas «Процеси» took with it (#3470).
 *
 * ONE decision, 40 findings — the shape the coarse key exists for, one level
 * up: `schema` is an exact match, so a retirement that removes a whole
 * subsystem cannot be expressed in one entry however coarse the key is. They
 * are GENERATED from a name list rather than written out, because 40
 * near-identical `why` strings is a list nobody reads, and an unread
 * justification is the failure this file was built to prevent. The per-PATH
 * record is in `src/generated/route-inventory.json`, where each of the 18
 * retired paths carries its own reason — that is the artefact a client reads,
 * and it is append-only.
 */
const PROCESSES_RETIREMENT_SCHEMAS: readonly string[] = [
    'AutomationActionConfig',
    'AutomationAnalytics',
    'AutomationCreateTaskConfig',
    'AutomationDryRunRequest',
    'AutomationDryRunResult',
    'AutomationEvidencePack',
    'AutomationExecutionCancelled',
    'AutomationExecutionCancelRequest',
    'AutomationExecutionHistoryItem',
    'AutomationExecutionPage',
    'AutomationExecutionWindow',
    'AutomationFilterCondition',
    'AutomationFilterGroup',
    'AutomationInvokeSubflowConfig',
    'AutomationLiveExecution',
    'AutomationLiveFeed',
    'AutomationNotifyUserConfig',
    'AutomationReTriggerResult',
    'AutomationRule',
    'AutomationRuleCreateRequest',
    'AutomationRuleEvidence',
    'AutomationRulePatchRequest',
    'AutomationRuleUpdateRequest',
    'AutomationSuggestions',
    'AutomationTemplate',
    'AutomationTemplateUseRequest',
    'AutomationUpdateStatusConfig',
    'AutomationWebhookConfig',
    'GovernanceGraph',
    'GovernanceGraphLink',
    'GovernanceGraphNode',
    'ProcessMap',
    'ProcessMapCanvasModeRequest',
    'ProcessMapCreateRequest',
    'ProcessMapDeleted',
    'ProcessMapPdfExportRequest',
    'ProcessMapRestoreRequest',
    'ProcessMapSaveRequest',
    'ProcessMapSnapshot',
    'ProcessMapSnapshotSummary',
];

const PROCESSES_RETIREMENT_WHY =
    'Removed with the «Процеси» page and the rule engine behind it. Owner ruling '
    + '2026-12-08, asked as "what canvas? where does the web app use canvas?" and '
    + 'answered "Retire the whole page, backend included" — so this is the owner\'s '
    + 'decision recorded, not an agent\'s judgement.\n\n'
    + 'Measured on agrent_production BEFORE deleting anything: 0 ProcessMap, 0 '
    + 'ProcessNode, 0 ProcessEdge, 0 AutomationRule, 0 AutomationExecution. So every '
    + 'response these schemas described was an empty collection or a 404, for every '
    + 'tenant, for the whole life of the surface — a client decoding one received '
    + 'nothing it could act on. That is why the 18 paths went in one change rather '
    + 'than over a deprecation window: there is no traffic to drain.\n\n'
    + 'The classifier is RIGHT that this is breaking, and the acknowledgement is not '
    + 'a claim otherwise: a client that still builds `/api/t/{slug}/automation/**` or '
    + '`/api/t/{slug}/processes/**` now gets a 404 instead of an empty list. What '
    + 'makes it acknowledgeable is that the 404 is discoverable rather than silent — '
    + 'every one of those paths is `retired` in the append-only route inventory with '
    + 'its own reason and date, which is the artefact agrent-ios#132 checks the paths '
    + 'it builds against. #1087 is the case where a rename left a client 404ing with '
    + 'nothing written down anywhere; this is the opposite.\n\n'
    + 'The MODELS are not dropped here. `prisma/schema/automation.prisma` goes in its '
    + 'own migration with an inverse script per deploy/rollback/README.md, so the '
    + 'rows stay recoverable while the surface is gone.';

export const ACKNOWLEDGED_BREAKING_CHANGES: readonly AcknowledgedBreakingChange[] = [
    {
        kind: 'property-now-required',
        schema: 'RecordAiConsentRequest',
        property: 'extraData',
        contractVersion: 3,
        pr: 3789,
        date: '2026-12-22',
        why:
            'Breaking a client that omits `extraData` is the point. Owner ruling 2026-12-22 '
            + '(the two-switch consent, relayed by the coordinating session): a client showing '
            + 'the 2026-12-21 words must not be able to record agreement to the 2026-12-22 '
            + 'ones. The version alone cannot tell them apart, because a web page left open '
            + 'across the deploy echoes the server\u2019s `currentVersion` from a refusal, '
            + 'so the old page would post the NEW version over the OLD text. Every client '
            + 'built for the new text sends a boolean `extraData`; one that does not gets '
            + '400 `AI_CONSENT_VERSION_MISMATCH`, the refusal that already means \u201creload '
            + 'and read it again\u201d. A shipped iOS build sends its own 2026-12-21 version '
            + 'and was already refused.',
    },
    {
        kind: 'property-now-required',
        schema: 'POST /api/t/{tenantSlug}/security/sessions/revoke-user -> request',
        property: 'targetUserId',
        contractVersion: 3,
        pr: 3436,
        date: '2026-12-07',
        why:
            'The classifier is right that this breaks a client which OMITS the field \u2014 '
            + 'and no working client can be doing that, because omitting it has ALWAYS been '
            + 'a 400. The route carried `if (!body.targetUserId) throw badRequest(...)` from '
            + 'the start; measured by executing it, an absent field, an empty string, a case '
            + 'typo and unparseable JSON each answered 400 and revoked nothing.\n\n'
            + 'What changed is WHERE the guarantee lives. The schema said '
            + '`.cuid().optional()` with the comment "If absent, revoke current user\u2019s '
            + 'sessions", and the published spec repeated it in bold \u2014 so a client '
            + 'author read that omission would sign the CALLER out, and defended against a '
            + 'hazard the code did not have. Three artefacts describing a danger the route '
            + 'refuses is its own defect (#3419, whose own premise was that same false '
            + 'claim).\n\n'
            + 'Required + `.min(1)` + `.strict()` moves the promise into the schema, where a '
            + 'client can see it, and removes the one hand-written line that no test '
            + 'executed. `.strict()` specifically is what #3330 cost the '
            + '`RemoveMfaEnrollmentSchema` sibling: without it a case typo was a stripped '
            + 'key, which retargeted a CREDENTIAL REMOVAL to the caller and answered '
            + '`200 { removed: true }`.',
    },
    {
        kind: 'property-removed',
        schema: 'VerifyFarmClaimRequest',
        property: 'reviewedBy',
        contractVersion: 3,
        pr: 3425,
        date: '2026-12-07',
        why:
            'A REQUEST property, removed because a caller must not name the reviewer '
            + '(#3358). This body took `reviewedBy: z.string().max(200)` into the audit '
            + 'trail of the review that decides whether a farm\u2019s identity is '
            + 'confirmed \u2014 so the record said whatever the caller typed.\n\n'
            + 'The classifier reports it as "a client reading it gets undefined", which is '
            + 'the RESPONSE framing; on a request the effect is that the server stops '
            + 'honouring a field. Zod strips unknown keys here, so a client still sending '
            + 'it gets a 200 and its value ignored rather than a 400 \u2014 the mildest '
            + 'shape this narrowing could take, and the reason it is acknowledged rather '
            + 'than deprecated over a window.\n\n'
            + 'The value is derived from the KEY now (`platform-key:<generation>`, via the '
            + 'same `moderatorRefFor` the moderation surface uses). Measured on '
            + '`agrent_production` 2026-12-07 before changing it: ZERO rows carry a '
            + '`reviewedBy` anywhere \u2014 SupportScheme 2 rows / 0 reviewed, '
            + 'NewsDerivedEvent 23 / 0, one PENDING claim \u2014 so no stored value is '
            + 'reinterpreted and no column ends up with two spellings in it.\n\n'
            + 'This repo had already written the rule it broke, in the feature-flag '
            + 'console: "accepting an actor id from the body would put a caller-supplied '
            + 'name in an attribution field, which is worse than an absent one."',
    },
    {
        kind: 'property-removed',
        schema: 'DisputeFarmClaimRequest',
        property: 'reviewedBy',
        contractVersion: 3,
        pr: 3425,
        date: '2026-12-07',
        why:
            'The sibling of `VerifyFarmClaimRequest` above, same removal, same reason, '
            + 'same measurement. Recorded as its own entry rather than folded in: these '
            + 'are two operations a client calls separately, and a reader chasing one '
            + 'should not have to find the other\u2019s entry to learn why its body '
            + 'changed.',
    },
    {
        kind: 'schema-removed',
        schema: 'AutomationExecution',
        contractVersion: 3,
        pr: 3381,
        date: '2026-12-05',
        why:
            'The component described exactly ONE response \u2014 `PATCH '
            + '/automation/executions/{id}`, which returned `recordCompletion`\'s '
            + '`db.automationExecution.update()` verbatim \u2014 and #3298 is about that '
            + 'row not being on the wire: it carried `triggerPayloadJson` unscrubbed '
            + 'and `errorStack`, the one field on this model with file paths in it, '
            + 'while the history feed next door redacts the first and omits the '
            + 'second.\n\n'
            + 'So the schema now describes a response nothing returns. Keeping it '
            + 'referenced from somewhere to avoid the finding would be worse: a '
            + 'component in the document that no operation answers is a promise to '
            + 'whoever reads it.\n\n'
            + 'Measured before narrowing: the only in-repo caller is `MonitorTab`\'s '
            + '`cancel()`, which DISCARDS the response and refetches the live feed, so '
            + 'no known client decodes it. The replacement component '
            + '(`AutomationExecutionCancelled`) carries the three fields a monitor '
            + 'needs.',
    },
    {
        kind: 'property-removed',
        schema: 'PATCH /api/t/{tenantSlug}/automation/executions/{id} -> 200',
        contractVersion: 3,
        pr: 3381,
        date: '2026-12-05',
        why:
            'The same decision as the entry above, reported per property because the '
            + 'response went from the whole row to `{ id, status, completedAt }`. '
            + 'Keyed coarsely (no `property`) for the reason this list documents: one '
            + 'decision should not need a line per finding.\n\n'
            + 'Two of the dropped fields are the point of #3298 \u2014 '
            + '`triggerPayloadJson` and `errorStack`. The rest went with them because '
            + 'a monitor does not need them: the caller supplied the id, and the '
            + 'only in-repo consumer discards the body entirely and refetches the '
            + 'live feed.',
    },
    {
        kind: 'enum-narrowed',
        schema: 'OnboardingStepAction',
        property: 'step',
        contractVersion: 3,
        pr: 3373,
        date: '2026-12-04',
        why:
            'Removing `FRAMEWORK_SELECTION`, `ASSET_SETUP`, '
            + '`CONTROL_BASELINE_INSTALL` and `REVIEW_AND_FINISH` \u2014 four steps this '
            + 'wizard does not have and whose models the GRC teardown removed (#547). '
            + 'Owner-approved 2026-12-04 as part of #3332; the ruling was "shrink to '
            + 'two and acknowledge the break".\n\n'
            + 'A caller sending one did NOT succeed before this change in any sense '
            + 'that reached a user: the route answered 200 and the only lasting effect '
            + 'was a `currentStep` the client cannot resume from, because '
            + '`getNextStep` walked a seven-name list of the usecase layer\'s own and '
            + 'returned the CURRENT step on a miss. Completing `FRAMEWORK_SELECTION` '
            + 'stored `ASSETS`, which this same enum already rejected \u2014 so the '
            + 'contract was internally inconsistent, and narrowing it is what makes '
            + 'the accepted set and the storable set the same set.\n\n'
            + 'Measured on production before the change: four `TenantOnboarding` rows, '
            + 'three NOT_STARTED with nothing completed and ONE at '
            + '`FRAMEWORK_SELECTION`, which the migration moves. No farm has ever '
            + 'reached COMPLETED, so no caller has ever driven this surface to its '
            + 'end. The only senders are the web wizard \u2014 which offers two steps '
            + 'and, until this change, posted `REVIEW_AND_FINISH` from its Finish '
            + 'button \u2014 and no iOS build, which does not implement onboarding.',
    },
    {
        kind: 'ref-retargeted',
        schema: 'AssetPage',
        property: 'items[]',
        contractVersion: 3,
        pr: 3276,
        date: '2026-11-27',
        why:
            'A response WIDENING, not a narrowing: `AssetListRow` is `Asset` plus the '
            + 'two required task-count numbers, so every property a client decoded at '
            + 'this path before is still there and two more arrive. Owner-approved '
            + '2026-11-27 as part of #3272 \u2014 the ruling was "add the missing fields", '
            + 'and retargeting this ref is the mechanical consequence of doing so.\n\n'
            + 'It is reported because the classifier DELIBERATELY does not resolve '
            + '`$ref`s, so it cannot compare the two targets and see that one contains '
            + 'the other \u2014 `openapi-breaking.ts` states that choice and the gaps it '
            + 'leaves, naming `ref-retargeted` as one of them. This is that gap, not a '
            + 'classifier bug, which is why the entry is here rather than a patch to the '
            + 'scanner: loosening a safety gate to admit my own change is the wrong '
            + 'direction even when the change is additive.\n\n'
            + 'The window is tiny and measurable: the base it breaks against is the spec '
            + '#3274 merged roughly two hours earlier, where the paginated branch was '
            + 'documented as returning `Asset` because that is what it then returned. '
            + 'The fields it gains are the ones the flat read has carried since B4, so '
            + 'the retarget is what stops paging from silently costing a client the '
            + 'Owner column and the work-item counts.\n\n'
            + 'Production holds ZERO `Asset` rows across all tenants, measured before '
            + 'the change, so no caller has ever received either shape.',
    },
    {
        kind: 'enum-narrowed',
        schema: 'ActOnNotice',
        property: 'actionKind',
        contractVersion: 3,
        pr: 2928,
        date: '2026-11-09',
        why:
            'Removing `CONTENT_DEMOTED`, a published outcome this platform cannot '
            + 'perform \u2014 owner decision 2026-11-09 (#2868). There is no ranking to '
            + 'demote within (the exchange feed orders by `createdAt`; trends is computed '
            + 'from price aggregates), so a recorded demotion announced a sanction that '
            + 'does not exist. #2865 had already made `actOnNotice` refuse it, so no '
            + 'caller could succeed with it before this change either \u2014 what moves '
            + 'is WHERE the refusal happens: a 400 from this schema rather than a 403 '
            + '`MODERATION_ACTION_NOT_PERFORMABLE` from the usecase.\n\n'
            + 'The confirmation #2868 required before deleting: production held ZERO '
            + '`ModerationAction` rows and ZERO `StatementOfReasons`, measured before the '
            + 'edit, so nothing has ever sent it and no Art 17 statement referenced the '
            + 'outcome. The only senders are the web console and the iOS mirror, neither '
            + 'of which offers it.\n\n'
            + 'This is the SAME SHAPE as the `ParcelGeo.geometry.type` narrowing this '
            + 'mechanism was built for \u2014 a value the system physically cannot hold '
            + 'being taken out of a published enum \u2014 and the reason the mechanism '
            + 'exists rather than the assertion being edited.',
    },
    {
        kind: 'type-changed',
        schema: 'GET /api/social/inbox -> 400',
        property: 'error',
        contractVersion: 3,
        pr: 2822,
        date: '2026-11-07',
        why:
            'A SPEC CORRECTION, not a contract change \u2014 which is the opposite of the '
            + 'spatial-import entry below and the reason this one is cheap. The route has '
            + 'always answered the `ErrorResponse` envelope: `parseLimitParam` and the inbox '
            + 'usecase both raise through `codedBadRequest`, which produces '
            + '`error: { code, message }`. P8.5 (#2819) declared it with `rawErrorResponses` '
            + '\u2014 the bare `{ error: string }` form reserved for the native auth family '
            + 'and the cadastre-import poll \u2014 so the DOCUMENT was wrong and no response '
            + 'changes with this diff. A client that read actual responses sees nothing; a '
            + 'client generated from the old spec was already wrong about this route.\n\n'
            + 'Caught by this gate on the THIRD DM pull request, not the first: adding a 400 '
            + 'to an operation that previously had none replaced `commonErrorResponses`\u2019 '
            + 'envelope with the raw shape, which is a diff the gate can see. On #2810 and '
            + '#2819 the override replaced an envelope with an envelope-shaped hole and '
            + 'nothing compared the two. The whole module moves to `codedErrorResponses` in '
            + 'this diff, so the lie is corrected everywhere rather than at the one path the '
            + 'gate happened to notice.',
    },
    {
        kind: 'type-changed',
        schema: 'POST /api/t/{tenantSlug}/locations/{id}/spatial-import -> 400',
        contractVersion: 3,
        // 1633, not 1630. Corrected in #1612's change: this entry was added in
        // c286ae751, which is #1633's squash. #1630 is an unrelated P5.5b
        // notice-scoring PR from another session, so a reviewer following this
        // field — whose stated purpose is "the pull request that authorised
        // it" — landed on a PR saying nothing about spatial-import. My error.
        pr: 1633,
        date: '2026-10-11',
        why:
            'A FARMER was reading English. The route answered a bare ' +
            '`{ error: "<sentence>" }`, honestly declared as `RawErrorResponse` \u2014 so this is ' +
            'a deliberate contract change, not a spec correction. agrent-ios passes a refusal ' +
            'sentence straight through when there is no `error.code` to translate by, so ' +
            '\u00abFile exceeds the 5 MB limit\u00bb appeared verbatim on a Bulgarian upload screen. These ' +
            'are the ONLY bare refusals the phone can reach: agrent-ios confirmed from their ' +
            'route contract that of 36 such routes it builds exactly two, both of them here. ' +
            'Now `ErrorResponse` with FILE_REQUIRED / FILE_EMPTY / SPATIAL_UPLOAD_TOO_LARGE ' +
            '(carrying size, limit and format as params) / UNSUPPORTED_FILE_TYPE, so the client ' +
            'composes its own sentence. The 413, 415 and the job poll\u2019s 404 change the same way ' +
            'and are the same decision. Cadastre-import was deliberately EXCLUDED \u2014 the phone ' +
            'does not upload cadastre files, so nobody meets those refusals, and an approval for ' +
            'one route is not an approval for the next. Owner authorised directly on 2026-10-11, ' +
            'asked because this file records the owner\u2019s approval rather than an agent\u2019s ' +
            'judgement.',
    },
    {
        kind: 'schema-removed',
        schema: 'AuthRegisterRequest',
        contractVersion: 3,
        pr: 1628,
        date: '2026-10-11',
        why:
            'It describes a request nobody can make. The route it was the body of, ' +
            'POST /api/auth/register, was RETIRED in #1379 and now 404s; the schema was left ' +
            'behind because `openapi-build.ts` registers components by walking the module ' +
            'namespace, so an exported-but-unimported schema publishes itself. Importers under ' +
            'src/: ZERO, and the orphan guard (#1438) has been pinning it as a known orphan ' +
            'ever since. The classifier\'s harm statement — "a client decoding it fails ' +
            'outright" — is true only of a client decoding a 404. Leaving it published is the ' +
            'inverse of #1370: there the wire had a field the spec lacked, so a client could ' +
            'not use something real; here the spec advertises something that does not exist, so ' +
            'a client can implement a call that cannot succeed. Owner authorised the removal ' +
            'directly on 2026-10-11, asked because this file records the owner\'s approval and ' +
            'not an agent\'s own judgement.',
    },
    {
        kind: 'enum-narrowed',
        schema: 'ParcelGeo',
        property: 'geometry.type',
        contractVersion: 3,
        pr: 1461,
        date: '2026-10-09',
        why:
            'Polygon cannot occur. The column is geometry(MultiPolygon, 4326) so PostGIS ' +
            'refuses one at write time, every write path in src/lib/db/geo.ts wraps the input ' +
            'in ST_Multi (11 occurrences), and zero write sites bypass that module — which ' +
            'geo-raw-sql-containment enforces. agrent-ios independently confirms it decodes ' +
            'MultiPolygon only, and this is a RESPONSE field, so the classifier\'s own harm ' +
            'statement ("a client still sending it is rejected") cannot apply. The declaration ' +
            'being narrowed landed hours earlier in #1455 and was never true of any response ' +
            'this server can produce.',
    },
    {
        kind: 'type-changed',
        schema: 'POST /api/auth/accept-terms -> 400',
        property: 'error',
        contractVersion: 3,
        pr: 1467,
        date: '2026-10-09',
        why:
            'The spec was wrong, not the server. src/app/api/auth/accept-terms/route.ts ' +
            'answers jsonResponse({ error: \'terms_not_accepted\' }, { status: 400 }) and ' +
            '{ error: \'terms_version_stale\', ... } — `error` is a bare string on every ' +
            'branch, and no code path on this route has ever built the rich ErrorResponse ' +
            'object the spec declared. So this narrows a DECLARATION to what the ' +
            'implementation already did; no response any client can receive changes shape. ' +
            'A generated client that typed `error` as an object was already mis-decoding ' +
            'every 400 from this route.',
    },
    {
        // No `property`: this is one decision about one envelope, and it
        // produces five findings (code, message, requestId, details, params).
        kind: 'property-removed',
        schema: 'POST /api/auth/accept-terms -> 400',
        contractVersion: 3,
        pr: 1467,
        date: '2026-10-09',
        why:
            'The same single fact as the type-changed entry above: `error` is a string here, ' +
            'so it has no sub-properties to remove. Each of the five was documented and ' +
            'never sent — a client reading error.code got undefined BEFORE this change, ' +
            'which is what makes the removal a correction rather than a withdrawal. ' +
            'Verified against the route rather than inferred from the request shape, after ' +
            'doing exactly that inference wrong on #1443 earlier today.',
    },
    {
        kind: 'property-removed',
        schema: 'GET /api/t/{tenantSlug}/grain/costs/defaults -> 200',
        property: 'overheads',
        contractVersion: 3,
        pr: 1641,
        date: '2026-10-11',
        why:
            'The route returns TWO disjoint shapes and the 200 declared one, so the spec told a ' +
            'reader something false for half the route\'s inputs: omit `commodity` and you get ' +
            '`{ overheads }`, send it and you get `{ commodity, lines }`. The 200 is now ' +
            '`z.union([CostDefaults, CropCostDefaults])`, which moves `overheads` from a ' +
            'top-level property into an `anyOf` member \u2014 hence `property-removed`. NO byte any ' +
            'caller receives changes: one that never sends `commodity` gets exactly what it got ' +
            'before. The break is codegen-only and there is no codegen consumer to break \u2014 no ' +
            '`openapi-typescript` in the tree, nothing imports generated API types, and ' +
            'agrent-ios reviewed #1611 and confirmed every response is a hand-written ' +
            '`Decodable`. The now-redundant `registry.register(\'CropCostDefaults\')` goes in the ' +
            'same change: the union makes the component reachable, and keeping both would leave ' +
            'two divergent copies of one shape. Owner authorised on 2026-10-11, having been ' +
            'shown the codegen measurement and the alternative of splitting the route into two ' +
            'paths \u2014 which would have needed an agrent-ios change and a deprecation window. ' +
            'Tracked as #1612 (closed); found by agrent-ios reviewing #1611 against its head rather than ' +
            'against my description of it.',
    },
    {
        kind: 'property-now-required',
        schema: 'SuspendAccount',
        property: 'reason',
        contractVersion: 3,
        pr: 1674,
        date: '2026-10-12',
        why:
            'A direct suspension now RECORDS its reason, so the route cannot accept a request ' +
            'without one. `POST /api/admin/moderation/suspensions` took an optional `reason` and ' +
            'DISCARDED the text: only `hasReason: true|false` reached `PlatformAuditLog`, under a ' +
            'comment correctly saying the rationale "belongs on `ModerationAction.rationale`, ' +
            'which is [encrypted]" — a comment describing a row this path never created. So a ' +
            'moderator typed a reason and nothing kept it, and a proactive suspension had no ' +
            'recorded justification at all. It is now the `rationale` of a PROACTIVE ' +
            '`ModerationAction` (`reportId: null`, which the schema anticipated in terms), ' +
            'encrypted at rest, and it is what an Art 17 statement of reasons is composed from. ' +
            'The caller population is ONE: a platform admin holding ' +
            '`PLATFORM_ADMIN_API_KEY`, which is the owner — there is no third-party ' +
            'integration and agrent-ios does not call admin routes. Owner ruling on #1667 ' +
            '(2026-10-12) is that a suspension carries a statement and "the moderator still ' +
            'writes the reason", so requiring it is the ruling rather than a side effect of it. ' +
            'The alternative — keeping it optional and writing an empty rationale — would put ' +
            'an unexplained decision in a legal record, which is the defect in the other ' +
            'direction. Found while implementing that ruling; the route\'s LOCAL `SuspendBody` ' +
            'and the published `SuspendAccount` schema are separate zod objects, so narrowing ' +
            'one left the other documenting the old contract until this change.',
    },
    {
        kind: 'schema-removed',
        schema: 'RestoredLogEntry',
        contractVersion: 3,
        pr: 2254,
        date: '2026-10-24',
        why:
            'Nothing can be restored any more. It was the response body of POST ' +
            '/api/t/{tenantSlug}/journal/{id}/restore, which this same PR RETIRES under the ' +
            'owner\'s «Кошче» ruling: the journal-entry DELETE is physical now, so there is no ' +
            'soft-deleted row for a restore to return. Importers under src/: ZERO — it existed ' +
            'only as that route\'s declared response, so the removal takes the schema and its ' +
            'single producer out together. That is the DIFFERENCE from the AuthRegisterRequest ' +
            'entry above, which was an orphan the spec kept publishing for a route retired ' +
            'hundreds of PRs earlier; here the spec never gets to advertise a restore response ' +
            'for a route that 404s, because both leave in one change. The classifier\'s harm ' +
            'statement — "a client decoding it fails outright" — needs a client: the only ' +
            'decoder was the phone\'s trash screen, and agrent-ios removed «Кошче» in its #413, ' +
            'MERGED 2026-10-23, so the client change landed BEFORE this removal rather than ' +
            'chasing it. The web decoder, DeletedJournalView.tsx, is deleted in this PR. The ' +
            'undo a farmer actually uses is now client-side and fires before the request is ' +
            'sent, so it needs no route and no schema. Owner authorised directly on 2026-10-24 ' +
            '— asked whether entry-level trash went too and ruled "everything deleted is gone" ' +
            '— recorded here because this file carries the owner\'s approval and not an ' +
            'agent\'s own judgement.',
    },
    {
        kind: 'property-removed',
        schema: 'FarmProfile',
        property: 'egn',
        contractVersion: 3,
        pr: 2257,
        date: '2026-10-24',
        why:
            'The column is gone, so the response has nothing to put there. Owner ruling ' +
            '2026-10-24: the product does not hold a Bulgarian national identity number. ' +
            'The migration overwrites every value with NULL and then drops the column, and ' +
            'the ДНЕВНИК cover prints ЕИК + УРН where the boxed ЕГН was.\n\n' +
            'The client population is KNOWN rather than assumed, which is the whole reason ' +
            'this is acknowledgeable. agrent-ios confirmed on 2026-10-24 that its current ' +
            'build (#414, TestFlight since 0.1.0) declares no `egn` property at all, so a ' +
            'missing key decodes fine; and that builds ≤13.1 declared `let egn: String?` ' +
            'with the synthesised decoder, where a missing key decodes to nil rather than ' +
            'failing. So no shipped build breaks on the absence — which is a stronger ' +
            'statement than "the field is optional", because an optional field can still be ' +
            'required by a hand-written decoder.\n\n' +
            'The REQUEST schema deliberately keeps `egn`, so this is a one-sided removal ' +
            'and `UpdateFarmProfileRequest` produces no finding. That is not an oversight: ' +
            '`UpdateFarmProfileSchema` ends in `.strip()`, so deleting the property would ' +
            'make zod discard an `egn` a client sent without a word, and a client that ' +
            'believes it stored a national identity number would be told it succeeded. It ' +
            'is refused with a coded 400 instead — conditionally, only for a non-null ' +
            'value, because the iOS editor PUTs every field on every save and #1352 records ' +
            'that an unconditional refusal on `eik` 400d every farm-profile save from the ' +
            'owner\'s phone.\n\n' +
            'Owner authorised the removal directly on 2026-10-24, asked as "all of it" — ' +
            'erase the values, drop the column, change what the cover prints, update the ' +
            'consent text — and recorded here because this file carries the owner\'s ' +
            'approval and not an agent\'s own judgement.',
    },
    {
        kind: 'type-changed',
        schema: 'TreatmentDefinitionLine',
        property: 'locationId',
        contractVersion: 3,
        pr: 2305,
        date: '2026-10-25',
        why:
            'The same shape as the #1467 entry above: this narrows a DECLARATION to what the '
            + 'implementation already did, so no response any client can receive changes. '
            + '`Parcel.locationId` is NOT NULL with a required relation to `Location`, and '
            + '`recordDiaryTreatment` keys its per-block grouping on it with no null check and no '
            + 'fallback bucket \u2014 which only works because the column is non-null: a parcel without '
            + 'a block could not be grouped, so it could not be recorded as a treatment at all. '
            + 'There is no orphan path either (the relation is `onDelete: Cascade`, and a '
            + 'soft-deleted parcel keeps its `locationId`), so no stored row can produce the null '
            + 'the spec admitted. A consumer sees strictly FEWER shapes than before, and nothing '
            + 'round-trips the field \u2014 the correction PUT carries '
            + '`parcels: [{parcelId, treatedAreaHa}]` and no `locationId`. '
            + 'Prompted by the agrent-ios session asking whether a real treatment could carry a '
            + 'null here, because it was about to write a branch for the case. That is the cost '
            + 'of a nullable-but-never-null field, and the type is where the answer belongs.',
    },
    // ── #3470 phase 3 — two ModuleKey values dropped ──────────────────
    //
    // FIVE findings, one decision, and unlike the 40 below these are
    // `enum-narrowed` on a LIVE schema rather than a schema that is gone: the
    // module list is still served, with two fewer members.
    {
        kind: 'enum-narrowed',
        schema: 'TenantModuleSettings',
        property: 'enabledModules[]',
        contractVersion: 3,
        pr: 3470,
        date: '2026-12-10',
        why: MODULE_KEY_NARROWING_WHY,
    },
    {
        kind: 'enum-narrowed',
        schema: 'TenantModuleSettings',
        property: 'allModules[]',
        contractVersion: 3,
        pr: 3470,
        date: '2026-12-10',
        why: MODULE_KEY_NARROWING_WHY,
    },
    {
        kind: 'enum-narrowed',
        schema: 'TenantModulesUpdateRequest',
        property: 'enabledModules[]',
        contractVersion: 3,
        pr: 3470,
        date: '2026-12-10',
        why: MODULE_KEY_NARROWING_WHY,
    },
    {
        kind: 'enum-narrowed',
        schema: 'TenantModulesUpdated',
        property: 'enabledModules[]',
        contractVersion: 3,
        pr: 3470,
        date: '2026-12-10',
        why: MODULE_KEY_NARROWING_WHY,
    },
    {
        kind: 'enum-narrowed',
        schema: 'AgDashboardPayload',
        property: 'enabledModules[]',
        contractVersion: 3,
        pr: 3470,
        date: '2026-12-10',
        why: MODULE_KEY_NARROWING_WHY,
    },
    // #3636 (owner, 2026-12-21): an owner's share is of a cadastral ИМОТ, not
    // of a field. Production held 0 LandOwner / LandOwnerShare rows; no client
    // read the field shape (the web page changed in this PR, the phone screens
    // were never built).
    ...([
        { kind: 'property-removed', schema: 'LandOwner', property: 'shares[].parcelId' },
        { kind: 'property-removed', schema: 'LandOwner', property: 'shares[].parcelName' },
        { kind: 'schema-removed', schema: 'ParcelOwners' },
        { kind: 'property-now-required', schema: 'PUT /api/t/{tenantSlug}/arenda/owners/{ownerId}/shares -> request', property: 'shares[].propertyId' },
    ] as const).map((f) => ({
        ...f,
        contractVersion: 3,
        pr: LAND_PROPERTY_PR,
        date: '2026-12-21',
        why: 'Owner ruling 2026-12-21: shares are of a cadastral имот, not a field; the register held no rows in production and no client read the field shape.',
    })),
    ...(['membership', 'user', 'provisioned'] as const).map((property) => ({
        kind: 'property-removed',
        schema: 'POST /api/org/{orgSlug}/members -> 201',
        property,
        contractVersion: 3,
        pr: SECURITY_REVIEW_PR,
        date: '2026-12-21',
        why: 'The operation issues an invite and adds nobody, so there is no membership, user or fan-out to report; the web screen is its only caller and moved with it.',
    })),
    {
        kind: 'property-now-required',
        schema: 'POST /api/auth/register/verify -> request',
        property: 'password',
        contractVersion: 3,
        pr: SECURITY_REVIEW_PR,
        date: '2026-12-21',
        why: 'The password is chosen by whoever holds the code, so it is sent with the code; the web sign-up is the only caller and moved with it.',
    },
    ...(['type-changed', 'property-removed'] as const).map((kind) => ({
        kind,
        schema: 'POST /api/integrations/webhooks/{provider} -> 429',
        contractVersion: 3,
        pr: SECURITY_REVIEW_PR,
        date: '2026-12-21',
        why: 'The receiver answers a sender over its budget in the same plain shape as its other refusals; only outside providers call it, and they read the status.',
    })),
    // ADR 0003 retired (owner, 2026-12-21): the bottom-bar hub trial was not
    // adopted, so its only write — PUT /api/account/nav-trial — is gone. Its
    // request body was read by nobody else; the route is `retired` in the
    // inventory, and `/api/auth/me` keeps `navTrialLayout` (always null) for
    // shipped iOS builds.
    {
        kind: 'schema-removed',
        schema: 'SetNavTrialLayoutRequest',
        contractVersion: 3,
        pr: 3745,
        date: '2026-12-21',
        why: 'Owner ruling 2026-12-21: the bottom-bar hub trial (ADR 0003) is retired and the bar stays; its layout-choice write has no purpose left, and the field shipped clients read stays on /api/auth/me as null.',
    },
    ...['OnboardingMetrics', 'OnboardingState', 'OnboardingStepAction'].map((schema) => ({
        kind: 'schema-removed',
        schema,
        contractVersion: 3,
        pr: 3924,
        date: '2026-12-28',
        why: 'Owner decision 2026-12-28: the old setup page is removed and these described its six routes, which are `retired` in the inventory. The page was their only caller: the iPhone app never implemented them.',
    })),
    ...ACCESS_REVIEW_RETIREMENT_SCHEMAS.map((schema) => ({
        kind: 'schema-removed',
        schema,
        contractVersion: 3,
        pr: 3484,
        date: '2026-12-10',
        why: ACCESS_REVIEW_RETIREMENT_WHY,
    })),
    ...PROCESSES_RETIREMENT_SCHEMAS.map((schema) => ({
        kind: 'schema-removed',
        schema,
        contractVersion: 3,
        pr: 3470,
        date: '2026-12-09',
        why: PROCESSES_RETIREMENT_WHY,
    })),
];

/** True when `entry` covers `finding`. */
export function acknowledges(
    entry: AcknowledgedBreakingChange,
    finding: { kind: string; schema?: string; property?: string },
): boolean {
    if (entry.contractVersion !== API_CONTRACT_VERSION) return false;
    if (entry.kind !== finding.kind) return false;
    if (entry.schema !== finding.schema) return false;
    // No `property` on the entry means "every property of this kind here".
    if (entry.property !== undefined && entry.property !== finding.property) return false;
    return true;
}

/** The findings no entry covers. */
export function unacknowledged<T extends { kind: string; schema?: string; property?: string }>(
    findings: readonly T[],
): T[] {
    return findings.filter(
        (f) => !ACKNOWLEDGED_BREAKING_CHANGES.some((entry) => acknowledges(entry, f)),
    );
}
