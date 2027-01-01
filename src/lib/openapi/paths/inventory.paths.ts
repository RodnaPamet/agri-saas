/**
 * Inventory lots — stock on hand, the append-only ledger, and the recall trace.
 *
 * The other half of the catalogue. `/items` says what a product IS; this says
 * how much of it exists, where, and what happened to it.
 *
 * ── the ledger is HASH-CHAINED and append-only ──
 *
 * Every movement carries an `entryHash` linking it to the one before, and
 * `StockTransaction` blocks UPDATE and DELETE at the database. So a correction
 * is a NEW entry with an opposite delta, never an edit — which is why
 * `POST /adjust` refuses a zero delta: an adjustment of nothing would be a
 * permanent record that a human touched the stock and changed nothing.
 *
 * A client should present the ledger as history rather than as editable rows,
 * and should expect `entryHash` to be meaningful (it is what `verifyStockChain`
 * checks) rather than an opaque id it can ignore.
 *
 * ── THREE pagination conventions now exist in this API ──
 *
 * This surface uses the third, and the differences are not cosmetic:
 *
 *   { items, pageInfo: { nextCursor, hasNextPage } }   inventory  <- here
 *   { rows, nextCursor }                               exchange, tasks
 *   { rows, totalCount, truncated }                    grain
 *
 * `pagination.ts` documents the FIRST as the standard, and most of the API does
 * not follow it. Documented as they are rather than reconciled: renaming a
 * response key breaks a client that exists. But a client cannot write one
 * pager for this API, and knowing that up front is cheaper than discovering it.
 *
 * ── `GET /inventory/lots` returns TWO shapes ──
 *
 * Bare, it is a full ARRAY. With `?limit=` or `?cursor=`, it is a PAGE. Same
 * route, decided by the query, exactly like `GET /tasks`. A client that assumes
 * the page shape and calls the route bare reads `undefined.items`.
 *
 * ── `lowStock` conflates two different states ──
 *
 * `lowStock: reorder !== null ? onHand < reorder : false`. So `false` means
 * EITHER "above the threshold" OR "no threshold is set". A client cannot tell
 * them apart from this field, and an item with no `reorderLevel` will never
 * report low no matter how empty it gets. Read `item.reorderLevel` from the
 * catalogue if the distinction matters.
 *
 * ── and the single read is not the list row ──
 *
 * `GET /lots/{lotId}` has an embedded `ledger` (the recent page) and NO
 * `lowStock`. The list row has `lowStock` and no ledger. Two shapes, one
 * resource, again.
 */
import { z } from '@/lib/openapi/zod';
import {
    LotQuerySchema,
    CreateLotSchema,
    UpdateLotSchema,
    ReceiveDeliverySchema,
    StockCountSchema,
    ReceiveSchema,
    AdjustSchema,
    LotDocumentSchema,
    LedgerQuerySchema,
    WithdrawHarvestSchema,
} from '@/app-layer/schemas/inventory.schemas';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { ApiErrorResponseSchema } from '@/lib/dto/common';
import { op, CSV_IN_READERS_LANGUAGE, EXPORT_SWITCH_NOTE } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});
const LotParams = TenantParams.extend({
    lotId: z.string().openapi({ param: { name: 'lotId', in: 'path' } }),
});

const PageInfoSchema = z
    .object({
        /** Opaque. Pass back verbatim. Null on the last page. */
        nextCursor: z.string().nullable(),
        hasNextPage: z.boolean(),
    })
    .openapi('InventoryPageInfo', {
        description:
            'The `{ items, pageInfo }` convention — used by inventory, NOT by grain (`{rows, totalCount, truncated}`) or exchange (`{rows, nextCursor}`). One pager cannot serve all three.',
    });

const LOT_PRICE =
    'Euro per unit of the lot. `null` = no price is recorded (also for an old lot priced in another currency: nothing is converted). `0` = it was free. Show the two differently.';

const LotRowSchema = z
    .object({
        id: z.string(),
        lotCode: z.string(),
        item: z.object({ id: z.string(), name: z.string(), category: z.string() }),
        unit: z.object({ id: z.string(), symbol: z.string() }),
        location: z.object({ id: z.string(), name: z.string() }).nullable(),
        /** Decimal converted to a NUMBER by the mapper. */
        quantityOnHand: z.number(),
        expiresAt: z.string().datetime().nullable(),
        receivedAt: z.string().datetime().nullable(),
        unitCostAmount: z.number().nullable().openapi({ description: LOT_PRICE }),
        /**
         * COMPUTED, and it conflates two states: `false` means either "above
         * the reorder level" or "no reorder level is set". An item without one
         * never reports low however empty it gets.
         */
        lowStock: z.boolean(),
    })
    .openapi('InventoryLot', {
        description:
            'A stock lot as a LIST row. quantityOnHand is a number (the mapper converts the Decimal). lowStock is computed and false BOTH when stock is sufficient and when the item has no reorderLevel — it is not a reliable "is fine" signal on its own.',
    });

const LedgerEntrySchema = z
    .object({
        id: z.string(),
        /** Movement kind — RECEIPT, CONSUMPTION, ADJUSTMENT, harvest, … */
        type: z.string(),
        /** Signed. Negative consumes. Never zero on an adjustment. */
        quantityDelta: z.number(),
        unitSymbol: z.string(),
        occurredAt: z.string().datetime(),
        /** Free text, required on an adjustment and null on most others. */
        reason: z.string().nullable(),
        actor: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
        /**
         * The chain link. `verifyStockChain` recomputes these to detect a
         * tampered row, so it is evidence rather than an id.
         */
        entryHash: z.string(),
    })
    .openapi('InventoryLedgerEntry', {
        description:
            'One append-only stock movement. UPDATE and DELETE are blocked at the database, so a correction is a NEW opposing entry rather than an edit. entryHash chains the row to its predecessor and is what a tamper check verifies.',
    });

const LotDetailSchema = z
    .object({
        id: z.string(),
        lotCode: z.string(),
        item: z.object({ id: z.string(), name: z.string(), category: z.string() }),
        /** NOTE the extra `name` here — the LIST row's unit carries only `symbol`. */
        unit: z.object({ id: z.string(), symbol: z.string(), name: z.string() }),
        location: z.object({ id: z.string(), name: z.string() }).nullable(),
        quantityOnHand: z.number(),
        expiresAt: z.string().datetime().nullable(),
        receivedAt: z.string().datetime().nullable(),
        unitCostAmount: z.number().nullable().openapi({ description: LOT_PRICE }),
        supplier: z.string().nullable().openapi({
            description: 'Who the delivery came from, as typed. Null when nobody said.',
        }),
        isHarvest: z.boolean().openapi({
            description: 'A recorded harvest made this lot, so `POST …/withdraw` applies to it (unless `withdrawnAt` is set).',
        }),
        withdrawnAt: z.string().datetime().nullable().openapi({
            description: 'When the harvest behind this lot was withdrawn as recorded by mistake; null otherwise.',
        }),
        /** The RECENT page, inline. Deep history is the /ledger route. */
        ledger: z.array(LedgerEntrySchema),
    })
    .openapi('InventoryLotDetail', {
        description:
            'A lot with its recent ledger embedded. NOT the same shape as a list row: this has `ledger` and no `lowStock`. For deep history use GET /lots/{lotId}/ledger, which is cursor-paginated.',
    });

const CountUnitSchema = z.object({ id: z.string(), key: z.string(), symbol: z.string() });

const StockCountViewSchema = z
    .object({
        stockUseFrom: z.string().nullable().openapi({
            description: 'The first day the diary deducts, `YYYY-MM-DD`. Null before the first count: nothing is deducted yet.',
        }),
        days: z.array(z.string()).openapi({
            description: 'The days a count can start from, `YYYY-MM-DD`: today and tomorrow in Bulgaria, less any before the last count.',
        }),
        usedToday: z.boolean().openapi({
            description: 'Work with a product is already recorded for today, so what is on the shelf now is what is left after it: offer tomorrow.',
        }),
        products: z.array(
            z.object({
                itemId: z.string(),
                name: z.string(),
                category: z.string(),
                unit: CountUnitSchema,
                onHand: z.number(),
                hasLots: z.boolean().openapi({ description: 'False: the counted quantity makes the first lot, which can carry a price.' }),
            }),
        ).openapi({ description: 'In stock or used lately. Any other product of the catalogue, except harvested produce, can be counted too.' }),
    })
    .openapi('InventoryStockCountView', { description: 'What there is to count, and from when it can count.' });

const StockCountResultSchema = z
    .object({
        stockUseFrom: z.string(),
        products: z.array(
            z.object({
                itemId: z.string(),
                name: z.string(),
                unit: CountUnitSchema,
                onHandBefore: z.number(),
                onHandAfter: z.number().openapi({ description: 'After the count AND the uses it settled.' }),
            }),
        ),
        settledUses: z.number().int().openapi({
            description: 'Uses from the first day on that were already recorded and came off the store now.',
        }),
    })
    .openapi('InventoryStockCountResult', { description: 'What the count did to the stock.' });

const DeliveryReceiptSchema = z
    .object({
        item: z.object({
            id: z.string(),
            name: z.string(),
            category: z.string(),
            /** The unit the product is KEPT in — every figure below is in it. */
            unit: z.object({ id: z.string(), key: z.string(), symbol: z.string() }),
            created: z.boolean().openapi({ description: 'True when this delivery put the product in the catalogue.' }),
        }),
        lot: z.object({
            id: z.string(),
            lotCode: z.string(),
            quantity: z.number(),
            unitCostAmount: z.number().nullable().openapi({ description: LOT_PRICE }),
        }),
        onHandBefore: z.number().openapi({ description: 'Of the product, over all its lots, before this delivery.' }),
        onHandAfter: z.number(),
        settledUses: z
            .object({ count: z.number().int(), quantity: z.number() })
            .nullable()
            .openapi({
                description:
                    'Uses of this product that were recorded with no stock to come off, and were deducted now that it arrived. `quantity` is in the product’s unit and is already out of `onHandAfter`. Null when none was waiting.',
            }),
        costEntryId: z.string().nullable().openapi({ description: 'The purchase in the costs. Null when none was recorded.' }),
    })
    .openapi('InventoryDeliveryReceipt', {
        description:
            'What a delivery recorded. Quantities and the price per unit are in the PRODUCT’s unit, not the one the delivery was typed in. The on-hand pair is of the whole product, for a line like «120 → 220 kg».',
    });

const MovementAckSchema = z
    .object({
        /** The balance AFTER the movement. */
        quantityOnHand: z.number(),
        /** The new chain head — proof the entry landed. */
        entryHash: z.string(),
    })
    .openapi('InventoryMovementAck', {
        description:
            'What receive and adjust answer with: the resulting balance and the new chain head. Not the lot and not the ledger entry.',
    });

const TraceDirectionCompletenessSchema = z
    .object({
        status: z.enum(['COMPLETE', 'TRUNCATED']),
        reasons: z.array(z.enum(['DEPTH', 'WIDTH', 'DERIVATION', 'MISSING_LOT'])),
    })
    .openapi('TraceDirectionCompleteness', {
        description:
            'Whether one direction of the walk read every lot reachable from the root through recorded links. '
            + 'It says nothing about links that were never recorded: a field input is linked to a harvest only when it was taken from a stock lot and the harvest named its field. '
            + '`COMPLETE` is a statement about LOTS and carries no reasons. `TRUNCATED` names each bound that cut the walk, at most once each: '
            + '`DEPTH` — the walk stopped at its 12-level bound and at least one lot on its last level has a further parent (upstream) or child (downstream) it never visited; '
            + '`WIDTH` — one level read more links than the 500 the walk uses, so only the first 500 by link id were followed; '
            + '`DERIVATION` — upstream only: a harvest in this direction (or the traced lot itself) had more input lots than the 500 one harvest links, so the oldest uses were never linked; '
            + '`MISSING_LOT` — a recorded link leads to a lot whose own record was not found, so that lot is in `edges` and in no list. '
            + 'Read a reason you do not know as a cut. '
            + 'A last level whose neighbours were all visited already is COMPLETE, not cut. '
            + 'At the depth bound the links between that last level and lots already visited are not read, so `edges` lists exactly the links the walk read.',
    });

const TraceLinkOriginSchema = z
    .string()
    .nullable()
    .optional()
    .openapi({
        description:
            'How a `DERIVATION` link was made; `null` for a `MERGE` or `SPLIT` link, absent from servers that predate it. '
            + '`FIELD` — inferred: the lot was used on the harvested field in its season, and nobody named it. '
            + '`NAMED` — a person named this source on the harvest. '
            + '`NOT_RECORDED` — the link was written before this was kept, so which of the two it was is not known. '
            + 'Treat an absent or unknown value as `NOT_RECORDED`.',
    });

const TraceWitnessStepSchema = z
    .object({
        linkId: z.string(),
        type: z.string(),
        parentLotId: z.string(),
        childLotId: z.string(),
        seasonBounded: z.boolean().nullable().openapi({
            description:
                'For a `DERIVATION` step: `true` when the harvest (child) lot was recorded under the season rule and this link still belongs to it; '
                + '`false` when the harvest predates the rule, or a later correction left this link outside the season. `null` for a `MERGE` or `SPLIT` step, where no season applies. '
                + '`true` does NOT say an earlier harvest was found to start the season from: read `seasonState` for that.',
        }),
        seasonState: z.string().nullable().optional().openapi({
            description:
                'What may be said about this one `DERIVATION` link; `null` for a `MERGE` or `SPLIT` step, absent from servers that predate it. '
                + '`BOUNDED` — an input consumed on the harvest’s field during its season (since the previous harvest there; loads of one item within 30 days of each other are one harvest). '
                + '`NO_EARLIER_HARVEST` — no earlier harvest is recorded for that field, so the link may be from ANY season before this one. '
                + '`OUTSIDE_SEASON` — linked before a date was corrected or a record reopened, and no longer in the season; links are append-only, so it stays and is labelled. '
                + '`CHOSEN` — a person named this source on the harvest. '
                + '`NOT_BOUNDED` — the harvest was recorded before the season rule, so its sources may include earlier seasons. '
                + 'Treat a value you do not know as unbounded.',
        }),
        origin: TraceLinkOriginSchema,
    })
    .openapi('TraceWitnessStep', {
        description: 'One link on a witness path, in the order the path runs from the root.',
    });

const TraceLotWitnessSchema = z
    .object({
        /** The traced lot first, this lot last. */
        lotIds: z.array(z.string()),
        /** `steps[i]` joins `lotIds[i]` and `lotIds[i + 1]`. */
        steps: z.array(TraceWitnessStepSchema),
    })
    .openapi('TraceLotWitness', {
        description:
            'How the walk reached this lot: ONE shortest path back to the traced lot, following the link that first reached each lot (the lowest link id among the shortest). '
            + 'A witness is one path, not a claim that no other path exists — `edges` holds every link the walk read. '
            + 'It is bounded like the walk: a lot past the 12-level depth bound, or behind a link past the 500-link width cut, is not reached and so has no witness.',
    });

const TraceNodeSchema = z
    .object({
        id: z.string(),
        lotCode: z.string(),
        item: z.object({ id: z.string(), name: z.string(), category: z.string() }),
        unitSymbol: z.string(),
        quantityOnHand: z.number(),
        /** Parcels this lot was consumed on, plus a harvest lot's source field. */
        fields: z.array(
            z.object({
                id: z.string(),
                name: z.string(),
                usedWithoutJournalEntry: z.boolean().optional().openapi({
                    description:
                        '`true` when some of this lot was used on the field with no journal entry, because the JOURNAL module was off. Absent when every use has one, and from servers that predate it.',
                }),
            }),
        ),
        harvestFieldRecorded: z.boolean().nullable().optional().openapi({
            description:
                'For a lot a harvest made: `false` when that harvest named no field, so nothing could be linked to it and having no sources listed does NOT mean none were used. `true` when it named one; null when no harvest is known to have made the lot. `fields` cannot answer this, because it also lists fields the lot was later used on. Absent from servers that predate it.',
        }),
        withdrawnAt: z.string().datetime().nullable().optional().openapi({
            description:
                'When the harvest that made this lot was withdrawn as recorded by mistake; null otherwise. The lot stays in the trace, because its links and movements are append-only: show it as withdrawn, not as grain to look for. Absent from servers that predate it.',
        }),
        depth: z.number().int().min(0).optional().openapi({
            description:
                'Levels from the traced lot at first visit, counted in this node’s own direction: the root is 0, a direct parent or child 1. Where two paths reach one lot it is the shorter. Absent from servers that predate it.',
        }),
        amount: z
            .object({
                share: z.number().min(0).max(1).nullable(),
                overHarvest: z.boolean(),
                atLeast: z.boolean(),
            })
            .optional()
            .openapi({
                description:
                    'How much, over EVERY path. On an ancestor: the share of the traced lot that is from it. On a descendant: the share of THAT lot that has the traced one in it, so `share × quantityOnHand` is what of it to hold. '
                    + '`share` is null when it is not known (a blend from before its amounts were kept): say so, never 0. `overHarvest`: some path runs over a harvest, so the share was GROWN WITH the upper lot (a seed, a spray) and is not made of it. '
                    + '`atLeast`: that direction was cut, so there may be more. Absent on the root, and from servers that predate it.',
            }),
        witness: TraceLotWitnessSchema.optional().openapi({
            description:
                'One path from the traced lot to this one. Sent on every ancestor and descendant; absent on the root, and from servers that predate it.',
        }),
    })
    .openapi('TraceLotNode', {
        description: 'One lot in the genealogy graph, annotated with the fields it touched.',
    });

const LotDocumentStateSchema = z.enum(['AVAILABLE', 'INFECTED', 'UNCHECKED']).openapi({
    description:
        'Whether the file can be opened. `INFECTED`: the virus check stopped it. `UNCHECKED`: it has not passed the check yet. For both the download is refused, so do not offer it. Says nothing about a deleted file.',
});
const LotDocumentRowSchema = z
    .object({
        documentId: z.string(),
        name: z.string().nullable().openapi({ description: 'Null once a person deleted the file.' }),
        contentType: z.string(),
        sizeBytes: z.number().int(),
        linkedAt: z.string().datetime(),
        expiresOn: z.string().nullable().openapi({ format: 'date', description: 'The file’s own expiry, never sooner than three years from the link. Null: no limit.' }),
        heldUntil: z.string().nullable().openapi({ format: 'date', description: 'The day until which this link keeps the file from being deleted by hand. Null when it no longer does.' }),
        purgedAt: z.string().datetime().nullable().openapi({ description: 'Set when the file is gone.' }),
        purgeReason: z.enum(['EXPIRED', 'DELETED']).nullable(),
        state: LotDocumentStateSchema,
    })
    .openapi('LotDocumentRow');

export function registerInventoryPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/inventory/lots',
        operationId: 'listInventoryLots',
        summary: 'List stock lots',
        description:
            'DUAL-MODE, decided by the query. Bare, it returns the full ARRAY. With `limit` or `cursor` it returns a PAGE — `{ items, pageInfo }`, which is the inventory convention and differs from both grain’s and exchange’s. ' +
            '\n\nA client that assumes the page shape and calls this bare reads `undefined.items`.',
        tags: ['Inventory'],
        params: TenantParams,
        query: LotQuerySchema,
        success: {
            status: 200,
            description:
                'Either the full array (bare) or one page (with limit/cursor). The two are the same rows in different envelopes.',
            schema: z.union([
                z.array(LotRowSchema),
                z.object({ items: z.array(LotRowSchema), pageInfo: PageInfoSchema }),
            ]),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/inventory/lots',
        operationId: 'createInventoryLot',
        summary: 'Create a stock lot',
        description:
            'Requires the INVENTORY module. `initialQuantity` opens the lot with a receipt — omit it for a lot that exists before anything arrives.' +
            '\n\nFor a delivery, prefer `POST /inventory/receipts`: it converts units, numbers the lot, and can create the product and record the purchase in the same call.' +
            '\n\n**Honours `Idempotency-Key`** (optional; 1–128 of `A-Z a-z 0-9 _ -`, else 400 `IDEMPOTENCY_KEY_INVALID`). Mint it before the first attempt and reuse it only to re-send the same body: a re-send answers with what was already recorded and records nothing. The key is bound to the body: with a different one it answers 409 `IDEMPOTENCY_KEY_REUSED`.',
        tags: ['Inventory'],
        params: TenantParams,
        body: CreateLotSchema,
        success: { status: 201, description: 'The created lot.', schema: LotRowSchema },
        extraResponses: {
            409: {
                description:
                    '`LOT_CODE_ALREADY_EXISTS` — this product already has a lot with that code; ask for another. `IDEMPOTENCY_KEY_REUSED` — the key belongs to a different body; mint a new one. Re-reading helps with neither.',
                content: { 'application/json': { schema: ApiErrorResponseSchema } },
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/inventory/receipts',
        operationId: 'receiveDelivery',
        summary: 'Record a delivery',
        description:
            'A product arrived. One call records it all in ONE transaction: the product when it is new (`newItem`), its lot, the RECEIPT on the ledger, and — with `recordPurchase` — the purchase in the costs. Either everything is recorded or nothing is.' +
            '\n\nRequires the INVENTORY module; with `recordPurchase` also the GRAIN module, as `POST /grain/costs` does.' +
            '\n\n**Units.** `quantity` and `unitCostAmount` are in `unitId` and are converted to the unit the product is kept in: 100 kg at 0.80 €/kg of a product kept in tonnes is 0.1 t at 800 €/t. Without `unitId` they are in the product’s own unit. A unit of another measure is 400 `DELIVERY_UNIT_NOT_CONVERTIBLE`. Everything in the answer is in the product’s unit.' +
            '\n\n**Money** is euro. Send `unitCostAmount` OR `totalCostAmount`, or neither for a delivery without a price; `0` means it was free. The receipt and the purchase carry the exact total; the price per unit on the lot is rounded to 4 decimals, and refused with `DELIVERY_COST_OUT_OF_RANGE` when that would change it by more than 1%.' +
            '\n\n**Lot code.** Without `lotCode` the lot is named after the day it arrived in Bulgaria and the next free number of that day, `2026-05-04 · 1`.' +
            '\n\n`locationId` must be a storage location (`BIN` or `STORAGE`).' +
            '\n\nRefusal codes: `PRODUCT_NOT_FOUND` (404); `DELIVERY_UNIT_NOT_CONVERTIBLE`, `DELIVERY_QUANTITY_OUT_OF_RANGE`, `DELIVERY_COST_OUT_OF_RANGE`, `PURCHASE_NEEDS_PRICE`, `STORAGE_LOCATION_NOT_FOUND`, `STORAGE_LOCATION_REQUIRED` (400); for `newItem` also `PRODUCT_NAME_REQUIRED`, `PRODUCT_UNIT_NOT_FOUND`, `PESTICIDE_REGULATORY_FIELDS_REQUIRED` (400).' +
            '\n\n**Honours `Idempotency-Key`** (optional; 1–128 of `A-Z a-z 0-9 _ -`, else 400 `IDEMPOTENCY_KEY_INVALID`). Mint it before the first attempt and reuse it only to re-send the same body: a re-send answers with the FIRST result, whatever has moved since, and records nothing. The key is bound to the body: with a different one it answers 409 `IDEMPOTENCY_KEY_REUSED`.',
        tags: ['Inventory'],
        params: TenantParams,
        body: ReceiveDeliverySchema,
        success: { status: 201, description: 'What was recorded, and the product’s stock before and after.', schema: DeliveryReceiptSchema },
        extraResponses: {
            409: {
                description:
                    '`LOT_CODE_ALREADY_EXISTS` — this product already has a lot with the `lotCode` sent; ask for another. `ITEM_NAME_ALREADY_EXISTS` — `newItem` is already in the catalogue; send its `itemId` instead. `IDEMPOTENCY_KEY_REUSED` — the key belongs to a different body; mint a new one. Re-reading helps with none of them.',
                content: { 'application/json': { schema: ApiErrorResponseSchema } },
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/inventory/count',
        operationId: 'getStockCount',
        summary: 'What there is to count',
        description:
            'The products to count, the days a count can start from, and the day the diary deducts from now. Requires the INVENTORY module; 404 while «Преброяване» is not on for the caller.',
        tags: ['Inventory'],
        params: TenantParams,
        success: { status: 200, description: 'The count form.', schema: StockCountViewSchema },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/inventory/count',
        operationId: 'recordStockCount',
        summary: 'Record what is on the shelf',
        description:
            'The books take the counted quantities, and from `from` on every use the diary records comes off the stock. A product left out stays as it is; `0` means none is left. All of it is ONE transaction.' +
            '\n\n`quantity` is what there was at the START of `from`: for today, before the day’s work; for tomorrow, what is left after today’s. Uses recorded for `from` or later are deducted right away (`settledUses`). Uses before it never change the counted stock, whether they are corrected, deleted or added later.' +
            '\n\nA count corrects lots with ADJUSTMENT entries, and makes one lot for a product that has none. It is not a delivery: no RECEIPT and nothing in the costs. `unitCostAmount` is euro per `unitId` and is used only for such a first lot. Without `unitId` figures are in the product’s own unit.' +
            '\n\nRefusal codes: `PRODUCT_NOT_FOUND` (404, also for harvested produce); `STOCK_COUNT_DAY_NOT_ALLOWED`, `DELIVERY_UNIT_NOT_CONVERTIBLE`, `DELIVERY_QUANTITY_OUT_OF_RANGE` (400).' +
            '\n\nSending the same count again changes nothing, so it takes no `Idempotency-Key`. Requires the INVENTORY module; 404 while «Преброяване» is not on for the caller.',
        tags: ['Inventory'],
        params: TenantParams,
        body: StockCountSchema,
        success: { status: 200, description: 'The first day, and each counted product before and after.', schema: StockCountResultSchema },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}',
        operationId: 'getInventoryLot',
        summary: 'Get one lot with its recent ledger',
        description:
            'NOT the list row: this carries an inline `ledger` (the recent page, newest first) and has no `lowStock`. For full history use the cursor-paginated `/ledger` route.' +
            '\n\nRefusal code: `LOT_NOT_FOUND` (404).',
        tags: ['Inventory'],
        params: LotParams,
        success: { status: 200, description: 'The lot and its recent movements.', schema: LotDetailSchema },
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}',
        operationId: 'updateInventoryLot',
        summary: 'Move a lot, or correct its price',
        description:
            'Two fields are updatable, `locationId` and `unitCostAmount`; send one or both. Quantity is never edited — it only ever moves through the ledger, via receive and adjust.' +
            '\n\nA price is euro per unit of the lot, `null` to say there is none. It applies to what is read from the lot from now on: movements already on the ledger keep the cost they were posted with. It is rounded to 4 decimals, and the answer carries the rounded price; one that rounding would change by more than 1% is refused.' +
            '\n\nRefusal codes: `LOT_NOT_FOUND` (404); `STORAGE_LOCATION_NOT_FOUND`, `STORAGE_LOCATION_REQUIRED`, `DELIVERY_COST_OUT_OF_RANGE` (400).',
        tags: ['Inventory'],
        params: LotParams,
        body: UpdateLotSchema,
        success: {
            status: 200,
            description:
                'The id, the resulting location and price, and whether the lot actually moved.',
            schema: z
                .object({
                    id: z.string(),
                    /** Where the lot is NOW. Null when it has no location. */
                    locationId: z.string().nullable(),
                    unitCostAmount: z.number().nullable().openapi({ description: LOT_PRICE }),
                    /**
                     * About the LOCATION only: FALSE when it was not sent, or
                     * was the one the lot already had — the call succeeded and
                     * the lot stayed where it was.
                     */
                    moved: z.boolean(),
                })
                .openapi('InventoryLotMoveAck', {
                    description:
                        'What the lot looks like after the change. `moved` is about the location only: `false` means the lot was already there or no location was sent. A price-only change answers `moved: false` and the new `unitCostAmount`.',
                }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}/receive',
        operationId: 'receiveInventoryStock',
        summary: 'Receive stock into a lot',
        description:
            'Appends a RECEIPT to the ledger. `quantity` must be POSITIVE — receiving a negative amount is an adjustment, and it has its own route so that the reason is required.' +
            '\n\nRefusal codes: `LOT_NOT_FOUND` (404), `LOT_WITHDRAWN` (409 — the harvest behind the lot was withdrawn).' +
            '\n\n**Honours `Idempotency-Key`** (optional; 1–128 of `A-Z a-z 0-9 _ -`, else 400 `IDEMPOTENCY_KEY_INVALID`). Mint it before the first attempt and reuse it only to re-send the same body: a re-send answers with what was already recorded and records nothing.',
        tags: ['Inventory'],
        params: LotParams,
        body: ReceiveSchema,
        success: { status: 200, description: 'The new balance and chain head.', schema: MovementAckSchema },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}/adjust',
        operationId: 'adjustInventoryStock',
        summary: 'Correct a lot’s quantity',
        description:
            'Appends a signed ADJUSTMENT. `delta` may not be ZERO and `reason` is required — the ledger is append-only, so an adjustment of nothing would be a permanent record that someone touched the stock and changed nothing. ' +
            '\n\nCorrections are new entries, never edits: there is no route that rewrites history because the database blocks it.' +
            '\n\nRefusal codes: `LOT_NOT_FOUND` (404), `LOT_WITHDRAWN` (409 — the harvest behind the lot was withdrawn).' +
            '\n\n**Honours `Idempotency-Key`** (optional; 1–128 of `A-Z a-z 0-9 _ -`, else 400 `IDEMPOTENCY_KEY_INVALID`). Mint it before the first attempt and reuse it only to re-send the same body: a re-send answers with what was already recorded and records nothing.',
        tags: ['Inventory'],
        params: LotParams,
        body: AdjustSchema,
        success: { status: 200, description: 'The new balance and chain head.', schema: MovementAckSchema },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}/withdraw',
        operationId: 'withdrawHarvestLot',
        summary: 'Withdraw a harvest recorded by mistake',
        description:
            'For a lot a harvest made (`isHarvest` on `GET /lots/{lotId}`) when that harvest never happened, or happened on another field. Nothing is deleted, because the ledger and the genealogy are append-only: the stock still on hand is written off with an ADJUSTMENT carrying `reason`, the lot is stamped `withdrawnAt`, and it stops ending its field’s season — so harvests recorded after it are linked at once to the inputs it had cut them off from. ' +
            '\n\nStock that already left the lot stays as recorded. The journal entry stays too; it can be deleted only when nothing had left the lot, a correction downwards included (else 409 `JOURNAL_HARVEST_WITHDRAWN`). A withdrawn lot takes no more stock: `receive` and `adjust` answer 409 `LOT_WITHDRAWN`.' +
            '\n\nNeeds write access, like `adjust`. **Safe to repeat**: a second call changes nothing and answers `alreadyWithdrawn: true`.' +
            '\n\nRefusal codes: `LOT_NOT_FOUND` (404), `LOT_NOT_A_HARVEST` (409), `WITHDRAW_REASON_REQUIRED` (400 — a reason that is empty once trimmed).',
        tags: ['Inventory'],
        params: LotParams,
        body: WithdrawHarvestSchema,
        success: {
            status: 200,
            description: 'What the withdrawal left behind.',
            schema: z
                .object({
                    id: z.string(),
                    withdrawnAt: z.string().datetime(),
                    quantityOnHand: z.number(),
                    /** How much stock THIS call wrote off; 0 on a repeat. */
                    writtenOff: z.number(),
                    alreadyWithdrawn: z.boolean(),
                    yieldRecordId: z.string().nullable().openapi({
                        description:
                            'The yield record made from the same harvest, when there is one. It is NOT removed: the farm’s production total still counts it until somebody deletes it.',
                    }),
                })
                .openapi('InventoryHarvestWithdrawal', {
                    description: 'The result of withdrawing a harvest: the lot’s final balance, what was written off, and what still counts it.',
                }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}/ledger',
        operationId: 'listInventoryLotLedger',
        summary: 'A lot’s full movement history',
        description:
            'Cursor-paginated deep history — the companion to the recent page embedded in `GET /lots/{lotId}`. Same entry shape. `{ items, pageInfo }`.' +
            '\n\nRefusal code: `LOT_NOT_FOUND` (404).',
        tags: ['Inventory'],
        params: LotParams,
        query: LedgerQuerySchema,
        success: {
            status: 200,
            description: 'One page of movements, newest first.',
            schema: z.object({ items: z.array(LedgerEntrySchema), pageInfo: PageInfoSchema }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}/documents',
        operationId: 'listInventoryLotDocuments',
        summary: 'The library files linked to a lot',
        description:
            'Files of the farm’s library (`/documents`) that are about this lot, the newest link first. Open one with `GET /documents/{documentId}/content`. A deleted file keeps its row. Needs `documents.view`.' +
            '\n\nRefusal codes: `LOT_NOT_FOUND` (404).',
        tags: ['Inventory'],
        params: LotParams,
        success: {
            status: 200,
            description: 'At most 100; `truncated` says that there are more.',
            schema: z.object({ rows: z.array(LotDocumentRowSchema), truncated: z.boolean() }).openapi('LotDocumentList'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}/documents',
        operationId: 'linkInventoryLotDocument',
        summary: 'Link a library file to a lot',
        description:
            'Upload a new file with `POST /documents` first and link it with its id. A second call for the same pair answers with the same link and changes nothing, so a retry needs no key.' +
            '\n\nA linked file is kept for at least three years from the link: its `expiresOn` moves when it was sooner (a longer or an unlimited one stays), and nobody may delete it meanwhile. Needs `documents.upload` and write access.' +
            '\n\nRefusal codes: `LOT_NOT_FOUND`, `DOCUMENT_NOT_FOUND`, `DOCUMENT_PURGED` (404).',
        tags: ['Inventory'],
        params: LotParams,
        body: LotDocumentSchema,
        success: { status: 200, description: 'The link, new or already there.', schema: LotDocumentRowSchema },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}/documents',
        operationId: 'unlinkInventoryLotDocument',
        summary: 'Take a library file off a lot',
        description:
            'The file stays in the library and keeps the later `expiresOn` the link gave it, but it may be deleted by hand again. Answers the same when it is not linked. Offer an undo before sending it: a new link starts its three years again. Needs `documents.upload` and write access. The inventory module need not be on: this is the way out of a hold.' +
            '\n\nRefusal codes: `LOT_NOT_FOUND` (404).',
        tags: ['Inventory'],
        params: LotParams,
        query: z.object({ documentId: z.string() }),
        success: { status: 200, description: 'Not linked any more.', schema: z.object({ ok: z.boolean() }).openapi('LotDocumentUnlinked') },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}/trace',
        operationId: 'traceInventoryLot',
        summary: 'Trace a lot’s provenance both ways',
        description:
            'The FOOD-SAFETY RECALL query. Walks the genealogy graph up to the seed and input lots this one derives from, and down to the harvest lots derived from it, annotating every node with the fields it touched. ' +
            '\n\n"Given this seed lot, which fields and which harvest lots are implicated?" — and its inverse, "given this harvest, what went into it?". `edges` carries the parent/child links so a client can draw the graph rather than infer it from the arrays.' +
            '\n\nThe walk is BOUNDED — 12 levels and 500 links a level in each direction — and says when a bound cut it: `completeness.upstream` / `completeness.downstream` are `COMPLETE` or `TRUNCATED` with the reason (`DEPTH`, `WIDTH`, `DERIVATION`, `MISSING_LOT`). A cut trace is a partial recall, and a client must not present it as the whole one. `fieldsTruncated` says the same about the `fields` lists.' +
            '\n\n`unharvestedUses` names the fields a lot was used on where the linked harvests may not hold what it went into. `documents` lists the library files linked to every lot here, for a role that may see documents. `GET …/trace/export` is the same trace as a PDF or a CSV.' +
            '\n\nRefusal code: `LOT_NOT_FOUND` (404).',
        tags: ['Inventory'],
        params: LotParams,
        success: {
            status: 200,
            description: 'The lot, its ancestors, its descendants, and the edges between them.',
            schema: z
                .object({
                    root: TraceNodeSchema,
                    /** Upstream input/seed lots. */
                    ancestors: z.array(TraceNodeSchema),
                    /** Downstream harvest/output lots. */
                    descendants: z.array(TraceNodeSchema),
                    edges: z.array(
                        z.object({
                            parentLotId: z.string(),
                            childLotId: z.string(),
                            type: z.string(),
                            linkId: z.string().optional(),
                            seasonState: z.string().nullable().optional().openapi({
                                description: 'As on `TraceWitnessStep`. Absent from servers that predate it.',
                            }),
                            origin: TraceLinkOriginSchema,
                        }),
                    ),
                    completeness: z
                        .object({
                            upstream: TraceDirectionCompletenessSchema,
                            downstream: TraceDirectionCompletenessSchema,
                        })
                        .optional()
                        .openapi({
                            description:
                                'Per direction, whether the walk read every reachable lot. Always sent by this server; ABSENT from servers that predate it, which a client must read as UNKNOWN — never as complete.',
                        }),
                    fieldsTruncated: z.boolean().optional().openapi({
                        description:
                            '`true` when more than 5,000 (lot, field) pairs were recorded across the traced lots, so some `fields` lists are short; the traced lot’s own come first. `completeness` is about lots and says nothing about fields. Absent from servers that predate it, which a client must read as UNKNOWN.',
                    }),
                    unharvestedUses: z
                        .array(
                            z.object({
                                /** The traced lot, or one of `descendants`. */
                                lotId: z.string(),
                                field: z.object({ id: z.string(), name: z.string() }),
                                lastUsedAt: z.string().datetime(),
                                harvestedSince: z.boolean(),
                                harvestedSameDay: z.boolean().optional(),
                            }),
                        )
                        .optional()
                        .openapi({
                            description:
                                'Where the traced lot, or a lot made from it, was used on a field and the linked harvests may not hold what it went into, the traced lot’s own first. `harvestedSince: false` — no harvest from the field has gone into stock, or been done as field work, on or after the day of the use. It does NOT say the crop is still standing: a yield typed on the yield page, a diary entry that names no field work, and a harvest recorded while the INVENTORY module was off are not read here. `true` — a harvest is recorded, but none linked to this lot holds the use (it made no stock, or belongs to another season). `harvestedSameDay: true`, only beside `harvestedSince: false` — the field’s latest harvest is linked, and the lot was used there later on that same farm day, so a crop sown after that harvest is not covered. In a recall these are fields to check by hand: `descendants` cannot show their produce. Not asked of `ancestors`. Absent from servers that predate it, which a client must read as UNKNOWN, never as none.',
                        }),
                    unharvestedUsesTruncated: z.boolean().optional().openapi({
                        description: '`true` when there were more than 500 of them.',
                    }),
                    earlyHarvests: z
                        .array(
                            z.object({
                                lotId: z.string(), parcel: z.string(), harvestedOn: z.string(), from: z.string(), periodUnknown: z.boolean(),
                                because: z.array(z.object({
                                    kind: z.literal('SPRAY'), entryId: z.string().nullable(), product: z.string(), day: z.string(),
                                    periodDays: z.number().int().nullable(), parcels: z.array(z.string()),
                                })),
                            }),
                        )
                        .optional()
                        .openapi({
                            description:
                                'Harvests in the traced lot, its own or blended into it however far, made before a recorded spray’s waiting period (карантинен срок) had ended: `from` is the earliest it might have been. `periodUnknown: true`: another spray before it has no period recorded, so `from` is a «not before». `because` names the sprays. A harvest with no field is not judged. Not asked of a seed the lot was grown from. Absent from servers that predate it, which a client must read as UNKNOWN.',
                        }),
                    unclearHarvests: z
                        .array(
                            z.object({
                                lotId: z.string(), parcel: z.string(), harvestedOn: z.string(),
                                because: z.array(z.object({
                                    kind: z.literal('SPRAY'), entryId: z.string().nullable(), product: z.string(), day: z.string(),
                                    periodDays: z.number().int().nullable(), parcels: z.array(z.string()),
                                })),
                            }),
                        )
                        .optional()
                        .openapi({
                            description:
                                'Harvests in the traced lot after a spray with no waiting period recorded, and with no known one broken: nobody can say that they were late enough. Say so; never that they are fine. Absent from servers that predate it.',
                        }),
                    earlyHarvestsTruncated: z.boolean().optional().openapi({ description: '`true` when not all of it was worked out.' }),
                    documents: z
                        .array(z.object({ lotId: z.string(), documentId: z.string(), name: z.string().nullable(), deletedAt: z.string().datetime().nullable(), state: LotDocumentStateSchema }))
                        .optional()
                        .openapi({
                            description:
                                'The library files linked to the lots here, the traced lot’s own first. `deletedAt` set: the file is gone and only the fact that there was one is left, so say that it was deleted. Absent when `documentsWithheld`, and from servers that predate it: UNKNOWN, never none.',
                        }),
                    documentsTruncated: z.boolean().optional().openapi({ description: '`true` when more than 500 files are linked to these lots, so some are not in `documents`.' }),
                    documentsWithheld: z.boolean().optional().openapi({
                        description: '`true` when the caller may not see documents. It is the same whether or not any are linked. Say that they were not checked.',
                    }),
                })
                .openapi('TraceLotResult', {
                    description:
                        'A lot’s provenance in both directions. ancestors and descendants are flat arrays; `edges` is what makes them a graph.',
                }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/inventory/lots/{lotId}/trace/export',
        operationId: 'exportInventoryLotTrace',
        summary: 'The lot trace as a PDF or a CSV',
        description:
            'The answer of `GET …/trace` as a file, in the caller’s own language, sent `private, no-store` with `Content-Disposition: attachment`. ' +
            '\n\nHow much of the trace was read is stated at the foot of every PDF page and in the first column of every CSV row; the warnings come first in both. A trace that a bound cut has `-incomplete` in its file name. A share that is not known is written as not known, and a share under a cut walk as «at least». ' +
            '\n\nThe PDF lists at most 1,000 lots in each direction and says so, as an incomplete file, when there are more; the CSV lists every lot the walk reached.' +
            '\n\nLinked documents are COUNTED for each lot. `documents=names` names them: ask the person first, off by default, because the file leaves the farm. A caller who may not see documents gets a file that says so, with or without it. No file’s content or link is ever in it.' +
            CSV_IN_READERS_LANGUAGE +
            '\n\n`format=pdf` also needs a plan with PDF exports. At most 60 files an hour per person.' +
            EXPORT_SWITCH_NOTE +
            '\n\nRefusal codes: `PLAN_REQUIRED` (403, `format=pdf` alone), `LOT_NOT_FOUND` (404).',
        tags: ['Inventory'],
        params: LotParams,
        query: z.object({ format: z.enum(['pdf', 'csv']), documents: z.literal('names').optional() }),
        success: {
            status: 200,
            description: 'The file.',
            content: {
                'application/pdf': z.string().openapi({ format: 'binary' }),
                'text/csv': z.string(),
            },
        },
    });
}
