/**
 * КАИС legal-entity ownership population.
 *
 * Fetches a settlement's „собственост ПИ" register, keeps ONLY legal entities
 * (readable name + numeric ЕИК — see `lib/cadastre/ownership.ts`; every physical
 * person is dropped there and never reaches this module), and replaces that
 * settlement's rows in the GLOBAL `CadastreOwner` cache. Parcels surface their
 * owner at read time by joining on `cadastralId` (no per-parcel fetch), the same
 * global-cache shape as `CadastreArchive` / `SoilSample`.
 *
 * `CadastreOwner` has no tenantId / no RLS, so this uses the base `prisma`
 * client directly (like `cadastreArchive` upserts) — no tenant transaction.
 * Best-effort by contract: a КАИС hiccup must never fail the geometry import
 * that triggers it.
 */
import { prisma } from '@/lib/prisma';
import { env } from '@/env';
import { CadastreOpenDataClient, CadastreOpenDataError } from '@/lib/cadastre/opendata-client';
import { prismaFolderSource, queueFolderMapBuild } from '@/app-layer/jobs/cadastre-folder-map';
import { extractOwnershipFromZip } from '@/lib/cadastre/ownership';
import { runInTenantContext } from '@/lib/db-context';
import { assertCanRead } from '../policies/common';
import type { RequestContext } from '../types';
import { logger } from '@/lib/observability/logger';

/** Ownership registers refresh on a ~2–4 week КАИС cycle; re-fetch after 14 days. */
const OWNER_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export type CadastreOwnersOutcome =
    | { status: 'disabled' }
    | { status: 'fresh' }
    | { status: 'stored'; count: number };

/** True when the КАИС OpenData feature is configured (server-only URL present). */
export function isCadastreOwnersEnabled(): boolean {
    return Boolean(env.CADASTRE_OPENDATA_INDEX_URL);
}

/**
 * Fetch + store the LEGAL-ENTITY owners for one settlement (ЕКАТТЕ). Skips when
 * the feature is disabled or the settlement's owners are still fresh (within the
 * TTL). Replaces the settlement's rows atomically (delete-then-insert) so a
 * parcel never briefly loses its owner mid-refresh. Physical persons are never
 * fetched into the DB — the extractor drops them before this point.
 */
export async function fetchAndStoreCadastreOwners(
    ekatte: string,
    opts: { force?: boolean } = {},
): Promise<CadastreOwnersOutcome> {
    const baseUrl = env.CADASTRE_OPENDATA_INDEX_URL;
    if (!baseUrl) return { status: 'disabled' };

    if (!opts.force && (await settlementOwnersFresh(ekatte))) return { status: 'fresh' };

    const client = new CadastreOpenDataClient({ baseUrl, folders: prismaFolderSource() });
    let archive: Awaited<ReturnType<CadastreOpenDataClient['fetchOwnershipArchive']>>;
    try {
        archive = await client.fetchOwnershipArchive(ekatte);
    } catch (err) {
        // #3333: without the folder map nothing can be found; queue it so the
        // next attempt can.
        if (err instanceof CadastreOpenDataError && err.code === 'map_pending') {
            await queueFolderMapBuild('owners');
        }
        throw err;
    }
    const { companies: owners, privateCounts } = await extractOwnershipFromZip(archive.buffer);
    const sourceDate = new Date(archive.sourceDate);

    // Replace-all for this settlement in one transaction: no window where a
    // parcel's owner is missing, and stale rows (owners removed upstream) are
    // dropped. `owners` is already de-duplicated on (cadastralId, eik, rightType).
    await prisma.$transaction([
        prisma.cadastreOwner.deleteMany({ where: { ekatte } }),
        prisma.cadastreOwner.createMany({
            data: owners.map((o) => ({
                cadastralId: o.cadastralId,
                ekatte,
                eik: o.eik,
                name: o.name,
                rightType: o.rightType ?? '',
                subjectKind: o.subjectKind,
                sourceDate,
            })),
            skipDuplicates: true,
        }),
        // #3474: how many PRIVATE owners each parcel has — a count only.
        prisma.cadastreParcelPrivateOwners.deleteMany({ where: { ekatte } }),
        prisma.cadastreParcelPrivateOwners.createMany({
            data: [...privateCounts].map(([cadastralId, count]) => ({ cadastralId, ekatte, count })),
            skipDuplicates: true,
        }),
    ]);

    logger.info('cadastre owners populated', {
        component: 'cadastre-owners',
        ekatte,
        legalEntities: owners.length,
    });
    return { status: 'stored', count: owners.length };
}

/**
 * Whether a settlement's owners were fetched within the TTL. Either table
 * answers: a settlement whose parcels are ALL privately owned stores no
 * `CadastreOwner` row, and reading only that table would fetch it again on
 * every look.
 */
async function settlementOwnersFresh(ekatte: string): Promise<boolean> {
    const since = new Date(Date.now() - OWNER_TTL_MS);
    const [company, privately] = await Promise.all([
        prisma.cadastreOwner.findFirst({ where: { ekatte, fetchedAt: { gt: since } }, select: { id: true } }),
        prisma.cadastreParcelPrivateOwners.findFirst({ where: { ekatte, fetchedAt: { gt: since } }, select: { cadastralId: true } }),
    ]);
    return company !== null || privately !== null;
}

// ─── The parcel «i» page (#3474) ─────────────────────────────────────

/** How long a first look waits for its settlement's register before answering «pending». */
export const OWNERS_FIRST_LOOK_WAIT_MS = 8_000;

/** One fetch per settlement in flight on this process, however many people look. */
const inFlight = new Map<string, Promise<unknown>>();

export interface CadastreParcelOwners {
    cadastralId: string;
    /**
     * `ready` — the register was read; `pending` — it is being fetched, ask
     * again shortly; `unavailable` — КАИС could not be reached, or the
     * feature is off.
     */
    state: 'ready' | 'pending' | 'unavailable';
    /** Legal entities by name and ЕИК, as КАИС publishes them. */
    companies: { name: string; eik: string; rightType: string | null; subjectKind: string | null }[];
    /** Private owners КАИС masks: how many, never who. */
    privateOwners: number;
    /** The day of the register these come from, when known. */
    sourceDate: string | null;
    /** The farm's own lease on this parcel, from its records, if any. */
    lease: { lessorName: string | null; lessorEik: string | null; endDate: string | null } | null;
}

/** «20688.13.2»: settlement, then масив and имот, optionally further parts. */
const CADASTRAL_ID = /^\d{5}\.\d{1,4}\.\d{1,5}(?:\.\d{1,5}){0,2}$/;

export function isCadastralParcelId(id: string): boolean {
    return CADASTRAL_ID.test(id);
}

/**
 * The owners of one cadastral parcel (owner ruling 2026-12-09, #3474):
 * companies, municipalities and the state by name from КАИС open data, a
 * count of the private owners КАИС masks, and the farm's own lessor if it
 * leases this parcel. The first look in a settlement fetches its register,
 * waiting a few seconds and otherwise answering `pending`.
 */
export async function cadastreParcelOwners(ctx: RequestContext, cadastralId: string): Promise<CadastreParcelOwners> {
    assertCanRead(ctx);
    const ekatte = cadastralId.slice(0, 5);

    let state: CadastreParcelOwners['state'] = 'ready';
    if (!isCadastreOwnersEnabled()) {
        state = 'unavailable';
    } else if (!(await settlementOwnersFresh(ekatte))) {
        let fetch = inFlight.get(ekatte);
        if (!fetch) {
            fetch = fetchAndStoreCadastreOwners(ekatte).finally(() => inFlight.delete(ekatte));
            inFlight.set(ekatte, fetch);
        }
        const outcome = await Promise.race([
            fetch.then(() => 'done' as const, () => 'failed' as const),
            new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), OWNERS_FIRST_LOOK_WAIT_MS)),
        ]);
        state = outcome === 'done' ? 'ready' : outcome === 'failed' ? 'unavailable' : 'pending';
    }

    const [companies, privately, lease] = await Promise.all([
        prisma.cadastreOwner.findMany({
            where: { cadastralId },
            orderBy: [{ name: 'asc' }],
            take: 50,
            select: { name: true, eik: true, rightType: true, subjectKind: true, sourceDate: true },
        }),
        prisma.cadastreParcelPrivateOwners.findUnique({ where: { cadastralId }, select: { count: true } }),
        // The farm's OWN record, under its tenant context: the lessor is
        // encrypted at rest and RLS-scoped, unlike the global register above.
        runInTenantContext(ctx, (db) =>
            db.parcelLease.findFirst({
                where: {
                    tenantId: ctx.tenantId,
                    deletedAt: null,
                    parcel: { cadastralId },
                    OR: [{ endDate: null }, { endDate: { gte: new Date() } }],
                },
                orderBy: { startDate: 'desc' },
                select: { lessorName: true, lessorEik: true, endDate: true },
            }),
        ),
    ]);

    return {
        cadastralId,
        state,
        companies: companies.map((c) => ({
            name: c.name,
            eik: c.eik,
            rightType: c.rightType || null,
            subjectKind: c.subjectKind,
        })),
        privateOwners: privately?.count ?? 0,
        sourceDate: companies[0]?.sourceDate?.toISOString() ?? null,
        lease: lease
            ? { lessorName: lease.lessorName, lessorEik: lease.lessorEik, endDate: lease.endDate?.toISOString() ?? null }
            : null,
    };
}
