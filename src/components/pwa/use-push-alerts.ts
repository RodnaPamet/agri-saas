'use client';

/**
 * Web push in THIS browser: the one implementation behind the field page's
 * switch (one farm) and the profile card (every farm of the person).
 *
 * ## "On" is the server's answer, not the browser's
 *
 * A browser subscription says only that SOMEBODY switched alerts on here. It
 * may be another person's, or for another farm. So a browser that holds one
 * asks the server which farms of the caller it is registered in, and an answer
 * that does not arrive is reported as unknown rather than as on or off.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { apiDelete, apiPut } from '@/lib/api-client';
import { isIos, isStandalone } from '@/lib/pwa/display-mode';
import { currentPushEndpoint, syncWebPushDevice } from '@/lib/pwa/web-push-device';

const DEVICE_URL = '/api/account/push-device';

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

/**
 * What this browser can do.
 *
 * - `checking`: not known yet.
 * - `not-configured`: this server has no key, so there is nothing to offer.
 * - `install-first`: Safari on an iPhone, where push exists only for the app
 *   on the home screen.
 * - `denied`: the person or a policy blocked notifications for the site.
 */
export type PushSupport =
    | 'checking' | 'not-configured' | 'unsupported' | 'install-first' | 'denied' | 'ready';

function readSupport(vapidPublicKey: string | null): PushSupport {
    if (!vapidPublicKey) return 'not-configured';
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') {
        return isIos() && !isStandalone() ? 'install-first' : 'unsupported';
    }
    return Notification.permission === 'denied' ? 'denied' : 'ready';
}

export interface PushAlerts {
    support: PushSupport;
    /** The caller's farms this browser is registered in; null when unknown. */
    registered: string[] | null;
    busy: 'enabling' | 'disabling' | null;
    failed: 'enabling' | 'disabling' | null;
    enable: () => Promise<void>;
    disable: () => Promise<void>;
}

/** `farmId` limits both actions to that farm; without it they mean every farm. */
export function usePushAlerts(vapidPublicKey: string | null, farmId?: string): PushAlerts {
    const [support, setSupport] = useState<PushSupport>('checking');
    const [registered, setRegistered] = useState<string[] | null>(null);
    const [busy, setBusy] = useState<PushAlerts['busy']>(null);
    const [failed, setFailed] = useState<PushAlerts['failed']>(null);
    // Bumped by every action, so a check that started earlier cannot overwrite
    // what the person has just done.
    const turn = useRef(0);

    useEffect(() => {
        const now = readSupport(vapidPublicKey);
        if (now !== 'ready') {
            setSupport(now);
            return;
        }
        const check = async () => {
            const mine = ++turn.current;
            const farms = await syncWebPushDevice();
            if (mine !== turn.current) return;
            setRegistered(farms);
            setSupport('ready');
        };
        void check();
        const retry = () => void check();
        window.addEventListener('online', retry);
        return () => {
            turn.current += 1;
            window.removeEventListener('online', retry);
        };
    }, [vapidPublicKey]);

    const act = useCallback(async (what: 'enabling' | 'disabling', run: () => Promise<string[] | null>) => {
        turn.current += 1;
        setFailed(null);
        setBusy(what);
        try {
            const farms = await run();
            if (farms) setRegistered(farms);
        } catch {
            setFailed(what);
        } finally {
            setBusy(null);
        }
    }, []);

    const enable = useCallback(
        () =>
            act('enabling', async () => {
                const permission = await Notification.requestPermission();
                if (permission === 'denied') setSupport('denied');
                if (permission !== 'granted') return null;
                const reg = await navigator.serviceWorker.ready;
                const sub = await reg.pushManager.subscribe({
                    userVisibleOnly: true,
                    // Cast: the bytes are a valid BufferSource at runtime; the
                    // lib's Uint8Array<ArrayBuffer> narrowing is overly strict.
                    applicationServerKey: urlBase64ToUint8Array(vapidPublicKey ?? '') as BufferSource,
                });
                const { endpoint, keys } = sub.toJSON();
                return (await apiPut<{ farms: string[] }>(DEVICE_URL, { endpoint, keys, farmId })).farms;
            }),
        [act, vapidPublicKey, farmId],
    );

    // Removes registrations only. The browser keeps its subscription, because
    // another of the person's farms may be using it.
    const disable = useCallback(
        () =>
            act('disabling', async () => {
                const endpoint = await currentPushEndpoint();
                if (!endpoint) return [];
                await apiDelete(DEVICE_URL, {
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ endpoint, farmId }),
                });
                return farmId ? (registered ?? []).filter((f) => f !== farmId) : [];
            }),
        [act, farmId, registered],
    );

    return { support, registered, busy, failed, enable, disable };
}
