import { getTenantCtx } from '@/app-layer/context';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { RentClient } from './RentClient';

export default async function RentPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    // getTenantCtx also guards tenant access (throws/redirects on no-access).
    const ctx = await getTenantCtx({ tenantSlug });
    return (
        <RentClient
            tenantSlug={tenantSlug}
            permissions={{ canWrite: ctx.permissions.canWrite }}
            art70={await isFeatureEnabled('arenda.art70', ctx.userId)}
        />
    );
}
