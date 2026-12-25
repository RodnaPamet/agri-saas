import { getTenantCtx } from '@/app-layer/context';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { InventoryClient } from './InventoryClient';

export default async function InventoryPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });
    const canCount = ctx.permissions.canWrite && (await isFeatureEnabled('stock.opening-count', ctx.userId));
    return <InventoryClient tenantSlug={tenantSlug} canCount={canCount} />;
}
