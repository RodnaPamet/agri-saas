/**
 * Structural index-coverage guardrail — the four-layer framework.
 *
 * ─── Why this file exists ───────────────────────────────────────────
 *
 * This REPLACES two ad-hoc tests (`list-query-indexes.test.ts` and
 * `task-list-query-indexes.test.ts`). Those tests pinned a hand-listed
 * set of composite indexes to specific migration files. They had two
 * structural weaknesses:
 *
 *   1. They were coupled to migration filenames. A schema cleanup that
 *      reshaped a migration could false-fail or false-pass.
 *   2. They covered ONLY the indexes a human remembered to list. A new
 *      tenant-scoped model, or a new foreign key, was invisible to
 *      them — the guardrail did not grow with the schema.
 *
 * This framework fixes both. It reads the LIVE schema (via the
 * structured parser in `tests/helpers/prisma-schema-models.ts`),
 * never a migration file, and it has two AUTOMATIC layers that derive
 * their coverage from the schema itself — every current AND future
 * tenant model / foreign key is checked with zero maintenance.
 *
 * ─── The four layers ────────────────────────────────────────────────
 *
 *   Layer A — tenant-scoped models must be tenant-indexed.   [AUTO]
 *     Every model with a `tenantId` scalar field must have `tenantId`
 *     as the FIRST element of some `@@index` / `@@unique` / `@@id`.
 *     Postgres uses the leftmost prefix of a composite index, so a
 *     tenantId-leading index makes every per-tenant query efficient.
 *
 *   Layer B — foreign-key scalar fields must be indexed.     [AUTO]
 *     Every scalar FK column (the `fields: [...]` side of a
 *     `@relation`) must LEAD some index/uniqueness construct, so the
 *     reverse lookup ("rows pointing at parent X") is not a seq scan.
 *     `tenantId` is skipped here — Layer A owns it.
 *
 *   Layer C — curated composite-index registry.            [CURATED]
 *     A reviewed list of multi-column indexes that back specific list
 *     filter + sort shapes. Each entry is asserted to exist EXACTLY
 *     (order-sensitive) in the live schema. This is the home for the
 *     indexes the two retired tests guarded.
 *
 *   Layer C-completeness — the forcing function.            [AUTO]
 *     Scans `src/app-layer` for `.findMany(` calls, maps the accessor
 *     to a model, and asserts every tenant-scoped model that is
 *     `findMany`'d somewhere is EITHER in the Layer C registry OR in
 *     an explicit "tenant-index is sufficient" map. A NEW list query
 *     on a NEW model that is in neither map fails the test — the
 *     author is forced to triage that model's indexes.
 *
 * ─── How the baselines ratchet ──────────────────────────────────────
 *
 * Layers A and B carry exempt maps (`TENANT_INDEX_EXEMPT`,
 * `FK_INDEX_EXEMPT`). Every entry has a written reason. The exempt
 * maps encode TODAY's reality — they are a baseline, not a target.
 * The direction of travel is toward zero: when a real index lands for
 * an `R_TODO_INDEX` entry, that entry is deleted in the same diff.
 * A NEW violation that is not in the exempt map fails the test.
 *
 * ─── Registry integrity ─────────────────────────────────────────────
 *
 * Every model name mentioned in any map MUST resolve to a real parsed
 * model. A typo or a model rename trips the integrity test loudly,
 * rather than silently making an exemption a no-op.
 */
import {
    parseSchemaModels,
    leadingIndexedFields,
    type SchemaModel,
} from '../helpers/prisma-schema-models';
import * as fs from 'fs';
import * as path from 'path';

import { collectSourceFiles } from '../helpers/collect-files';

const REPO_ROOT = path.resolve(__dirname, '../..');
const APP_LAYER_DIR = path.join(REPO_ROOT, 'src/app-layer');

const MODELS = parseSchemaModels();
const MODEL_BY_NAME = new Map<string, SchemaModel>(
    MODELS.map((m) => [m.name, m]),
);

// ─────────────────────────────────────────────────────────────────────
// LAYER A — tenant-scoped models must be tenant-indexed.
// ─────────────────────────────────────────────────────────────────────
//
// Every model with a `tenantId` scalar field must have `tenantId` as a
// LEADING indexed column. `leadingIndexedFields()` (the shared parser
// helper) recognises ALL the ways that happens:
//   - `tenantId` is the first element of an `@@index` / `@@unique` /
//     `@@id`, OR
//   - `tenantId` itself carries a field-level `@id` / `@unique` (a
//     singleton config row that is 1:1 with its tenant — e.g.
//     BillingAccount, TenantSecuritySettings, TaskKeySequence).
// All of those create a tenantId-leading index Postgres uses for every
// per-tenant query.
//
// This map is the escape hatch for a GENUINE exception — a tenant
// model that deliberately has no tenant-leading index. It is empty:
// every tenant-scoped model today is correctly tenant-indexed. A new
// entry here is a real design decision and must carry a written reason
// (a missing index is a bug — add `@@index([tenantId, ...])` instead).

const TENANT_INDEX_EXEMPT: Record<string, string> = {};

// ─────────────────────────────────────────────────────────────────────
// LAYER B — foreign-key scalar fields must be adequately indexed.
// ─────────────────────────────────────────────────────────────────────
//
// `fkAdequatelyIndexed()` (see the helper above) treats a FK as
// covered if EITHER it LEADS an index/uniqueness construct, OR — on a
// tenant-scoped model — it is the second column of a
// `[tenantId, fk, ...]` composite. The schema's deliberate convention
// is the latter: every repository query carries `tenantId`, so a
// `[tenantId, fk]` composite serves the universal
// `WHERE tenantId = ? AND fk = ?` reverse lookup. Layer B does NOT
// flag those — flagging a correctly-indexed FK would be a guardrail
// that cries wolf.
//
// The baseline below records the FKs that are genuinely NOT indexed
// (neither leading, nor in a tenant composite). Every entry is honest,
// one of four reason classes:
//
//   R_ACTOR        — audit-trail actor FK (createdBy / approvedBy /
//                    deletedBy / …). Never list-queried "by actor";
//                    the rare admin lookup tolerates a seq scan.
//   R_ONE_TO_ONE   — 1:1 pointer; the FK is never reverse-queried.
//   R_REVERSE_RARE — reverse lookup exists but is low-frequency;
//                    a sequential scan is acceptable for now.
//   R_CHILD_VIA_PARENT — child rows always loaded via a parent
//                    include, never by a bare FK scan.
//
// Ratchet direction: toward zero. An exemption is deleted the moment
// the FK gets a real index — the "no stale entries" test enforces it.
// (The 8 genuine index gaps this layer first surfaced were closed by
// migration 20260521120000_perf_fk_reverse_lookup_indexes.)

const R_ACTOR =
    'audit-trail actor FK (who created / changed / approved the row) — never list-queried in the "by actor" direction; the rare admin lookup tolerates a sequential scan. Ratchet target: index only if an actor-scoped list view ships.';
const R_ONE_TO_ONE =
    '1:1 pointer column — the FK is never reverse-queried (there is no "rows for parent X" list view for this relation).';
const R_REVERSE_RARE =
    'reverse lookup exists but is a low-frequency admin / background query — a sequential scan is acceptable today. Ratchet target: add an index if the reverse direction becomes a hot UI path.';
const R_CHILD_VIA_PARENT =
    'child rows are always loaded through the parent record\'s include (the parent FK is already indexed), never by a bare scan on this FK.';

const FK_INDEX_EXEMPT: Record<string, string> = {
    'AuditLog.userId': R_ACTOR,
    'OrgAuditLog.actorUserId': R_ACTOR,
    'OrgAuditLog.targetUserId': R_ACTOR,
    'OrgInvite.invitedById': R_ACTOR,
    'TenantApiKey.createdById': R_ACTOR,
    'TenantMembership.invitedByUserId': R_ACTOR,
    'Account.userId': R_ACTOR,
    'AuthSession.userId': R_ACTOR,
    'TenantInvite.invitedById': R_ACTOR,
    'ReminderHistory.evidenceId': R_REVERSE_RARE,
    'IntegrationExecution.connectionId': R_REVERSE_RARE,
    'Task.createdByUserId': R_ACTOR,
    'Task.reviewerUserId': R_ACTOR,
    'TaskComment.createdByUserId': R_ACTOR,
    // Same column, same kind of row, same answer as its TaskComment
    // sibling above: nothing lists a person's notes, and the erasure path
    // pseudonymises the User row rather than deleting it, so even the
    // cascade direction is not a hot path.
    'ParcelComment.createdByUserId': R_ACTOR,
    'TaskWatcher.userId': R_ACTOR,
    'Asset.ownerUserId': R_ACTOR,
    'Evidence.fileRecordId': R_ONE_TO_ONE,
    'FileRecord.uploadedByUserId': R_ACTOR,
    'EvidenceReview.reviewerId': R_ACTOR,

    // ─── Agriculture (Feature 1 — spray-prescription map) ───
    // Actor FKs — same R_ACTOR rationale as every createdBy/owner/
    // completedBy reference above.
    'Item.createdByUserId': R_ACTOR,
    'Location.ownerUserId': R_ACTOR,
    'Location.createdByUserId': R_ACTOR,
    'OperationParcel.completedByUserId': R_ACTOR,
    // Catalog / file references — reverse lookups are not Feature-1 query
    // paths (access leads with [tenantId, …] / [tenantId, taskId]).
    'Item.defaultUnitId':
        'Feature 1 — Unit is a small global catalog; "items using unit X" is not a hot path. Revisit with the Phase 2 inventory module.',
    'Location.spatialFileId':
        'Feature 1 — near 1:1 to the original uploaded FileRecord; the reverse direction is never list-queried.',
    'OperationParcel.productItemId':
        'Feature 1 — "operations using product X" is deferred to the Phase 2 inventory ledger; per-job access is via [tenantId, taskId].',
    'OperationParcel.doseUnitId':
        'Feature 1 — Unit is a small global catalog; reverse lookup not on a hot path.',
    // ─── Inventory ledger (Phase 1) ───
    'InventoryLot.unitId':
        'Phase 1 — Unit is a small global catalog; the lot unit is read via the parent include, never reverse-scanned ("lots in unit X").',
    'StockTransaction.unitId':
        'Phase 1 — Unit is a small global catalog; the movement unit is read via the parent include, never reverse-scanned.',
    'StockTransaction.actorUserId': R_ACTOR,
    'LotLink.actorUserId': R_ACTOR,
    'LogEntry.createdByUserId': R_ACTOR,
    'AssetMaintenance.createdByUserId': R_ACTOR,
    // ─── Field Journal ───
    // LogEntryFile.fileRecordId — the photo/document link is always read
    // through the parent LogEntry's `files` include (LogEntry.getById),
    // never reverse-scanned "which entries reference file X"; the
    // [logEntryId, fileRecordId] @@unique + [tenantId, logEntryId] index
    // serve the only access paths. FileRecord has no [id, tenantId]
    // barrier so this is a simple FK.
    'LogEntryFile.fileRecordId': R_CHILD_VIA_PARENT,
    // ─── Knowledge Base ───
    'KnowledgeArticle.ownerUserId': R_ACTOR,
    'KnowledgeArticleVersion.createdById': R_ACTOR,
    // ─── Enterprise-grain — the cost register ───
    // plantingId / seasonId are covered by their own [tenantId, fk]
    // composites (Layer B's tenant-composite rule) — only the actor FK
    // needs an exemption here.
    'CostEntry.createdByUserId': R_ACTOR,
};

// ─────────────────────────────────────────────────────────────────────
// LAYER C — curated composite-index registry.
// ─────────────────────────────────────────────────────────────────────
//
// Multi-column indexes that back specific list-page filter + sort
// shapes. Every entry is asserted to exist EXACTLY (order-sensitive)
// in the live schema.
//
// This is the MERGE of the two retired tests
// (`list-query-indexes.test.ts` + `task-list-query-indexes.test.ts`).
// Their exact fields + justifications are preserved verbatim. Unlike
// the retired tests, this checks the LIVE schema only — it is
// decoupled from migration filenames.
//
// Adding an index here: it must reflect a real filter/sort path in a
// list usecase. Removing one: do it only alongside removing the
// corresponding filter, and explain the replacement in the PR.

interface CompositeIndex {
    /** PascalCase model name. */
    model: string;
    /** Field list in declaration order — matches the @@index([...]) line. */
    fields: string[];
    /** The filter / sort path that justifies this index. */
    justification: string;
}

const LIST_QUERY_INDEXES: readonly CompositeIndex[] = [
    // ── AssistantTurn (the conversation window, #2671a) ─────────────
    {
        model: 'AssistantTurn',
        fields: ['tenantId', 'conversationId', 'createdAt'],
        justification:
            "TWO findMany queries share this composite, and the second arrived in #2671 after this entry was written — so 'loadWindow is the only findMany on this model' is no longer true and is corrected here rather than left standing. (a) `loadWindow`: `WHERE tenantId = ? AND conversationId = ? ORDER BY createdAt DESC` capped at MAX_WINDOW_TURNS (6). (b) the extraction sweep: the same two equality predicates plus `role = 'user'`, ORDER BY createdAt ASC, capped at MAX_TURNS — `role` is deliberately NOT in the index, because with two values it eliminates about half a conversation's rows after an already-bounded seek and would widen every write for no useful selectivity. All three columns are in the index in query order — equality, equality, then the sort key — so the window is an index scan of six rows however long the conversation gets, which is the property that matters: turns accumulate for the life of the account (nothing prunes them, by the owner's 2026-11-01 ruling that every exchange is kept) while the read stays bounded. The composite was already in the schema from #2683, written for this query before it existed; this entry is the triage it was waiting for. The sibling @@index([tenantId, conversationId]) is Layer B's FK cover and is a prefix of this one, so it costs nothing extra to keep. The sweep also cannot batch its read across farms, which is a KEY problem rather than a query-shape one: `content` is encrypted under the per-tenant DEK, so the read must happen inside that tenant's context. Recall over the whole history (#2695) will be a DIFFERENT shape — text or date search across conversations rather than one conversation's tail — and wants its own entry rather than a claim that this index serves it.",
    },
    // ── EpordNotice (the farm's ЕПОРД notices — #3620) ─────────────
    {
        model: 'EpordNotice',
        fields: ['tenantId', 'startAt'],
        justification:
            "`listEpordNotices` is the only findMany: `WHERE tenantId = ? AND startAt >= ? ORDER BY startAt ASC`, take 50. Both columns are in the index in query order — equality, then the range AND the sort key — so the list is an index range scan however many seasons of notices a farm keeps.",
    },
    // ── MachinePosition (one machine, one day — #2948 stage 3) ─────
    {
        model: 'MachinePosition',
        fields: ['tenantId', 'assetId', 'recordedAt'],
        justification:
            "`listDayPositions` is the read `/machines/{assetId}/track` serves: `WHERE tenantId = ? AND assetId = ? AND recordedAt >= ? AND recordedAt < ? ORDER BY recordedAt ASC`, take MAX_POSITIONS_PER_DAY + 1. All three columns are in the index in query order — equality, equality, then the range AND the sort key — so a day is an index range scan however much history the table holds. That property is the whole reason the composite exists, and VOLUME is why it matters more here than on most models: a tracker reporting every 30 s writes ~2,900 rows per machine per day, so a ten-machine farm writes ~29k a day and ~870k a month. The sibling @@index([assetId, recordedAt]) is the same shape without the tenant prefix and is kept because the ingest path resolves an asset from a tracker before it has a tenant in hand; @@index([recordedAt]) alone serves the retention SWEEP, which deletes by age across the whole table and cannot use either composite, since both lead with an asset. Three indexes because there are three genuinely different reads. `latestPositions` does NOT use this entry: it is a raw `DISTINCT ON (assetId) id` under the same tenant predicate followed by a primary-key `findMany`, so its second half is a PK lookup and its first is served by the same prefix.",
    },
    // ── FarmIdentityClaim (the P3.9 staff review queue) ─────────────
    {
        model: 'FarmIdentityClaim',
        fields: ['status', 'createdAt'],
        justification:
            "listFarmClaims is the platform review queue: `WHERE status = 'PENDING' ORDER BY createdAt ASC`, and CROSS-tenant — a reviewer looks at every farm, and a collision is by definition two tenants. So `tenantId` does NOT lead here, unlike every other entry in this list: it is a column the query never mentions. `status` is the equality predicate, `createdAt` the sort key.",
    },
    // ── AssistantConversation («Какво помни асистентът», #2695) ────
    {
        model: 'AssistantConversation',
        fields: ['userId', 'deletedAt', 'lastTurnAt'],
        justification:
            "listPastConversations is the person's own history: `WHERE userId = ? AND deletedAt IS NULL ORDER BY lastTurnAt DESC`, capped at CONVERSATION_LIST_LIMIT. `userId` LEADS and `tenantId` is absent — the only entry in this list where a tenant column is deliberately not the prefix on a tenant-scoped model, and the owner's scope is why: \"all exchanges from all sessions with a user\" spans every farm that person belongs to, so a tenantId-leading index cannot serve the read at all. `deletedAt` is second because it is the equality term (IS NULL) and `lastTurnAt` third as the sort key. The sibling @@index([extractedAt, lastTurnAt]) serves the extraction sweep, which is a different question (every farm's idle conversations rather than one person's), and @@index([tenantId, userId, lastTurnAt]) serves #2694's per-farm resolver — three indexes because there are three genuinely different reads, not three spellings of one.",
    },
    // ── FarmDocument («Документи», #2495) ──────────────────────────
    {
        model: 'FarmDocument',
        fields: ['tenantId', 'createdAt'],
        justification:
            "listFarmDocuments is the whole library read: `WHERE tenantId = ? ORDER BY createdAt DESC`, capped at DOCUMENT_PAGE_SIZE + 1. `createdAt` is the sort key, so it leads the non-tenant half. Tombstones are deliberately NOT filtered out — a purged row is the only record the document existed — so there is no status predicate for the index to carry, and `@@index([tenantId, purgedAt])` beside it serves the retention sweep rather than this list.",
    },
    // ── LotDocument (files linked to a lot) ─────────────────────────
    {
        model: 'LotDocument',
        fields: ['tenantId', 'lotId', 'createdAt'],
        justification:
            'listLotDocuments reads one lot\'s links, newest first, capped at 101; readTraceDocuments reads `lotId IN (…)` for every lot of a trace, the traced one on its own first, capped at 501. `[tenantId, documentId, createdAt]` beside it serves the newest link of each row in the library list and before a deletion.',
    },
    // ── CostEntry (the /grain/costs entry surface) ──────────────────
    {
        model: 'CostEntry',
        fields: ['tenantId', 'incurredOn'],
        justification:
            "listCostEntries' default shape — tenant-scoped, newest-incurred-first. `incurredOn` is the sort key, so it leads the non-tenant half.",
    },
    {
        model: 'CostEntry',
        fields: ['tenantId', 'itemId'],
        justification:
            'The product surface reads its own purchases — GET /grain/costs?itemId=… and the lot-detail panel. Its own composite, like every other domain link on this table.',
    },
    {
        model: 'CostEntry',
        fields: ['tenantId', 'category', 'incurredOn'],
        justification:
            'The category facet applied to that same sort — the only facet the list ships (a date facet needs a filter type that does not exist yet).',
    },
    // ── Parcel history (the archive) ─────────────────────────────────
    {
        model: 'ParcelCropSeason',
        fields: ['tenantId', 'parcelId', 'year'],
        justification:
            "getParcelHistory reads one parcel's archive newest-harvest-first. `year` is the sort key and follows the parcel filter, so it leads the non-tenant half after `parcelId`.",
    },
    {
        model: 'ParcelCropSeason',
        fields: ['tenantId', 'year', 'cropType'],
        justification:
            'The rotation question across the farm — which parcels grew what in a given year. Sorted by year first because that is the filter; cropType is the grouping.',
    },
    {
        model: 'ParcelWeedObservation',
        fields: ['tenantId', 'parcelId', 'observedAt'],
        justification:
            "getParcelHistory reads one parcel's observations newest-first. Same shape as the crop archive above, with the observation date as the sort key.",
    },
    {
        model: 'ParcelSoilAnalysis',
        fields: ['tenantId', 'parcelId', 'sampledOn'],
        justification: "getParcelHistory reads one parcel's laboratory reports, the newest sample first (#4012).",
    },
    // ── Asset (machine register, since the Equipment merge) ─────────
    {
        model: 'Asset',
        fields: ['tenantId', 'type', 'status'],
        justification:
            'listMachines / validMachineIds filter tenantId + type IN (machine-shaped) + status != RETIRED — the equipment-picker query that `Equipment` used to serve.',
    },
    // ── Evidence (from list-query-indexes.test.ts) ──────────────────
    {
        model: 'Evidence',
        fields: ['tenantId', 'status'],
        justification: 'EvidenceListFilters.status',
    },
    {
        model: 'Evidence',
        fields: ['tenantId', 'type'],
        justification: 'EvidenceListFilters.type',
    },
    // ── Task (from task-list-query-indexes.test.ts) ─────────────────
    {
        model: 'Task',
        fields: ['tenantId', 'priority', 'createdAt'],
        justification:
            // The default sort stopped being this index's reason on 2026-10-09:
            // `WorkItemRepository.list()` now orders by CURSOR_ORDER_BY
            // ([{ createdAt: 'desc' }, { id: 'desc' }]), which the
            // [tenantId, createdAt] index already covers. The index stays
            // because the FILTER still uses it — `where.priority` is a
            // [tenantId, priority] prefix match — and that is now the whole of
            // its justification. Named precisely so the next reader does not
            // find a sort that no longer exists.
            'TaskListFilters.priority (where.priority) — a [tenantId, priority] prefix match. NOT the default sort, which is CURSOR_ORDER_BY and is served by [tenantId, createdAt].',
    },
    {
        model: 'Task',
        fields: ['tenantId', 'dueAt', 'status'],
        justification:
            "due='overdue' / due='next7d' filter: dueAt range AND status NOT IN (TERMINAL_*)",
    },
    // ── TaskLink (from task-list-query-indexes.test.ts) ─────────────
    {
        model: 'TaskLink',
        fields: ['tenantId', 'entityType', 'entityId'],
        justification:
            'WorkItemRepository.list() linkedEntityType+linkedEntityId reverse-lookup; and '
            + 'TaskLinkRepository.listTaskIdsByParcel (#2463), which filters the same three '
            + 'columns to find every task linked to one parcel — the index already covered it',
    },
    // ── Enterprise-grain (Contract + YieldRecord list filters) ──────
    {
        model: 'Contract',
        fields: ['tenantId', 'status'],
        justification: 'listContracts status filter',
    },
    {
        model: 'YieldRecord',
        fields: ['tenantId', 'seasonId'],
        justification: 'listYieldRecords season filter',
    },
    // ── The PERSON-scoped push (#2987) ──────────────────────────────
    //
    // The one entry on this list whose leading column is NOT `tenantId`, and
    // that is the whole reason it is here. `sendApnsToPerson`,
    // `sendWebPushToPerson` and `resolvePersonDelivery` read this table by
    // `userId` ACROSS farms, because a channel mention and a direct message
    // have no farm to narrow by — and both pre-existing indexes
    // (`@@unique([tenantId, userId, endpoint])`, `@@index([tenantId, userId,
    // platform])`) lead with `tenantId`, so none of the three was served by
    // anything. A sequential scan on the response path of a channel post, on
    // a table that grows with every device of every user.
    //
    // Found by THIS layer rather than by me: the new `findMany` forced a
    // triage, and the triage is what surfaced that the leading column was
    // wrong for the new reader.
    {
        model: 'PushSubscription',
        fields: ['userId', 'platform'],
        justification:
            'the person-scoped push reads by userId across farms; both other '
            + 'indexes lead with tenantId, so nothing served it',
    },
];

// ─────────────────────────────────────────────────────────────────────
// LAYER C-completeness — "tenant-index is sufficient" map.
// ─────────────────────────────────────────────────────────────────────
//
// Every tenant-scoped model that is `findMany`'d somewhere in
// `src/app-layer` MUST appear EITHER in `LIST_QUERY_INDEXES` above
// OR in this map. A new `findMany` on a model in neither map fails
// the Layer C-completeness test — the author is forced to triage
// whether that model's list query needs a composite index.
//
// An entry here is the explicit assertion "this model's list query
// is fully covered by Layers A + B — its `findMany`s filter only by
// `tenantId` plus a leading-indexed FK / status column, so no
// curated composite index is needed."

const LIST_MODELS_TENANT_INDEX_SUFFICIENT: Record<string, string> = {
    FarmClaimRegisterEntry:
        "`WHERE claimId IN (…)`, one page of the staff claim queue: the unique index on claimId.",
    UserMfaEnrollment:
        "Read for ONE person's verified factors across the farms they owe (#3792) — "
        + "`WHERE userId = ? AND tenantId IN (…) AND type = 'TOTP'`, the leading prefix of "
        + "@@unique([userId, tenantId, type]), bounded by the person's own farms.",
    // ─── Landscape features (#3575, #3583) ───
    LandscapeFeature:
        "Read one parcel's features at a time — `WHERE tenantId = ? AND parcelId = ? AND status <> 'DELETED'` — "
        + "which @@index([tenantId, parcelId]) serves directly: equality on both leading columns. A field holds "
        + "tens of features, so the status filter runs over a handful of rows and needs no index of its own.",
    // ─── The person-scoped delivery decision (#2987) ───
    UserNotificationPreference:
        "This entry does NOT make the usual claim, and saying so is the point: `resolvePersonDelivery` "
        + "does not filter by tenantId at all. It reads `WHERE userId = ?` ACROSS farms, because a "
        + "channel mention and a direct message have no farm — the per-farm rows are then unioned to "
        + "the STRICTEST preference, which is the policy that needs all of them. That read is served "
        + "exactly by the index behind @@unique([userId, tenantId]): `userId` LEADS it, so it is an "
        + "index scan however many farms a person belongs to. It is in THIS map rather than "
        + "LIST_QUERY_INDEXES for `ParcelIndexReading`'s reason — that layer calls hasExactBlockIndex, "
        + "which reads @@index blocks only, so an entry there would force a second @@index on columns a "
        + "unique already covers: the same B-tree twice, widening every write for nothing. The unique "
        + "is not an index added for this read; it is the correctness constraint that makes one "
        + "preference per person per farm, and the read shape happening to lead with the same column "
        + "is why no further index is wanted. Unbounded by `take` deliberately: the row count is the "
        + "number of farms one person belongs to, which the JWT membership cap already bounds at 50.",

    // ─── Satellite history (#2837) — stored per-pass index readings ───
    ParcelIndexReading:
        "storedIndexReadings is the ONLY findMany on this model: `WHERE tenantId = ? AND parcelId = ? AND acquiredOn >= ? ORDER BY acquiredOn ASC`, take:400. Served exactly by the index behind @@unique([tenantId, parcelId, acquiredOn]) — equality, equality, then the range and the sort key, in query order — so it is an index scan however many years of passes accumulate. It is in THIS map rather than LIST_QUERY_INDEXES because that layer calls hasExactBlockIndex, which reads @@index blocks only (blockUniques are parsed separately and not consulted), so an entry there would force a second @@index on the same three columns: the same B-tree twice, widening every write for nothing. The unique is not an index added for the read — it is the correctness constraint that makes the write an idempotent upsert, one row per parcel per acquisition day, and the read shape happening to match it exactly is why no further index is wanted. take:400 bounds it against a corrupt coverage watermark rather than against the window, which is already capped at HISTORY_MAX_DAYS (120 days, ~24-48 passes).",
    // ─── Machine tracking (#2948 stage 3b) — a task's machines ───
    TaskAsset:
        "`listTaskLocatableAssets` is the only findMany on this model: `WHERE tenantId = ? AND taskId = ? AND <asset is locatable> ORDER BY assetId ASC`, take TASK_ASSET_CAP (100). Served by the index behind @@unique([taskId, assetId]) — `taskId` LEADS it, so the equality is a seek and `assetId` is the sort key immediately after, in query order. It is in THIS map rather than LIST_QUERY_INDEXES for `ParcelIndexReading`'s reason: that layer calls hasExactBlockIndex, which reads @@index blocks only and does not consult blockUniques, so an entry there would force a second B-tree over the same two columns and widen every write for nothing. The unique is not an index added for this read — it is the correctness constraint that one machine appears on a task once. `tenantId` in the `where` is the repository layer's defence in depth rather than the selective term; a task id is already unique across the deployment. The nested `asset` filter resolves against Asset's own indexes, and the name ordering the caller wants is applied IN MEMORY over at most 100 rows, because a task uses a tractor and an implement rather than a fleet.",
    // ─── Machine tracking (#2948 stage 3) — the three bounded reads ───
    MachineTracker:
        "`liveTrackerAssetIds` is the only findMany on this model: `WHERE tenantId = ? AND assetId IN (ids) AND removedAt IS NULL`, selecting { assetId } only, take MACHINE_FLEET_CAP (500). Served by @@index([tenantId, assetId]) — equality then the IN, in query order. `removedAt` is deliberately NOT in that index: it is a two-state predicate (live vs pulled) that eliminates almost nothing after an already-bounded seek, and a farm has at most a handful of replaced boxes per machine, so including it would widen every write for no useful selectivity. The IN list cannot grow open-ended — it is the fleet's own asset ids, themselves capped at 500 by the query that produced them. The sibling @@index([tenantId, removedAt]) belongs to a different question (\"which boxes are live across the farm\") and is not read by this query.",
    MachineTelematicsLink:
        "`liveTelematicsProviders` is the only findMany on this model: `WHERE tenantId = ? AND assetId IN (ids) AND removedAt IS NULL ORDER BY installedAt ASC, id ASC`, take MACHINE_FLEET_CAP (500). The filter is served by @@index([tenantId, assetId]); the SORT is on a non-indexed column and that is deliberate rather than an oversight. The partial unique index `one_live_claim_per_machine` already permits at most ONE live link per asset, so the ordering is over a set of ~1 row per asset and exists only so a duplicate that the index is meant to make impossible would still resolve to a STABLE provider rather than to whichever row the planner returned first. An index for a sort over one row per key is an index that buys nothing and widens every write — the same reasoning that keeps `removedAt` out of its sibling above.",
    // ─── Machine tracking (#2948 stage 5) — the stored departure verdict ───
    MachineAreaState:
        "The prior-verdict prefetch in `machine-area-alert` is the only findMany on this model: `WHERE assetId IN (ids)`, selecting { assetId, outside, evaluatedAt }, no sort. Served exactly by the index behind @@unique([assetId]) — one seek per id, and the whole projection is in that B-tree's table rows with nothing to re-sort. It is in THIS map rather than LIST_QUERY_INDEXES for `ParcelIndexReading`'s reason: that layer calls hasExactBlockIndex, which reads @@index blocks only and never consults blockUniques, so an entry there would force a second B-tree over `assetId` and widen every write for nothing. The unique is not an index added for the read — it is the correctness constraint that a machine has ONE current verdict, which is also what makes the upsert in pass 1 idempotent. There is deliberately NO `tenantId` in the where: the job runs privileged across every farm with a recent fix, and the IN list is the targets it already derived from `MachinePosition`, so it is bounded by the number of machines that reported in the last 30 minutes rather than by anything open-ended. The two sibling indexes — @@index([tenantId]) and @@index([tenantId, outside]) — answer a different question (\"which of this farm's machines are away\") and are not read by this query.",
    WorkedParcel:
        "`listWorkedParcels` is the only findMany on this model: `WHERE tenantId = ? AND assetId = ? AND date = ? ORDER BY minutesWorked DESC, parcelId ASC`, take WORKED_PARCEL_CAP (500). All three filter terms are EQUALITY and all three are in @@index([tenantId, assetId, date]) in query order, so the seek is exact. The sort is on a non-indexed column over a set that equality on all three columns has already reduced to one machine's parcels for one calendar day — bounded in practice by how many parcels a machine can work in a day (single digits) and in the worst case by the farm's parcel count, not by the table, which grows for ever because these rows are what SURVIVE the 30-day position sweep. @@unique([assetId, parcelId, date]) is the idempotence of the nightly upsert rather than an index added for this read, and `@@index([tenantId, date])` serves the farm-wide day question that stage 3 does not yet ask.",
    // ─── Public profile (P6.6) — is this public address free? ───
    FarmBrand:
        "suggestFreeHandles findMany filters `handle IN (candidates)` across ALL tenants (deliberately unscoped, under runWithoutRls({ reason: 'farm-handle-availability' }) — the handle namespace is global and under the asker's own context every name would look free) and selects only { handle }. Served by the index behind `handle String? @unique`, where `handle` is the leading and only column, so the IN is an index scan. The list is bounded at MAX_HANDLE_SUGGESTIONS (3) by `suggestHandles` before the query runs, and the candidates are derived strings the caller already holds rather than user-supplied — so this cannot become an open-ended IN. Every other read on this model is a findFirst on the @unique tenantId.",
    // ─── Exchange — the seller-side module opt-out list ───
    TenantModuleSettings:
        "ExchangeRepository.listTenantIdsWithModuleDisabled findMany filters `NOT (enabledModules has 'EXCHANGE')` across ALL tenants (deliberately unscoped — it answers \"who opted out?\" for the cross-tenant marketplace feed) and selects only { tenantId }, take:1000. No index helps: a NOT-contains over an enum[] cannot use a GIN index, and the predicate is anti-selective by nature. It stays cheap because a row exists ONLY for a tenant that customised its module list — the table is one row per customising tenant, not one per tenant. If it ever grows past the take, the fix is a denormalised flag on ExchangeListing, not an index here. Every other read on this model is a findUnique on the @unique tenantId.",
    // ─── News "For You" — per-user interest keywords ───
    UserInterest:
        "getUserInterests findMany filters by (tenantId, userId), orders by keyword asc, take:20 — covered by @@index([tenantId, userId]); the keyword sort runs in memory over a user's capped-at-20 self-service interest set. No open-ended filter; PUT-replace clears + createMany on the same (tenantId, userId) scope.",
    // ─── Land administration (roadmap 2/3) — parcel lease register ───
    ParcelLease:
        'listParcelLeases findMany filters by (tenantId, parcelId, deletedAt) — covered by @@index([tenantId, parcelId]); the endDate/createdAt orderBy runs over a parcel\'s handful of leases (take:100), no separate composite needed. listTenantLeases (Rent page, roadmap 3/3) is the tenant-wide register — filters (tenantId, deletedAt) with an optional parcel.locationId relation filter, orders by endDate/createdAt, take:500 — served by @@index([tenantId, endDate]) (the same index the rent-roll expiry scan uses); the createdAt tiebreak sorts a tenant\'s bounded lease set in memory.',
    // ─── Grain fulfilment — delivery ledger against a contract ───
    GrainDelivery:
        'listContractDeliveries findMany filters by (tenantId, contractId, deletedAt), orders by deliveredAt desc, take:500 — covered by @@index([tenantId, contractId]); a contract fills in a handful of loads so the date sort runs over a tiny set. The rollups do NOT findMany: delivered-to-date is one groupBy([contractId]) over an id set (same index), and the delivery-window sweep groups by contractId across the batch it already scanned.',
    // ─── Rent roll — lease settlement leg ───
    LeasePayment:
        'listLeasePayments findMany filters by (tenantId, leaseId, deletedAt), orders by paidAt/createdAt desc, take:200 — covered by @@index([tenantId, leaseId]); a lease settles a handful of times per season so the date sort runs over a tiny set. The rent-roll aggregation reads payments through a raw-SQL LEFT JOIN grouped by leaseId and filtered on (tenantId, deletedAt, seasonYear) — served by @@index([tenantId, seasonYear]).',
    // «Аренда» owners and heirs register (#3636).
    LandOwner:
        'listLandOwners / getPropertyOwners findMany by (tenantId, deletedAt), ordered by createdAt, take:2000 — covered by @@index([tenantId, deletedAt]); a farm register is hundreds of people, and the names are encrypted so the by-name sort happens in memory after decryption.',
    LandOwnerShare:
        'findMany by (tenantId, ownerId) or (tenantId, propertyId), bounded — covered by @@index([tenantId, ownerId]) and @@index([tenantId, propertyId]).',
    LandOwnerHeir:
        'findMany by (tenantId, deceasedId) or the whole farm links (tenantId), bounded take:10000 — covered by @@index([tenantId, deceasedId]) / [tenantId, heirId]; a register has at most a few hundred inheritance links.',
    // The register's cadastral имоти (#3636; owner, 2026-12-21).
    LandProperty:
        'listLandProperties / getLeaseProperties findMany by (tenantId, deletedAt), ordered by cadastralId, take:5000 — covered by @@index([tenantId, cadastralId]); a farm leases hundreds of имоти.',
    // A lease contract's имоти and their own rates (#3636, rent by owner).
    LeaseProperty:
        'setLeaseProperties reads the overrides of ONE lease — findMany by (tenantId, leaseId, rentAmount not null), take:5000 — covered by @@unique([leaseId, propertyId]), whose leading column is leaseId; a contract lists tens of имоти.',
    // Rent paid out per person (#3636).
    OwnerRentPayout:
        'listRentPayouts / loadRentSeason findMany by (tenantId, seasonYear, deletedAt), one person\'s when asked, ordered by paidAt desc, take:1000 / take:10000 — covered by @@index([tenantId, seasonYear]) and @@index([tenantId, ownerId]); a season is a few payouts per person over hundreds of people.',
    // A farm's map markers (#3661).
    FarmMarker:
        'listFarmMarkers findMany by tenantId, ordered by createdAt desc, take:1000 — covered by @@index([tenantId, createdAt]); a farm keeps tens of pins.',
    // A farm's own task templates (#3656).
    TaskTemplate:
        'listOwnTemplates findMany by tenantId, ordered by createdAt desc, take:200 — covered by @@index([tenantId, createdAt]); a farm keeps a handful of templates.',
    // ─── Agriculture (Feature 1 — spray-prescription map) ───
    Location:
        'listLocations filters by tenantId + status and searches name/description, orders by createdAt — covered by @@index([tenantId, status]) / @@index([tenantId, name]); the paginated path is cursor-bounded.',
    Parcel:
        'Parcel reads are normally scoped to a location (ParcelRepository.listForLocation, [tenantId, locationId]) or to an id set (validIdsForLocation, PK). Three tenant-wide reads, all narrowed by the tenantId-leading @@index([tenantId, locationId]) and none selecting the geometry-bearing row: listTenantParcelOptions (Rent-page + cost-allocation picker) — filters (tenantId, deletedAt), selects id/name/location, orders by name, take:5000, with the name sort in memory over the picker\'s bounded option set; grain-net-worth\'s loadTenantRows — filters (tenantId, deletedAt), selects id/areaHa only, orders by createdAt/id, take:5001, because a spread cost must reach parcels that are neither planted nor leased (the planting and lease reads yield only those two sets by construction, so land with no crop appears in neither and idle land would look free); and cost-entry\'s allocation-parcel tenancy check — an id-set read (PK) bounded by the submitted subset.',
    Item:
        'listItems filters by tenantId + category and searches name — covered by @@index([tenantId, category]) / @@index([tenantId, name]).',
    OperationParcel:
        'OperationParcel is read per-job (taskId + tenantId) — covered by @@index([tenantId, taskId]); status rollups use @@index([tenantId, status]); and since #2463 per-PARCEL too (listOperationTaskIdsForParcel, the inverse that lets a parcel find the field operations whose lines touch it) — covered by the @@index([tenantId, parcelId]) the model already carried, so that read needed no migration. Both directions are take-bounded.',
    // ─── Agro-intel (weather obs + data streams + signals) ───
    WeatherObservation:
        'agro-signals + getPlantingGdd findMany by tenantId + locationId + obsDate range, ordered by obsDate — covered exactly by @@unique([tenantId, locationId, obsDate]) (the upsert key) + @@index([tenantId, obsDate]); both reads are take-bounded (64 / 400).',
    DataStream:
        'listDataStreams filters by tenantId (deletedAt:null), orders by createdAt DESC — covered by @@index([tenantId, locationId]) / @@index([tenantId, status]); the per-tenant stream set is small and take:200-bounded. Ingestion looks up a single stream by PK (findUnique).',
    DataStreamReading:
        'listReadings filters by tenantId + dataStreamId, orders by recordedAt DESC — covered exactly by @@index([tenantId, dataStreamId, recordedAt]); take:500-bounded. Writes are createMany only.',
    // AgroSignal's first findMany: loadAgroSignalEvents (calendar,
    // PR 2 of the calendar roadmap) filters by (tenantId, signalDate range),
    // orders by signalDate asc — covered exactly by @@index([tenantId,
    // signalDate]); take-bounded (perSourceLimit + 1). Previously the model
    // was claimed/updated only via createMany(skipDuplicates) + updateMany
    // on the @@unique([tenantId, locationId, kind, signalDate]) key, so it
    // had no findMany at all.
    AgroSignal:
        'loadAgroSignalEvents findMany filters by (tenantId, signalDate range), orders by signalDate asc — covered by @@index([tenantId, signalDate]); take-bounded (perSourceLimit + 1, see the calendar\'s truncated-response contract).',
    // ─── Inventory ledger (Phase 1) ───
    InventoryLot:
        'listLots filters by tenantId (+ optional itemId), orders by createdAt DESC — covered by @@index([tenantId, itemId]); listLotsPaginated cursor-walks tenantId ordered by (createdAt, id) — covered by the perf-scale @@index([tenantId, createdAt]); the lots of a product being used (stock-use-sync.ts) filter tenantId+itemId — covered by @@index([tenantId, itemId]).',
    StockTransaction:
        'lotLedger filters by tenantId + lotId ordered by occurredAt DESC — covered by @@index([tenantId, lotId, occurredAt]); lotLedgerPage cursor-walks tenantId+lotId ordered by (createdAt, id) — covered by the perf-scale @@index([tenantId, lotId, createdAt]); the verifyStockChain integrity sweep is an explicit unbounded full-tenant scan (guardrail-allow). findConsumptionFields and the season rule’s field reads are raw SQL led by tenantId + lotId, tenantId + type or the entry, each with a LIMIT read one past its cap; getHarvestOfLot is a findFirst on tenantId + lotId.',
    LotLink:
        'The traceability walk reads genealogy edges by tenantId + childLotId (listParentLinks, BFS up) and tenantId + parentLotId (listChildLinks, BFS down) — both leading-indexed by @@index([tenantId, parentLotId]) / @@index([tenantId, childLotId]); each level is take:500-bounded.',
    // ─── Field Journal (LogEntry) ───
    LogEntry:
        'listLogEntries filters by tenantId (+ optional type / status / occurredAt range), searches title/notes, orders by occurredAt DESC — covered by @@index([tenantId, type, occurredAt]) + @@index([tenantId, status, occurredAt]); the paginated path is cursor-bounded and the flat path is take:200-bounded.',
    // ─── Knowledge Base ───
    KnowledgeArticle:
        'list filters by tenantId (+ optional status / category), searches title/summary, orders updatedAt DESC — covered by @@index([tenantId, status]) / @@index([tenantId, category]) / @@index([tenantId, updatedAt]); listCategories is a distinct tenantId scan; the unified search matches title/summary (take:dbLimit, mirrors policy search). All take-bounded.',
    KnowledgeChunk:
        'the reindex job reads one article\'s chunks — tenantId + articleId, covered by @@index([tenantId, articleId]); take-bounded by the article\'s paragraph count. Retrieval reads chunks in raw SQL.',
    KnowledgeArticleVersion:
        'listByArticle filters by tenantId + articleId ordered by versionNumber DESC — covered by @@index([tenantId, articleId]); take:100-bounded.',
    KnowledgeAcknowledgement:
        'listAcknowledgements filters by tenantId + articleVersionId ordered by acknowledgedAt DESC — covered by @@index([tenantId, articleVersionId]); take:500-bounded.',
    // EI-3 — SCIM Groups listed/looked-up by tenantId (+ unique externalId);
    // covered by @@index([tenantId]) + @@unique([tenantId, externalId]); bounded take:200.
    ScimGroup:
        'EI-3 scimListGroups filters by tenantId (take:200); reconcile looks up by [tenantId, memberIds has] — @@index([tenantId]) + @@unique([tenantId, externalId]) suffice.',
    // SP-3 — delta sync lists mappings by [tenantId, provider, connectionId];
    // covered by @@index([tenantId, provider]) + @@index([connectionId]).
    IntegrationSyncMapping:
        'SP-3 delta sync filters by tenantId + provider + connectionId — covered by @@index([tenantId, provider]) + @@index([connectionId]); no curated composite index needed today.',
    // «Процеси» took six entries off this list (#3470): ProcessNode,
    // ProcessEdge, ProcessMap, ProcessMapSnapshot, AutomationRule and
    // AutomationExecution. The guard found them within one run — Layer
    // C-completeness derives its population from `findMany` call sites in
    // `src/app-layer`, so a model that stops being list-queried makes its
    // triage entry STALE and the no-stale-entries test names it. The MODELS
    // still exist until `automation.prisma` is dropped; this list is about
    // query shapes, and there are no queries left.
    AssetMaintenance:
        'listForAsset / listOpenForAsset filter tenantId + assetId (+ closedAt IS NULL) ordered by openedAt DESC — covered by @@index([tenantId, assetId, openedAt]) and @@index([tenantId, closedAt]); both take-bounded at MAINTENANCE_PAGE_SIZE.',
    AuditLog:
        'append-only audit trail — read tenant-scoped and time-ordered via [tenantId, createdAt]; Layers A/B cover it; no curated composite index needed.',
    ComplianceSnapshot:
        'time-series snapshot rows — read tenant-scoped and time-ordered; Layers A/B cover it; no curated composite index needed today.',
    Art70Filing:
        'Read whole for one tenant and one farming year, newest first, one row a землище: @@index([tenantId, farmingYear, createdAt]) is that read.',
    CropYieldForecast:
        'Read whole for one tenant and one harvest year, at most one row a crop: the unique [tenantId, harvestYear, commodityCanonical] leads with both.',
    CostEntryAllocationParcel:
        'join table — read as ONE batched `costEntryId IN (…)` per calculator run (grain-net-worth loadTenantRows, take:20001), covered by @@index([tenantId, costEntryId]); never listed on its own and never filtered on anything else. Writes are a deleteMany + createMany on the same (tenantId, costEntryId) scope.',
    FileRecord:
        'filtered only by tenantId plus leading-indexed FK / status columns — Layers A/B cover its query shapes; no curated composite index needed today.',
    IntegrationConnection:
        'filtered only by tenantId plus leading-indexed FK / status columns — Layers A/B cover its query shapes; no curated composite index needed today.',
    IntegrationExecution:
        'filtered only by tenantId plus leading-indexed FK / status columns — Layers A/B cover its query shapes; no curated composite index needed today.',
    IntegrationWebhookEvent:
        'append-only webhook log — read tenant-scoped; Layers A/B cover it; no curated composite index needed today.',
    Notification:
        'filtered only by tenantId plus leading-indexed FK / status columns — Layers A/B cover its query shapes; no curated composite index needed today.',
    NotificationOutbox:
        'outbox queue — drained tenant-scoped by status; Layers A/B cover it; no curated composite index needed today.',
    TaskComment:
        'fetched per task via a leading-indexed FK; Layers A/B cover its query shapes; no curated composite index needed today.',
    ParcelComment:
        'fetched per PARCEL via the leading `@@index([tenantId, parcelId])` '
        + 'and capped in the usecase (`take: PARCEL_COMMENT_ROWS`), so the '
        + 'createdAt ordering is over one parcel\u2019s notes rather than the '
        + 'table \u2014 the TenantEntraGroupMapping posture. Layers A/B cover its '
        + 'query shapes; no curated composite index needed today.',
    TenantApiKey:
        'filtered only by tenantId plus leading-indexed FK / status columns — Layers A/B cover its query shapes; no curated composite index needed today.',
    TenantCustomRole:
        'filtered only by tenantId plus leading-indexed FK / status columns — Layers A/B cover its query shapes; no curated composite index needed today.',
    TenantEntraGroupMapping:
        'listed by tenantId only (ordered by priority/createdAt, take 500); @@index([tenantId]) + @@unique([tenantId, aadGroupId]) — Layers A/B cover its query shapes; no curated composite index needed today.',
    TenantIdentityProvider:
        'filtered only by tenantId plus leading-indexed FK / status columns — Layers A/B cover its query shapes; no curated composite index needed today.',
    TenantInvite:
        'filtered only by tenantId plus leading-indexed FK / status columns — Layers A/B cover its query shapes; no curated composite index needed today.',
    TenantMembership:
        'filtered only by tenantId plus leading-indexed FK / status columns — Layers A/B cover its query shapes; no curated composite index needed today.',
    UserIdentityLink:
        'fetched per tenant / user via a leading-indexed FK; Layers A/B cover its query shapes; no curated composite index needed today.',
    // ─── Crop Planning (succession planning + plan-vs-actual) ───
    Season:
        'listSeasons filters by tenantId + deletedAt, orders by startDate DESC — covered by @@index([tenantId, startDate]); bounded take:500.',
    CropType:
        'listCropTypes filters by tenantId + deletedAt, orders by name ASC — covered by @@index([tenantId, name]); bounded take:500.',
    CropVariety:
        'listCropVarieties filters by tenantId + deletedAt (+ optional cropTypeId), orders by name ASC — covered by @@index([tenantId, cropTypeId]) + @@index([tenantId, name]); bounded take:500.',
    CropPlan:
        'listCropPlans filters by tenantId + deletedAt (+ optional seasonId / status), orders by createdAt DESC — each filter leading-indexed by @@index([tenantId, seasonId]) / @@index([tenantId, status]); bounded take:500.',
    Planting:
        'listPlantings + getCropPlanProgress filter by tenantId + deletedAt (+ optional cropPlanId / status), order by successionNumber ASC — covered by @@index([tenantId, cropPlanId]) / @@index([tenantId, status]); generatePlantings re-reads PLANNED rows by [tenantId, cropPlanId, status]; bounded take:500.',
    LogPlanting:
        'getCropPlanProgress reads actuals by tenantId + plantingId IN [...] in one batched query — covered by @@index([tenantId, plantingId]); bounded take:500.',
    // ─── Journal — the correction trail of one treatment (#2172) ───
    TreatmentCorrection:
        'getDiaryTreatmentCorrections findMany filters by (tenantId, groupId) — covered by @@index([tenantId, groupId]) — and orders by correctedAt desc, take:50. The leading columns fully select the result set: `groupId` is required, so a read is always scoped to ONE treatment and the sort runs over that treatment\'s handful of corrections rather than the tenant\'s. A (tenantId, groupId, correctedAt) composite would serve the sort too but buys nothing measurable against a set the filter has already bounded, and the model carries @@index([tenantId, correctedAt]) for a tenant-wide "what was corrected lately" read if one is ever wanted. Writes are single-row creates from correctDiaryTreatment; nothing updates or deletes a filed correction.',
};

// ─────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────

/** All `.ts` files under `src/app-layer`, recursively. */
/**
 * Measured 2026-10-30. A hand-rolled walk here can be gutted to `return []`
 * and every assertion built on it still passes, because they all look for a
 * MISSING entry — so an empty population reports full coverage having read
 * nothing. #865 measured that shape at 81% of the guards a sweep could audit.
 * `collectSourceFiles` refuses an empty result, which makes the guarantee
 * structural rather than inferred from a mutation (#2377).
 */
const APP_LAYER_TS_FLOOR = 300;

function listAppLayerFiles(): string[] {
    return collectSourceFiles({
        roots: [APP_LAYER_DIR],
        extensions: ['.ts'],
        floor: APP_LAYER_TS_FLOOR,
    });
}

/** True if a `blockIndexes` entry on `model` exactly equals `fields`. */
function hasExactBlockIndex(
    model: SchemaModel,
    fields: readonly string[],
): boolean {
    return model.blockIndexes.some(
        (idx) =>
            idx.length === fields.length &&
            idx.every((f, i) => f === fields[i]),
    );
}

/**
 * Is a foreign-key field adequately indexed for this codebase's query
 * patterns?
 *
 *   - `true` if the FK LEADS some index/uniqueness construct (a bare
 *     `WHERE fk = ?` reverse lookup is then an index scan), OR
 *   - on a tenant-scoped model, `true` if a `[tenantId, fk, ...]`
 *     composite exists: every repository query carries `tenantId`, so
 *     the universal `WHERE tenantId = ? AND fk = ?` lookup is served by
 *     that composite's leftmost prefix.
 *
 * The second clause is essential: the schema's deliberate convention
 * is to index FK columns via tenant-scoped composites, not bare
 * single-column indexes. Without this clause Layer B would flag a
 * correctly-indexed FK as a violation — a guardrail that cries wolf.
 */
function fkAdequatelyIndexed(model: SchemaModel, fk: string): boolean {
    if (leadingIndexedFields(model).has(fk)) return true;
    if (model.scalarFieldNames.includes('tenantId')) {
        const inTenantComposite = (groups: string[][]): boolean =>
            groups.some((g) => g[0] === 'tenantId' && g[1] === fk);
        if (
            inTenantComposite(model.blockIndexes) ||
            inTenantComposite(model.blockUniques)
        ) {
            return true;
        }
    }
    return false;
}

/** Map a Prisma accessor (camelCase) to its PascalCase model name. */
function accessorToModelName(accessor: string): string {
    return accessor.charAt(0).toUpperCase() + accessor.slice(1);
}

/**
 * Scan `src/app-layer` for `.findMany(` calls and return the set of
 * tenant-scoped model names that are list-queried somewhere.
 *
 * `db.task.findMany(...)` → accessor `task` → model `Task`. Accessors
 * that do not resolve to a parsed model (dynamic delegates like
 * `delegate.findMany` / `model.findMany` / `dbAny.findMany`) are
 * dropped — they are generic helpers, not a concrete model.
 */
function scanListQueryModels(): Set<string> {
    const found = new Set<string>();
    const re = /([A-Za-z_][A-Za-z0-9_]*)\.findMany\s*\(/g;
    for (const file of listAppLayerFiles()) {
        const text = fs.readFileSync(file, 'utf8');
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
            const modelName = accessorToModelName(m[1]);
            const model = MODEL_BY_NAME.get(modelName);
            if (!model) continue;
            if (!model.scalarFieldNames.includes('tenantId')) continue;
            found.add(modelName);
        }
    }
    return found;
}

// ─────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────

describe('schema-index-coverage — parser sanity', () => {
    // Pins the structured parser (`prisma-schema-models.ts`) against
    // known schema facts. If the parser silently breaks, every layer
    // below would pass vacuously — this catches that first.
    it('parses a meaningful number of models', () => {
        expect(MODELS.length).toBeGreaterThan(80);
    });

    it('finds the Task and TaskLink models', () => {
        expect(MODEL_BY_NAME.has('Task')).toBe(true);
        expect(MODEL_BY_NAME.has('TaskLink')).toBe(true);
    });

    it('TaskLink carries @@index([tenantId, entityType, entityId])', () => {
        const taskLink = MODEL_BY_NAME.get('TaskLink');
        expect(taskLink).toBeDefined();
        expect(taskLink?.blockIndexes).toContainEqual([
            'tenantId',
            'entityType',
            'entityId',
        ]);
    });

    it('parses field-level @id and relation FK groups', () => {
        // Fixture model: any tenant-scoped model with a field-level @id
        // and a `tenant Tenant @relation(fields: [tenantId], ...)`. This
        // was Risk until the risk register was removed, then Practice
        // until the GRC teardown removed that too. Evidence is a KEEP
        // model, so it should not need replacing again.
        const evidence = MODEL_BY_NAME.get('Evidence');
        expect(evidence?.fieldIdName).toBe('id');
        expect(evidence?.relationFkFieldGroups).toContainEqual(['tenantId']);
    });
});

describe('schema-index-coverage — Layer A: tenant-scoped models are tenant-indexed', () => {
    const tenantModels = MODELS.filter((m) =>
        m.scalarFieldNames.includes('tenantId'),
    );

    it('finds a meaningful number of tenant-scoped models (parser sanity)', () => {
        // If the parser broke, this collapses to ~0 and every other
        // assertion below would vacuously pass.
        expect(tenantModels.length).toBeGreaterThan(40);
    });

    for (const model of tenantModels) {
        const exemptReason = TENANT_INDEX_EXEMPT[model.name];
        const title = exemptReason
            ? `${model.name} — tenantId-index exempt (${exemptReason.slice(0, 60)}…)`
            : `${model.name} — tenantId leads an index/unique/id`;

        it(title, () => {
            if (exemptReason) {
                // Exempt: just record that the entry is intentional.
                expect(exemptReason.length).toBeGreaterThan(20);
                return;
            }
            // `leadingIndexedFields` recognises a tenantId-leading
            // `@@index`/`@@unique`/`@@id` AND a field-level `@id` /
            // `@unique` declared on `tenantId` itself.
            const ok = leadingIndexedFields(model).has('tenantId');
            if (!ok) {
                throw new Error(
                    `Model ${model.name} has a tenantId field but no ` +
                        `@@index / @@unique / @@id with tenantId as the FIRST ` +
                        `element. Every per-tenant query on this model is a ` +
                        `sequential scan.\n\n` +
                        `Fix: add  @@index([tenantId])  (or a composite that ` +
                        `LEADS with tenantId) to model ${model.name}.\n` +
                        `If this is a genuine exception, add it to ` +
                        `TENANT_INDEX_EXEMPT with a written reason.`,
                );
            }
            expect(ok).toBe(true);
        });
    }
});

describe('schema-index-coverage — Layer B: foreign-key fields are leading-indexed', () => {
    interface FkViolation {
        key: string;
        model: string;
        field: string;
        group: string[];
    }

    const violations: FkViolation[] = [];
    for (const model of MODELS) {
        for (const group of model.relationFkFieldGroups) {
            const first = group[0];
            if (first === 'tenantId') continue; // Layer A owns tenantId.
            if (fkAdequatelyIndexed(model, first)) continue;
            violations.push({
                key: `${model.name}.${first}`,
                model: model.name,
                field: first,
                group,
            });
        }
    }

    it('finds foreign-key relations to check (parser sanity)', () => {
        // FK groups should number well into the hundreds across the
        // schema. A near-zero count means the relation parser broke.
        const totalFkGroups = MODELS.reduce(
            (n, m) => n + m.relationFkFieldGroups.length,
            0,
        );
        expect(totalFkGroups).toBeGreaterThan(100);
    });

    it('every foreign-key field leads an index OR is in FK_INDEX_EXEMPT', () => {
        const novel = violations.filter((v) => !(v.key in FK_INDEX_EXEMPT));
        if (novel.length > 0) {
            const lines = [
                `Found ${novel.length} foreign-key field(s) that do not LEAD ` +
                    `any index/uniqueness construct and are not in ` +
                    `FK_INDEX_EXEMPT:`,
                '',
                ...novel.map(
                    (v) =>
                        `  ${v.key}  (relation fields: [${v.group.join(', ')}])`,
                ),
                '',
                'Each such FK makes the reverse lookup ("rows pointing at ',
                'parent X") a sequential scan.',
                '',
                'Fix one of:',
                `  1. Add  @@index([${'<fkField>'}])  — or a composite that`,
                '     LEADS with the FK field — to the model.',
                '  2. If the reverse lookup is genuinely never a hot path,',
                '     add an FK_INDEX_EXEMPT entry keyed "Model.field" with',
                '     a concise, honest reason (see the reason constants).',
            ];
            throw new Error(lines.join('\n'));
        }
        expect(novel.length).toBe(0);
    });

    it('FK_INDEX_EXEMPT has no stale entries (every exemption still applies)', () => {
        // If an FK gets a real index, its violation disappears — its
        // exempt entry then quietly weakens nothing, but it IS dead
        // weight that hides the win. Flag it so the entry is removed.
        const liveKeys = new Set(violations.map((v) => v.key));
        const stale = Object.keys(FK_INDEX_EXEMPT).filter(
            (k) => !liveKeys.has(k),
        );
        if (stale.length > 0) {
            throw new Error(
                `FK_INDEX_EXEMPT has ${stale.length} stale entr(y/ies) — the ` +
                    `FK now leads an index (or the field/relation was ` +
                    `renamed). Remove:\n` +
                    stale.map((k) => `  ${k}`).join('\n'),
            );
        }
        expect(stale.length).toBe(0);
    });
});

describe('schema-index-coverage — Layer C: curated composite-index registry', () => {
    for (const idx of LIST_QUERY_INDEXES) {
        it(`${idx.model} has @@index([${idx.fields.join(', ')}]) — ${idx.justification}`, () => {
            const model = MODEL_BY_NAME.get(idx.model);
            expect(model).toBeDefined();
            if (!model) return;
            const ok = hasExactBlockIndex(model, idx.fields);
            if (!ok) {
                throw new Error(
                    `Model ${idx.model} is missing the curated composite ` +
                        `index @@index([${idx.fields.join(', ')}]).\n` +
                        `Justification: ${idx.justification}\n\n` +
                        `This index backs a real list filter/sort path. ` +
                        `Removing it regresses list latency. If the ` +
                        `corresponding filter was removed, drop this ` +
                        `LIST_QUERY_INDEXES entry in the same diff.`,
                );
            }
            expect(ok).toBe(true);
        });
    }
});

describe('schema-index-coverage — Layer C-completeness: every list-queried model is triaged', () => {
    const listQueryModels = scanListQueryModels();

    it('finds tenant-scoped models that are findMany-queried (scan sanity)', () => {
        // A near-zero count means the findMany scan broke.
        expect(listQueryModels.size).toBeGreaterThan(20);
    });

    it('every list-queried tenant model is in LIST_QUERY_INDEXES or LIST_MODELS_TENANT_INDEX_SUFFICIENT', () => {
        const curated = new Set(LIST_QUERY_INDEXES.map((i) => i.model));
        const untriaged = [...listQueryModels].filter(
            (m) =>
                !curated.has(m) &&
                !(m in LIST_MODELS_TENANT_INDEX_SUFFICIENT),
        );
        if (untriaged.length > 0) {
            throw new Error(
                `Found ${untriaged.length} tenant-scoped model(s) that are ` +
                    `findMany-queried in src/app-layer but are in NEITHER ` +
                    `LIST_QUERY_INDEXES nor ` +
                    `LIST_MODELS_TENANT_INDEX_SUFFICIENT:\n\n` +
                    untriaged.map((m) => `  ${m}`).join('\n') +
                    `\n\nTriage each:\n` +
                    `  - If its list query filters/sorts on a non-leading ` +
                    `column, add an @@index AND a LIST_QUERY_INDEXES entry.\n` +
                    `  - If it filters only by tenantId + a leading-indexed ` +
                    `FK/status column, add a ` +
                    `LIST_MODELS_TENANT_INDEX_SUFFICIENT entry with a reason.`,
            );
        }
        expect(untriaged.length).toBe(0);
    });

    it('LIST_MODELS_TENANT_INDEX_SUFFICIENT has no stale entries', () => {
        // An entry whose model is no longer findMany'd anywhere is
        // dead weight — remove it.
        const stale = Object.keys(LIST_MODELS_TENANT_INDEX_SUFFICIENT).filter(
            (m) => !listQueryModels.has(m),
        );
        if (stale.length > 0) {
            throw new Error(
                `LIST_MODELS_TENANT_INDEX_SUFFICIENT has ${stale.length} ` +
                    `stale entr(y/ies) — the model is no longer ` +
                    `findMany-queried in src/app-layer (removed or renamed). ` +
                    `Remove:\n` +
                    stale.map((m) => `  ${m}`).join('\n'),
            );
        }
        expect(stale.length).toBe(0);
    });
});

describe('schema-index-coverage — registry integrity', () => {
    it('every model named in any map resolves to a real parsed model', () => {
        const referenced = new Set<string>([
            ...Object.keys(TENANT_INDEX_EXEMPT),
            ...Object.keys(FK_INDEX_EXEMPT).map((k) => k.split('.')[0]),
            ...LIST_QUERY_INDEXES.map((i) => i.model),
            ...Object.keys(LIST_MODELS_TENANT_INDEX_SUFFICIENT),
        ]);
        const unknown = [...referenced].filter((m) => !MODEL_BY_NAME.has(m));
        if (unknown.length > 0) {
            throw new Error(
                `These model names appear in a registry/exempt map but do ` +
                    `NOT resolve to a real model in the Prisma schema ` +
                    `(typo or stale after a rename):\n` +
                    unknown.map((m) => `  ${m}`).join('\n'),
            );
        }
        expect(unknown.length).toBe(0);
    });

    it('every FK_INDEX_EXEMPT entry names a real field on its model', () => {
        const bad: string[] = [];
        for (const key of Object.keys(FK_INDEX_EXEMPT)) {
            const [modelName, fieldName] = key.split('.');
            const model = MODEL_BY_NAME.get(modelName);
            if (!model) continue; // caught by the previous test.
            if (!model.hasField(fieldName)) bad.push(key);
        }
        if (bad.length > 0) {
            throw new Error(
                `These FK_INDEX_EXEMPT keys name a field that does not ` +
                    `exist on the model (renamed or removed):\n` +
                    bad.map((k) => `  ${k}`).join('\n'),
            );
        }
        expect(bad.length).toBe(0);
    });

    it('every exempt-map reason is a non-trivial string', () => {
        const allReasons = [
            ...Object.values(TENANT_INDEX_EXEMPT),
            ...Object.values(FK_INDEX_EXEMPT),
            ...Object.values(LIST_MODELS_TENANT_INDEX_SUFFICIENT),
            ...LIST_QUERY_INDEXES.map((i) => i.justification),
        ];
        for (const reason of allReasons) {
            expect(typeof reason).toBe('string');
            expect(reason.trim().length).toBeGreaterThan(10);
        }
    });
});
