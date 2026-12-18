import { getTenantCtx } from '@/app-layer/context';
import { listLocations } from '@/app-layer/usecases/location';
import { FarmRiskClient } from './FarmRiskClient';

export const dynamic = 'force-dynamic';

/**
 * Farm Risk (#13) — the per-parcel, Sentinel-2-derived risk page for farm
 * tenants. Replaces the GRC Risk Register in the farm nav (the GRC module
 * stays available at /risks behind CERTIFICATION). Server shell fetches the
 * tenant's locations; the client picks one and shows each parcel's vegetation
 * + moisture risk levels and an insurer "ask for offer".
 *
 * The page shows satellite-DERIVED readings (NDVI/NDMI means + traffic-light
 * levels) — it renders no imagery and no AI prose.
 */
export default async function FarmRiskPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });
    const locations = await listLocations(ctx);
    const options = locations.map((l) => ({ id: l.id, name: l.name }));

    return (
        <FarmRiskClient
            tenantSlug={tenantSlug}
            locations={JSON.parse(JSON.stringify(options))}
        />
    );
}
