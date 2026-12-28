/**
 * The names a farmer is likely to say, sent with the recording so the speech
 * service hears «Блок Липата» and not a word that sounds like it (#3901).
 *
 * THESE NAMES GO TO GOOGLE: the farm's blocks and parcels, products, crops and
 * the people who work in it. The voice agreement and the privacy notice must
 * say so. They go only while the person also lets the assistant see the farm's
 * data (the second AI switch); without it the list is the units alone.
 *
 * Only names, never a number, an address or an identifier, and only what this
 * person can already list in the app: every signed-in member of the farm may
 * read these registers, which is what `assertCanRead` says. A mechanisator may
 * not, so theirs hold the map alone: blocks, parcels and crops, no product and
 * nobody's name.
 */
import type { RequestContext } from '@/app-layer/types';
import { isConfinedOperator } from '@/app-layer/ai/assistant/operator-scope';
import { assertCanRead } from '@/app-layer/policies/common';
import { runInTenantContext } from '@/lib/db-context';

/** Longer than any name people say; it also bounds what one odd row can send. */
const MAX_LENGTH = 60;
/** Per kind, so a farm with a thousand parcels still sends its products. 300 with the units. */
const MAX_BLOCKS = 60;
const MAX_PRODUCTS = 90;
const MAX_PARCELS = 80;
const MAX_CROPS = 30;
const MAX_PEOPLE = 20;

/** Said in almost every record, and close to other everyday words. */
const UNITS = [
    'евро', 'декара', 'декар', 'хектара', 'литра', 'литър', 'милилитра', 'килограма', 'килограм',
    'грама', 'тона', 'литра на декар', 'милилитра на декар', 'килограма на декар', 'грама на декар',
    'евро за тон', 'евро за литър', 'разходна норма',
];

function names(values: (string | null | undefined)[], limit: number): string[] {
    return values
        .map((v) => (v ?? '').replace(/\s+/g, ' ').trim())
        // A cadastral number is not a name, and an address must not leave.
        .filter((v) => v.length > 1 && v.length <= MAX_LENGTH && /\p{L}/u.test(v) && !v.includes('@'))
        .slice(0, limit);
}

/** Most useful first, in the same order every time. */
export async function voiceHints(ctx: RequestContext, opts: { farmNames: boolean }): Promise<string[]> {
    if (!opts.farmNames) return [...UNITS];
    assertCanRead(ctx);

    // The most recently touched rows first: those are the ones in use. The id
    // breaks ties, so the list is the same for the same data.
    const mapOnly = isConfinedOperator(ctx);
    const recent = [{ updatedAt: 'desc' as const }, { id: 'asc' as const }];
    const live = { tenantId: ctx.tenantId, deletedAt: null };
    const [blocks, products, parcels, crops, people] = await runInTenantContext(ctx, async (db) => [
        await db.location.findMany({ where: { ...live, status: 'ACTIVE', ...(mapOnly ? { kind: 'FIELD' as const } : {}) }, select: { name: true }, orderBy: recent, take: MAX_BLOCKS }),
        // Not the sample products every farm starts with: nobody says «Generic».
        mapOnly ? [] : await db.item.findMany({ where: { ...live, isArchetype: false }, select: { name: true }, orderBy: recent, take: MAX_PRODUCTS }),
        // More than are kept: many parcels are named by number only.
        await db.parcel.findMany({
            where: { tenantId: ctx.tenantId, location: { deletedAt: null, status: 'ACTIVE' } },
            select: { name: true, displayName: true, cropType: true },
            orderBy: recent,
            take: MAX_PARCELS * 4,
        }),
        await db.cropType.findMany({ where: live, select: { name: true }, orderBy: recent, take: MAX_CROPS }),
        mapOnly ? [] : await db.tenantMembership.findMany({
            where: { tenantId: ctx.tenantId, status: 'ACTIVE', user: { pseudonymisedAt: null } },
            select: { user: { select: { name: true } } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: MAX_PEOPLE,
        }),
    ] as const);

    const all = [
        ...names(blocks.map((b) => b.name), MAX_BLOCKS),
        ...names(products.map((p) => p.name), MAX_PRODUCTS),
        ...names(parcels.map((p) => p.displayName ?? p.name), MAX_PARCELS),
        ...names([...new Set([...parcels.map((p) => p.cropType), ...crops.map((c) => c.name)])], MAX_CROPS),
        ...names(people.map((m) => m.user.name), MAX_PEOPLE),
        ...UNITS,
    ];
    const seen = new Set<string>();
    return all.filter((v) => {
        const key = v.toLocaleLowerCase('bg');
        return !seen.has(key) && seen.add(key);
    });
}
