/**
 * API keys belong to the platform farm only (owner ruling 2026-12-22). On any
 * other farm this screen answers `notFound()`, the hub omits its tile, creating
 * a key is a 404 and an existing key does not authenticate.
 *
 * A layout rather than a check in the page because the page is a client
 * component and `PLATFORM_TENANT_SLUG` is server-only. This hides the screen;
 * `createApiKey` and `verifyApiKey` are what enforce the rule.
 */
import { notFound } from 'next/navigation';

import { isPlatformTenant } from '@/lib/auth/platform-support';

export default async function ApiKeysLayout({
    children,
    params,
}: {
    children: React.ReactNode;
    params: Promise<{ tenantSlug: string }>;
}) {
    const { tenantSlug } = await params;
    if (!isPlatformTenant(tenantSlug)) notFound();
    return children;
}
