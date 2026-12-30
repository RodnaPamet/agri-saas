/**
 * Outbound `fetch` that keeps its SSRF policy across REDIRECTS (#708).
 *
 * ## Why a check before the call is not enough
 *
 * `fetch` follows redirects, and I measured it rather than assuming. Against a local
 * server returning `302 Location: http://127.0.0.1:9/blocked`:
 *
 * ```
 * redirect:follow   -> THREW TypeError: fetch failed     ← it FOLLOWED; port 9 refused
 * redirect:manual   -> status 302 location=http://127.0.0.1:9/blocked
 * ```
 *
 * The default followed the redirect into loopback and failed only because
 * nothing was listening. A host check before the call is therefore worth
 * nothing on its own: the responder chooses where the request actually lands.
 *
 * So the policy has to be applied per HOP, which means taking the redirect
 * loop back from `fetch` — `redirect: 'manual'`, inspect, re-check, repeat.
 *
 * ## DNS rebinding — closed at CONNECT time (P11.9)
 *
 * This used to say it did NOT close rebinding: each hop was resolved and
 * checked by `assertPublicAddress`, then re-resolved by `fetch`, and the answer
 * could change in between (a name answering public, then `10.x`). The pre-check
 * is also CACHED for five minutes, which made the window wider than it looked.
 *
 * Global `fetch` (undici) offers no lookup hook without importing `undici` as a
 * production dependency, so each hop is now sent with `node:https` (`node:http`
 * only for the `http:` URLs a test reaches by stubbing the structural layer),
 * whose `lookup` option is ours: {@link guardedLookup} resolves the name and
 * refuses with {@link BlockedRequestError} if ANY answer is private — on the
 * very resolution the socket then connects to. There is no second resolution
 * left to rebind. `assertPublicAddress` stays as the cheap pre-check whose
 * refusal reads better in logs.
 *
 * Everything else is unchanged: the per-hop policy, `redirect` handled here,
 * `maxRedirects: 0` refusing any redirect, the per-hop `AbortSignal.timeout`
 * (which still covers reading the body), and the return type — a WHATWG
 * `Response` — so every caller's size caps and error shapes hold.
 *
 * @module lib/security/safe-fetch
 */
import * as http from 'node:http';
import * as https from 'node:https';
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';

import {
    checkWebhookUrl,
    assertPublicAddress,
    isPrivateAddress,
} from './webhook-safety';

/** Refusal by the SSRF policy — distinct from a transport or HTTP error. */
export class BlockedRequestError extends Error {
    constructor(reason: string) {
        super(`blocked: ${reason}`);
        this.name = 'BlockedRequestError';
    }
}

export interface SafeFetchOptions {
    method?: string;
    headers?: Record<string, string>;
    /** Bytes for an already-encrypted payload (Web Push). */
    body?: string | Uint8Array;
    /** Per-hop budget. */
    timeoutMs?: number;
    /**
     * Redirects to follow, each re-checked. **Zero means a redirect is a
     * refusal**, which is the right answer for any request whose BODY carries
     * a credential — see `exchangeCodeForTokens`.
     */
    maxRedirects?: number;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Sent on every hop unless the caller names itself. `fetch` adds a User-Agent
 * of its own and `node:https` adds none, so moving to the latter (#3729) began
 * sending nameless requests, which МЗХ's server answers with 400: every reader
 * of its site was dead from 2026-12-22 to 2026-12-30.
 */
const DEFAULT_USER_AGENT = 'Agrent/1.0 (+https://app.agrent.bg)';

function withUserAgent(headers: Record<string, string> = {}): Record<string, string> {
    const named = Object.keys(headers).some((h) => h.toLowerCase() === 'user-agent');
    return named ? headers : { ...headers, 'User-Agent': DEFAULT_USER_AGENT };
}

/**
 * `fetch`, with the two-layer host policy re-applied at every hop.
 *
 * Throws {@link BlockedRequestError} when a hop is refused, so a caller can
 * tell "we would not go there" apart from "the server misbehaved".
 */
export async function fetchPublicUrl(
    rawUrl: string,
    opts: SafeFetchOptions = {},
): Promise<Response> {
    const { method = 'GET', headers, body, timeoutMs = 10_000, maxRedirects = 3 } = opts;

    let url = rawUrl;
    for (let hop = 0; ; hop++) {
        // Layer 1: scheme + literal host.
        const structural = checkWebhookUrl(url);
        if (!structural.ok) throw new BlockedRequestError(structural.reason ?? 'refused');
        // Layer 2: what the name actually resolves to.
        const resolved = await assertPublicAddress(structural.host!);
        if (!resolved.ok) throw new BlockedRequestError(resolved.reason ?? 'refused');

        const res = await requestOnce(url, { method, headers, body, timeoutMs });

        if (!REDIRECT_STATUSES.has(res.status)) return res;

        const location = res.headers.get('location');
        if (!location) return res; // a 3xx with no target is the server's problem, not a hop

        if (hop >= maxRedirects) {
            throw new BlockedRequestError(
                maxRedirects === 0
                    ? `refused to follow a redirect from ${structural.host}`
                    : `too many redirects (> ${maxRedirects})`,
            );
        }
        // Relative Locations are legal and common; resolve against the hop we
        // are on, not against the original URL.
        url = new URL(location, url).toString();
    }
}

type LookupCallback = (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
) => void;

/**
 * The connect-time resolver. Resolves ALL addresses and refuses the hop if any
 * is private, so the address the socket uses is one this function vetted.
 * Answers in whichever shape the caller asked for (`all` or a single address),
 * because Node's happy-eyeballs path asks for `all`.
 */
export function guardedLookup(
    hostname: string,
    options: LookupOptions | number,
    callback: LookupCallback,
): void {
    const wantAll = typeof options === 'object' && options !== null && options.all === true;
    const family = typeof options === 'number' ? options : (options?.family ?? 0);
    dnsLookup(hostname, { all: true, family: family as 0 | 4 | 6 }, (err, addresses) => {
        if (err) return callback(err, wantAll ? [] : '', undefined);
        const list = addresses as LookupAddress[];
        const bad = list.find((a) => isPrivateAddress(a.address));
        if (bad || list.length === 0) {
            const reason = bad ? `${hostname} resolves to private ${bad.address}` : `cannot resolve ${hostname}`;
            return callback(new BlockedRequestError(reason) as NodeJS.ErrnoException, wantAll ? [] : '', undefined);
        }
        if (wantAll) return callback(null, list);
        return callback(null, list[0].address, list[0].family);
    });
}

/** Statuses a `Response` must not carry a body for. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * One hop, as a WHATWG `Response`. `fetch` decompresses transparently and
 * callers read text, so a compressed body is decoded here too.
 */
function requestOnce(
    rawUrl: string,
    opts: { method: string; headers?: Record<string, string>; body?: string | Uint8Array; timeoutMs: number },
): Promise<Response> {
    const url = new URL(rawUrl);
    const transport = url.protocol === 'http:' ? http : https;
    const signal = AbortSignal.timeout(opts.timeoutMs);
    return new Promise<Response>((resolve, reject) => {
        const req = transport.request(
            url,
            { method: opts.method, headers: withUserAgent(opts.headers), lookup: guardedLookup, signal },
            (res) => {
                try {
                    resolve(toWebResponse(res, opts.method));
                } catch (err) {
                    // `Response` and `Headers` refuse what the wire allows (a
                    // status of 999, a stray byte in a header). This runs in an
                    // event listener, so a throw here is an uncaught exception
                    // in the process, not a rejection of this promise.
                    reject(err);
                    req.destroy();
                }
            },
        );
        req.on('error', (err) => reject(err));
        if (opts.body !== undefined) req.write(opts.body);
        req.end();
    });
}

function toWebResponse(res: http.IncomingMessage, method: string): Response {
    const headers = new Headers();
    const raw = res.rawHeaders;
    for (let i = 0; i + 1 < raw.length; i += 2) headers.append(raw[i], raw[i + 1]);
    const status = res.statusCode ?? 0;

    if (NULL_BODY_STATUSES.has(status) || method === 'HEAD') {
        const response = new Response(null, { status, statusText: res.statusMessage, headers });
        res.resume();
        return response;
    }

    let decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
    const encoding = (res.headers['content-encoding'] ?? '').toLowerCase().trim();
    if (encoding === 'gzip' || encoding === 'x-gzip') decoder = zlib.createGunzip();
    else if (encoding === 'deflate') decoder = zlib.createInflate();
    else if (encoding === 'br') decoder = zlib.createBrotliDecompress();
    if (decoder) {
        headers.delete('content-encoding');
        headers.delete('content-length');
    }
    const body: Readable = decoder ?? res;
    const response = new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, {
        status,
        statusText: res.statusMessage,
        headers,
    });
    if (decoder) {
        // `pipe` forwards neither an error down nor a cancel up: without the
        // second line a caller that cancels the body leaves the socket open.
        res.on('error', (e) => decoder.destroy(e));
        decoder.on('close', () => res.destroy());
        res.pipe(decoder);
    }
    return response;
}
