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
 * ## "On" is the server's answer, not the browser's
 *
 * A browser subscription says only that SOMEBODY switched alerts on here. It
 * may be another person's, or for another farm. So a browser that holds one
 * asks the server which of the caller's farms it is registered in, and an
 * answer that does not arrive is shown as unknown rather than as on or off.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import { useTenantApiUrl, useTenantContext } from '@/lib/tenant-context-provider';
import { apiDelete, apiPost } from '@/lib/api-client';
import { currentPushEndpoint, syncWebPushDevice } from '@/lib/pwa/web-push-device';

/** VAPID public key (base64url) → Uint8Array for `applicationServerKey`. */
function urlBase64ToUint8Array(base64: string): Uint8Array {
    const padding = '='.repeat((4 - (base64.length % 4)) % 4);
    const normalized = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(normalized);
    // Allocate over an explicit ArrayBuffer so the type is
    // Uint8Array<ArrayBuffer> (PushManager's applicationServerKey rejects the
    // ArrayBufferLike default).
    const out = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
}

type Status = 'checking' | 'off' | 'enabling' | 'on' | 'disabling' | 'denied' | 'unknown';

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
    const buildUrl = useTenantApiUrl();
    const [supported, setSupported] = useState(false);
    const { tenantId } = useTenantContext();
    const [status, setStatus] = useState<Status>('checking');
    const [failed, setFailed] = useState(false);
    // Bumped by every action, so a check that started earlier cannot overwrite
    // what the person has just done.
    const turn = useRef(0);

    const check = useCallback(async () => {
        const mine = ++turn.current;
        const farms = await syncWebPushDevice();
        if (mine !== turn.current) return;
        setStatus(farms === null ? 'unknown' : farms.includes(tenantId) ? 'on' : 'off');
    }, [tenantId]);

    useEffect(() => {
        const ok =
            typeof window !== 'undefined' &&
            'serviceWorker' in navigator &&
            'PushManager' in window &&
            typeof Notification !== 'undefined' &&
            !!vapidPublicKey;
        setSupported(ok);
        if (!ok) return;
        if (Notification.permission === 'denied') {
            setStatus('denied');
            return;
        }
        void check();
        const retry = () => void check();
        window.addEventListener('online', retry);
        return () => {
            turn.current += 1;
            window.removeEventListener('online', retry);
        };
    }, [vapidPublicKey, check]);

    const enable = useCallback(async () => {
        if (!vapidPublicKey) return;
        turn.current += 1;
        setFailed(false);
        setStatus('enabling');
        try {
            const permission = await Notification.requestPermission();
            if (permission !== 'granted') {
                setStatus(permission === 'denied' ? 'denied' : 'off');
                return;
            }
            const reg = await navigator.serviceWorker.ready;
            const sub = await reg.pushManager.subscribe({
                userVisibleOnly: true,
                // Cast: the bytes are a valid BufferSource at runtime; the
                // lib's Uint8Array<ArrayBuffer> narrowing is overly strict.
                applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) as BufferSource,
            });
            const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
            await apiPost(buildUrl('/push-subscriptions'), {
                endpoint: json.endpoint,
                keys: { p256dh: json.keys?.p256dh, auth: json.keys?.auth },
            });
            setStatus('on');
        } catch {
            setFailed(true);
            setStatus('off');
        }
    }, [buildUrl, vapidPublicKey]);

    // Removes this farm's registration only. The browser keeps its
    // subscription, because another of the person's farms may be using it.
    const disable = useCallback(async () => {
        turn.current += 1;
        setFailed(false);
        setStatus('disabling');
        try {
            const endpoint = await currentPushEndpoint();
            if (endpoint) {
                await apiDelete(buildUrl('/push-subscriptions'), {
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ endpoint }),
                });
            }
            setStatus('off');
        } catch {
            setFailed(true);
            setStatus('on');
        }
    }, [buildUrl]);

    if (!supported || status === 'checking') return null;

    const on = status === 'on' || status === 'disabling';
    const note =
        status === 'unknown'
            ? t('statusUnknown')
            : failed
              ? t(on ? 'turnOffFailed' : 'turnOnFailed')
              : on
                ? t('alertsOn')
                : null;

    return (
        <div className={cn('flex max-w-40 flex-col items-end gap-tight text-right', className)}>
            {note && (
                <span
                    role={failed ? 'alert' : 'status'}
                    data-testid={status === 'on' && !failed ? 'push-subscribed' : 'push-note'}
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
                    disabled={status === 'disabling'}
                    data-testid="push-optout"
                >
                    {status === 'disabling' ? t('turningOff') : t('turnOff')}
                </Button>
            ) : (
                status !== 'unknown' && (
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void enable()}
                        disabled={status === 'enabling' || status === 'denied'}
                        data-testid="push-optin"
                    >
                        {status === 'denied' ? t('alertsBlocked') : status === 'enabling' ? t('enabling') : t('enableAlerts')}
                    </Button>
                )
            )}
        </div>
    );
}

export default PushOptIn;
