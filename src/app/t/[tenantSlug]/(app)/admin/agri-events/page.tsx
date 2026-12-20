import { notFound } from 'next/navigation';

import { getTenantCtx } from '@/app-layer/context';
import { isPlatformTenant } from '@/lib/auth/platform-support';

import { AgriEventsConsoleClient } from './AgriEventsConsoleClient';

/**
 * «Каталог на събитията» — the owner console for the global events catalogue
 * (#3078).
 *
 * The `(app)/admin` layout gates on `admin.view`, which every farm's
 * OWNER/ADMIN holds, so it does NOT deliver the platform restriction. This page
 * adds it, as the farm-claims and flag consoles do: `AgriEvent` is tenantless,
 * and an event here appears in every farm's calendar and in the crop channels.
 *
 * `notFound()` rather than a forbidden page, matching `assertPlatformSupport`
 * on the session routes: from another tenant this console does not exist.
 */
export default async function AgriEventsConsolePage({
    params,
}: {
    params: Promise<{ tenantSlug: string }>;
}) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });

    if (!isPlatformTenant(tenantSlug) || !ctx.permissions.canAdmin) notFound();

    return <AgriEventsConsoleClient tenantSlug={tenantSlug} />;
}
