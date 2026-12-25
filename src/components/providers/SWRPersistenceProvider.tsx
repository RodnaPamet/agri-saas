'use client';

/**
 * Roadmap-6 P3 — mounts the per-tenant persistent SWR cache.
 *
 * Wraps the app in a single `<SWRConfig>` whose `provider` is a
 * disk-backed Map (see `@/lib/swr/persistent-cache`). Net effect: a PWA
 * relaunch paints every list from the on-device cache without waiting for
 * the network and only revalidates in the background — no more cold-start
 * full-farm refetch over rural LTE.
 *
 * Hydration — on a full page load the server has rendered every list EMPTY,
 * because it cannot see the phone's saved copy. The first browser render has
 * to match that, so the cache starts empty and `RestoreSavedRows` fills it the
 * moment React has attached to the page. Filling it any earlier is React error
 * 418: the server's page is thrown away and drawn again on every load.
 *
 * Isolation — the bucket is namespaced by USER **and** tenant.
 *
 * Tenant alone was not enough, and the gap was a live cross-user leak
 * rather than a theoretical one. A shared farm device signs in operator
 * A (ADMIN), who opens a list; the rows land in `agrent-swr:v*:<slug>`.
 * A signs out, operator B (READER) signs into the SAME tenant — same
 * slug, same bucket — and SWR paints A's rows from disk before any
 * request leaves the device. If the API then refuses B, the app's own
 * error convention (`isError && rows.length === 0`) keeps the stale rows
 * on screen, because there ARE rows. No TTL and no sign-out purge closes
 * that; only the namespace does.
 *
 * `SWRConfig` is KEYED by the namespace, so a change of either user or
 * tenant remounts it with a fresh Map hydrated from the right bucket.
 * Routes with no tenant (`/login`, `/tenants`, …) use a `global`
 * bucket; signed-out visitors use `anon`.
 *
 * The provider factory is fully feature-detected and never throws, so
 * SSR and browsers without localStorage / IndexedDB degrade to a plain
 * in-memory cache (exactly today's behaviour) rather than crashing.
 */

import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { usePathname } from 'next/navigation';
import { SWRConfig, useSWRConfig, type Cache } from 'swr';
import {
    connectPersistentCache,
    createPersistentCacheProvider,
} from '@/lib/swr/persistent-cache';

/** Extract the tenant slug from a `/t/<slug>/…` path, else `global`. */
export function tenantNamespaceFromPath(pathname: string | null): string {
    if (!pathname) return 'global';
    const match = /^\/t\/([^/]+)/.exec(pathname);
    return match ? decodeURIComponent(match[1]) : 'global';
}

/**
 * Build the bucket namespace from the signed-in user and the tenant.
 *
 * Exported so the behaviour can be tested directly rather than through a
 * mounted provider. `anon` for a signed-out visitor: their bucket is
 * separate from every real user's, which is the safe default.
 */
export function cacheNamespace(userId: string | null | undefined, tenant: string): string {
    return `${userId || 'anon'}::${tenant}`;
}

export function SWRPersistenceProvider({
    children,
    userId,
}: {
    children: React.ReactNode;
    /**
     * The signed-in user's id, resolved SERVER-side and passed down.
     * Null on public routes. It only namespaces a cache key — it is
     * never a credential and grants nothing.
     */
    userId?: string | null;
}) {
    const pathname = usePathname();
    const namespace = cacheNamespace(userId, tenantNamespaceFromPath(pathname));

    // The key remounts the cache (and thus reads the correct bucket) only when
    // the user or tenant changes — never on ordinary in-tenant navigation.
    return (
        <NamespacedCache key={namespace} namespace={namespace}>
            {children}
        </NamespacedCache>
    );
}

const neverChanges = () => () => {};

function NamespacedCache({ namespace, children }: { namespace: string; children: React.ReactNode }) {
    // True on the server and while React matches its HTML; false when the
    // provider mounts later, on a tenant switch. There is no served HTML to
    // match then, so the saved rows can be in the very first render.
    const hydrating = useSyncExternalStore(neverChanges, () => false, () => true);
    // Decided once, at mount: SWR reads `provider` a single time, and a stable
    // `value` spares every list on the page a re-render.
    const [value] = useState(() => ({
        provider: (): Cache =>
            hydrating ? new Map() : createPersistentCacheProvider({ namespace }),
    }));

    return (
        <SWRConfig value={value}>
            {/* FIRST: layout effects run in tree order, and the saved rows must
                be in place before any list below starts its request. */}
            <RestoreSavedRows namespace={namespace} />
            {children}
        </SWRConfig>
    );
}

/**
 * Fills a cache that started empty. It goes through SWR's own `mutate` rather
 * than writing to the Map, for two reasons: the lists already on screen are
 * told, and SWR keeps what each key held before, which is what it hands to a
 * part of the page that hydrates later.
 */
function RestoreSavedRows({ namespace }: { namespace: string }) {
    const { cache, mutate } = useSWRConfig();
    useLayoutEffect(() => {
        connectPersistentCache(cache as Map<string, object>, { namespace }, (key, data) => {
            void mutate(key, data, { revalidate: false });
        });
    }, [cache, mutate, namespace]);
    return null;
}
