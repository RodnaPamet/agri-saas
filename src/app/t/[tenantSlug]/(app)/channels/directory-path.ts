/**
 * The directory read, spelled once. It is also the SWR KEY the directory, the
 * feed and a post's own page share: what the feed writes there (a mute, a read
 * channel) is what the directory shows on the way back, and two spellings
 * would be two caches.
 *
 * `tenantSlug` decides `suggested` alone. The path stays person-scoped.
 */
export function channelDirectoryPath(tenantSlug: string): string {
    return `/api/social/channels?tenantSlug=${encodeURIComponent(tenantSlug)}`;
}
