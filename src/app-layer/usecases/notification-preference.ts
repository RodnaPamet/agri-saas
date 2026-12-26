/**
 * How the caller wants to be told about each of their farms (#3860):
 * immediately, once a day, or not at all.
 *
 * The row was read by every push decision and written by nothing, so
 * everybody was fixed at IMMEDIATE. What each value does is decided in ONE
 * place, `resolveDelivery`; this module only stores the choice.
 *
 * Person-scoped rather than under `/api/t/{slug}`: the settings screen sits
 * outside a farm, and the machine-operator persona, who is assigned most of
 * the tasks, cannot reach the farm routes. `userId` always comes from the
 * session, and the farm must be one of the caller's own.
 */
import { NotificationDelivery } from '@prisma/client';
import { z } from 'zod';

import type { UserContext } from '../types';
import { listMyFarms, ownFarmOrRefuse } from './my-farms';
import { withTenantDb } from '@/lib/db-context';
import prisma from '@/lib/prisma';

/** Both keys REQUIRED: a misspelled one must not be stored as a default. */
export const SetNotificationPreferenceSchema = z.object({
    farmId: z.string().min(1).max(100),
    delivery: z.nativeEnum(NotificationDelivery),
});

export interface FarmNotificationPreference {
    farmId: string;
    farmName: string;
    farmSlug: string;
    delivery: NotificationDelivery;
}

/** Every farm of the caller with its choice. No row yet reads as IMMEDIATE. */
export async function listOwnNotificationPreferences(userId: string): Promise<FarmNotificationPreference[]> {
    const farms = await listMyFarms(userId);
    if (farms.length === 0) return [];
    const rows = await prisma.userNotificationPreference.findMany({
        where: { userId, tenantId: { in: farms.map((f) => f.id) } },
        select: { tenantId: true, delivery: true },
        take: farms.length,
    });
    const chosen = new Map(rows.map((r) => [r.tenantId, r.delivery]));
    return farms.map((f) => ({
        farmId: f.id,
        farmName: f.name,
        farmSlug: f.slug,
        delivery: chosen.get(f.id) ?? NotificationDelivery.IMMEDIATE,
    }));
}

/** Store the caller's choice for ONE of their farms. */
export async function setOwnNotificationPreference(
    ctx: UserContext,
    input: z.infer<typeof SetNotificationPreferenceSchema>,
): Promise<FarmNotificationPreference> {
    const farm = await ownFarmOrRefuse(ctx, input.farmId);
    const { delivery } = await withTenantDb(farm.id, (db) =>
        db.userNotificationPreference.upsert({
            where: { userId_tenantId: { userId: ctx.userId, tenantId: farm.id } },
            create: { userId: ctx.userId, tenantId: farm.id, delivery: input.delivery },
            update: { delivery: input.delivery },
            select: { delivery: true },
        }),
    );
    return { farmId: farm.id, farmName: farm.name, farmSlug: farm.slug, delivery };
}
