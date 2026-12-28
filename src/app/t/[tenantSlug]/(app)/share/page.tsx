import { getTenantCtx } from '@/app-layer/context';
import { isModuleAvailable } from '@/app-layer/usecases/modules';
import { photoHintReaderAvailable } from '@/app-layer/ai/photo-hint-availability';
import { ShareUnavailable } from '@/components/pwa/ShareUnavailable';
import { getPastDueState } from '@/lib/billing/entitlements';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { hasPermission } from '@/lib/security/permission-middleware';
import { ShareClient } from './ShareClient';

export const dynamic = 'force-dynamic';

/**
 * `/t/{slug}/share` — a photo or text from Android's share sheet, landed in a
 * farm (P11.5, #1202). `/share` chooses the farm; this page decides what the
 * share can become here.
 *
 * Every destination takes the exact path a photo taken inside the app takes, to
 * a route that already scans the bytes, so no new upload path exists. Each is
 * offered under the rule its own screen uses, and one this person cannot use is
 * not offered: the page says the photo cannot be used here rather than showing
 * a button whose POST would 403.
 *
 *   - «Предположение на ИИ» (P10.8): `knowledge.view` plus `ai.photo-hint`;
 *   - a new diary entry (#3684): may write, the JOURNAL module is on, and the
 *     farm's payment is not so late that new entries and uploads are stopped;
 *   - a channel post (#3685): `social.channels`. Which channels the person may
 *     write in is theirs and not the farm's, so the client reads it from the
 *     person-scoped directory, and offers the choice only when there is one.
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

    const diary =
        ctx.permissions.canWrite &&
        (await isModuleAvailable(ctx, 'JOURNAL')) &&
        !(await getPastDueState(ctx)).restricted;

    const channels = await isFeatureEnabled('social.channels', ctx.userId);

    const sp = await searchParams;
    const arrival =
        sp.state === 'empty' ||
        sp.state === 'failed' ||
        sp.state === 'lost' ||
        sp.state === 'unsupported'
            ? sp.state
            : null;

    return (
        <ShareClient
            tenantSlug={tenantSlug}
            photoHint={photoHint}
            diary={diary}
            channels={channels}
            arrival={arrival}
        />
    );
}
