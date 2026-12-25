'use client';

/**
 * PushOptIn — the Web Push switch for THIS person in THIS farm, on this
 * browser. Permission-graceful at every step:
 *   - Hidden unless the browser supports SW + PushManager AND the server
 *     published a VAPID public key.
 *
 * ## The key arrives as a PROP, read at request time — P7.4 (#1993)
 *
 * It was read off `process.env` under the `NEXT_PUBLIC_` prefix, which
 * `next build` inlines. That value reached no Dockerfile `ARG`, so every
 * image baked `undefined`, so `supported` was false, so this control rendered as
 * unsupported in production for its whole life — measured 2026-10-20: neither
 * VAPID variable set in the container, and zero `platform='WEB'` rows ever
 * created. The same trap #1982 found for the SSE flag, in the same shape.
 *
 * A prop from a server component rather than a fetch, because this panel is
 * the OFFLINE surface: a fetched key is unavailable exactly when the operator
 * is in a field with no signal, while a prop travels in the payload the
 * service worker already caches with the page. It also means configuring web
 * push is an env change and a container restart, with no rebuild — which is
 * what "served at runtime" has to mean for it not to rot again.
 *   - Requests Notification permission only on an explicit tap.
 *   - A denied permission shows a quiet "blocked" state, never nags.
 *
 * The logic is `usePushAlerts`, shared with the profile card that does this
 * for every farm at once, so the two cannot disagree.
 */
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import { useTenantContext } from '@/lib/tenant-context-provider';
import { usePushAlerts } from './use-push-alerts';

export function PushOptIn({
    className,
    vapidPublicKey,
}: {
    className?: string;
    /**
     * The server's VAPID public key, or null when web push is unconfigured.
     *
     * Required rather than optional, and nullable rather than absent: an
     * optional prop would let a caller forget it and get the old silent
     * "unsupported" behaviour back, which is the defect this change exists to
     * remove. Passing `null` is how a deployment says "off", and it has to be
     * said explicitly.
     */
    vapidPublicKey: string | null;
}) {
    const t = useTranslations('pushOptIn');
    const { tenantId, tenantSlug } = useTenantContext();
    const { support, registered, busy, failed, enable, disable } = usePushAlerts(vapidPublicKey, {
        id: tenantId,
        slug: tenantSlug,
    });

    if (support !== 'ready' && support !== 'denied') return null;

    const denied = support === 'denied';
    const unknown = !denied && registered === null;
    const on = registered?.includes(tenantId) ?? false;
    const note = unknown
        ? t('statusUnknown')
        : failed
          ? t(failed === 'disabling' ? 'turnOffFailed' : 'turnOnFailed')
          : on
            ? t('alertsOn')
            : null;

    return (
        <div className={cn('flex max-w-40 flex-col items-end gap-tight text-right', className)}>
            {note && (
                <span
                    role={failed ? 'alert' : 'status'}
                    data-testid={on && !failed ? 'push-subscribed' : 'push-note'}
                    className="text-xs text-content-muted"
                >
                    {note}
                </span>
            )}
            {on ? (
                <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void disable()}
                    disabled={busy !== null}
                    data-testid="push-optout"
                >
                    {busy === 'disabling' ? t('turningOff') : t('turnOff')}
                </Button>
            ) : (
                !unknown && (
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void enable()}
                        disabled={busy !== null || denied}
                        data-testid="push-optin"
                    >
                        {denied ? t('alertsBlocked') : busy === 'enabling' ? t('enabling') : t('enableAlerts')}
                    </Button>
                )
            )}
        </div>
    );
}

export default PushOptIn;
