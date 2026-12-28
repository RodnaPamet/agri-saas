/**
 * «Обедини с…»: one person entered twice in the «Аренда» register (#3765).
 *
 * Their deed shares, their heirs, what they inherit and the rent paid to them
 * move to the entry that is kept, in one transaction, and the other entry
 * leaves the register. It cannot be undone, so the page first shows
 * `previewLandOwnerMerge`: the same plan the merge itself follows.
 *
 * - A share both entries have in one имот becomes their SUM. That is what the
 *   register already says the person holds, so nobody else's rent changes. The
 *   page points each one out: the same share typed twice is the farmer's to
 *   correct first.
 * - A receipt already issued does not change: its number, its sums and the
 *   name on it stay (`OwnerRentPayout.receiptOwnerId`).
 * - It does what was confirmed or nothing: `planId` names the plan on screen,
 *   with every record it was worked out from.
 * - Refused when the entries cannot be one person: a different ЕГН or ЕИК in
 *   their text, two different dates of death, or one inheriting from the
 *   other. Refused too when both have heirs recorded and they differ, because
 *   which list is right is not something the figures can say.
 */
import { createHash } from 'node:crypto';
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { logEvent } from '../events/audit';
import { codedBadRequest, codedConflict, codedNotFound } from '@/lib/errors/types';
import { add, reduce, type Fraction } from '@/lib/arenda/ideal-shares';
import { compareIdentityNumbers } from '@/lib/arenda/identity-numbers';
import { kg, money } from '@/lib/arenda/rent-season';
import { MAX_FRACTION_PART, type LandOwnerMergeInput } from '../schemas/land-owner.schemas';
import { lockLandRegister, nameKey } from './land-owners';

const DETAILS = ['address', 'phone', 'notes'] as const;
type Detail = (typeof DETAILS)[number];

interface FractionView {
    numerator: number;
    denominator: number;
}

export interface LandOwnerMergePreview {
    /** The shares that move. `existing` is what the kept entry has in the same имот. */
    shares: Array<{ propertyId: string; cadastralId: string; moving: FractionView; existing: FractionView | null; total: FractionView }>;
    /** Heirs that move. None when the kept entry already has the same ones. */
    heirs: number;
    /** Estates this entry is an heir to. `existing` is the kept entry's own part of the same one. */
    inherits: Array<{ deceasedId: string; fullName: string; moving: FractionView; existing: FractionView | null; total: FractionView }>;
    payouts: { count: number; eur: number; kg: number };
    /** The two names are not the same name, ignoring case, spacing and punctuation. */
    namesDiffer: boolean;
    /** One carries an ЕГН and the other an ЕИК. */
    idsUnlike: boolean;
    /** Only one of the two is recorded as deceased; the kept entry will be. */
    becomesDeceased: boolean;
    /** What the kept entry does not have and takes from this one. */
    filledDetails: Detail[];
    /** What this entry says differently and the kept one does not take over. */
    droppedDetails: Detail[];
    /** Sent back with the merge, which is refused when this is no longer what it would do. */
    planId: string;
}

interface MergePlan {
    preview: LandOwnerMergePreview;
    /** What to write on the kept entry: only what it does not have. */
    fill: Partial<Record<Detail, string>> & { deceasedAt?: Date };
    /** The kept entry's own rows that take in the other's part. */
    shareSums: Array<{ id: string; total: Fraction }>;
    heirSums: Array<{ id: string; total: Fraction }>;
    /** The other entry's rows with nothing left to move. */
    dropShareIds: string[];
    dropHeirIds: string[];
}

type FractionRow = { shareNumerator: number; shareDenominator: number };
const fractionOf = (row: FractionRow): Fraction => reduce({ n: row.shareNumerator, d: row.shareDenominator });
const view = (f: Fraction): FractionView => ({ numerator: f.n, denominator: f.d });
const typed = (p: { fullName: string; address: string | null; phone: string | null; notes: string | null }) => ({
    text: [p.fullName, p.address, p.notes].filter(Boolean).join('\n'),
    phone: p.phone ?? '',
});

/** One hash for one state of the two entries and of all that hangs on them. */
const hashOf = (state: unknown) => createHash('sha256').update(JSON.stringify(state)).digest('hex');
const written = (f: FractionView) => `${f.numerator}/${f.denominator}`;

/** The sum, as long as it can be written the way a share is typed. */
function sumOf(a: Fraction, b: Fraction): Fraction {
    const total = add(a, b);
    if (total.d > MAX_FRACTION_PART) {
        throw codedBadRequest(
            'LAND_OWNER_MERGE_SHARE_TOO_FINE',
            'Two shares of this person cannot be added into one fraction. Leave the share on one of the records and try again.',
        );
    }
    return total;
}

async function planMerge(db: PrismaTx, ctx: RequestContext, fromId: string, intoId: string): Promise<MergePlan> {
    const { tenantId } = ctx;
    if (fromId === intoId) {
        throw codedBadRequest('LAND_OWNER_MERGE_SELF', 'Choose another person to merge this one with.');
    }
    const people = await db.landOwner.findMany({
        where: { tenantId, id: { in: [fromId, intoId] }, deletedAt: null },
        select: { id: true, fullName: true, address: true, phone: true, notes: true, deceasedAt: true },
        take: 2,
    });
    const from = people.find((p) => p.id === fromId);
    const into = people.find((p) => p.id === intoId);
    if (!from || !into) throw codedNotFound('LAND_OWNER_NOT_FOUND', 'This person is not on the register.');

    const ids = compareIdentityNumbers(typed(from), typed(into));
    if (ids === 'differ') {
        throw codedBadRequest(
            'LAND_OWNER_MERGE_ID_DIFFERS',
            'The two records carry a different ЕГН or ЕИК, so they are two different owners. If one number is wrong, correct it first.',
        );
    }
    const day = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;
    if (from.deceasedAt && into.deceasedAt && day(from.deceasedAt) !== day(into.deceasedAt)) {
        throw codedBadRequest(
            'LAND_OWNER_MERGE_DEATH_DIFFERS',
            'The two records have different dates of death. Correct the wrong one first.',
        );
    }

    const [shares, links, payouts] = await Promise.all([
        db.landOwnerShare.findMany({
            where: { tenantId, ownerId: { in: [fromId, intoId] } },
            select: {
                id: true,
                ownerId: true,
                propertyId: true,
                shareNumerator: true,
                shareDenominator: true,
                property: { select: { cadastralId: true, deletedAt: true } },
            },
            take: 10_000,
        }),
        db.landOwnerHeir.findMany({
            where: { tenantId },
            select: {
                id: true,
                deceasedId: true,
                heirId: true,
                shareNumerator: true,
                shareDenominator: true,
                deceased: { select: { fullName: true } },
            },
            take: 10_000,
        }),
        db.ownerRentPayout.aggregate({
            where: { tenantId, ownerId: fromId, deletedAt: null },
            _count: true,
            _sum: { amountEur: true, convertedEur: true, amountKg: true },
        }),
    ]);

    // Would the one person inherit from themselves, directly or down the line?
    const next = new Map<string, string[]>();
    const one = (id: string) => (id === fromId ? intoId : id);
    for (const l of links) next.set(one(l.deceasedId), [...(next.get(one(l.deceasedId)) ?? []), one(l.heirId)]);
    const seen = new Set<string>();
    const stack = [...(next.get(intoId) ?? [])];
    while (stack.length) {
        const id = stack.pop()!;
        if (id === intoId) {
            throw codedBadRequest(
                'LAND_OWNER_MERGE_INHERITS',
                'One of the two is recorded as an heir of the other, so they are not the same person.',
            );
        }
        if (seen.has(id)) continue;
        seen.add(id);
        stack.push(...(next.get(id) ?? []));
    }

    const plan: MergePlan = {
        preview: {
            shares: [],
            heirs: 0,
            inherits: [],
            payouts: {
                count: payouts._count,
                eur: money(Number(payouts._sum.amountEur ?? 0) + Number(payouts._sum.convertedEur ?? 0)),
                kg: kg(Number(payouts._sum.amountKg ?? 0)),
            },
            namesDiffer: nameKey(from.fullName) !== nameKey(into.fullName),
            idsUnlike: ids === 'unlike',
            becomesDeceased: (from.deceasedAt == null) !== (into.deceasedAt == null),
            filledDetails: DETAILS.filter((k) => from[k] && !into[k]),
            droppedDetails: DETAILS.filter((k) => from[k] && into[k] && from[k] !== into[k]),
            planId: '',
        },
        fill: {},
        shareSums: [],
        heirSums: [],
        dropShareIds: [],
        dropHeirIds: [],
    };
    for (const k of DETAILS) {
        const value = from[k];
        if (value && !into[k]) plan.fill[k] = value;
    }
    if (from.deceasedAt && !into.deceasedAt) plan.fill.deceasedAt = from.deceasedAt;

    const kept = new Map(shares.filter((s) => s.ownerId === intoId).map((s) => [s.propertyId, s] as const));
    for (const s of shares.filter((row) => row.ownerId === fromId)) {
        const own = kept.get(s.propertyId);
        if (s.property.deletedAt) {
            // An имот off the register: nothing reads its shares.
            if (own) plan.dropShareIds.push(s.id);
            continue;
        }
        const total = own ? sumOf(fractionOf(own), fractionOf(s)) : fractionOf(s);
        if (total.n > total.d) {
            throw codedBadRequest('LAND_SHARES_EXCEED_PROPERTY', 'The shares of an имот add up to more than the whole.', {
                property: s.property.cadastralId,
                total: `${total.n}/${total.d}`,
            });
        }
        if (own) {
            plan.shareSums.push({ id: own.id, total });
            plan.dropShareIds.push(s.id);
        }
        plan.preview.shares.push({
            propertyId: s.propertyId,
            cadastralId: s.property.cadastralId,
            moving: view(fractionOf(s)),
            existing: own ? view(fractionOf(own)) : null,
            total: view(total),
        });
    }
    plan.preview.shares.sort((a, b) => a.cadastralId.localeCompare(b.cadastralId));

    const heirsOf = (id: string) => links.filter((l) => l.deceasedId === id);
    const heirList = (id: string) =>
        heirsOf(id).map((l) => `${l.heirId} ${fractionOf(l).n}/${fractionOf(l).d}`).sort().join('\n');
    const moving = heirsOf(fromId);
    if (moving.length > 0 && heirsOf(intoId).length > 0) {
        if (heirList(fromId) !== heirList(intoId)) {
            throw codedBadRequest(
                'LAND_OWNER_MERGE_HEIRS_DIFFER',
                'The two records have different heirs. Correct the heirs of one of them first.',
            );
        }
        plan.dropHeirIds.push(...moving.map((l) => l.id));
    } else {
        plan.preview.heirs = moving.length;
    }

    const estates = new Map(links.filter((l) => l.heirId === intoId).map((l) => [l.deceasedId, l] as const));
    for (const l of links.filter((row) => row.heirId === fromId)) {
        const own = estates.get(l.deceasedId);
        const total = own ? sumOf(fractionOf(own), fractionOf(l)) : fractionOf(l);
        plan.preview.inherits.push({
            deceasedId: l.deceasedId,
            fullName: l.deceased.fullName,
            moving: view(fractionOf(l)),
            existing: own ? view(fractionOf(own)) : null,
            total: view(total),
        });
        if (!own) continue;
        if (total.n > total.d) {
            throw codedBadRequest('LAND_HEIRS_EXCEED_ESTATE', "The heirs' parts add up to more than the whole estate.", {
                total: `${total.n}/${total.d}`,
            });
        }
        plan.heirSums.push({ id: own.id, total });
        plan.dropHeirIds.push(l.id);
    }
    plan.preview.inherits.sort((a, b) => a.deceasedId.localeCompare(b.deceasedId));

    // By content, not by row: saving the same list again changes no plan.
    const touching = links.filter((l) => [l.deceasedId, l.heirId].some((id) => id === fromId || id === intoId));
    plan.preview.planId = hashOf({
        preview: plan.preview,
        from,
        into,
        shares: shares.map((s) => `${s.ownerId} ${s.propertyId} ${written(view(fractionOf(s)))}`).sort(),
        heirs: touching.map((l) => `${l.deceasedId} ${l.heirId} ${written(view(fractionOf(l)))}`).sort(),
    });
    return plan;
}

/** What merging would move, or the refusal it would meet. Writes nothing. */
export async function previewLandOwnerMerge(
    ctx: RequestContext,
    fromId: string,
    intoId: string,
): Promise<LandOwnerMergePreview> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => (await planMerge(db, ctx, fromId, intoId)).preview);
}

/** Merge `fromId` into `intoId`, as shown to whoever confirmed it; the first leaves the register. */
export async function mergeLandOwners(
    ctx: RequestContext,
    fromId: string,
    { intoId, planId }: LandOwnerMergeInput,
): Promise<{ id: string; shares: number; heirs: number; inherits: number; payouts: number }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        await lockLandRegister(db, ctx.tenantId);
        const plan = await planMerge(db, ctx, fromId, intoId);
        if (plan.preview.planId !== planId) {
            throw codedConflict('LAND_OWNER_MERGE_CHANGED', 'The records have changed since. Check again what will move.');
        }
        const { tenantId } = ctx;

        for (const { id, total } of plan.shareSums) {
            await db.landOwnerShare.update({ where: { id }, data: { shareNumerator: total.n, shareDenominator: total.d } });
        }
        for (const { id, total } of plan.heirSums) {
            await db.landOwnerHeir.update({ where: { id }, data: { shareNumerator: total.n, shareDenominator: total.d } });
        }
        await db.landOwnerShare.deleteMany({ where: { tenantId, id: { in: plan.dropShareIds } } });
        await db.landOwnerHeir.deleteMany({ where: { tenantId, id: { in: plan.dropHeirIds } } });
        await db.landOwnerShare.updateMany({ where: { tenantId, ownerId: fromId }, data: { ownerId: intoId } });
        await db.landOwnerHeir.updateMany({ where: { tenantId, deceasedId: fromId }, data: { deceasedId: intoId } });
        await db.landOwnerHeir.updateMany({ where: { tenantId, heirId: fromId }, data: { heirId: intoId } });

        // Removed payouts too: their numbers stay taken. The receipt's own name
        // first, and only once: after a second merge it is still the first one.
        await db.ownerRentPayout.updateMany({
            where: { tenantId, ownerId: fromId, receiptOwnerId: null },
            data: { receiptOwnerId: fromId },
        });
        await db.ownerRentPayout.updateMany({ where: { tenantId, ownerId: fromId }, data: { ownerId: intoId } });

        if (Object.keys(plan.fill).length > 0) await db.landOwner.update({ where: { id: intoId }, data: plan.fill });
        await db.landOwner.update({ where: { id: fromId }, data: { deletedAt: new Date() } });

        const { shares, heirs, inherits, payouts } = plan.preview;
        const moved = { shares: shares.length, heirs, inherits: inherits.length, payouts: payouts.count };
        const parts = (p: { moving: FractionView; existing: FractionView | null; total: FractionView }) => ({
            moving: written(p.moving), existing: p.existing ? written(p.existing) : null, total: written(p.total),
        });
        await logEvent(db, ctx, {
            action: 'LAND_OWNERS_MERGED',
            entityType: 'LandOwner',
            entityId: intoId,
            details: `Merged person ${fromId} into ${intoId} in the land register`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'LandOwner',
                operation: 'updated',
                changedFields: Object.keys(plan.fill),
                // The fractions too: the sums cannot be taken apart again without them.
                after: {
                    mergedFromId: fromId,
                    ...moved,
                    shareParts: shares.map((s) => ({ propertyId: s.propertyId, ...parts(s) })),
                    inheritedParts: inherits.map((i) => ({ deceasedId: i.deceasedId, ...parts(i) })),
                },
                summary: 'Merged two records of one person in the land register',
            },
        });
        return { id: intoId, ...moved };
    });
}
