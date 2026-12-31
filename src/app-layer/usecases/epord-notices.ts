/**
 * Beekeepers' notices prepared for ЕПОРД (БАБХ) — #3620.
 *
 * Owner 2026-12-19/20: Agrent PREPARES the notice and the farmer submits it
 * in ЕПОРД themselves; nothing here holds an ЕПОРД password or posts there.
 * ЕПОРД takes one notice per physical block (ФБ), so a treatment over parcels
 * in several ФБ is several notices: `previewEpordNotice` works out the ФБ
 * under the chosen parcels (from МЗХ's blocks, `fetchOrthoBlocks`) and each
 * one's area; `createEpordNotice` keeps that as a snapshot; the farmer marks
 * each card «Подадено в ЕПОРД» once submitted.
 *
 * The three reads are kept apart on purpose: the parcels and the pieces are
 * read in a tenant transaction, the МЗХ blocks are fetched BETWEEN them with
 * no transaction open — an outbound call inside one would hold a pool
 * connection for as long as МЗХ takes to answer.
 */
import { randomUUID } from 'node:crypto';
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { logEvent } from '../events/audit';
import { runInTenantContext } from '@/lib/db-context';
import { answerToRepeat, createOnceInTenantContext, type CreateOnceRequest } from '@/lib/db/create-once';
import { codedBadRequest, codedClientError, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { logger } from '@/lib/observability/logger';
import { epordParcelsSql, epordPiecesSql } from '@/lib/db/geo';
import { outsideInsecticideHours, type InsecticideHours } from '@/lib/regulatory/insecticide-hours';
import { fetchOrthoBlocks, type OrthoBlock } from './ortho-imagery';
import {
    EPORD_URL,
    epordBlocks,
    epordTimeProblem,
    epordWindow,
    type EpordBlock,
    type EpordPiece,
    type EpordTimeProblem,
    type EpordWindowState,
} from '@/lib/regulatory/epord-notice';

/** A notice covers at most this many parcels; a farm's spraying day, not its whole land. */
export const EPORD_MAX_PARCELS = 50;

export interface EpordProductInput {
    productName: string;
    pppRegistrationNo?: string | null;
    dosePerDka: number;
    doseUnit?: string | null;
}

export interface EpordNoticeInput {
    startAt: string;
    endAt: string;
    parcelIds: string[];
    products: EpordProductInput[];
}

export interface EpordProduct {
    productName: string;
    pppRegistrationNo: string | null;
    dosePerDka: number;
    doseUnit: string | null;
}

export interface EpordWindowView {
    state: EpordWindowState;
    opensAt: string;
    closesAt: string;
}

export interface EpordNoticePreview {
    window: EpordWindowView;
    /** Why the start and end cannot be one ЕПОРД notice, or null. */
    timeProblem: EpordTimeProblem | null;
    blocks: EpordBlock[];
    /** Chosen parcels with no outline: they cannot be placed in a block. */
    unplaced: Array<{ id: string; name: string }>;
    /** Chosen parcels with an outline that lie in no ФБ; empty while `blocksUnavailable`, when nobody can say. */
    outsideBlocks: Array<{ id: string; name: string }>;
    /** МЗХ did not answer for some of the parcels: the blocks are not all of them, and the notice cannot be kept. */
    blocksUnavailable: boolean;
    products: EpordProduct[];
    /** Part of the time is outside the hours for insecticides, which the farmer is told; null when none is (#4120). */
    insecticideHours: InsecticideHours | null;
    epordUrl: string;
}

export interface EpordNoticeBlockView extends EpordBlock {
    /** When the farmer marked it «Подадено в ЕПОРД», or null. */
    submittedAt: string | null;
}

export interface EpordNoticeView {
    id: string;
    startAt: string;
    endAt: string;
    window: EpordWindowView;
    products: EpordProduct[];
    blocks: EpordNoticeBlockView[];
    createdAt: string;
    epordUrl: string;
}

interface Deps {
    now?: Date;
    fetchBlocks?: typeof fetchOrthoBlocks;
}

interface ParcelRow {
    id: string;
    name: string;
    displayName: string | null;
    cropType: string | null;
    west: number | null;
    south: number | null;
    east: number | null;
    north: number | null;
    areaM2: number;
}

/** Around a parcel's box, so a ФБ whose edge runs along the field is fetched too. */
const BBOX_PAD_DEG = 0.0005;
/** For fields with no outline. Sunset is within half an hour of it across the country. */
const MID_BULGARIA = { lat: 42.7, lon: 25.5 };

function windowView(startAt: Date, now: Date): EpordWindowView {
    const w = epordWindow(startAt, now);
    return { state: w.state, opensAt: w.opensAt.toISOString(), closesAt: w.closesAt.toISOString() };
}

function cleanProducts(products: EpordProductInput[]): EpordProduct[] {
    return products.map((p) => {
        const productName = sanitizePlainText(p.productName);
        if (!productName) throw codedBadRequest('EPORD_PRODUCT_REQUIRED', 'Every product needs a name.');
        const reg = sanitizePlainText(p.pppRegistrationNo ?? '');
        const unit = sanitizePlainText(p.doseUnit ?? '');
        return { productName, pppRegistrationNo: reg || null, dosePerDka: p.dosePerDka, doseUnit: unit || null };
    });
}

function parseInstant(raw: string, field: string): Date {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) {
        throw codedBadRequest('EPORD_TIME_INVALID', 'The start and end must be dates and times.', { field });
    }
    return d;
}

/**
 * What the notice would hold: the ФБ the parcels fall in, each one's area
 * and crops, and whether ЕПОРД's window is open. A read — nothing is stored.
 */
export async function previewEpordNotice(
    ctx: RequestContext,
    input: EpordNoticeInput,
    deps: Deps = {},
): Promise<EpordNoticePreview> {
    assertCanRead(ctx);
    const now = deps.now ?? new Date();
    const startAt = parseInstant(input.startAt, 'startAt');
    const endAt = parseInstant(input.endAt, 'endAt');
    const parcelIds = [...new Set(input.parcelIds)];
    if (parcelIds.length === 0 || parcelIds.length > EPORD_MAX_PARCELS) {
        throw codedBadRequest('EPORD_PARCELS_INVALID', 'Choose between 1 and 50 parcels.', { max: EPORD_MAX_PARCELS });
    }
    const products = cleanProducts(input.products);

    const parcels = await runInTenantContext(ctx, (db) =>
        db.$queryRaw<ParcelRow[]>(epordParcelsSql(ctx.tenantId, parcelIds)),
    );
    if (parcels.length !== parcelIds.length) {
        throw codedNotFound('EPORD_PARCEL_NOT_FOUND', 'One of the chosen parcels was not found.');
    }
    const placed = parcels.filter((p) => p.west !== null && p.south !== null && p.east !== null && p.north !== null);
    const unplaced = parcels
        .filter((p) => !placed.includes(p))
        .map((p) => ({ id: p.id, name: p.displayName || p.name }));

    // The МЗХ blocks over each placed parcel, outside any transaction.
    const fetchBlocks = deps.fetchBlocks ?? fetchOrthoBlocks;
    const blocksById = new Map<string, OrthoBlock>();
    let blocksUnavailable = false;
    for (const p of placed) {
        try {
            const res = await fetchBlocks(ctx, {
                west: Number(p.west) - BBOX_PAD_DEG,
                south: Number(p.south) - BBOX_PAD_DEG,
                east: Number(p.east) + BBOX_PAD_DEG,
                north: Number(p.north) + BBOX_PAD_DEG,
            });
            if (res.truncated) blocksUnavailable = true;
            for (const f of res.features) if (f.geometry) blocksById.set(f.id, f);
        } catch (err) {
            blocksUnavailable = true;
            logger.warn('epord.blocks_unavailable', {
                component: 'epord-notice',
                tenantId: ctx.tenantId,
                error: err instanceof Error ? err.message.slice(0, 200) : 'unknown',
            });
        }
    }

    let blocks: EpordBlock[] = [];
    if (placed.length > 0 && blocksById.size > 0) {
        const geo = [...blocksById.values()].map((b) => ({ id: b.id, geojson: JSON.stringify(b.geometry) }));
        const rows = await runInTenantContext(ctx, (db) =>
            db.$queryRaw<Array<{ parcelId: string; blockId: string; areaM2: number }>>(
                epordPiecesSql(ctx.tenantId, placed.map((p) => p.id), geo),
            ),
        );
        const byId = new Map(placed.map((p) => [p.id, p]));
        const pieces: EpordPiece[] = rows.flatMap((r) => {
            const p = byId.get(r.parcelId);
            if (!p) return [];
            return [{
                blockId: r.blockId,
                parcelId: p.id,
                parcelName: p.displayName || p.name,
                crop: p.cropType,
                areaM2: Number(r.areaM2),
                parcelAreaM2: Number(p.areaM2),
            }];
        });
        blocks = epordBlocks(pieces);
    }
    const inBlocks = new Set(blocks.flatMap((b) => b.parcels.map((p) => p.id)));
    const outsideBlocks = blocksUnavailable
        ? []
        : placed.filter((p) => !inBlocks.has(p.id)).map((p) => ({ id: p.id, name: p.displayName || p.name }));

    return {
        window: windowView(startAt, now),
        timeProblem: epordTimeProblem(startAt, endAt),
        blocks,
        unplaced,
        outsideBlocks,
        blocksUnavailable,
        products,
        // Sunset differs by minutes within a farm: one field's will do.
        insecticideHours: endAt > startAt
            ? outsideInsecticideHours(startAt, endAt, placed[0] ? { lat: Number(placed[0].south), lon: Number(placed[0].west) } : MID_BULGARIA)
            : null,
        epordUrl: EPORD_URL,
    };
}

interface StoredBlock extends EpordBlock {
    submittedAt: string | null;
}

function toView(row: {
    id: string;
    startAt: Date;
    endAt: Date;
    products: unknown;
    blocks: unknown;
    createdAt: Date;
}, now: Date): EpordNoticeView {
    return {
        id: row.id,
        startAt: row.startAt.toISOString(),
        endAt: row.endAt.toISOString(),
        window: windowView(row.startAt, now),
        products: row.products as EpordProduct[],
        blocks: (row.blocks as StoredBlock[]).map((b) => ({ ...b, submittedAt: b.submittedAt ?? null })),
        createdAt: row.createdAt.toISOString(),
        epordUrl: EPORD_URL,
    };
}

/**
 * Prepare the notice and keep it. Refused when ЕПОРД would refuse it — the
 * times, or a start already within 72 hours — when no block was found, or
 * when МЗХ did not answer for every parcel: a notice short of a block would
 * read as ready («1 от 1») while one of the fields was never announced;
 * a start more than 15 days out is kept, to be submitted from `opensAt`.
 */
export async function createEpordNotice(
    ctx: RequestContext,
    input: EpordNoticeInput,
    deps: Deps = {},
    idempotencyKey?: string | null,
): Promise<EpordNoticeView> {
    assertCanWrite(ctx);
    const now = deps.now ?? new Date();
    const request: CreateOnceRequest<EpordNoticeView> = {
        key: idempotencyKey,
        kind: 'epord-notice',
        body: { ...input },
        read: async (db, noticeId) => {
            const row = await db.epordNotice.findFirst({ where: { id: noticeId, tenantId: ctx.tenantId } });
            return row && toView(row, now);
        },
        recordId: (row) => row.id,
    };
    const saved = await answerToRepeat(ctx, request);
    if (saved) return saved;
    const preview = await previewEpordNotice(ctx, input, { ...deps, now });
    if (preview.timeProblem) {
        throw codedBadRequest('EPORD_TIME_INVALID', 'ЕПОРД takes whole hours, an end after the start, at most 24 hours.', {
            problem: preview.timeProblem,
        });
    }
    if (preview.window.state === 'tooLate') {
        throw codedBadRequest('EPORD_TOO_LATE', 'ЕПОРД takes a notice at least 72 hours before the start.', {
            closesAt: preview.window.closesAt,
        });
    }
    if (preview.blocksUnavailable) {
        throw codedClientError(
            422,
            'EPORD_BLOCKS_UNAVAILABLE',
            'The physical blocks could not all be read from МЗХ. Try again shortly.',
        );
    }
    if (preview.blocks.length === 0) {
        throw codedClientError(422, 'EPORD_NO_BLOCKS', 'None of the chosen parcels lies in a physical block.');
    }
    const id = randomUUID();
    const blocks: StoredBlock[] = preview.blocks.map((b) => ({ ...b, submittedAt: null }));
    return createOnceInTenantContext(ctx, request, async (db) => {
        const row = await db.epordNotice.create({
            data: {
                id,
                tenantId: ctx.tenantId,
                startAt: new Date(input.startAt),
                endAt: new Date(input.endAt),
                products: preview.products as unknown as object,
                blocks: blocks as unknown as object,
                createdById: ctx.userId,
            },
        });
        await logEvent(db, ctx, {
            action: 'EPORD_NOTICE_PREPARED',
            entityType: 'EpordNotice',
            entityId: id,
            details: `ЕПОРД notice prepared: ${blocks.length} block(s)`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'EpordNotice',
                operation: 'created',
                after: { blocks: blocks.length, startAt: row.startAt.toISOString() },
            },
        });
        return toView(row, now);
    });
}

/** The farm's notices from the last 30 days on, soonest first. */
export async function listEpordNotices(ctx: RequestContext, deps: Deps = {}): Promise<EpordNoticeView[]> {
    assertCanRead(ctx);
    const now = deps.now ?? new Date();
    const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const rows = await runInTenantContext(ctx, (db) =>
        db.epordNotice.findMany({
            where: { tenantId: ctx.tenantId, startAt: { gte: since } },
            orderBy: { startAt: 'asc' },
            take: 50,
        }),
    );
    return rows.map((r) => toView(r, now));
}

export async function getEpordNotice(ctx: RequestContext, id: string, deps: Deps = {}): Promise<EpordNoticeView> {
    assertCanRead(ctx);
    const row = await runInTenantContext(ctx, (db) =>
        db.epordNotice.findFirst({ where: { id, tenantId: ctx.tenantId } }),
    );
    if (!row) throw codedNotFound('EPORD_NOTICE_NOT_FOUND', 'That notice was not found.');
    return toView(row, deps.now ?? new Date());
}

/** One card marked «Подадено в ЕПОРД», or the mark taken back. */
export async function markEpordBlockSubmitted(
    ctx: RequestContext,
    id: string,
    blockId: string,
    submitted: boolean,
    deps: Deps = {},
): Promise<EpordNoticeView> {
    assertCanWrite(ctx);
    const now = deps.now ?? new Date();
    return runInTenantContext(ctx, async (db) => {
        const row = await db.epordNotice.findFirst({ where: { id, tenantId: ctx.tenantId } });
        if (!row) throw codedNotFound('EPORD_NOTICE_NOT_FOUND', 'That notice was not found.');
        const blocks = row.blocks as unknown as StoredBlock[];
        const at = blocks.findIndex((b) => b.blockId === blockId);
        if (at < 0) throw codedNotFound('EPORD_BLOCK_NOT_FOUND', 'That block is not in the notice.');
        const next = blocks.map((b, i) =>
            i === at ? { ...b, submittedAt: submitted ? (b.submittedAt ?? now.toISOString()) : null } : b,
        );
        const updated = await db.epordNotice.update({
            where: { id },
            data: { blocks: next as unknown as object },
        });
        await logEvent(db, ctx, {
            action: submitted ? 'EPORD_BLOCK_SUBMITTED' : 'EPORD_BLOCK_UNSUBMITTED',
            entityType: 'EpordNotice',
            entityId: id,
            details: `ЕПОРД notice block ${blockId} ${submitted ? 'marked submitted' : 'unmarked'}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'EpordNotice', operation: 'updated', blockId, submitted },
        });
        return toView(updated, now);
    });
}

export async function deleteEpordNotice(ctx: RequestContext, id: string): Promise<{ id: string }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const removed = await db.epordNotice.deleteMany({ where: { id, tenantId: ctx.tenantId } });
        if (removed.count === 0) throw codedNotFound('EPORD_NOTICE_NOT_FOUND', 'That notice was not found.');
        await logEvent(db, ctx, {
            action: 'EPORD_NOTICE_DELETED',
            entityType: 'EpordNotice',
            entityId: id,
            details: 'ЕПОРД notice deleted',
            detailsJson: { category: 'entity_lifecycle', entityName: 'EpordNotice', operation: 'deleted' },
        });
        return { id };
    });
}
