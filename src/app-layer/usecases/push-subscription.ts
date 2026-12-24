import type { ApnsEnvironment } from '@prisma/client';
/**
 * Push-registration usecase — a tenant member managing their OWN devices
 * (self-service, like MFA enrolment).
 *
 * Two transports since #1764: one row per (tenant, user, browser endpoint) for
 * Web Push, and one per (tenant, user, device token) for APNs. The row carries
 * a `platform` discriminator and the database enforces each shape with a CHECK
 * — see `prisma/migrations/20261014060000_push_subscription_platform`.
 *
 * Re-registering the same device is idempotent on both transports, which
 * matters more for APNs than for Web Push: iOS hands the app a token on every
 * launch, so a non-idempotent write would accumulate a row per launch.
 */
import type { RequestContext, UserContext } from '../types';
import { listMyFarms, ownFarmOrRefuse } from './my-farms';
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';

/** What names one physical device: an APNs token, or a browser's endpoint. */
type DeviceIdentity = { platform: 'IOS'; deviceToken: string } | { platform: 'WEB'; endpoint: string };

/**
 * A device belongs to ONE person at a time, and to their current session
 * (agrent-ios #678).
 *
 * The token or endpoint names the device. When somebody else signs in on it,
 * the previous person's rows — under their own user, often under a farm the new
 * person is not in — are still here, and the device would go on receiving that
 * person's notifications. A device only unregisters on «Изход»; a session that
 * expired, was revoked or ended with an account deletion never did. So every
 * OTHER person's row for this device is removed.
 *
 * The same step moves this person's OWN rows for the device, in every farm, to
 * the session asking now. The sender stops at the end of the session a row
 * names, so a row left on an older session would go silent after a new sign-in,
 * and one left unlinked would outlive the sign-out. An unknown session
 * (`undefined`) leaves the stored link alone.
 *
 * Privileged, and called BEFORE any tenant transaction opens, so it cannot hold
 * a second pool connection inside the first (#1191).
 */
async function claimDevice(
    who: { userId: string; userSessionId?: string },
    device: DeviceIdentity,
): Promise<void> {
    await runWithoutRls({ reason: 'push-device-token-handover' }, async (db) => {
        await db.pushSubscription.deleteMany({
            where: { ...device, userId: { not: who.userId } },
        });
        if (who.userSessionId) {
            await db.pushSubscription.updateMany({
                where: { ...device, userId: who.userId },
                data: { userSessionId: who.userSessionId },
            });
        }
    });
}

/**
 * What a signed-in browser that still holds a push subscription asks on
 * launch: hand this browser over to me, link it to my session, and tell me in
 * which of my farms it is registered.
 *
 * The browser's own answer ("a subscription exists") says nothing about WHOSE
 * it is, so it is not enough to show alerts as on. This creates nothing: a
 * browser nobody switched on stays off.
 *
 * Person-scoped because the browser belongs to a person rather than a farm,
 * and because the machine-operator persona, who shares devices most, cannot
 * reach the farm route.
 */
export async function syncWebPushDevice(ctx: UserContext, endpoint: string): Promise<{ farms: string[] }> {
    await claimDevice(ctx, { platform: 'WEB', endpoint });
    return webPushFarms(ctx.userId, endpoint);
}

async function webPushFarms(userId: string, endpoint: string): Promise<{ farms: string[] }> {
    const rows = await runWithoutRls({ reason: 'person-push-devices' }, (db) =>
        db.pushSubscription.findMany({
            where: { userId, platform: 'WEB', endpoint },
            select: { tenantId: true },
            take: 200,
        }),
    );
    return { farms: rows.map((r) => r.tenantId) };
}

/**
 * Switch alerts on in this browser, for one of the caller's farms or for all
 * of them, and answer with the farms it is now registered in.
 *
 * One row per farm, because that is what a farm's own send reads. They share
 * one endpoint, and `sendWebPushToPerson` sends once per endpoint, so a
 * message or a mention still arrives once.
 *
 * "All" is the farms the caller has NOW. Nothing records that they meant every
 * farm, so one they join later is not registered until they press again; the
 * profile card says which are missing. A farm this session still owes a second
 * factor is left out, as the farm's own route would have refused it. Only a
 * bearer gets that far: `getUserCtx` refuses a cookie that owes any farm.
 */
export async function registerWebPushDevice(
    ctx: UserContext,
    input: SavePushSubscriptionInput,
    farmId?: string,
): Promise<{ farms: string[] }> {
    const farms = farmId
        ? [await ownFarmOrRefuse(ctx, farmId)]
        : (await listMyFarms(ctx.userId)).filter((f) => !ctx.mfaPendingTenantIds?.includes(f.id));
    const { endpoint, p256dh, auth } = input;
    const userAgent = input.userAgent ?? null;
    await claimDevice(ctx, { platform: 'WEB', endpoint });
    await runWithoutRls({ reason: 'person-push-devices' }, async (db) => {
        // The keys belong to the browser, so rows it already has get them too.
        await db.pushSubscription.updateMany({
            where: { userId: ctx.userId, platform: 'WEB', endpoint },
            data: { p256dh, auth, userAgent },
        });
        await db.pushSubscription.createMany({
            data: farms.map((f) => ({
                tenantId: f.id,
                userId: ctx.userId,
                endpoint,
                p256dh,
                auth,
                userAgent,
                userSessionId: ctx.userSessionId ?? null,
            })),
            skipDuplicates: true,
        });
    });
    return webPushFarms(ctx.userId, endpoint);
}

/**
 * Switch alerts off in this browser, for one farm or for all of them.
 *
 * "All" is every row, not every current farm: a row left under a farm the
 * person has left would still receive their messages. The farm is not checked,
 * because this can only remove the caller's own rows.
 */
export async function unregisterWebPushDevice(
    ctx: UserContext,
    endpoint: string,
    farmId?: string,
): Promise<{ farms: string[] }> {
    await runWithoutRls({ reason: 'person-push-devices' }, (db) =>
        db.pushSubscription.deleteMany({
            where: { userId: ctx.userId, platform: 'WEB', endpoint, ...(farmId ? { tenantId: farmId } : {}) },
        }),
    );
    return webPushFarms(ctx.userId, endpoint);
}

export interface SavePushSubscriptionInput {
    endpoint: string;
    p256dh: string;
    auth: string;
    userAgent?: string | null;
}

export async function savePushSubscription(
    ctx: RequestContext,
    input: SavePushSubscriptionInput,
): Promise<{ id: string }> {
    await claimDevice(ctx, { platform: 'WEB', endpoint: input.endpoint });

    return runInTenantContext(ctx, async (db) => {
        const existing = await db.pushSubscription.findFirst({
            where: { tenantId: ctx.tenantId, userId: ctx.userId, endpoint: input.endpoint },
            select: { id: true },
        });
        if (existing) {
            await db.pushSubscription.update({
                where: { id: existing.id },
                data: { p256dh: input.p256dh, auth: input.auth, userAgent: input.userAgent ?? null },
            });
            return { id: existing.id };
        }
        return db.pushSubscription.create({
            data: {
                tenantId: ctx.tenantId,
                userId: ctx.userId,
                endpoint: input.endpoint,
                p256dh: input.p256dh,
                auth: input.auth,
                userSessionId: ctx.userSessionId ?? null,
                userAgent: input.userAgent ?? null,
            },
            select: { id: true },
        });
    });
}

export async function removePushSubscription(ctx: RequestContext, endpoint: string): Promise<void> {
    await runInTenantContext(ctx, (db) =>
        db.pushSubscription.deleteMany({
            where: { tenantId: ctx.tenantId, userId: ctx.userId, endpoint },
        }),
    );
}

/**
 * Wire form → column enum, declared once — #1764 step 3.
 *
 * A `Record` of the schema's literal union rather than `toUpperCase()`: the
 * cast version compiles for any string and would put `"SANDBOX"` in the column
 * the day somebody widens the wire values without looking here. This fails to
 * compile instead.
 */
const APNS_ENVIRONMENT_BY_WIRE = {
    development: 'DEVELOPMENT',
    production: 'PRODUCTION',
} as const satisfies Record<'development' | 'production', ApnsEnvironment>;

/**
 * Register THIS phone for APNs (#1764).
 *
 * Idempotent on `[tenantId, userId, deviceToken]`, which the partial unique
 * index `PushSubscription_ios_identity` also enforces. iOS delivers a token to
 * the app on every launch and after every restore, so the common call is a
 * re-registration of a token already stored — a create-only path would grow a
 * row per launch until the index refused, and then fail the launch.
 *
 * The three Web Push columns are left NULL, which
 * `PushSubscription_ios_shape` requires: a row carrying both transports'
 * fields would make the deliverer's per-row dispatch ambiguous.
 */
export async function saveApnsRegistration(
    ctx: RequestContext,
    input: {
        deviceToken: string;
        userAgent?: string | null;
        /** Lower-case wire form; mapped to the `ApnsEnvironment` enum here. */
        environment?: 'development' | 'production';
    },
): Promise<{ id: string }> {
    await claimDevice(ctx, { platform: 'IOS', deviceToken: input.deviceToken });

    return runInTenantContext(ctx, async (db) => {
        const existing = await db.pushSubscription.findFirst({
            where: {
                tenantId: ctx.tenantId,
                userId: ctx.userId,
                platform: 'IOS',
                deviceToken: input.deviceToken,
            },
            select: { id: true },
        });
        if (existing) {
            // ── the widened update — #1764 step 3 ──
            //
            // This path used to write `userAgent` and nothing else, which made
            // a re-registration a no-op for every other column. That is the
            // defect agrent-ios identified: a row created before
            // `apnsEnvironment` existed would keep it NULL for ever, the
            // sender would refuse the row, and the phone would silently
            // receive nothing while appearing registered. The phone
            // re-registers on every signed-in launch, so this is the one place
            // that can correct a stored value.
            //
            // Only what the caller SENT is written. An absent field leaves the
            // stored value alone rather than nulling it, which matters in both
            // directions: an older build that does not send `environment` must
            // not erase a value a newer build stored, and the same reasoning
            // applies to `userAgent`. That is the `!== undefined` convention
            // the rest of this codebase uses for partial updates — see
            // `updateFarmBrand`.
            //
            // It also fixes a smaller pre-existing version of the same bug:
            // `userAgent: input.userAgent ?? null` erased a stored agent
            // whenever a caller omitted one.
            const data: Record<string, unknown> = {};
            if (input.userAgent !== undefined) data.userAgent = input.userAgent;
            if (input.environment !== undefined) {
                data.apnsEnvironment = APNS_ENVIRONMENT_BY_WIRE[input.environment];
            }
            if (Object.keys(data).length > 0) {
                await db.pushSubscription.update({ where: { id: existing.id }, data });
            }
            return { id: existing.id };
        }
        return db.pushSubscription.create({
            data: {
                tenantId: ctx.tenantId,
                userId: ctx.userId,
                platform: 'IOS',
                deviceToken: input.deviceToken,
                userSessionId: ctx.userSessionId ?? null,
                userAgent: input.userAgent ?? null,
                apnsEnvironment: input.environment
                    ? APNS_ENVIRONMENT_BY_WIRE[input.environment]
                    : null,
            },
            select: { id: true },
        });
    });
}

/**
 * Unregister a phone.
 *
 * Scoped to the caller's own rows and to `platform: 'IOS'`. The platform
 * filter is not redundant: a device token and an endpoint can never collide in
 * practice, but a delete that matched on token alone would be one schema
 * change away from reaching a row of the other transport, and the cost of
 * being wrong here is somebody's notifications stopping silently.
 */
export async function removeApnsRegistration(
    ctx: RequestContext,
    deviceToken: string,
): Promise<void> {
    await runInTenantContext(ctx, (db) =>
        db.pushSubscription.deleteMany({
            where: {
                tenantId: ctx.tenantId,
                userId: ctx.userId,
                platform: 'IOS',
                deviceToken,
            },
        }),
    );
}
