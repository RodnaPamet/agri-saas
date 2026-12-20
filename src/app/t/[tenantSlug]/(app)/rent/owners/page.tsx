import { getTenantCtx } from '@/app-layer/context';
import { OwnersClient } from './OwnersClient';

export const dynamic = 'force-dynamic';

/** «Собственици и наследници» — the «Аренда» register (#3636). */
export default async function LandOwnersPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const ctx = await getTenantCtx(await params);
    return (
        <div className="space-y-section animate-fadeIn">
            <OwnersClient canWrite={ctx.permissions.canWrite} />
        </div>
    );
}
