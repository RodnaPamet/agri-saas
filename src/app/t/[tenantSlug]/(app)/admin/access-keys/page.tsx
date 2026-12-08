import { notFound } from 'next/navigation';

import { getTenantCtx } from '@/app-layer/context';
import { isPlatformTenant } from '@/lib/auth/platform-support';

import { AccessKeysAdminClient } from './AccessKeysAdminClient';

/**
 * «Ключове за достъп» — the platform superuser's access keys (#3463).
 *
 * Owner, 2026-12-08: a new account gets in with a key; this is where they
 * are made, listed, copied and revoked. Gated as «Функции» is: the admin
 * layout lets in any farm's admin, so this page adds the platform check, and
 * `notFound()` so another farm does not learn the console exists.
 */
export default async function AccessKeysAdminPage({
    params,
}: {
    params: Promise<{ tenantSlug: string }>;
}) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });

    if (!isPlatformTenant(tenantSlug) || !ctx.permissions.canAdmin) notFound();

    return <AccessKeysAdminClient />;
}
