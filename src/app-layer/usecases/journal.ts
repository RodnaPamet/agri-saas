import { Readable } from 'stream';
import type { Prisma } from '@prisma/client';
import { recordingStoredObjects } from '@/lib/upload/storage-quota';
import { RequestContext } from '../types';
import {
    JournalRepository,
    type LogEntryFilters,
    type LogEntryListParams,
    type CreateLogEntryInput,
    type UpdateLogEntryInput,
    type LogQuantityInput,
} from '../repositories/JournalRepository';
import { FileRepository } from '../repositories/FileRepository';
import { InventoryRepository } from '../repositories/InventoryRepository';
import { ModuleSettingsRepository } from '../repositories/ModuleSettingsRepository';
import { assertNotPastDueRestricted, assertTenantNotPastDueRestricted } from '@/lib/billing/entitlements';
import { recordHarvestLot } from './inventory';
import { lockEntryRows, undoEntryEffects } from './stock-consumption';
import { stockOfRecord } from './stock-use-read';
import { assertModuleEnabled } from './modules';
import { relinkFieldHarvests } from './harvest-lineage';
import { lockStockLedger } from '@/lib/inventory/stock-ledger';
import { harvestedFromParcelId } from '@/lib/inventory/harvest-season';
import { resolveEnabledModules } from '@/lib/modules';
import { moveHarvestYieldDates, recordYieldFromHarvest, type HarvestYieldResult } from './yield-record';
import { advancePlantingStatusForLinks } from './crop-planning';
import { assertCanRead, assertCanWrite, assertCanAdmin } from '../policies/common';
import {
    assertCanDeleteTreatment,
    assertCanEditTreatment,
    canDeleteTreatment,
    canEditTreatment,
} from '../policies/task.policies';
import { logEvent } from '../events/audit';
import { fileRef } from '@/lib/audit/subject-refs';
import { codedBadRequest, codedConflict, codedNotFound, staleData } from '@/lib/errors/types';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { createLogEntryWithAudit } from './journal-write';
import { sanitizePlainText, sanitizeRichTextHtml } from '@/lib/security/sanitize';
import {
    getStorageProvider,
    buildTenantObjectKey,
    isAllowedMime,
    isAllowedSize,
    FILE_MAX_SIZE_BYTES,
} from '@/lib/storage';
import { scanUploadedBuffer } from '@/lib/storage/av-scan';
import { assertNotInfected } from '@/lib/upload/scan-verdict';
import { env } from '@/env';
import { traceAgUsecase, logger } from '@/lib/observability';
import { trace } from '@opentelemetry/api';
import { reconcileMimeType } from '@/lib/storage/mime-sniff';
import { isUniqueViolation } from '@/lib/errors/prisma';
import { stripImageMetadata } from '@/lib/images/strip-metadata';
import { stripPdfMetadata } from '@/lib/files/strip-pdf-metadata';


/**
 * Field-journal usecases — the durable record of work done (or planned)
 * on the farm. Mirrors the Asset module end-to-end:
 *   - authorize via assertCanRead/Write/Admin BEFORE data access,
 *   - sanitize user free text at the boundary (title → plain text,
 *     notes → rich-text HTML, per Epic D.2),
 *   - emit a hash-chained audit event on EVERY mutation,
 *   - all DB access through runInTenantContext + JournalRepository
 *     (RLS-bound transaction).
 *
 * INPUT_APPLICATION is the traceability-critical spray/fertiliser
 * record; an entry's `quantities` carry the farmOS measure+value+unit
 * lines (e.g. { VOLUME 42.5 "L applied" }).
 */

// ─── Shapes coming off the validated Zod body ───────────────────────

type QuantityMeasureValue = LogQuantityInput['measure'];

interface QuantityPayload {
    measure: QuantityMeasureValue;
    value: number;
    unitId: string;
    label?: string | null;
}

/** Optional output-lot payload on a HARVEST entry — mints a HARVEST_IN
 *  inventory lot + lot genealogy (INVENTORY-module gated, see
 *  `recordHarvestLot`). Ignored for non-HARVEST types. */
interface HarvestPayload {
    itemId: string;
    quantity: number;
    lotCode?: string | null;
    locationId?: string | null;
    expiresAt?: string | null;
    /** The field harvested — drives provenance + DERIVATION genealogy. */
    parcelId?: string | null;
    sourceLotIds?: string[];
    costAmount?: number | null;
    costCurrency?: string | null;
    /**
     * Also record the PRODUCTION side — a YieldRecord linked to this entry.
     * Opt-in; the tonnage is derived from `quantity` and refused outright
     * when the item's unit is not a mass. See `recordYieldFromHarvest`.
     */
    recordYield?: boolean;
}

interface CreateLogEntryData {
    type: CreateLogEntryInput['type'];
    status?: 'PLANNED' | 'DONE';
    occurredAt?: string | null;
    title: string;
    notes?: string | null;
    quantities?: QuantityPayload[];
    locationIds?: string[];
    equipmentIds?: string[];
    operationParcelId?: string | null;
    costAmount?: number | null;
    costCurrency?: string | null;
    harvest?: HarvestPayload | null;
    /**
     * Crop-planning plan-vs-actual links — the planting(s) + lifecycle
     * stage this entry realises (a sow / transplant / harvest record).
     * Each becomes a LogPlanting row (PLANNING module). The entry's
     * occurredAt is the actual date; `stage` names the planned date it
     * realises. Ignored when empty.
     */
    plantingLinks?: { plantingId: string; stage: 'SOW' | 'TRANSPLANT' | 'HARVEST' }[];
}

interface UpdateLogEntryData {
    type?: CreateLogEntryInput['type'];
    status?: 'PLANNED' | 'DONE';
    occurredAt?: string | null;
    title?: string;
    notes?: string | null;
    quantities?: QuantityPayload[];
    locationIds?: string[];
    equipmentIds?: string[];
    operationParcelId?: string | null;
    costAmount?: number | null;
    costCurrency?: string | null;
    /** Put this finished harvest in stock. Once per entry. */
    harvest?: HarvestPayload | null;
}

// ─── Helpers ────────────────────────────────────────────────────────

/**
 * Validate location, equipment and operation-line links belong to the tenant;
 * throws otherwise. The operation line has a single-column foreign key, so the
 * database alone would accept another farm's.
 */
async function assertLinksValid(
    db: PrismaTx,
    ctx: RequestContext,
    locationIds: string[] | undefined,
    equipmentIds: string[] | undefined,
    operationParcelId: string | null | undefined,
) {
    if (operationParcelId) {
        const line = await db.operationParcel.findFirst({
            where: { id: operationParcelId, tenantId: ctx.tenantId },
            select: { id: true },
        });
        if (!line) {
            throw codedBadRequest(
                'INVALID_OPERATION_PARCEL',
                'The operation this entry belongs to was not found.',
                { id: operationParcelId },
            );
        }
    }
    if (locationIds && locationIds.length) {
        const valid = await JournalRepository.validLocationIds(db, ctx, locationIds);
        const missing = locationIds.filter((id) => !valid.has(id));
        if (missing.length) {
            throw codedBadRequest(
                'INVALID_LOCATION',
                'One of the selected locations was not found.',
                { id: missing[0] },
            );
        }
    }
    if (equipmentIds && equipmentIds.length) {
        const valid = await JournalRepository.validEquipmentIds(db, ctx, equipmentIds);
        const missing = equipmentIds.filter((id) => !valid.has(id));
        if (missing.length) {
            throw codedBadRequest(
                'INVALID_EQUIPMENT',
                'Some of the selected equipment was not found.',
                { id: missing[0] },
            );
        }
    }
}

// ─── Reads ──────────────────────────────────────────────────────────

export async function listLogEntries(ctx: RequestContext, filters?: LogEntryFilters) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, (db) => JournalRepository.list(db, ctx, filters));
}


export async function listLogEntriesPaginated(ctx: RequestContext, params: LogEntryListParams) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, (db) => JournalRepository.listPaginated(db, ctx, params));
}

export async function getLogEntry(ctx: RequestContext, id: string) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const entry = await JournalRepository.getById(db, ctx, id);
        if (!entry) throw codedNotFound('JOURNAL_ENTRY_NOT_FOUND', 'Journal entry not found');

        // Resolve the field-operation linkage for the БАБХ "Дневник (PDF)"
        // action on the journal detail: an INPUT_APPLICATION line carries
        // operationParcelId → OperationParcel.taskId → Location (via TaskLink).
        // Null when the entry isn't a field-operation line.
        let fieldOperation: { taskId: string; locationId: string } | null = null;
        if (entry.operationParcelId) {
            const line = await db.operationParcel.findFirst({
                where: { id: entry.operationParcelId, tenantId: ctx.tenantId },
                select: { taskId: true },
            });
            if (line) {
                const link = await db.taskLink.findFirst({
                    where: { taskId: line.taskId, tenantId: ctx.tenantId, entityType: 'LOCATION' },
                    select: { entityId: true },
                });
                if (link) fieldOperation = { taskId: line.taskId, locationId: link.entityId };
            }
        }

        // Whether THIS caller may change the row, by the rule the two writes
        // apply, so a client does not offer a button that answers 403.
        const authors = await treatmentRowAuthors(db, ctx, entry.treatmentGroupId);
        const mayEdit = ctx.permissions.canWrite && authors.every((a) => canEditTreatment(ctx, a));
        const mayDelete = ctx.permissions.canWrite && authors.every((a) => canDeleteTreatment(ctx, a));

        const stock = entry.operationParcelId
            ? await stockOfRecord(db, ctx, { lineId: entry.operationParcelId })
            : null;

        // The lot this entry's harvest made, so a client knows whether to ask for one.
        // A withdrawn one may stand beside the lot of the real harvest: that one first.
        const harvested = await db.stockTransaction.findFirst({
            where: { tenantId: ctx.tenantId, logEntryId: id, type: 'HARVEST_IN', quantityDelta: { gt: 0 } },
            select: { lot: { select: { id: true, lotCode: true, withdrawnAt: true } } },
            orderBy: [{ lot: { withdrawnAt: { sort: 'desc', nulls: 'first' } } }, { id: 'asc' }],
        });
        // The field it would be stocked from when the farmer picks none.
        const harvestParcelId =
            entry.type === 'HARVEST' && (!harvested || harvested.lot.withdrawnAt)
                ? await harvestFieldOf(db, ctx, entry.operationParcelId, await harvestedPlantingIds(db, ctx, id))
                : null;

        return {
            ...entry,
            fieldOperation,
            harvestLot: harvested?.lot ?? null,
            harvestParcelId,
            mayEdit,
            mayDelete,
            stock,
        };
    });
}

// ─── Create ─────────────────────────────────────────────────────────

export async function createLogEntry(
    ctx: RequestContext,
    data: CreateLogEntryData,
    idempotencyKey?: string | null,
) {
    return traceAgUsecase('journal.createLogEntry', ctx, async () => {
        try {
            return await createLogEntryImpl(ctx, data, idempotencyKey);
        } catch (err) {
            // Race backstop — two replays of the same queued entry hit the
            // unique (tenantId, clientMutationId) index concurrently. The loser
            // gets a P2002; re-read the winner and return its result.
            if (idempotencyKey && isUniqueViolation(err)) {
                const existing = await runInTenantContext(ctx, (db) =>
                    JournalRepository.findByClientMutationId(db, ctx, idempotencyKey),
                );
                if (existing) return existing;
            }
            throw err;
        }
    });
}

async function createLogEntryImpl(
    ctx: RequestContext,
    data: CreateLogEntryData,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);

    // Offline exactly-once — a queued journal entry re-sent over a flaky link
    // carries the same outbox id as `Idempotency-Key`. If we already minted an
    // entry for that key, return the original result and do no further work.
    if (idempotencyKey) {
        const existing = await runInTenantContext(ctx, (db) =>
            JournalRepository.findByClientMutationId(db, ctx, idempotencyKey),
        );
        if (existing) return existing;
    }

    // AFTER the replay check — an entry written in a field before the grace
    // expired and replayed afterwards must return the ORIGINAL, not 403. The
    // journal stays fully READABLE either way; only new entries stop (#1325).
    await assertNotPastDueRestricted(ctx, 'journal.create');

    // Sanitize at the boundary (Epic D.2): title is single-line plain
    // text; notes is TipTap rich-text HTML.
    const title = sanitizePlainText(data.title);
    if (!title) throw codedBadRequest('JOURNAL_TITLE_REQUIRED', 'Title is required');
    const notes = data.notes != null ? sanitizeRichTextHtml(data.notes) : null;

    const input: CreateLogEntryInput = {
        type: data.type,
        title,
        status: data.status,
        notes,
        occurredAt: data.occurredAt ? new Date(data.occurredAt) : undefined,
        operationParcelId: data.operationParcelId ?? null,
        costAmount: data.costAmount ?? null,
        costCurrency: data.costCurrency ?? null,
        clientMutationId: idempotencyKey ?? null,
        quantities: data.quantities?.map((q) => ({
            measure: q.measure,
            value: q.value,
            unitId: q.unitId,
            label: q.label != null ? sanitizePlainText(q.label) : null,
        })),
        locationIds: data.locationIds,
        equipmentIds: data.equipmentIds,
        plantingLinks: data.plantingLinks,
    };

    // Harvested stock exists once the harvest is done. Before this, a harvest
    // PLANNED for August put the grain in the store in June, fixed its source
    // lots before the season's later sprays, and ended the season for the real
    // harvest that followed.
    if (data.type === 'HARVEST' && data.harvest && data.status === 'PLANNED') {
        throw codedBadRequest(
            'HARVEST_OUTPUT_NEEDS_DONE',
            'A planned harvest cannot record stock. Save it without the harvested product, and record the harvest when it is done.',
        );
    }

    // Captured inside the tx and read after it commits. It was captured this
    // way so an automation rule could never observe a yield record the
    // transaction might still roll back; the emit went with «Процеси» and the
    // capture stays, because the span below reads it post-commit for the same
    // reason.
    let mintedYield: HarvestYieldResult | null = null;

    const created = await runInTenantContext(ctx, async (db) => {
        await assertLinksValid(db, ctx, data.locationIds, data.equipmentIds, data.operationParcelId);
        // Crop-planning actuals — validate every linked planting belongs
        // to the tenant before the LogPlanting rows are written (no
        // orphan link on a foreign/bad id).
        if (data.plantingLinks && data.plantingLinks.length) {
            const ids = data.plantingLinks.map((p) => p.plantingId);
            const found = await db.planting.findMany({
                where: { id: { in: ids }, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            const validIds = new Set(found.map((p) => p.id));
            const missing = ids.filter((id) => !validIds.has(id));
            if (missing.length) {
                throw codedBadRequest(
                    'INVALID_PLANTING',
                    'One of the selected plantings was not found.',
                    { id: missing[0] },
                );
            }
        }

        // The harvest below appends to the ledger, and the entry's audit row
        // comes first: the stock lock has to be taken before it. See the lock
        // order on `lockStockLedger`.
        if (data.type === 'HARVEST' && data.harvest) await lockStockLedger(db, ctx);

        const entry = await createLogEntryWithAudit(db, ctx, input, 'manual');

        // Plan-vs-actual — a DONE entry that realises a planting milestone
        // advances that Planting's lifecycle status (SOW→SOWN, …), in the
        // SAME transaction so the LogPlanting row + the status move commit
        // atomically. A PLANNED (future-dated) entry records the intent but
        // does not advance status. Monotonic-forward only (see the helper).
        if (data.plantingLinks?.length && entry.status === 'DONE') {
            await advancePlantingStatusForLinks(db, ctx, data.plantingLinks);
        }

        // A HARVEST entry can mint its output lot + record genealogy in the
        // same transaction (INVENTORY-module gated inside recordHarvestLot).
        if (data.type === 'HARVEST' && data.harvest) {
            mintedYield = await recordHarvestOutput(
                db,
                ctx,
                entry,
                data.harvest,
                (data.plantingLinks ?? []).filter((p) => p.stage === 'HARVEST').map((p) => p.plantingId),
            );
        }

        trace.getActiveSpan()?.setAttributes({
            'ag.logEntryId': entry.id,
            'ag.logEntryType': entry.type,
            'ag.isHarvest': data.type === 'HARVEST' && !!data.harvest,
            ...(data.type === 'HARVEST' && data.harvest
                ? {
                      'ag.harvestItemId': data.harvest.itemId,
                      'ag.harvestQuantity': data.harvest.quantity,
                  }
                : {}),
        });

        return entry;
    });

    // Post-commit: the span records whether this journal entry minted a
    // yield. It also used to emit `HARVEST_YIELD_RECORDED` so a rule
    // watching production could not tell which surface recorded it — that
    // went with «Процеси», and the span attributes are what remains.
    if (mintedYield) {
        const minted: HarvestYieldResult = mintedYield;
        trace.getActiveSpan()?.setAttributes({
            'ag.harvestYieldRecorded': !!minted.yieldRecordId && !minted.note,
            'ag.harvestYieldNote': minted.note ?? '',
        });
    }

    return created;
}

/**
 * Put a finished harvest in stock: the lot with its genealogy, and, when the
 * farmer asked for it, the production side in the SAME transaction.
 *
 * The yield is the harvest-reconciliation link: before it, a harvest logged here
 * produced stock but left the yield figure at zero, while a harvest typed on
 * /grain/yield produced a tonnage with empty bins, and no way to tell whether a
 * group total was double-counting. Opt-in and never silent: `recordYield` is a
 * checkbox shown only when the tonnage is derivable, with the figure beside it.
 */
async function recordHarvestOutput(
    db: PrismaTx,
    ctx: RequestContext,
    entry: { id: string; occurredAt: Date; operationParcelId: string | null },
    harvest: HarvestPayload,
    plantingIds: string[],
    replacesWithdrawn = false,
): Promise<HarvestYieldResult | null> {
    if (harvest.parcelId) {
        // Checked like every other linked id. Stored unread, one that names no
        // field would leave the trace saying that the field is known.
        const own = await db.parcel.findFirst({
            where: { id: harvest.parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!own) throw codedNotFound('PARCEL_NOT_FOUND', 'That field was not found.');
    }
    const parcelId = harvest.parcelId || (await harvestFieldOf(db, ctx, entry.operationParcelId, plantingIds));
    const made = await recordHarvestLot(db, ctx, {
        logEntryId: entry.id,
        itemId: harvest.itemId,
        quantity: harvest.quantity,
        lotCode: harvest.lotCode ?? null,
        locationId: harvest.locationId ?? null,
        expiresAt: harvest.expiresAt ?? null,
        parcelId,
        // The entry's own instant, so a backdated harvest bounds its
        // genealogy by when it happened, not when it was typed (#3504).
        harvestedAt: entry.occurredAt,
        sourceLotIds: harvest.sourceLotIds,
        costAmount: harvest.costAmount ?? null,
        costCurrency: harvest.costCurrency ?? null,
    });
    // Refused, with the entry: saved without its stock, the harvest looked
    // recorded and the quantity was gone. With INVENTORY switched off there is
    // no stock to record, so the diary entry still stands.
    if (made.note === 'item_not_found') throw codedNotFound('PRODUCT_NOT_FOUND', 'That product was not found.');
    if (!harvest.recordYield) return null;
    return recordYieldFromHarvest(db, ctx, {
        logEntryId: entry.id,
        itemId: harvest.itemId,
        quantity: harvest.quantity,
        parcelId,
        plantingIds,
        occurredAt: entry.occurredAt,
        replacesWithdrawn,
    });
}

/**
 * The field a harvest entry already names: the line of the operation it records,
 * or the plantings it harvested. Plantings on two fields name neither, because
 * one lot is linked to the inputs of one field.
 */
async function harvestFieldOf(
    db: PrismaTx,
    ctx: RequestContext,
    operationParcelId: string | null,
    plantingIds: string[],
): Promise<string | null> {
    if (operationParcelId) {
        const line = await db.operationParcel.findFirst({
            where: { id: operationParcelId, tenantId: ctx.tenantId },
            select: { parcelId: true },
        });
        if (line) return line.parcelId;
    }
    if (plantingIds.length === 0) return null;
    const plantings = await db.planting.findMany({
        where: { id: { in: plantingIds }, tenantId: ctx.tenantId, deletedAt: null, parcelId: { not: null } },
        select: { parcelId: true },
        distinct: ['parcelId'],
        take: 2,
    });
    return plantings.length === 1 ? plantings[0].parcelId : null;
}

/** The plantings an entry harvested, first linked first. */
async function harvestedPlantingIds(db: PrismaTx, ctx: RequestContext, logEntryId: string): Promise<string[]> {
    const links = await db.logPlanting.findMany({
        where: { tenantId: ctx.tenantId, logEntryId, stage: 'HARVEST' },
        select: { plantingId: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 100,
    });
    return links.map((l) => l.plantingId);
}

/** Everybody who recorded work under this handle; empty for an ordinary note. */
function treatmentRowAuthors(db: PrismaTx, ctx: RequestContext, treatmentGroupId: string) {
    return db.task.groupBy({
        by: ['createdByUserId'],
        where: { tenantId: ctx.tenantId, treatmentGroupId, deletedAt: null },
    });
}

/**
 * A row of a recorded treatment or activity follows the treatment's rule:
 * whoever recorded it, or a farm admin. Without this the row's own route would
 * undo what the treatment's route refuses, one block at a time.
 *
 * `LogEntry.treatmentGroupId` is NOT NULL on every entry, so it does not say
 * which kind this is; a task under the same handle does. An ordinary note has
 * none and stays open to every writer. A handle several people wrote under is
 * open only to an admin, because no one of them recorded all of it.
 */
async function assertMayChangeTreatmentRow(
    db: PrismaTx,
    ctx: RequestContext,
    treatmentGroupId: string,
    assertRule: (ctx: RequestContext, treatment: { createdByUserId: string }) => void,
) {
    const authors = await treatmentRowAuthors(db, ctx, treatmentGroupId);
    for (const author of authors) assertRule(ctx, author);
}

// ─── What an entry's change does to lot genealogy ───────────────────

interface LineageEntry {
    id: string;
    type: string;
    status: string;
    occurredAt: Date;
    operationParcelId: string | null;
}

/**
 * A corrected date, type, status or operation line can move a field's season:
 * the entry is a harvest that ends one, or an application that belongs to one.
 * Every harvest from the earlier of the two dates on is re-read, on the old
 * field and the new. An entry that is neither takes no lock: one read says so,
 * and it cannot change under us, because a movement is written in a transaction
 * that also writes its entry, and this one holds that row.
 */
async function relinkAfterEntryChange(
    db: PrismaTx,
    ctx: RequestContext,
    before: LineageEntry,
    after: LineageEntry,
): Promise<void> {
    const repointed = before.operationParcelId !== after.operationParcelId;
    if (
        !repointed
        && before.type === after.type
        && before.status === after.status
        && before.occurredAt.getTime() === after.occurredAt.getTime()
    ) return;

    if (before.type !== 'HARVEST' && after.type !== 'HARVEST') {
        const applied = await db.stockTransaction.findFirst({
            where: { tenantId: ctx.tenantId, logEntryId: before.id, type: { in: ['CONSUMPTION', 'HARVEST_IN'] } },
            select: { id: true },
        });
        if (!applied) return;
    }

    const lineIds = [before.operationParcelId, after.operationParcelId].filter((v): v is string => v !== null);
    const lines = lineIds.length
        ? await db.operationParcel.findMany({
              where: { tenantId: ctx.tenantId, id: { in: lineIds } },
              select: { id: true, parcelId: true },
          })
        : [];
    await lockStockLedger(db, ctx);
    const movements = await db.stockTransaction.findMany({
        where: { tenantId: ctx.tenantId, logEntryId: before.id, type: { in: ['CONSUMPTION', 'HARVEST_IN'] } },
        select: { type: true, lot: { select: { id: true, attributesJson: true } } },
        take: 100,
    });

    const parcelIds = lines.map((l) => l.parcelId);
    const newField = repointed ? lines.find((l) => l.id === after.operationParcelId)?.parcelId : undefined;
    for (const { lot } of movements.filter((m) => m.type === 'HARVEST_IN')) {
        const field = harvestedFromParcelId(lot.attributesJson);
        if (field) parcelIds.push(field);
        // The harvest was moved to another field's operation: that is its field now.
        if (newField && newField !== field) {
            await InventoryRepository.setLotAttributes(db, ctx, lot.id, {
                ...((lot.attributesJson as Prisma.JsonObject | null) ?? {}),
                harvestedFromParcelId: newField,
            } as Prisma.InputJsonObject);
        }
    }
    await relinkFieldHarvests(db, ctx, {
        parcelIds,
        since: before.occurredAt < after.occurredAt ? before.occurredAt : after.occurredAt,
        reason: 'entry_corrected',
    });
}

/** The entry's harvest that is in stock now: its lot is neither withdrawn nor undone. */
function standingHarvest(db: PrismaTx, ctx: RequestContext, logEntryId: string) {
    return db.stockTransaction.findFirst({
        where: {
            tenantId: ctx.tenantId,
            logEntryId,
            type: 'HARVEST_IN',
            quantityDelta: { gt: 0 },
            lot: { is: { withdrawnAt: null, deletedAt: null } },
        },
        select: { lotId: true, lot: { select: { lotCode: true } } },
    });
}

/**
 * A harvest entry made without its stock (from the planting board, or as a field
 * activity) gets it here, once, and so does one whose recorded harvest was
 * withdrawn: withdrawing is how a wrong one is undone, so the real one must have
 * somewhere to go. The caller has just written the entry's row, so a second
 * request for the same entry waits for this one and then finds the lot.
 */
async function putHarvestInStock(
    db: PrismaTx,
    ctx: RequestContext,
    entry: LineageEntry,
    harvest: HarvestPayload,
    /** The entry's version before this edit; the refusal rolls the edit back. */
    entryVersion: number,
): Promise<void> {
    if (entry.type !== 'HARVEST' || entry.status !== 'DONE') {
        throw codedBadRequest(
            'HARVEST_OUTPUT_NEEDS_DONE',
            'Only a finished harvest can record stock. Set the entry to a harvest that is done first.',
        );
    }
    // New stock is new work, like a new entry (#1325).
    await assertNotPastDueRestricted(ctx, 'journal.create', db);
    const made = await standingHarvest(db, ctx, entry.id);
    if (made) {
        throw codedConflict(
            'JOURNAL_HARVEST_LOT_EXISTS',
            'This harvest already has a lot in stock. Correct the quantity on that lot, or withdraw it there.',
            undefined,
            // The version lets a client send the rest of the edit without
            // `harvest` and still be told if somebody changed the entry.
            { lotId: made.lotId, lotCode: made.lot.lotCode, currentVersion: entryVersion },
        );
    }
    const withdrawn = await db.stockTransaction.findFirst({
        where: {
            tenantId: ctx.tenantId,
            logEntryId: entry.id,
            type: 'HARVEST_IN',
            lot: { is: { withdrawnAt: { not: null } } },
        },
        select: { id: true },
    });
    await recordHarvestOutput(db, ctx, entry, harvest, await harvestedPlantingIds(db, ctx, entry.id), !!withdrawn);
}

/**
 * An entry stops being a finished harvest only after its lot is withdrawn. The
 * lot, its links and its yield would stay behind, and the trace would list the
 * harvested lot and say in the same answer that the field was not harvested.
 *
 * Asked only when the edit changes the type or the status, so an old entry that
 * is already in that state can still have its title corrected.
 */
async function assertHarvestLotMayGo(
    db: PrismaTx,
    ctx: RequestContext,
    entry: { id: string; type: string; status: string; version: number },
    data: Pick<UpdateLogEntryData, 'type' | 'status'>,
): Promise<void> {
    const type = data.type ?? entry.type;
    const status = data.status ?? entry.status;
    if (type === entry.type && status === entry.status) return;
    if (type === 'HARVEST' && status === 'DONE') return;
    const standing = await standingHarvest(db, ctx, entry.id);
    if (!standing) return;
    // With INVENTORY off the lot cannot be withdrawn, and the farm keeps no stock
    // for the entry to disagree with. Creating a harvest treats it the same way.
    if (!resolveEnabledModules(await ModuleSettingsRepository.get(db, ctx)).includes('INVENTORY')) return;
    throw codedConflict(
        'JOURNAL_HARVEST_LOT_STANDS',
        'This harvest has a lot in stock. Withdraw the harvest on that lot first, then change the type or the status of the entry.',
        { lotCode: standing.lot.lotCode },
        { lotId: standing.lotId, lotCode: standing.lot.lotCode, currentVersion: entry.version },
    );
}

// ─── Update ─────────────────────────────────────────────────────────

export async function updateLogEntry(
    ctx: RequestContext,
    id: string,
    data: UpdateLogEntryData,
    /** The row version the client saw, from `If-Match`. Absent = online edit. */
    expectedVersion?: number,
    /** The outbox item id, from `Idempotency-Key`. Absent = online edit. */
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);

    const input: UpdateLogEntryInput = {
        type: data.type,
        status: data.status,
        title: data.title !== undefined ? sanitizePlainText(data.title) : undefined,
        // A person changing the title makes this row THEIRS, so the
        // server's descriptor must go (#1073). Left in place it would keep
        // asserting a composition that no longer describes the text, and any
        // reader that resolves `titleKey` in preference to `title` — which is
        // what the descriptor is FOR — would silently re-render the operator's
        // edit away. Only a title edit clears it: changing an entry's notes or
        // date does not make its auto-composed title less accurate.
        titleKey: data.title !== undefined ? null : undefined,
        titleParams: data.title !== undefined ? null : undefined,
        notes:
            data.notes === undefined
                ? undefined
                : data.notes === null
                    ? null
                    : sanitizeRichTextHtml(data.notes),
        occurredAt: data.occurredAt ? new Date(data.occurredAt) : undefined,
        operationParcelId: data.operationParcelId,
        costAmount: data.costAmount,
        costCurrency: data.costCurrency,
        quantities: data.quantities?.map((q) => ({
            measure: q.measure,
            value: q.value,
            unitId: q.unitId,
            label: q.label != null ? sanitizePlainText(q.label) : null,
        })),
        locationIds: data.locationIds,
        equipmentIds: data.equipmentIds,
    };

    if (input.title !== undefined && !input.title) {
        throw codedBadRequest('JOURNAL_TITLE_REQUIRED', 'Title is required');
    }

    const harvest = data.harvest ?? null;
    // Asked before the write: with the module off the figures would be dropped.
    if (harvest) await assertModuleEnabled(ctx, 'INVENTORY');

    return runInTenantContext(ctx, async (db) => {
        const found = await JournalRepository.getById(db, ctx, id);
        if (!found) throw codedNotFound('JOURNAL_ENTRY_NOT_FOUND', 'Journal entry not found');
        await assertMayChangeTreatmentRow(db, ctx, found.treatmentGroupId, assertCanEditTreatment);
        let existing = found;

        // The form sends back every machine the entry has, and one of them may
        // have been deleted since. Only what is being added is checked.
        const linked = new Set(existing.equipment?.map((e) => e.assetId));
        const added = data.equipmentIds?.filter((assetId) => !linked.has(assetId));
        await assertLinksValid(db, ctx, data.locationIds, added, data.operationParcelId);

        // What can move a field's season takes the farm-wide stock lock below, so
        // the operation line comes before the entry, as it does when the line is
        // completed again. See the lock order on `lockStockLedger`.
        const movesSeason =
            harvest !== null
            || data.occurredAt !== undefined
            || data.type !== undefined
            || data.status !== undefined
            || data.operationParcelId !== undefined;
        if (movesSeason) {
            // Read again under the lock: an edit waited for has moved the entry,
            // and the season is re-read from where it stood until now.
            const locked = (await lockEntryRows(db, ctx, found)) && (await JournalRepository.getById(db, ctx, id));
            if (!locked) throw codedNotFound('JOURNAL_ENTRY_NOT_FOUND', 'Journal entry not found');
            existing = locked;
        }

        // ── Optimistic lock (#919) ──────────────────────────────────────
        // A compare-and-swap on `version`, as its OWN statement rather than a
        // condition on the content write: the repository update performs nested
        // child-collection replaces, and `updateMany` cannot express those. So
        // this claims the row first and the content write follows, both inside
        // the one transaction, which makes them atomic together.
        //
        // Skipped entirely when the caller sent no If-Match — an online edit
        // from the modal has no version to assert and keeps today's behaviour.
        if (expectedVersion !== undefined) {
            const claimed = await db.logEntry.updateMany({
                where: { id, tenantId: ctx.tenantId, version: expectedVersion },
                data: { version: { increment: 1 }, lastMutationId: idempotencyKey ?? null },
            });

            if (claimed.count === 0) {
                // Either somebody else moved the row, or this is a REPLAY of a
                // write that already landed — the operator's own success. The
                // second is not a conflict and must never be presented as one:
                // asking someone to resolve keep-mine versus take-server
                // against themselves is a question with no right answer (#913).
                const current = await db.logEntry.findFirst({
                    where: { id, tenantId: ctx.tenantId },
                    select: { version: true, lastMutationId: true },
                });
                if (idempotencyKey && current?.lastMutationId === idempotencyKey) {
                    return existing;
                }
                throw staleData('This entry changed while you were offline.', {
                    currentVersion: current?.version ?? null,
                    expectedVersion,
                });
            }
        }

        await assertHarvestLotMayGo(db, ctx, existing, data);
        const entry = await JournalRepository.updateLogEntry(db, ctx, id, input);
        await relinkAfterEntryChange(db, ctx, existing, entry);
        if (harvest) await putHarvestInStock(db, ctx, entry, harvest, existing.version);
        if (input.occurredAt) await moveHarvestYieldDates(db, ctx, [existing], entry.occurredAt);

        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'LogEntry',
            entityId: id,
            details: 'Journal entry updated',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'LogEntry',
                operation: 'updated',
                changedFields: Object.keys(data).filter((k) => (data as Record<string, unknown>)[k] !== undefined),
                after: { type: entry.type, title: entry.title, status: entry.status },
                summary: 'Journal entry updated',
            },
        });

        return entry;
    });
}

// ─── Delete ─────────────────────────────────────────────────────────

/**
 * Delete an entry for good, and undo what it did outside the diary: the stock
 * it consumed comes back, the stock it produced goes, and so does the yield it
 * minted. See `undoEntryEffects`.
 */
export async function deleteLogEntry(ctx: RequestContext, id: string) {
    assertCanWrite(ctx);

    return runInTenantContext(ctx, async (db) => {
        const existing = await JournalRepository.getById(db, ctx, id);
        if (!existing) throw codedNotFound('JOURNAL_ENTRY_NOT_FOUND', 'Journal entry not found');
        await assertMayChangeTreatmentRow(db, ctx, existing.treatmentGroupId, assertCanDeleteTreatment);

        if (!(await lockEntryRows(db, ctx, existing))) {
            throw codedNotFound('JOURNAL_ENTRY_NOT_FOUND', 'Journal entry not found');
        }
        const { seasons } = await undoEntryEffects(db, ctx, {
            logEntryIds: [id],
            reason: 'DIARY_RECORD_DELETED',
            subject: { entityType: 'LogEntry', entityId: id },
        });
        await JournalRepository.hardDelete(db, ctx, id);
        if (seasons) await relinkFieldHarvests(db, ctx, { ...seasons, reason: 'record_deleted' });

        await logEvent(db, ctx, {
            action: 'ENTITY_DELETED',
            entityType: 'LogEntry',
            entityId: id,
            details: 'Journal entry deleted',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'LogEntry',
                operation: 'deleted',
                summary: 'Journal entry deleted — rows erased, «Кошче» removed 2026-10-24',
            },
        });

        return { success: true };
    });
}

// ─── Photo logging (file attach / detach) ───────────────────────────

/**
 * Upload a photo/document, create its FileRecord through the same
 * storage pipeline evidence uploads use, and link it to the entry via
 * LogEntryFile. Returns the created link (with the FileRecord).
 *
 * Offline exactly-once: a queued photo re-sent over a flaky link (the
 * response to the first POST was lost, so the outbox replayed it) carries
 * the same `Idempotency-Key`. Dedup is CONTENT-ADDRESSED — the identical
 * bytes hash to the same SHA-256, resolve to the same FileRecord, and the
 * `@@unique([logEntryId, fileRecordId])` link already exists. We detect that
 * and return the ORIGINAL link instead of throwing a unique-violation or
 * attaching the same photo twice. `idempotencyKey` is threaded for the
 * audit trail; the link check is the actual guarantee.
 */
export async function uploadLogEntryPhoto(
    ctx: RequestContext,
    logEntryId: string,
    file: File,
    caption?: string | null,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);

    // #2030 — the past-due gate, HERE rather than inherited.
    //
    // CLAUDE.md, `entitlements.ts` and `ingest.ts` each ASSERTED, until this
    // change, that uploads were gated once at `ingestUploadedFile` — "the choke
    // point every record-backed upload reaches". Measured 2026-10-23: two of
    // six paths reached it, and `assertTenantNotPastDueRestricted` had exactly
    // ONE call site in the repository. This path was not it, so a past-due
    // tenant could still store bytes through it. All three now say so.
    //
    // `journal.ts` does call `assertNotPastDueRestricted(ctx, 'journal.create')`
    // — in `createLogEntryImpl`, a DIFFERENT function. This one is exported and
    // routed at `POST /api/t/{slug}/journal/{id}/files`, so an attachment to an
    // existing entry never traversed that check. #2030 described the attachment
    // as riding along on the entry's capability; it does not.
    await assertTenantNotPastDueRestricted(ctx.tenantId, 'upload');

    // `file.type` is the CLIENT's claim; the bytes are checked below. Same
    // contract as the evidence upload — see the note there.
    const declaredMime = file.type || 'application/octet-stream';
    if (!isAllowedMime(declaredMime)) {
        throw codedBadRequest('FILE_TYPE_NOT_ALLOWED', `MIME type "${declaredMime}" is not allowed`, {
            reason: 'declared',   // the client's CLAIM, not the bytes (#2059)
        });
    }
    if (!isAllowedSize(file.size)) {
        // See ingest.ts: the cap travels as a param so the catalogue entry
        // can name it (#1918).
        throw codedBadRequest(
            'FILE_TOO_LARGE',
            `File exceeds the maximum size of ${FILE_MAX_SIZE_BYTES} bytes`,
            { maxBytes: String(FILE_MAX_SIZE_BYTES) },
        );
    }

    // The entry first: bytes for an entry that does not exist are never
    // written. Asked again inside the write below.
    //
    // No early storage check here, unlike the other upload paths: a photo
    // replayed from the offline queue may already be attached, needs no room,
    // and must be answered with its existing link even on a full farm.
    await runInTenantContext(ctx, async (db) => {
        const entry = await JournalRepository.getById(db, ctx, logEntryId);
        if (!entry) throw codedNotFound('JOURNAL_ENTRY_NOT_FOUND', 'Journal entry not found');
    });

    const storage = getStorageProvider();
    const originalName = file.name || 'photo';
    const pathKey = buildTenantObjectKey(ctx.tenantId, 'general', originalName);

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const { resolved: mimeType, detected, corrected } = reconcileMimeType(declaredMime, buffer);
    if (corrected) {
        if (!isAllowedMime(mimeType)) {
            throw codedBadRequest('FILE_TYPE_NOT_ALLOWED',
                `File content is "${mimeType}", which is not allowed`,
                // The SIGNATURE beat the claim — a different refusal from
                // `declared`, and the one worth telling a user apart (#2059).
                { reason: 'content' },
            );
        }
        logger.warn('journal upload declared a MIME type its bytes contradict', {
            component: 'journal',
            tenantId: ctx.tenantId,
            declaredMime,
            detected,
        });
    }

    // Terminal scan status before the record is usable — see evidence.ts.
    //
    // Ahead of the write since #1812, because the strip below decodes the
    // caller's bytes and that decode wants scanned input.
    const scanStatus = await scanUploadedBuffer(buffer);
    // Refused here, with nothing decoded and nothing written: no mode would
    // ever serve it back. A PENDING file is kept, and the download gate holds
    // it — the split `ingestUploadedFile` calls `storeUnverified`.
    assertNotInfected(scanStatus, { component: 'journal', subjectId: ctx.tenantId });

    // EXIF/GPS stripped before the bytes land — #1812. A journal attachment
    // is a photo taken at the operation it records, so its GPS tag is the
    // parcel's location. Non-images pass through undecoded.
    const { bytes: imageStripped } = await stripImageMetadata(buffer, mimeType, {
        component: 'journal',
    });

    // …and document metadata stripped from a PDF — #2035.
    //
    // CHAINED rather than branched, and the two are mutually exclusive by
    // resolved MIME: `stripImageMetadata` returns a PDF untouched and
    // undecoded (it must never reach libvips, which would rasterise away the
    // text layer that for an invoice or a БАБХ form IS the content), and
    // `stripPdfMetadata` returns an image untouched. So each file is rewritten
    // by exactly one of them, and a type neither handles — a zip, a shapefile
    // — passes through both.
    //
    // Unlike the image strip this one can REFUSE: a PDF whose bytes cannot be
    // parsed throws a coded 400 rather than being stored unstripped, because a
    // privacy property that degrades silently to no privacy is not one.
    const { bytes: toStore } = await stripPdfMetadata(imageStripped, mimeType, {
        component: 'journal',
    });

    // `toStore`, so `writeResult.sha256` digests the bytes actually stored.
    const readable = Readable.from(toStore);
    const writeResult = await storage.write(pathKey, readable, { mimeType });

    const cleanCaption = caption != null ? sanitizePlainText(caption) || null : null;

    const attached = await recordingStoredObjects(ctx.tenantId, [pathKey], () => runInTenantContext(ctx, async (db) => {
        const entry = await JournalRepository.getById(db, ctx, logEntryId);
        if (!entry) throw codedNotFound('JOURNAL_ENTRY_NOT_FOUND', 'Journal entry not found');

        // Exactly-once backstop for the concurrent-flush race: on reconnect the
        // SAME queued photo is drained by BOTH the in-page sender AND the SW
        // background sync (plus retries). Without serialisation each request's
        // `findBySha256`→`createPending` check-then-create misses and mints a
        // DISTINCT FileRecord → distinct fileRecordId → the
        // `@@unique([logEntryId, fileRecordId])` link guard never collides →
        // duplicate attachments. A transaction-scoped advisory lock keyed on
        // (tenant, content-hash) serialises same-content uploads: the loser then
        // finds the winner's FileRecord + link and returns it as exactly-once.
        // Released automatically on commit/rollback.
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${ctx.tenantId}:${writeResult.sha256}`}))`;

        // Reuse an existing identical FileRecord if one is already stored
        // (SHA-256 dedup), else create + mark stored.
        const existingFile = await FileRepository.findBySha256(db, ctx.tenantId, writeResult.sha256, 'logEntryFiles');
        let fileRecordId: string;
        if (existingFile && existingFile.status === 'STORED') {
            fileRecordId = existingFile.id;
            try { await storage.delete(pathKey); } catch { /* best effort */ }

            // Exactly-once replay guard: if this identical file is ALREADY
            // linked to the entry, this is a replayed upload (the first
            // response was lost). Return the original link — never a second
            // LogEntryFile row, never a re-classification.
            const existingLink = await JournalRepository.findFileLink(db, ctx, logEntryId, fileRecordId);
            if (existingLink) {
                return existingLink;
            }
        } else {
            const fileRecord = await FileRepository.createPending(db, ctx, {
                pathKey,
                originalName,
                mimeType,
                sizeBytes: writeResult.sizeBytes,
                sha256: writeResult.sha256,
                storageProvider: storage.name,
                bucket: env.S3_BUCKET || null,
                domain: 'general',
            });
            // Scan before the file is treated as usable, and persist a TERMINAL
            // status. Leaving it PENDING was a trap: nothing advances that state.
            await FileRepository.markStored(db, ctx, fileRecord.id, scanStatus);
            fileRecordId = fileRecord.id;
        }

        // Attach — with a unique-violation backstop for the concurrent-replay
        // race (two flushes of the same queued photo hit
        // `@@unique([logEntryId, fileRecordId])` at once). The loser re-reads
        // the winner's link and returns it as exactly-once.
        let link: Awaited<ReturnType<typeof JournalRepository.attachFile>>;
        try {
            link = await JournalRepository.attachFile(db, ctx, logEntryId, fileRecordId, cleanCaption);
        } catch (err) {
            if (isUniqueViolation(err)) {
                const winner = await JournalRepository.findFileLink(db, ctx, logEntryId, fileRecordId);
                if (winner) {
                    return winner;
                }
            }
            throw err;
        }

        await logEvent(db, ctx, {
            action: 'LOG_ENTRY_FILE_ATTACHED',
            entityType: 'LogEntry',
            entityId: logEntryId,
            details: `Photo attached: ${fileRef(fileRecordId)}`,
            detailsJson: {
                category: 'relationship',
                operation: 'linked',
                sourceEntity: 'LogEntry',
                sourceId: logEntryId,
                targetEntity: 'FileRecord',
                targetId: fileRecordId,
                relation: 'PHOTO',
                ...(idempotencyKey ? { idempotencyKey } : {}),
            },
        });

        return link;
    }));

    return attached;
}

/** Attach an already-uploaded FileRecord to a journal entry. */
export async function attachLogEntryFile(
    ctx: RequestContext,
    logEntryId: string,
    fileRecordId: string,
    caption?: string | null,
) {
    assertCanWrite(ctx);
    const cleanCaption = caption != null ? sanitizePlainText(caption) || null : null;

    return runInTenantContext(ctx, async (db) => {
        const entry = await JournalRepository.getById(db, ctx, logEntryId);
        if (!entry) throw codedNotFound('JOURNAL_ENTRY_NOT_FOUND', 'Journal entry not found');

        const file = await FileRepository.getById(db, ctx, fileRecordId);
        if (!file) throw codedBadRequest('INVALID_FILE', 'That file was not found.');

        const existingLink = await JournalRepository.getFileLink(db, ctx, logEntryId, fileRecordId);
        if (existingLink) return existingLink;

        const link = await JournalRepository.attachFile(db, ctx, logEntryId, fileRecordId, cleanCaption);

        await logEvent(db, ctx, {
            action: 'LOG_ENTRY_FILE_ATTACHED',
            entityType: 'LogEntry',
            entityId: logEntryId,
            details: `File attached: ${fileRef(fileRecordId)}`,
            detailsJson: {
                category: 'relationship',
                operation: 'linked',
                sourceEntity: 'LogEntry',
                sourceId: logEntryId,
                targetEntity: 'FileRecord',
                targetId: fileRecordId,
                relation: 'PHOTO',
            },
        });

        return link;
    });
}

/** Detach a FileRecord from a journal entry (the FileRecord survives). */
export async function detachLogEntryFile(ctx: RequestContext, logEntryId: string, fileRecordId: string) {
    assertCanWrite(ctx);

    return runInTenantContext(ctx, async (db) => {
        const link = await JournalRepository.getFileLink(db, ctx, logEntryId, fileRecordId);
        if (!link) throw codedNotFound('JOURNAL_FILE_LINK_NOT_FOUND', 'Journal entry file link not found');

        await JournalRepository.detachFile(db, ctx, logEntryId, fileRecordId);

        await logEvent(db, ctx, {
            action: 'LOG_ENTRY_FILE_DETACHED',
            entityType: 'LogEntry',
            entityId: logEntryId,
            details: `File detached: ${fileRef(fileRecordId)}`,
            detailsJson: {
                category: 'relationship',
                operation: 'unlinked',
                sourceEntity: 'LogEntry',
                sourceId: logEntryId,
                targetEntity: 'FileRecord',
                targetId: fileRecordId,
            },
        });

        return { success: true };
    });
}
