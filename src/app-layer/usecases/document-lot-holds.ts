/**
 * Which lots keep a library file from being deleted, and what a person may be
 * told about them.
 *
 * Whoever is refused has to be able to find the lot, so it is named to everybody
 * who may see the stock. A lot holds a file while its link is younger than three
 * years (`lib/documents/lot-hold.ts`). A deleted lot holds nothing: nobody could
 * open it to take the file off.
 */
import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../types';
import { hasApiKeyScope } from '@/lib/auth/api-key-auth';
import { heldUntil } from '@/lib/documents/lot-hold';
import { getTenantPlan } from '@/lib/entitlements-server';
import { planAllowsModule } from '@/lib/entitlements';
import { codedConflict } from '@/lib/errors/types';
import { isModuleEnabled } from './modules';

/** Lots named for one file. One more is read, so a cut is seen and said. */
export const HOLDING_LOTS_SHOWN = 5;

/** The links that can hold a file, the newest first. */
export const HOLDING_LINKS = {
    where: { lot: { deletedAt: null } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: HOLDING_LOTS_SHOWN + 1,
    select: { createdAt: true, lot: { select: { id: true, lotCode: true } } },
} as const satisfies Prisma.FarmDocument$lotsArgs;

export interface HoldingLink { createdAt: Date; lot: { id: string; lotCode: string } }

/** Why the lots are not named: the farm's module is off, its plan leaves it out, or this caller may not see the stock. */
export type LotsUnnamed = 'MODULE_OFF' | 'NOT_IN_PLAN' | 'NO_ACCESS';

export interface HeldByLots {
    /** The lots it has to come off, every one. Empty when `unnamed`. */
    lots: { id: string; lotCode: string }[];
    /** There are more than are named. */
    truncated: boolean;
    unnamed: LotsUnnamed | null;
}
export interface DocumentHold { until: string; heldByLots: HeldByLots }

/** Asked outside a transaction: it reads on connections of its own. */
export async function lotsUnnamedFor(ctx: RequestContext): Promise<LotsUnnamed | null> {
    if (!ctx.permissions.canRead || !hasApiKeyScope(ctx, 'inventory', 'read')) return 'NO_ACCESS';
    if (!planAllowsModule(await getTenantPlan(ctx.tenantId), 'INVENTORY')) return 'NOT_IN_PLAN';
    return (await isModuleEnabled(ctx, 'INVENTORY')) ? null : 'MODULE_OFF';
}

export const isHeld = (links: readonly HoldingLink[]): boolean => heldUntil(links[0]?.createdAt) !== null;

/** Null when no lot holds it. `links` as `HOLDING_LINKS` reads them. */
export function holdOf(links: readonly HoldingLink[], unnamed: LotsUnnamed | null): DocumentHold | null {
    const until = heldUntil(links[0]?.createdAt);
    if (until === null) return null;
    const holding = links.filter((link) => heldUntil(link.createdAt) !== null);
    return {
        until,
        heldByLots: unnamed
            ? { lots: [], truncated: false, unnamed }
            : {
                lots: holding.slice(0, HOLDING_LOTS_SHOWN).map(({ lot }) => ({ id: lot.id, lotCode: lot.lotCode })),
                truncated: holding.length > HOLDING_LOTS_SHOWN,
                unnamed: null,
            },
    };
}

/** Each has a sentence of its own under `errors.DOCUMENT_HELD_BY_LOT`. */
const reasonOf = ({ unnamed, truncated }: HeldByLots) =>
    unnamed === 'MODULE_OFF' ? 'moduleOff' : unnamed === 'NOT_IN_PLAN' ? 'notInPlan' : unnamed ? 'unnamed' : truncated ? 'more' : 'named';

export function heldByLotRefusal({ until, heldByLots }: DocumentHold) {
    const { lots } = heldByLots;
    return codedConflict(
        'DOCUMENT_HELD_BY_LOT',
        'This file is linked to a lot and is kept for at least three years from the link. Remove it from every lot that holds it first.',
        { until, reason: reasonOf(heldByLots), ...(lots.length > 0 ? { lots: lots.map((l) => l.lotCode).join(', ') } : {}) },
        { heldByLots },
    );
}
