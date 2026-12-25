import { Prisma } from '@prisma/client';
import { RequestContext } from '../types';
import { isUniqueViolation } from '@/lib/errors/prisma';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { canConvert, convert } from '@/lib/units/unit-conversion';
import { tonnesPerHectare } from '@/lib/grain/moisture';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { logEvent } from '../events/audit';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { traceAgUsecase } from '@/lib/observability';
import { trace } from '@opentelemetry/api';
import { ModuleSettingsRepository } from '../repositories/ModuleSettingsRepository';
import { resolveEnabledModules } from '@/lib/modules';
import type {
    CreateYieldRecordInput,
    UpdateYieldRecordInput,
} from '../schemas/grain.schemas';

/**
 * Yield records — actual harvest production totals (ENTERPRISE-grain, GRAIN
 * module). Gross tonnes realised against a Planting / field / Season with
 * the moisture basis + area for a t/ha derivation.
 *
 * Shape mirrors `crop-planning.ts`:
 *   - authorize via assertCanRead/Write BEFORE data access,
 *   - sanitize user free text (commodity / valuationNotes →
 *     sanitizePlainText) — valuationNotes is ALSO encrypted at rest by the
 *     Epic B manifest,
 *   - the NUMERIC magnitudes (grossTonnes / moisturePct / areaHa) stay
 *     PLAINTEXT Decimals so the yield rollups can SUM them,
 *   - emit a hash-chained audit event on EVERY mutation,
 *   - all DB access through runInTenantContext (RLS-bound) + bounded `take:`.
 */

const LIST_TAKE = 500;

/** Prisma Decimal | null → plain number | null. */
function dec(v: Prisma.Decimal | null | undefined): number | null {
    if (v == null) return null;
    return typeof v === 'number' ? v : Number(v.toString());
}

function parseDate(value: string | null | undefined, label: string): Date | null {
    if (value == null) return null;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) throw codedBadRequest('YIELD_RECORD_INVALID_DATE', `${label} must be a valid date`, { field: label });
    return d;
}

/**
 * Shape a YieldRecord row into a DTO.
 *
 * Two derived figures ride along:
 *
 *   `netTonnesStd` — grossTonnes expressed at the 14% standard moisture
 *     basis. Read from the database-generated column rather than computed
 *     here, so the number a reader sees is the same one the rollups SUM.
 *     Null when moisture was never measured: that record's comparable
 *     weight is unknown, and pretending otherwise is what made two
 *     harvests at different moistures look identical.
 *
 *   `tPerHa` — via the shared `tonnesPerHectare` helper, over the HARVESTED
 *     area. It is the moisture-adjusted tonnage where one exists, so two
 *     fields are ranked on one basis, and falls back to gross where
 *     moisture is unknown (with `tPerHaBasis` saying which was used, so a
 *     reader is never left guessing). The season recap and the year-end PDF
 *     call the SAME helper — that divergence (7.0 t/ha on screen, 4.2 in
 *     the PDF) came from two call sites picking different denominators.
 */
/**
 * Exported ONLY so the response-shape contract test can run the real mapper
 * and parse its output with the published schema in strict mode. A schema
 * checked against a hand-written fixture is checked against its own author;
 * checked against this, a field added or dropped here reddens the contract.
 */
export function toDto(row: {
    id: string;
    plantingId: string | null;
    locationId: string | null;
    seasonId: string | null;
    commodity: string | null;
    harvestedAt: Date | null;
    grossTonnes: Prisma.Decimal | null;
    moisturePct: Prisma.Decimal | null;
    areaHa: Prisma.Decimal | null;
    netTonnesStd?: Prisma.Decimal | null;
    /** Absent on LIST rows — see YIELD_LIST_SELECT. */
    valuationNotes?: string | null;
    createdAt: Date;
    updatedAt: Date;
    planting?: { id: string; successionNumber: number } | null;
    location?: { id: string; name: string } | null;
    season?: { id: string; name: string } | null;
}) {
    const grossTonnes = dec(row.grossTonnes);
    const areaHa = dec(row.areaHa);
    const netTonnesStd = dec(row.netTonnesStd);
    // Adjusted where we have it, gross otherwise — and the DTO says which,
    // so a t/ha shown next to another t/ha is never silently on a different
    // basis. The zero-guard lives in the helper (area 0 → null, not 0 t/ha).
    const tPerHa = tonnesPerHectare(netTonnesStd ?? grossTonnes, areaHa);
    return {
        id: row.id,
        plantingId: row.plantingId,
        locationId: row.locationId,
        seasonId: row.seasonId,
        commodity: row.commodity,
        harvestedAt: row.harvestedAt,
        grossTonnes,
        moisturePct: dec(row.moisturePct),
        areaHa,
        netTonnesStd,
        tPerHa,
        /** Which tonnage `tPerHa` was computed from. */
        tPerHaBasis: (netTonnesStd != null ? 'standard-moisture' : 'gross') as
            | 'standard-moisture'
            | 'gross',
        // Undefined (not null) on list rows: null would assert "this record
        // has no notes", which is a different claim from "not sent here".
        ...(row.valuationNotes !== undefined ? { valuationNotes: row.valuationNotes } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        planting: row.planting ?? null,
        location: row.location ?? null,
        season: row.season ?? null,
    };
}

const YIELD_INCLUDE = {
    planting: { select: { id: true, successionNumber: true } },
    location: { select: { id: true, name: true } },
    season: { select: { id: true, name: true } },
} satisfies Prisma.YieldRecordInclude;

/**
 * The LIST projection — every scalar EXCEPT `valuationNotes`.
 *
 * An explicit allowlist rather than an omit: a column added later should
 * default to NOT being broadcast, and with `omit` it would ship the moment
 * it is added with nobody noticing.
 *
 * `valuationNotes` is commercial valuation commentary, encrypted at rest by
 * the Epic B manifest, and its only renderer is the write-gated edit form.
 * Including it in the list meant every READER received decrypted commercial
 * text — inlined into the RSC payload of a page they can look at but not
 * act on. It is fetched on demand from `getYieldRecord` instead.
 */
const YIELD_LIST_SELECT = {
    id: true,
    plantingId: true,
    locationId: true,
    seasonId: true,
    commodity: true,
    harvestedAt: true,
    grossTonnes: true,
    moisturePct: true,
    areaHa: true,
    netTonnesStd: true,
    createdAt: true,
    updatedAt: true,
    ...YIELD_INCLUDE,
} satisfies Prisma.YieldRecordSelect;

/**
 * Multi-select by design: each facet on the yield page declares
 * `multiple: true`, so "the 2025 and 2026 seasons" is one filter, not two
 * requests. Arrays here, `{ in: [...] }` in the query.
 */
export interface YieldRecordListFilters {
    seasonIds?: string[];
    locationIds?: string[];
    plantingIds?: string[];
    /** Commodity facet — plaintext, and the reason free text fragments it. */
    commodities?: string[];
    /**
     * Free-text search over commodity / field / season.
     *
     * Server-side because the in-memory client filter only ever saw the
     * loaded page: a match on row 501 was invisible, and the user was told
     * "no results" for a record that exists. Deliberately EXCLUDES
     * `valuationNotes` — it is encrypted at rest, so a LIKE over it cannot
     * match anything. Searching it would look thorough and return nothing,
     * which is worse than a narrower search that works.
     */
    q?: string;
}

/** Search predicate shared by the page read and its count. */
function buildYieldSearchWhere(q: string): Prisma.YieldRecordWhereInput {
    const term = q.trim();
    if (!term) return {};
    return {
        OR: [
            { commodity: { contains: term, mode: 'insensitive' } },
            { location: { name: { contains: term, mode: 'insensitive' } } },
            { season: { name: { contains: term, mode: 'insensitive' } } },
        ],
    };
}

export async function listYieldRecords(
    ctx: RequestContext,
    filters: YieldRecordListFilters = {},
    opts: { take?: number } = {},
) {
    assertCanRead(ctx);
    const where: Prisma.YieldRecordWhereInput = {
        tenantId: ctx.tenantId,
        deletedAt: null,
        ...(filters.seasonIds?.length ? { seasonId: { in: filters.seasonIds } } : {}),
        ...(filters.locationIds?.length ? { locationId: { in: filters.locationIds } } : {}),
        ...(filters.plantingIds?.length ? { plantingId: { in: filters.plantingIds } } : {}),
        ...(filters.commodities?.length ? { commodity: { in: filters.commodities } } : {}),
        ...(filters.q ? buildYieldSearchWhere(filters.q) : {}),
    };
    const take = opts.take ?? LIST_TAKE;

    return runInTenantContext(ctx, async (db) => {
        const rows = await db.yieldRecord.findMany({
            where,
            orderBy: [{ harvestedAt: 'desc' }, { createdAt: 'desc' }],
            select: YIELD_LIST_SELECT,
            take,
        });

        // The cap used to be silent: a farm with 600 harvest records saw 500
        // and was told nothing, so a season total read off this page was
        // simply wrong. Count only when the page came back FULL — in the
        // ordinary case the page length IS the total and the query is skipped.
        const truncated = rows.length === take;
        const totalCount = truncated ? await db.yieldRecord.count({ where }) : rows.length;

        return { rows: rows.map(toDto), totalCount, truncated };
    });
}

export async function getYieldRecord(ctx: RequestContext, id: string) {
    assertCanRead(ctx);
    const row = await runInTenantContext(ctx, async (db) => {
        const record = await db.yieldRecord.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            include: YIELD_INCLUDE,
        });
        if (!record) throw codedNotFound('YIELD_RECORD_NOT_FOUND', 'That yield record was not found.');
        return record;
    });
    return toDto(row);
}

/**
 * Create a yield record, at most once per `idempotencyKey`.
 *
 * A yield feeds net worth through `netTonnesStd`, so a replayed outbox item
 * that books the harvest twice moves a number the operator trusts. Mirrors
 * `createLogEntry` and `createCostEntry`.
 */
export async function createYieldRecord(
    ctx: RequestContext,
    input: CreateYieldRecordInput,
    idempotencyKey?: string | null,
) {
    return traceAgUsecase('yield-record.createYieldRecord', ctx, async () => {
        try {
            return await createYieldRecordImpl(ctx, input, idempotencyKey);
        } catch (err) {
            // Race backstop — see createCostEntry.
            if (idempotencyKey && isUniqueViolation(err)) {
                const existing = await findByClientMutationId(ctx, idempotencyKey);
                if (existing) return existing;
            }
            throw err;
        }
    });
}

/**
 * The row a previous attempt at this same write already created, or null —
 * returned through `toDto` so the replay answer is shape-identical to the
 * create answer.
 *
 * That is not a nicety. A dedupe that returns the bare row gives the caller a
 * different payload on the retry than on the first attempt, and the retry is
 * the path that only runs when the connection is bad — so the odd shape
 * arrives exactly where it is least likely to have been tested. The
 * typechecker caught this one: `tPerHa` is computed by `toDto` and was
 * missing from the replay.
 *
 * Deleted since or not: the deleted row still holds the key, so a new one could
 * not be written under it, and a retry must not undo a deletion.
 */
async function findByClientMutationId(ctx: RequestContext, clientMutationId: string) {
    const row = await runInTenantContext(ctx, (db) =>
        db.yieldRecord.findFirst({
            where: { tenantId: ctx.tenantId, clientMutationId },
            include: YIELD_INCLUDE,
        }),
    );
    return row ? toDto(row) : null;
}

async function createYieldRecordImpl(
    ctx: RequestContext,
    input: CreateYieldRecordInput,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);

    if (idempotencyKey) {
        const existing = await findByClientMutationId(ctx, idempotencyKey);
        if (existing) return existing;
    }

    const commodity = input.commodity != null ? sanitizePlainText(input.commodity) : null;
    const valuationNotes = input.valuationNotes != null ? sanitizePlainText(input.valuationNotes) : null;
    if (input.grossTonnes != null && input.grossTonnes < 0) {
        throw codedBadRequest('YIELD_RECORD_TONNES_NEGATIVE', 'Gross tonnes must be zero or positive');
    }
    if (input.areaHa != null && input.areaHa < 0) {
        throw codedBadRequest('YIELD_RECORD_AREA_NEGATIVE', 'Area must be zero or positive');
    }
    const harvestedAt = parseDate(input.harvestedAt, 'Harvested-at date');

    const row = await runInTenantContext(ctx, async (db) => {
        // Validate optional FKs belong to the tenant.
        if (input.plantingId) {
            const planting = await db.planting.findFirst({
                where: { id: input.plantingId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!planting) throw codedBadRequest(
                    'REFERENCE_NOT_IN_TENANT',
                    'Planting not found or belongs to a different tenant',
                    { reference: 'planting' },
                );
        }
        if (input.locationId) {
            const location = await db.location.findFirst({
                where: { id: input.locationId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!location) throw codedBadRequest(
                    'REFERENCE_NOT_IN_TENANT',
                    'Location not found or belongs to a different tenant',
                    { reference: 'location' },
                );
        }
        if (input.seasonId) {
            const season = await db.season.findFirst({
                where: { id: input.seasonId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!season) throw codedBadRequest(
                    'REFERENCE_NOT_IN_TENANT',
                    'Season not found or belongs to a different tenant',
                    { reference: 'season' },
                );
        }

        const record = await db.yieldRecord.create({
            data: {
                tenantId: ctx.tenantId,
                plantingId: input.plantingId ?? null,
                locationId: input.locationId ?? null,
                seasonId: input.seasonId ?? null,
                commodity,
                harvestedAt,
                grossTonnes: input.grossTonnes ?? null,
                moisturePct: input.moisturePct ?? null,
                areaHa: input.areaHa ?? null,
                valuationNotes,
                clientMutationId: idempotencyKey ?? null,
            },
            include: YIELD_INCLUDE,
        });
        await logEvent(db, ctx, {
            action: 'HARVEST_YIELD_RECORDED',
            entityType: 'YieldRecord',
            entityId: record.id,
            details: `Recorded yield: ${commodity ?? 'harvest'} (${input.grossTonnes ?? 0} t)`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'YieldRecord',
                operation: 'created',
                after: { commodity, grossTonnes: input.grossTonnes ?? null, seasonId: input.seasonId ?? null },
                summary: `Recorded ${input.grossTonnes ?? 0} t of ${commodity ?? 'harvest'}`,
            },
        });
        return record;
    });
    trace.getActiveSpan()?.setAttributes({
        'ag.yieldRecordId': row.id,
        'ag.commodity': commodity ?? '',
        'ag.grossTonnes': input.grossTonnes ?? 0,
        'ag.areaHa': input.areaHa ?? 0,
        'ag.plantingId': input.plantingId ?? '',
    });

    return toDto(row);
}

// ─── Journal-minted yield (harvest reconciliation) ──────────────────

/** A journal HARVEST entry's payload, as far as the yield side needs it. */
export interface HarvestYieldInput {
    /** The HARVEST LogEntry that produced the stock lot. */
    logEntryId: string;
    /** The harvested-produce Item the lot holds — names the commodity. */
    itemId: string;
    /** Harvested amount in the item's DEFAULT unit (which is the lot's unit). */
    quantity: number;
    /** Parcel harvested, when the entry named one — resolves the field. */
    parcelId?: string | null;
    /** Plantings this entry realises; the first is taken as the yield's. */
    plantingIds?: string[];
    /** The entry's occurrence date — the harvest date. */
    occurredAt: Date;
    /**
     * The entry's earlier harvest was withdrawn. The yield that one minted gives
     * way to this one: a withdrawal leaves it for a person to settle, and asking
     * for the real harvest to be counted settles it.
     */
    replacesWithdrawn?: boolean;
}

export interface HarvestYieldResult {
    yieldRecordId: string | null;
    grossTonnes: number | null;
    /** Commodity name taken from the harvested item. */
    commodity: string | null;
    /** Planting the yield realises, when the entry linked one. */
    plantingId: string | null;
    /** Season resolved through the planting's crop plan. */
    seasonId: string | null;
    /** Why nothing new was recorded. Absent on a fresh record. */
    note?: 'already_recorded' | 'zero_quantity' | 'item_not_found' | 'unit_not_mass' | 'grain_disabled';
}

/**
 * Record the PRODUCTION side of a journal harvest — a YieldRecord linked to
 * the entry that minted the stock lot, so one farmer action lands both the
 * yield figure and the stock.
 *
 * This is the chosen reconciliation direction, and the direction matters.
 * `recordHarvestLot` requires a `logEntryId` as its provenance anchor (it is
 * written onto StockTransaction.logEntryId and LotLink.logEntryId), so
 * driving it from the yield page would mean fabricating a HARVEST journal
 * entry the farmer never wrote, or widening the ledger's provenance model —
 * either way a SECOND writer of stock. Going journal → yield adds none: the
 * inventory ledger keeps exactly one writer, and this function only ever
 * INSERTs a YieldRecord.
 *
 * Runs INSIDE the caller's tenant transaction (`db`), so the yield row and
 * the stock lot commit together or not at all. Authorization is the
 * caller's (`journal.createLogEntry` has already asserted write) — mirrors
 * `recordHarvestLot`, which is likewise tx-bound and caller-authorized.
 *
 * Returns a `note` instead of throwing when it cannot record, because a
 * harvest whose produce is counted in crates rather than weighed must still
 * succeed as a journal entry + stock lot. The UI gates the option on the
 * same rule, so the note is a backstop, not the normal path.
 */
export async function recordYieldFromHarvest(
    db: PrismaTx,
    ctx: RequestContext,
    input: HarvestYieldInput,
): Promise<HarvestYieldResult> {
    const empty = { yieldRecordId: null, grossTonnes: null, commodity: null, plantingId: null, seasonId: null } as const;

    // GRAIN-module gated, the same shape recordHarvestLot uses for INVENTORY.
    // The UI gate (a server-resolved `grainEnabled` prop) is the one users
    // meet; this is the one an API client meets. Production figures belong to
    // the grain module, so a tenant without it never grows a YieldRecord.
    const modules = resolveEnabledModules(await ModuleSettingsRepository.get(db, ctx));
    if (!modules.includes('GRAIN')) {
        return { ...empty, note: 'grain_disabled' };
    }
    if (!(input.quantity > 0)) {
        return { ...empty, note: 'zero_quantity' };
    }

    // Idempotency — a replayed offline journal create must not double-count
    // production. The unique index on (logEntryId, tenantId) is the real
    // guarantee; this read turns the collision into a clean no-op.
    const existing = await db.yieldRecord.findFirst({
        where: { logEntryId: input.logEntryId, tenantId: ctx.tenantId },
        select: { id: true, grossTonnes: true, deletedAt: true },
    });
    if (existing && !input.replacesWithdrawn) {
        return {
            ...empty,
            yieldRecordId: existing.id,
            grossTonnes: dec(existing.grossTonnes),
            note: 'already_recorded',
        };
    }

    const item = await db.item.findFirst({
        where: { id: input.itemId, tenantId: ctx.tenantId, deletedAt: null },
        select: { name: true, defaultUnit: { select: { key: true } } },
    });
    if (!item) {
        return { ...empty, note: 'item_not_found' };
    }

    // A yield record is measured in tonnes, so the harvest quantity has to
    // BE a mass. `canConvert` is dimensional: crates ('each') or a volume
    // ('l') are refused here rather than silently reinterpreted as tonnes.
    const unitKey = item.defaultUnit?.key ?? null;
    if (!unitKey || !canConvert(unitKey, 't')) {
        return { ...empty, note: 'unit_not_mass' };
    }
    // Decimal(14,3) — round at the column's precision so the stored value
    // and the value we report back are the same number.
    const grossTonnes = Math.round(convert(input.quantity, unitKey, 't') * 1e3) / 1e3;

    // Season comes from the planting's crop plan (CropPlan.seasonId is
    // required), which is what puts this production in the right bucket on
    // the per-season portfolio view. The field falls back to the planting's
    // parcel when the harvest payload named none.
    const plantingId = input.plantingIds?.[0] ?? null;
    let seasonId: string | null = null;
    let parcelId = input.parcelId ?? null;
    if (plantingId) {
        const planting = await db.planting.findFirst({
            where: { id: plantingId, tenantId: ctx.tenantId, deletedAt: null },
            select: { parcelId: true, cropPlan: { select: { seasonId: true } } },
        });
        if (planting) {
            seasonId = planting.cropPlan?.seasonId ?? null;
            parcelId = parcelId ?? planting.parcelId;
        }
    }

    // YieldRecord.locationId is the FIELD (a Location); the harvest payload
    // names a Parcel, which belongs to one.
    let locationId: string | null = null;
    if (parcelId) {
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { locationId: true },
        });
        locationId = parcel?.locationId ?? null;
    }

    // One entry holds one yield, deleted ones included, so the old row lets go of
    // it. It is kept, deleted, rather than written over: what somebody typed on
    // it (moisture, area) was measured on another harvest.
    if (existing) {
        await db.yieldRecord.updateMany({
            where: { id: existing.id, tenantId: ctx.tenantId },
            data: {
                logEntryId: null,
                ...(existing.deletedAt ? {} : { deletedAt: new Date(), deletedByUserId: ctx.userId ?? null }),
            },
        });
    }

    const commodity = sanitizePlainText(item.name);
    const record = await db.yieldRecord.create({
        data: {
            tenantId: ctx.tenantId,
            logEntryId: input.logEntryId,
            plantingId,
            locationId,
            seasonId,
            commodity,
            harvestedAt: input.occurredAt,
            grossTonnes,
            // areaHa stays NULL deliberately: a journal harvest does not say
            // how much area was cut. Defaulting to the parcel's total area
            // would silently assume a whole-field harvest and understate
            // t/ha on a partial one, so "unknown" is the honest value and
            // toDto already renders tPerHa as null for it.
            areaHa: null,
            // Likewise moisture — nothing in the journal measures it.
            moisturePct: null,
            valuationNotes: null,
        },
        select: { id: true },
    });

    await logEvent(db, ctx, {
        action: 'HARVEST_YIELD_RECORDED',
        entityType: 'YieldRecord',
        entityId: record.id,
        details: `Recorded yield from journal harvest: ${commodity} (${grossTonnes} t)`,
        detailsJson: {
            category: 'entity_lifecycle',
            entityName: 'YieldRecord',
            operation: 'created',
            after: {
                commodity,
                grossTonnes,
                seasonId,
                logEntryId: input.logEntryId,
                ...(existing ? { replacedYieldRecordId: existing.id } : {}),
            },
            summary: `Recorded ${grossTonnes} t of ${commodity} from a journal harvest`,
            source: 'journal_harvest',
        },
    });

    return { yieldRecordId: record.id, grossTonnes, commodity, plantingId, seasonId };
}

/**
 * The yield made from a harvest follows the harvest's corrected date, but only
 * while it still carries the entry's old one: a date somebody typed on the yield
 * page is theirs. `entries` hold the dates from BEFORE the correction.
 *
 * Writes an audit row, so call it after the stock lock (`lockStockLedger`).
 */
export async function moveHarvestYieldDates(
    db: PrismaTx,
    ctx: RequestContext,
    entries: ReadonlyArray<{ id: string; occurredAt: Date }>,
    harvestedAt: Date,
): Promise<void> {
    const was = new Map(
        entries.filter((e) => e.occurredAt.getTime() !== harvestedAt.getTime()).map((e) => [e.id, e.occurredAt]),
    );
    if (was.size === 0) return;
    const yields = await db.yieldRecord.findMany({
        where: { tenantId: ctx.tenantId, logEntryId: { in: [...was.keys()] }, deletedAt: null },
        select: { id: true, logEntryId: true, harvestedAt: true },
    });
    const ids = yields
        .filter((y) => y.logEntryId !== null && y.harvestedAt?.getTime() === was.get(y.logEntryId)?.getTime())
        .map((y) => y.id);
    if (ids.length === 0) return;
    await db.yieldRecord.updateMany({
        // The old dates again: a person may save one between the read and this.
        where: { tenantId: ctx.tenantId, id: { in: ids }, harvestedAt: { in: [...was.values()] } },
        data: { harvestedAt },
    });
    await logEvent(db, ctx, {
        action: 'UPDATE',
        entityType: 'YieldRecord',
        entityId: ids[0],
        details: 'Yield record re-dated with its harvest',
        detailsJson: {
            category: 'entity_lifecycle',
            entityName: 'YieldRecord',
            operation: 'updated',
            changedFields: ['harvestedAt'],
            after: { harvestedAt: harvestedAt.toISOString(), yieldRecordIds: ids.slice(0, 50), yieldRecords: ids.length },
            summary: 'Yield record re-dated: the date of its harvest was corrected',
        },
    });
}

export async function updateYieldRecord(ctx: RequestContext, id: string, input: UpdateYieldRecordInput) {
    assertCanWrite(ctx);

    const data: Prisma.YieldRecordUncheckedUpdateInput = {};
    if (input.commodity !== undefined) {
        data.commodity = input.commodity != null ? sanitizePlainText(input.commodity) : null;
    }
    if (input.valuationNotes !== undefined) {
        data.valuationNotes = input.valuationNotes != null ? sanitizePlainText(input.valuationNotes) : null;
    }
    if (input.plantingId !== undefined) data.plantingId = input.plantingId;
    if (input.locationId !== undefined) data.locationId = input.locationId;
    if (input.seasonId !== undefined) data.seasonId = input.seasonId;
    if (input.harvestedAt !== undefined) data.harvestedAt = parseDate(input.harvestedAt, 'Harvested-at date');
    if (input.grossTonnes !== undefined) {
        if (input.grossTonnes != null && input.grossTonnes < 0) {
            throw codedBadRequest('YIELD_RECORD_TONNES_NEGATIVE', 'Gross tonnes must be zero or positive');
        }
        data.grossTonnes = input.grossTonnes;
    }
    if (input.moisturePct !== undefined) data.moisturePct = input.moisturePct;
    if (input.areaHa !== undefined) {
        if (input.areaHa != null && input.areaHa < 0) {
            throw codedBadRequest('YIELD_RECORD_AREA_NEGATIVE', 'Area must be zero or positive');
        }
        data.areaHa = input.areaHa;
    }

    const row = await runInTenantContext(ctx, async (db) => {
        const existing = await db.yieldRecord.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!existing) throw codedNotFound('YIELD_RECORD_NOT_FOUND', 'That yield record was not found.');
        if (input.plantingId) {
            const planting = await db.planting.findFirst({
                where: { id: input.plantingId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!planting) throw codedBadRequest(
                    'REFERENCE_NOT_IN_TENANT',
                    'Planting not found or belongs to a different tenant',
                    { reference: 'planting' },
                );
        }
        if (input.locationId) {
            const location = await db.location.findFirst({
                where: { id: input.locationId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!location) throw codedBadRequest(
                    'REFERENCE_NOT_IN_TENANT',
                    'Location not found or belongs to a different tenant',
                    { reference: 'location' },
                );
        }
        if (input.seasonId) {
            const season = await db.season.findFirst({
                where: { id: input.seasonId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!season) throw codedBadRequest(
                    'REFERENCE_NOT_IN_TENANT',
                    'Season not found or belongs to a different tenant',
                    { reference: 'season' },
                );
        }

        const record = await db.yieldRecord.update({ where: { id }, data, include: YIELD_INCLUDE });
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'YieldRecord',
            entityId: id,
            details: 'Yield record updated',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'YieldRecord',
                operation: 'updated',
                changedFields: Object.keys(input).filter(
                    (k) => (input as Record<string, unknown>)[k] !== undefined,
                ),
                after: { commodity: record.commodity, grossTonnes: dec(record.grossTonnes) },
                summary: 'Yield record updated',
            },
        });
        return record;
    });

    trace.getActiveSpan()?.setAttributes({
        'ag.yieldRecordId': row.id,
        'ag.grossTonnes': dec(row.grossTonnes) ?? 0,
        'ag.areaHa': dec(row.areaHa) ?? 0,
    });

    return toDto(row);
}

export async function deleteYieldRecord(ctx: RequestContext, id: string) {
    assertCanWrite(ctx);
    const result = await runInTenantContext(ctx, async (db) => {
        const existing = await db.yieldRecord.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true, commodity: true },
        });
        if (!existing) throw codedNotFound('YIELD_RECORD_NOT_FOUND', 'That yield record was not found.');

        await db.yieldRecord.update({
            where: { id },
            data: { deletedAt: new Date(), deletedByUserId: ctx.userId ?? null },
            select: { id: true },
        });
        await logEvent(db, ctx, {
            action: 'DELETE',
            entityType: 'YieldRecord',
            entityId: id,
            details: `Deleted yield record: ${existing.commodity ?? 'harvest'}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'YieldRecord',
                operation: 'deleted',
                before: { commodity: existing.commodity },
                summary: `Deleted yield record for ${existing.commodity ?? 'harvest'}`,
            },
        });
        return { id, deleted: true, commodity: existing.commodity };
    });

    // A RETRACTED tonnage matters to a rule for the same reason a corrected
    // one does: production the farm no longer claims.
    trace.getActiveSpan()?.setAttributes({ 'ag.yieldRecordId': id, 'ag.deleted': true });

    return { id: result.id, deleted: true };
}
