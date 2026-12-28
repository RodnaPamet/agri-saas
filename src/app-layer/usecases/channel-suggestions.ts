/**
 * Which channels fit a farm — P9.2's suggestion, built (#3858).
 *
 * A READ that returns channel KEYS. It joins nobody: the directory marks these
 * rows and the person presses «Присъедини се»
 * (`tests/guards/channels-are-never-auto-joined.test.ts`).
 *
 * Tenant-scoped, unlike the rest of the channel code: crops and blocks are the
 * farm's records, so they are read under the FARM's row-level security with
 * `withTenantDb`, in a transaction of their own. The caller must have proved
 * the person's ACTIVE membership first (`resolveActingFarmId`), because
 * `withTenantDb` takes a tenant id on trust.
 *
 * Only crop and oblast channels can fit a farm. An input channel is for every
 * arable farm and a topic channel for everybody, so naming either here would
 * say something about the farm that is not true.
 */
import { withTenantDb } from '@/lib/db-context';
import { oblastForBounds } from '@/lib/geo/agro-region';
import { BULGARIA_REGIONS, canonicaliseRegionName } from '@/lib/geo/bulgaria-regions';
import { isCanonicalCommodity, normalizeCommodity } from '@/lib/market/commodity-vocabulary';

/** Far above a real farm; a bound, not a page. */
const TAKE = 500;

export async function channelKeysForFarm(tenantId: string): Promise<Set<string>> {
    const farm = await withTenantDb(tenantId, async (db) => ({
        cropTypes: await db.cropType.findMany({
            where: { tenantId, deletedAt: null, isSampleData: false },
            select: { name: true, commodityCanonical: true },
            take: TAKE,
        }),
        // What is sown, as the fields record it. Many farms bring a shapefile
        // and never open the crop catalogue, and their crops are only here.
        sown: await db.parcel.findMany({
            where: {
                tenantId, deletedAt: null, cropType: { not: null },
                location: { deletedAt: null, status: 'ACTIVE', isSampleData: false },
            },
            distinct: ['cropType'],
            select: { cropType: true },
            take: TAKE,
        }),
        blocks: await db.location.findMany({
            where: { tenantId, deletedAt: null, status: 'ACTIVE', isSampleData: false },
            select: { boundsJson: true },
            take: TAKE,
        }),
        profile: await db.farmProfile.findUnique({
            where: { tenantId },
            select: { oblast: true },
        }),
    }));

    const keys = new Set<string>();

    for (const crop of farm.cropTypes) {
        // The stored slug first. A crop typed after the column's backfill has
        // none, so its name is put through the same vocabulary.
        const slug = crop.commodityCanonical && isCanonicalCommodity(crop.commodityCanonical)
            ? crop.commodityCanonical
            : normalizeCommodity(crop.name);
        if (slug) keys.add(`crop:${slug}`);
    }
    for (const parcel of farm.sown) {
        const slug = normalizeCommodity(parcel.cropType);
        if (slug) keys.add(`crop:${slug}`);
    }

    // Where the land IS. The oblast written on the diary cover answers only for
    // a farm with nothing drawn yet: it is where the farm is registered, which
    // need not be where it grows.
    const oblasts = new Set(
        farm.blocks.map((b) => oblastForBounds(b.boundsJson)).filter((c): c is string => c !== null),
    );
    if (oblasts.size === 0) {
        const name = canonicaliseRegionName(farm.profile?.oblast?.trim() || null);
        const region = BULGARIA_REGIONS.find((r) => r.nameBg === name);
        if (region) oblasts.add(region.code);
    }
    for (const code of oblasts) keys.add(`oblast:${code}`);

    return keys;
}
