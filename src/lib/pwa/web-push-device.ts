/**
 * This browser's push subscription, as the browser and the server know it.
 *
 * `getRegistration()` rather than `serviceWorker.ready` throughout: `ready`
 * never settles where no worker is registered, and a sign-out must not wait
 * on it.
 */
import { apiPost } from '@/lib/api-client';

async function currentSubscription(): Promise<PushSubscription | null> {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return (await reg?.pushManager?.getSubscription()) ?? null;
}

/**
 * Link this browser to the signed-in person and return the ids of their farms
 * it is registered in. Empty when the browser holds no subscription, in which
 * case nothing is requested. `null` when the answer is not known.
 */
export async function syncWebPushDevice(): Promise<string[] | null> {
    try {
        const sub = await currentSubscription();
        if (!sub) return [];
        const res = await apiPost<{ farms: string[] }>('/api/account/push-device', {
            endpoint: sub.endpoint,
        });
        return Array.isArray(res?.farms) ? res.farms : null;
    } catch {
        return null;
    }
}

/** The address this browser is registered under, or null. */
export async function currentPushEndpoint(): Promise<string | null> {
    return (await currentSubscription())?.endpoint ?? null;
}

/** Drop this browser's subscription. Never throws. */
export async function unsubscribeWebPush(): Promise<void> {
    try {
        await (await currentSubscription())?.unsubscribe();
    } catch {
        // The server stops with the session either way.
    }
}
