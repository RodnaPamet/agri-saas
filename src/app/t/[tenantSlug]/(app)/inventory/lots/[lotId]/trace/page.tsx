import { getTenantCtx } from '@/app-layer/context';
import { requireModule } from '@/lib/security/require-module';
import { TraceEvidenceClient } from './TraceEvidenceClient';

export const dynamic = 'force-dynamic';

/**
 * Trace evidence view (A3) — a read-only, linkable page for recall work.
 *
 * The same walk the lot modal's «Проследимост» section shows, laid out as two
 * tables, with every partial-evidence label stated: which direction was cut
 * and by which bound, which harvests were not season-bounded, and that a
 * witness path is one path, not the only one. It reads
 * `GET /inventory/lots/{lotId}/trace` client-side, exactly as the modal does,
 * so there is one trace contract and no second read path.
 *
 * The page gates on the INVENTORY module itself (the API route asserts the
 * same module); the list page it hangs off has no module layout, so a
 * layout here would have changed that page's behaviour too.
 */
export default async function LotTracePage({
    params,
}: {
    params: Promise<{ tenantSlug: string; lotId: string }>;
}) {
    const { tenantSlug, lotId } = await params;
    const ctx = await getTenantCtx({ tenantSlug });
    await requireModule(ctx, 'INVENTORY');
    return <TraceEvidenceClient tenantSlug={tenantSlug} lotId={lotId} />;
}
