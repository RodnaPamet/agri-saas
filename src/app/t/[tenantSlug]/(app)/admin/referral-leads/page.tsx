import { notFound } from 'next/navigation';

import { getTenantCtx } from '@/app-layer/context';
import { isPlatformTenant } from '@/lib/auth/platform-support';

import { ReferralLeadsConsoleClient } from './ReferralLeadsConsoleClient';

/**
 * «Заявки за обаждане» — would-be farm owners who followed an invitation and
 * asked to be contacted about an access key (P10.5 §1b, owner ruling
 * 2026-12-20).
 *
 * Platform tenant only, as the agri-events console: the `(app)/admin` layout
 * gates on `admin.view`, which every farm's admin holds, and these rows are
 * strangers' phone numbers with no farm of their own. `notFound()` elsewhere.
 */
export default async function ReferralLeadsConsolePage({
    params,
}: {
    params: Promise<{ tenantSlug: string }>;
}) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });

    if (!isPlatformTenant(tenantSlug) || !ctx.permissions.canAdmin) notFound();

    return <ReferralLeadsConsoleClient tenantSlug={tenantSlug} />;
}
