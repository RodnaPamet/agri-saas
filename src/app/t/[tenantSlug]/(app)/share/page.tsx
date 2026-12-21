import { getTenantCtx } from '@/app-layer/context';
import { photoHintReaderAvailable } from '@/app-layer/ai/photo-hint-availability';
import { ShareUnavailable } from '@/components/pwa/ShareUnavailable';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { hasPermission } from '@/lib/security/permission-middleware';
import { ShareClient } from './ShareClient';

export const dynamic = 'force-dynamic';

/**
 * `/t/{slug}/share` — a photo from Android's share sheet, landed in a farm
 * (P11.5, #1202). `/share` chooses the farm; this page decides what the photo
 * can become here.
 *
 * Today that is ONE destination: «Предположение на ИИ» (P10.8). It stores
 * nothing, it is already behind its own flag, permission and budget, and its
 * route already scans the bytes — so a share takes the exact path a photo
 * taken inside the app takes, and no new upload path exists. The destination
 * is offered under the SAME rule the journal uses to offer its button:
 * `knowledge.view` plus `ai.photo-hint` for this person. A destination this
 * person cannot use is not offered; the page says the photo cannot be used
 * here rather than showing a button whose POST would 403.
 *
 * The page itself is behind `pwa.app-integration`; off, it renders the polite
 * `<ShareUnavailable>` rather than a 404 (owner ruling 2026-12-21). Linked from nowhere inside
 * the app on purpose — the way in is the OS share sheet — and recorded as such
 * in `pages-are-reachable`'s `DELIBERATELY_UNLINKED`.
 */
export default async function TenantSharePage({
    params,
    searchParams,
}: {
    params: Promise<{ tenantSlug: string }>;
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });
    if (!(await isFeatureEnabled('pwa.app-integration', ctx.userId))) {
        return <ShareUnavailable backHref={`/t/${tenantSlug}/dashboard`} />;
    }

    const photoHint =
        hasPermission(ctx.appPermissions, 'knowledge.view') &&
        (await isFeatureEnabled('ai.photo-hint', ctx.userId))
            ? { available: photoHintReaderAvailable() }
            : null;

    const sp = await searchParams;
    const arrival =
        sp.state === 'empty' ||
        sp.state === 'failed' ||
        sp.state === 'lost' ||
        sp.state === 'unsupported'
            ? sp.state
            : null;

    return <ShareClient tenantSlug={tenantSlug} photoHint={photoHint} arrival={arrival} />;
}
