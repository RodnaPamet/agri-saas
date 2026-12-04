import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { assertCanAdmin } from '@/app-layer/policies/common';
import { UpdateNotificationSettingsSchema } from '@/app-layer/schemas/notification-settings.schemas';
import { runInTenantContext } from '@/lib/db-context';
import {
    getTenantNotificationSettings,
    updateTenantNotificationSettings,
    getOutboxStats,
} from '@/app-layer/notifications/settings';
import { jsonResponse } from '@/lib/api-response';

/** GET — returns tenant notification settings + outbox stats */
export const GET = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    assertCanAdmin(ctx);

    const [settings, stats] = await runInTenantContext(ctx, async (db) => {
        return Promise.all([
            getTenantNotificationSettings(db, ctx.tenantId),
            getOutboxStats(db, ctx.tenantId),
        ]);
    });

    return jsonResponse({ settings, stats });
});

/** PUT — update tenant notification settings (admin-only) */
export const PUT = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    assertCanAdmin(ctx);

    /*
     * PARSED now — #3364. This was `await req.json()` with four fields picked
     * off it and spread into the database, so an unvalidated string became the
     * From address on every notification this farm sends, a wrong type was a
     * 500 rather than a 400, and `enabled: "false"` switched notifications ON.
     *
     * `.partial()` keeps the long-standing behaviour that an absent field
     * means "leave it alone"; `.strict()` is the one deliberate change, so a
     * misspelled key is a 400 instead of a 200 with nothing written.
     */
    const body = UpdateNotificationSettingsSchema.parse(await req.json());
    const updated = await runInTenantContext(ctx, (db) =>
        updateTenantNotificationSettings(db, ctx, {
            ...body,
            // Preserved deliberately: an empty string CLEARS, which callers
            // rely on and which `.nullable()` alone would not express.
            ...(body.complianceMailbox !== undefined
                ? { complianceMailbox: body.complianceMailbox || null }
                : {}),
        }),
    );

    return jsonResponse(updated);
});
