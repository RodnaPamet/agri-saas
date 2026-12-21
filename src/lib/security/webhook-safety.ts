/**
 * Outbound-URL safety (SSRF guard) for server-side fetches of a URL that a
 * tenant or a client supplied.
 *
 * A rule's webhook URL is operator-supplied, so without a guard any tenant
 * admin who can author a rule gets a server-side request-forgery primitive
 * against the host's internal network (cloud metadata, Redis, RFC-1918, …).
 *
 * Policy: https only, and the resolved host must be a public address. That is
 * TWO layers and both are load-bearing — `checkWebhookUrl` is a synchronous
 * structural check on the literal host, and `assertPublicAddress` resolves DNS
 * and re-checks, so a public NAME pointing at private space is also rejected.
 *
 * ## What was wrong here, measured (#696)
 *
 * **1. Hostnames were being classified as IPv6 addresses.** The link-local /
 * ULA test read `h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')`
 * — two of those with no colon and no is-it-an-IP check. So:
 *
 *     isPrivateAddress('fcm.googleapis.com') → true
 *     isPrivateAddress('fc-tractors.bg')     → true
 *
 * `fcm.googleapis.com` is every Chrome/Chromium/Android Web Push endpoint.
 * Reusing this guard for push endpoints verbatim would have blocked that entire
 * browser share while Firefox and Safari worked — and it was ALREADY refusing
 * any automation webhook whose host starts with `fc`/`fd`, with a reason naming
 * a cause that is not true. `net.isIP` now gates every address-shaped test: a
 * NAME is not an ADDRESS, and names are handled by the blocklist and by DNS.
 *
 * **2. The v4-mapped IPv6 HEX form walked straight through.** There was a
 * `::ffff:` branch, but `new URL('https://[::ffff:169.254.169.254]/').hostname`
 * normalises to `[::ffff:a9fe:a9fe]` — the hex form, which that dotted branch
 * never saw. Measured: `checkWebhookUrl('https://[::ffff:169.254.169.254]/')`
 * returned `ok: true`, for the cloud metadata address.
 *
 * **3. A trailing dot defeated both name checks at once.**
 * `metadata.google.internal.` is a legal FQDN that resolves normally;
 * `endsWith('.internal')` is false for it and the `BLOCKED_HOSTNAMES` Set
 * lookup misses. Measured: `ok: true`.
 *
 * Severity, stated so it is not over-read: on the WEBHOOK path the DNS
 * re-check caught 2 and 3 (`lookup('[::ffff:a9fe:a9fe]')` throws ENOTFOUND;
 * the trailing-dot name resolves to 169.254.169.254 and is refused). These
 * were holes in layer 1, not an open SSRF. They matter because anything that
 * reuses layer 1 ALONE — a synchronous zod refinement at write time, say —
 * has no second layer beneath it.
 */
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

/**
 * Every special-purpose range in the IANA registries that is not a reachable
 * public host. A range table rather than prefix regexes: the regexes covered
 * the familiar half and read `fe90::1` (link-local is a /10, not `fe80:`),
 * benchmarking space and multicast as public.
 */
const NOT_PUBLIC = new BlockList();
for (const [net, prefix] of [
    ['0.0.0.0', 8], // "this network"
    ['10.0.0.0', 8],
    ['100.64.0.0', 10], // CGNAT
    ['127.0.0.0', 8],
    ['169.254.0.0', 16], // link-local incl. cloud metadata
    ['172.16.0.0', 12],
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.0.2.0', 24], // documentation
    ['192.88.99.0', 24], // retired 6to4 relay anycast
    ['192.168.0.0', 16],
    ['198.18.0.0', 15], // benchmarking
    ['198.51.100.0', 24], // documentation
    ['203.0.113.0', 24], // documentation
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, incl. broadcast
] as const) {
    NOT_PUBLIC.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
    ['2001::', 23], // IETF protocol assignments, incl. Teredo
    ['2001:db8::', 32], // documentation
    ['2002::', 16], // 6to4: carries an arbitrary v4 address, and is retired
    ['3fff::', 20], // documentation
] as const) {
    NOT_PUBLIC.addSubnet(net, prefix, 'ipv6');
}

/** The only v6 block IANA assigns to public hosts; everything else is refused. */
const V6_GLOBAL_UNICAST = new BlockList();
V6_GLOBAL_UNICAST.addSubnet('2000::', 3, 'ipv6');

/**
 * Normalise a host for comparison: lowercase, strip IPv6 brackets, strip a
 * single trailing dot.
 *
 * All three matter. Casing is free. Brackets arrive because `URL.hostname`
 * keeps them for IPv6 literals. The trailing dot is a legal FQDN root that
 * resolves identically and defeats every suffix and set comparison below.
 */
export function normalizeHost(host: string): string {
    return host.toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
}

/** The eight 16-bit groups of a VALID v6 literal (either spelling of the tail). */
function ipv6Groups(h: string): number[] {
    let text = h;
    const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
    if (dotted) {
        const [a, b, c, d] = dotted.slice(2).map(Number);
        text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const [head, tail] = text.split('::');
    const parse = (part: string | undefined) =>
        part ? part.split(':').map((g) => Number.parseInt(g, 16)) : [];
    const left = parse(head);
    const right = parse(tail);
    return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * The v4 address a v6 literal stands for, or null.
 *
 * v4-mapped (`::ffff:0:0/96`) and the NAT64 prefix (`64:ff9b::/96`) are the two
 * forms where the v4 address is where the packet ends up, so the v4 table must
 * judge it. They are unwrapped rather than refused because on a NAT64 network
 * every public v4-only host resolves to the second one. Both spellings of each
 * reach here: `::ffff:169.254.169.254` and what `new URL()` makes of it,
 * `::ffff:a9fe:a9fe`.
 */
function embeddedV4(h: string): string | null {
    const g = ipv6Groups(h);
    const mapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
    const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
    if (!mapped && !nat64) return null;
    return [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff].join('.');
}

/**
 * True for a raw IP literal (v4/v6) that is not a public host address:
 * private, loopback, link-local, multicast, reserved or documentation space.
 *
 * Returns FALSE for anything that is not an IP literal. That is the fix for
 * #696 defect 1 and it is deliberate: a hostname is not an address, and
 * deciding otherwise on a two-letter prefix match refused `fcm.googleapis.com`.
 * Names are the blocklist's job and DNS's job — see `assertPublicAddress`.
 */
export function isPrivateAddress(host: string): boolean {
    // A zone id (`fe80::1%eth0`) names an interface, not a different address.
    const h = normalizeHost(host).replace(/%.*$/, '');

    const version = isIP(h);
    if (version === 0) return false; // a NAME, not an address
    if (version === 4) return NOT_PUBLIC.check(h, 'ipv4');

    const v4 = embeddedV4(h);
    if (v4) return NOT_PUBLIC.check(v4, 'ipv4');
    return !V6_GLOBAL_UNICAST.check(h, 'ipv6') || NOT_PUBLIC.check(h, 'ipv6');
}

const BLOCKED_HOSTNAMES = new Set([
    'localhost',
    'metadata',
    'metadata.google.internal',
]);

export interface WebhookUrlVerdict {
    ok: boolean;
    reason?: string;
    /** The NORMALISED host, so a caller's DNS lookup sees the same string. */
    host?: string;
}

/**
 * Synchronous structural check: scheme + literal-host + obvious-name blocks.
 * Returns the host so the caller can DNS-resolve and re-check.
 *
 * This is layer 1 ONLY. It cannot see a public name that resolves into private
 * space; `assertPublicAddress` is the half that can, and every caller that
 * performs a network request must run both.
 */
export function checkWebhookUrl(rawUrl: string): WebhookUrlVerdict {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        return { ok: false, reason: 'malformed URL' };
    }
    if (url.protocol !== 'https:') {
        return { ok: false, reason: 'only https webhooks are allowed' };
    }
    const host = normalizeHost(url.hostname);
    if (!host) {
        return { ok: false, reason: 'URL has no host' };
    }
    if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.local') || host.endsWith('.internal')) {
        return { ok: false, reason: `blocked host ${host}`, host };
    }
    if (isPrivateAddress(host)) {
        return { ok: false, reason: `private address ${host}`, host };
    }
    return { ok: true, host };
}

/**
 * The push services a browser can hand us an endpoint for.
 *
 * An ALLOWLIST, because an endpoint is client-supplied and the worker POSTs to
 * it: "any public https host" lets a caller pick who the worker talks to. The
 * set is small and slow-moving, since the BROWSER vendor chooses it. Opera,
 * Samsung Internet, Brave and Edge on Android all use FCM. A browser whose
 * service is missing gets a 400 at subscribe, which is visible; add it here.
 */
const PUSH_SERVICE_HOSTS = new Set([
    'fcm.googleapis.com',
    'jmt17.google.com', // Chrome pre-release channels
]);
const PUSH_SERVICE_SUFFIXES = [
    '.push.services.mozilla.com', // Firefox
    '.notify.windows.com', // Edge / WNS, per-region
    '.push.apple.com', // Safari
] as const;

/**
 * Additional rule for a WEB PUSH endpoint: a known push service, on 443.
 *
 * The port is pinned because it is the other half of "who the worker talks to"
 * and no push service publishes one. This subsumes the earlier single-label
 * rule (`https://redis/`, and the host-less form that parses to `wpush`).
 */
export function checkPushEndpoint(rawUrl: string): WebhookUrlVerdict {
    const verdict = checkWebhookUrl(rawUrl);
    if (!verdict.ok) return verdict;
    const host = verdict.host!;
    const known =
        PUSH_SERVICE_HOSTS.has(host) || PUSH_SERVICE_SUFFIXES.some((s) => host.endsWith(s));
    if (!known) return { ok: false, reason: `not a known push service ${host}`, host };
    if (new URL(rawUrl).port !== '') return { ok: false, reason: `unexpected port on ${host}`, host };
    return verdict;
}

/** How long a resolved verdict stays cached, and how many hosts we keep. */
const DNS_CACHE_TTL_MS = 5 * 60_000;
const DNS_CACHE_MAX = 256;
const DNS_TIMEOUT_MS = 2_000;

const dnsVerdictCache = new Map<string, { verdict: WebhookUrlVerdict; expiresAt: number }>();

/**
 * Layer 2: resolve `host` and refuse if ANY returned address is private.
 *
 * The symbol this module's docblock has named since the guard was written, and
 * which did not exist — the DNS re-check lived only as six inline lines inside
 * `fireWebhook`, so a second consumer would have inherited the weaker half.
 *
 * Three deliberate choices:
 *
 *   - `{ all: true }`. A host with several A records must not pass because the
 *     first one happened to be public.
 *   - A timeout. `dns.lookup` has none of its own and this runs inside an HTTP
 *     request on some paths, so a hanging resolver would hang the request.
 *   - Failure to resolve is a REFUSAL, not a pass. An unresolvable host cannot
 *     be a legitimate target, and failing open here would undo layer 1.
 *
 * What it does NOT close: DNS rebinding. The address is checked, then the HTTP
 * client resolves again, and the answer can change in between. `fetchPublicUrl`
 * closes that by vetting the address the socket connects to, so send through it.
 */
export async function assertPublicAddress(host: string): Promise<WebhookUrlVerdict> {
    const h = normalizeHost(host);
    const cached = dnsVerdictCache.get(h);
    if (cached && cached.expiresAt > Date.now()) return cached.verdict;

    let verdict: WebhookUrlVerdict;
    let timer: NodeJS.Timeout | undefined;
    try {
        const results = await Promise.race([
            lookup(h, { all: true }),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('dns timeout')), DNS_TIMEOUT_MS);
            }),
        ]);
        const bad = results.find((r) => isPrivateAddress(r.address));
        verdict = bad
            ? { ok: false, reason: `${h} resolves to private ${bad.address}`, host: h }
            : { ok: true, host: h };
    } catch {
        verdict = { ok: false, reason: `cannot resolve ${h}`, host: h };
    } finally {
        clearTimeout(timer);
    }

    if (dnsVerdictCache.size >= DNS_CACHE_MAX) {
        dnsVerdictCache.delete(dnsVerdictCache.keys().next().value as string);
    }
    dnsVerdictCache.set(h, { verdict, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
    return verdict;
}

/** Test seam — the cache is module-scoped and would leak across cases. */
export function _resetDnsVerdictCache(): void {
    dnsVerdictCache.clear();
}
