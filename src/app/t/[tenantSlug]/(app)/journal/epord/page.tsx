import { getTenantCtx } from '@/app-layer/context';
import { listEpordNotices } from '@/app-layer/usecases/epord-notices';
import { EpordClient } from './EpordClient';

export const dynamic = 'force-dynamic';

/**
 * «Пчелари (ЕПОРД)» — the beekeepers' notices Agrent prepares for БАБХ's
 * ЕПОРД (#3620). Agrent prepares; the farmer submits in ЕПОРД, copying each
 * value from here. The journal's `layout.tsx` gates the module.
 */
export default async function EpordPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const ctx = await getTenantCtx(await params);
    const notices = await listEpordNotices(ctx);
    return (
        <div className="space-y-section animate-fadeIn">
            <EpordClient initialNotices={JSON.parse(JSON.stringify(notices))} canWrite={ctx.permissions.canWrite} />
        </div>
    );
}
