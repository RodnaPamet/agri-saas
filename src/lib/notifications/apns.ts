/**
 * Send a notification to an iPhone over APNs — #1764 step 3, P7.4 (#1993).
 *
 * ## Inert until a key is installed
 *
 * `isApnsConfigured()` requires four values, and with any of them absent every
 * send returns without touching the network. That is deliberate rather than
 * defensive: this module ships before the key exists, so an unconfigured
 * deployment must be a no-op and not an error — and a self-hosted deploy that
 * never wants push should stay clean, the same way VAPID gates web push.
 *
 * ## The provider token, and why it is cached
 *
 * APNs authenticates each request with a short ES256 JWT, and Apple is
 * specific about its lifetime in both directions (confirmed from the client
 * side by agrent-ios, 2026-10-20):
 *
 *   - older than one hour → 403 `ExpiredProviderToken`
 *   - minted per request  → 429 `TooManyProviderTokenUpdates`
 *
 * So neither "sign every time" nor "sign once at boot" works. It is cached per
 * process and re-minted after {@link PROVIDER_TOKEN_TTL_SECONDS}, comfortably
 * inside the hour and comfortably above the per-request rate.
 *
 * ## The signature format is the part that silently fails
 *
 * `crypto.sign` emits DER by default; a JWS ES256 signature is the raw
 * `r || s` pair (IEEE P1363). A DER signature is well-formed, base64url-encodes
 * cleanly, and produces a token Apple rejects — which reads like a wrong Key
 * ID and sends you to the wrong place entirely.
 *
 * `src/lib/auth/apple-client-secret.ts` records the same trap for Sign in with
 * Apple, and that duplication is deliberate: extracting one signer would mean
 * refactoring untested code on the sign-in path as a side effect of a push
 * change, and a subtle error there lands on the thing nobody can log in with.
 * #2075 tracks testing that module; one signer is the right end state after it
 * has tests, not before.
 *
 * ## The host is per ROW, not per deployment
 *
 * A token is only valid in the environment it was issued for, so one
 * deployment serving a development-signed install and a TestFlight build must
 * send to two different hosts. `PushSubscription.apnsEnvironment` carries
 * which; a row with none is refused and logged rather than guessed, because a
 * guess fails as `BadDeviceToken` — indistinguishable from a revoked token,
 * so the pruning below would delete a working registration.
 */
import * as http2 from 'node:http2';
import { createPrivateKey, sign as cryptoSign } from 'node:crypto';

import { env } from '@/env';
import { logger } from '@/lib/observability/logger';
import { TransportOutcome, noSend } from './transport-outcome';
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import type { RequestContext } from '@/app-layer/types';

/**
 * Re-mint after 30 minutes. Apple's window is 20 to 60; the middle avoids both
 * ends, and nothing here depends on the exact figure.
 */
export const PROVIDER_TOKEN_TTL_SECONDS = 30 * 60;

/** The two hosts. A token is valid at exactly one of them. */
export const APNS_HOSTS = {
    DEVELOPMENT: 'api.sandbox.push.apple.com',
    PRODUCTION: 'api.push.apple.com',
} as const;

export function isApnsConfigured(): boolean {
    return Boolean(
        env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_TOPIC && env.APNS_PRIVATE_KEY,
    );
}

function b64url(input: Buffer | string): string {
    return Buffer.from(input)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

/**
 * A `.p8` pasted into an env var usually arrives with its newlines escaped,
 * because a PEM is multi-line and `.env` is not. Both forms are accepted —
 * `createPrivateKey` rejects the escaped one with `error:0909006C:PEM routines`,
 * which names nothing about newlines.
 */
function normalisePem(raw: string): string {
    return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}

let cached: { token: string; mintedAt: number } | null = null;

/** Test seam — the cache is module state. */
export function _clearApnsProviderToken(): void {
    cached = null;
}

/**
 * The provider token, minted or reused.
 *
 * Null when unconfigured or when the key will not load. Null rather than a
 * throw for the reason the Apple secret gives: a malformed key must leave the
 * rest of the application working, and the operator needs something to read.
 */
export function apnsProviderToken(now = Date.now()): string | null {
    if (!isApnsConfigured()) return null;

    const ageSeconds = cached ? (now - cached.mintedAt) / 1000 : Infinity;
    if (cached && ageSeconds < PROVIDER_TOKEN_TTL_SECONDS) return cached.token;

    const issuedAt = Math.floor(now / 1000);
    // No `aud`, no `sub` and no `exp`: APNs reads `iss` and `iat` and applies
    // its own one-hour window. An `exp` is not rejected but is not what bounds
    // the token, so adding one would imply a control this does not have.
    const header = { alg: 'ES256', kid: env.APNS_KEY_ID };
    const payload = { iss: env.APNS_TEAM_ID, iat: issuedAt };
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;

    try {
        const key = createPrivateKey(normalisePem(env.APNS_PRIVATE_KEY!));
        const signature = cryptoSign('sha256', Buffer.from(signingInput), {
            key,
            // See the file docblock — DER here passes every local check and is
            // refused by Apple.
            dsaEncoding: 'ieee-p1363',
        });
        cached = { token: `${signingInput}.${b64url(signature)}`, mintedAt: now };
        return cached.token;
    } catch (err) {
        logger.error('apns.provider_token_mint_failed', {
            component: 'apns',
            error: err instanceof Error ? err.message : String(err),
            message:
                'APNS_PRIVATE_KEY did not load as a PKCS#8 EC key. iOS push stays OFF; '
                + 'web push and the rest of the application are unaffected.',
        });
        return null;
    }
}

export interface ApnsPayload {
    title: string;
    body: string;
    /**
     * Where a tap should go, as a ROOT-RELATIVE path.
     *
     * Relative for the same reason `logoUrl` is: the server owns the shape, so
     * correcting it never needs a client release, and the phone already
     * refuses anything that is not relative. agrent-ios #317 opens this
     * through the app's router.
     */
    link?: string;
    /** Coalescing key — a newer push with the same value replaces the old. */
    collapseId?: string;
}

/** One device's row, as the sender needs it. */
interface DeviceRow {
    id: string;
    deviceToken: string;
    apnsEnvironment: 'DEVELOPMENT' | 'PRODUCTION' | null;
    /** The session that registered it; null when that is not known. */
    userSessionId: string | null;
}

/**
 * Drop the devices whose session has ended, and remove their rows.
 *
 * A phone unregisters itself on «Изход», but not when its session was revoked
 * from another device, or when it was signed out with no signal. The session
 * row is what every one of those paths does write, so it decides here.
 *
 * "Ended" is revoked or gone. A session that merely passed its idle date is
 * NOT ended: that is a phone nobody opened for a while, still in its owner's
 * pocket, and silence is not what they asked for. A row with no session link
 * is left alone.
 *
 * Privileged because `UserSession` is scoped to the farm the person signed in
 * against, which need not be the farm this send is about; the ids come from
 * the recipient's own rows and the query repeats the `userId`. A failed read
 * throws to the caller, which reports a retry rather than sending unchecked.
 */
async function withoutEndedSessions(userId: string, rows: DeviceRow[]): Promise<DeviceRow[]> {
    const linked = [...new Set(rows.flatMap((r) => (r.userSessionId ? [r.userSessionId] : [])))];
    if (linked.length === 0) return rows;

    const live = await runWithoutRls({ reason: 'person-push-devices' }, (db) =>
        db.userSession.findMany({
            where: { userId, sessionId: { in: linked }, revokedAt: null },
            select: { sessionId: true },
            take: linked.length,
        }),
    );
    const liveIds = new Set(live.map((s) => s.sessionId));
    const ended = linked.filter((id) => !liveIds.has(id));
    if (ended.length === 0) return rows;

    try {
        // By session, never by row id alone: the person may be signing in again
        // on that phone right now, which moves the row to the new session.
        const removed = await runWithoutRls({ reason: 'person-push-devices' }, (db) =>
            db.pushSubscription.deleteMany({
                where: { userId, platform: 'IOS', userSessionId: { in: ended } },
            }),
        );
        logger.info('apns.removed_signed_out_devices', {
            component: 'apns',
            sessions: ended.length,
            rowsRemoved: removed.count,
        });
    } catch (err) {
        // They are skipped below either way; the next send tries again.
        logger.warn('apns.prune_failed', {
            component: 'apns',
            scope: 'ended-session',
            error: err instanceof Error ? err.message : String(err),
        });
    }
    return rows.filter((r) => !r.userSessionId || liveIds.has(r.userSessionId));
}

/**
 * Send to every iPhone the recipient has registered in this tenant.
 *
 * Best-effort and never throws, like `sendWebPushToUser`: a notification is a
 * courtesy on top of a record that is already written, and a push failure must
 * not fail the operation that triggered it.
 */
export async function sendApnsToUser(
    ctx: RequestContext,
    recipientUserId: string,
    payload: ApnsPayload,
): Promise<TransportOutcome> {
    if (!isApnsConfigured()) return noSend();

    let rows: DeviceRow[] = [];
    try {
        rows = await runInTenantContext(ctx, (db) =>
            db.pushSubscription.findMany({
                // `platform: 'IOS'` is load-bearing, not tidiness: this table
                // holds Web Push rows too, and they have no device token.
                where: { userId: recipientUserId, platform: 'IOS', deviceToken: { not: null } },
                select: { id: true, deviceToken: true, apnsEnvironment: true, userSessionId: true },
            }),
        ) as DeviceRow[];
        rows = await withoutEndedSessions(recipientUserId, rows);
    } catch (err) {
        logger.warn('apns.device_read_failed', {
            component: 'apns',
            error: err instanceof Error ? err.message : String(err),
        });
        // Retryable, and counted as ONE: no device was addressed, so there is
        // no device count to report. A read that threw is the clearest case
        // for another attempt — nothing about the request was wrong.
        return { sent: 0, retryable: 1 };
    }
    return deliverToDevices(rows, payload, (dead) => pruneDeadTokens(ctx, dead));
}

/**
 * Send to every iPhone ONE PERSON has registered, in every farm — #2987.
 *
 * ## Why a sibling rather than a tenant argument
 *
 * A channel post and a direct message have NO FARM: P9.1's five channel tables
 * and P8.1's four DM tables carry no `tenantId`, deliberately, because a crop
 * channel spans every farm growing that crop and two people in a conversation
 * may share none. So there is no tenant to pass, and inventing one is the
 * mistake P5.4a names for `NotificationOutbox` — "resolving one would invent a
 * tenant for a person-scoped obligation".
 *
 * Here it would also pick WRONG rather than merely being untidy.
 * `PushSubscription` is one row per (tenant, user, endpoint) and the
 * registration route is tenant-scoped, so a person in three farms may hold a
 * row under only the farm they happened to be in when the device registered.
 * A resolved-tenant push would find no device about half the time, silently.
 *
 * ## The DEDUPE is a correctness property, not tidiness
 *
 * The same physical iPhone registered in two farms is TWO rows with the SAME
 * `deviceToken`. Without the dedupe below, one mention would buzz that phone
 * twice — and the count returned to the caller would say two deliveries, so
 * nothing would look wrong.
 *
 * ## It reads privileged, and that is the only way
 *
 * `sendApnsToUser`'s own `where` already carries no tenant term — the tenant
 * coupling is entirely `runInTenantContext` binding RLS. A person-scoped read
 * therefore needs the bypass, declared as `person-push-devices` so it is a
 * named decision rather than a global-client import. The bound is the
 * `userId`: no row of anybody else's is readable through it, and nothing but
 * the token and environment crosses the boundary.
 */
export async function sendApnsToPerson(
    recipientUserId: string,
    payload: ApnsPayload,
): Promise<TransportOutcome> {
    if (!isApnsConfigured()) return noSend();

    let rows: DeviceRow[] = [];
    try {
        const raw = await runWithoutRls({ reason: 'person-push-devices' }, (db) =>
            db.pushSubscription.findMany({
                // `platform: 'IOS'` is load-bearing for the same reason as in
                // the tenant-scoped sibling: this table holds Web Push rows
                // too, and they have no device token.
                where: { userId: recipientUserId, platform: 'IOS', deviceToken: { not: null } },
                select: { id: true, deviceToken: true, apnsEnvironment: true, userSessionId: true },
                // A bound, because this read is no longer narrowed by a tenant.
                // 25 matches the Web Push sibling's `take`.
                take: 25,
            }),
        );
        rows = dedupeByToken(await withoutEndedSessions(recipientUserId, raw as DeviceRow[]));
    } catch (err) {
        logger.warn('apns.device_read_failed', {
            component: 'apns',
            error: err instanceof Error ? err.message : String(err),
        });
        return { sent: 0, retryable: 1 };
    }
    if (rows.length === 0) return noSend();

    // Pruned privileged too, and it has to be: a token that APNs reported gone
    // may be stored under a farm this person is no longer a member of, and a
    // tenant-scoped delete would remove zero rows SILENTLY — the
    // `rls-delete-is-silent` shape.
    return deliverToDevices(rows, payload, (dead) => pruneDeadTokensForPerson(dead));
}

/**
 * One row per physical device.
 *
 * Keyed on `deviceToken`, which is what APNs addresses — NOT on `id`, which is
 * per (tenant, user, endpoint) and therefore distinct for the two rows this
 * exists to collapse. Keeping the FIRST row is arbitrary and safe: the two
 * differ only in `tenantId`, which this transport does not read.
 */
function dedupeByToken(rows: readonly DeviceRow[]): DeviceRow[] {
    const seen = new Set<string>();
    const out: DeviceRow[] = [];
    for (const r of rows) {
        if (seen.has(r.deviceToken)) continue;
        seen.add(r.deviceToken);
        out.push(r);
    }
    return out;
}

/**
 * The send loop, shared by both entry points.
 *
 * Extracted rather than copied: the two differ ONLY in how they read devices
 * and how they prune, and a second copy of the environment check, the
 * gone/retryable accounting and the ordering of the prune is how one of them
 * comes to count a dead token as a retry. `prune` is passed in because that is
 * the one step whose RLS context differs.
 */
async function deliverToDevices(
    rows: readonly DeviceRow[],
    payload: ApnsPayload,
    prune: (dead: string[]) => Promise<void>,
): Promise<TransportOutcome> {
    const token = apnsProviderToken();
    // Null here is a MINT failure, not an unconfigured transport — that
    // returned above — and `apns.provider_token_mint_failed` has already been
    // logged. Retryable: the key is present and the next attempt re-signs.
    if (!token) return { sent: 0, retryable: 1 };

    /** Tokens APNs reported as gone. Pruned together, after the sends. */
    const dead: string[] = [];

    let sent = 0;
    let retryable = 0;

    for (const row of rows) {
        if (!row.apnsEnvironment) {
            // Refused rather than guessed. See the file docblock: a guess is
            // wrong half the time and its failure is indistinguishable from a
            // revoked token, so guessing would get a working row pruned.
            logger.warn('apns.row_has_no_environment', {
                component: 'apns',
                subscriptionId: row.id,
                message:
                    'This device registered before it reported an APNs environment, or its '
                    + 'client does not send one. It will receive nothing until it '
                    + 're-registers.',
            });
            continue;
        }

        const outcome = await deliver(row, token, payload);
        if (outcome === 'gone') dead.push(row.deviceToken);
        else if (outcome === 'sent') sent += 1;
        else retryable += 1;
    }

    if (dead.length > 0) await prune(dead);

    // `gone` is in neither count, and nor is a row with no environment. See
    // `transport-outcome.ts`: a retry is worth nothing for a dead token, and
    // counting one would turn a pruned device into a permanent failing send.
    return { sent, retryable };
}

/** The result of one send, reduced to what the caller acts on. */
type Outcome = 'sent' | 'gone' | 'failed';

/**
 * One HTTP/2 request to APNs.
 *
 * ## Why not `fetch`
 *
 * This was `fetch`, and it never delivered a single notification. APNs speaks
 * HTTP/2 only, and Node's global `fetch` is undici, which implements HTTP/1.1
 * — so every send threw before Apple could answer. Probed from inside the
 * production container on 2026-10-21:
 *
 *     DNS api.push.apple.com    → 17.188.181.12
 *     fetch                     → threw "fetch failed", cause
 *                                 "Response does not match the HTTP/1.1
 *                                  protocol (Expected HTTP/)"
 *     http2.connect             → OK, ALPN negotiated h2
 *
 * The `http2.connect` control on the same host from the same container is what
 * makes that a protocol fault rather than a network one. Every check that
 * passed before — the key loads, the PEM round-trips, the signature is 64
 * bytes, `isApnsConfigured()` is true — stopped short of the wire, which is
 * why nothing caught it. `tests/integration/apns-http2-transport.test.ts`
 * drives this function against a real local HTTP/2 server for that reason: a
 * mocked transport would pass this exact bug again.
 *
 * ## Sessions are reused per host
 *
 * Apple asks providers to hold connections open rather than reconnect per
 * notification, and a TLS handshake per device would dominate a fan-out. One
 * session per host is cached and reused; a session that errors or closes is
 * dropped from the cache so the next send rebuilds it. There are only ever two
 * (sandbox and production), so the cache is bounded by construction.
 */
const sessions = new Map<string, http2.ClientHttp2Session>();

/**
 * Where the transport actually connects, when a test has redirected it.
 *
 * Null in production, always. It exists because the defect this transport
 * replaces was invisible to every mocked test: the old sender was exercised
 * through `global.fetch` and passed, while no request it made could ever have
 * reached Apple. A test that stubs the transport cannot catch a transport
 * fault, so the test has to drive the real `http2` client — and for that it
 * needs somewhere to point it.
 *
 * Deliberately a redirect of the ORIGIN only. The path, the headers, the body
 * and every status decision below stay on the production path, so what the
 * test exercises differs from a real send in one respect: which socket it
 * opens. Same pattern as `_resetShutdownInstalledForTesting` and
 * `__resetAuditStreamForTests` elsewhere in the repo.
 */
let testTarget: { origin: string; connectOptions?: object } | null = null;

/** Test-only: send to `origin` instead of Apple. Pass null to restore. @internal */
export function _setApnsTargetForTesting(
    target: { origin: string; connectOptions?: object } | null,
): void {
    testTarget = target;
}

/** How long a single request may take before it is abandoned. */
const APNS_REQUEST_TIMEOUT_MS = 10_000;

function sessionFor(host: string): http2.ClientHttp2Session {
    const existing = sessions.get(host);
    // `closed` and `destroyed` are both checked: a session can be closed
    // gracefully by the peer (Apple cycles connections) without being
    // destroyed, and reusing one in either state fails every request on it.
    if (existing && !existing.closed && !existing.destroyed) return existing;

    const session = testTarget
        ? http2.connect(testTarget.origin, testTarget.connectOptions)
        : http2.connect(`https://${host}`);
    // Dropped from the cache on the way out rather than left to be discovered
    // by the next request. Both handlers are needed — an error does not always
    // emit 'close' in the same tick.
    const forget = () => {
        if (sessions.get(host) === session) sessions.delete(host);
    };
    session.on('error', (err: Error) => {
        logger.warn('apns.session_error', { component: 'apns', host, error: err.message });
        forget();
    });
    session.on('close', forget);
    sessions.set(host, session);
    return session;
}

/** Test-only: close and forget every cached session. @internal */
export function _resetApnsSessionsForTesting(): void {
    for (const s of sessions.values()) {
        try {
            s.close();
        } catch {
            // Already gone — nothing to do.
        }
    }
    sessions.clear();
}

interface ApnsResponse {
    status: number;
    /** Apple's request id, echoed for support cases. Absent on a local stub. */
    apnsId: string | null;
    /** The JSON body, which carries `reason` on a failure. */
    body: string;
}

function postToApns(
    host: string,
    path: string,
    headers: Record<string, string>,
    body: string,
): Promise<ApnsResponse> {
    return new Promise((resolve, reject) => {
        let session: http2.ClientHttp2Session;
        try {
            session = sessionFor(host);
        } catch (err) {
            reject(err);
            return;
        }

        const req = session.request({
            ':method': 'POST',
            ':path': path,
            ...headers,
        });

        let status = 0;
        let apnsId: string | null = null;
        let chunks = '';
        let settled = false;
        const settle = (fn: () => void) => {
            if (settled) return;
            settled = true;
            fn();
        };

        req.setTimeout(APNS_REQUEST_TIMEOUT_MS, () => {
            req.close();
            settle(() => reject(new Error(`APNs request to ${host} timed out`)));
        });
        req.on('response', (h) => {
            status = Number(h[':status'] ?? 0);
            const id = h['apns-id'];
            apnsId = typeof id === 'string' ? id : null;
        });
        req.on('data', (d: Buffer) => {
            // Bounded: a reason body is a few dozen bytes, and an unbounded
            // concat would make a misbehaving peer a memory problem.
            if (chunks.length < 2048) chunks += d.toString('utf8');
        });
        req.on('end', () => settle(() => resolve({ status, apnsId, body: chunks })));
        req.on('error', (err: Error) => settle(() => reject(err)));
        req.end(body);
    });
}

async function deliver(row: DeviceRow, providerToken: string, payload: ApnsPayload): Promise<Outcome> {
    const host = APNS_HOSTS[row.apnsEnvironment!];
    const body = {
        aps: {
            alert: { title: payload.title, body: payload.body },
            sound: 'default',
        },
        // Custom keys sit beside `aps`, never inside it. `link` is the one the
        // app reads; see ApnsPayload for why it is root-relative.
        ...(payload.link ? { link: payload.link } : {}),
    };

    try {
        const res = await postToApns(
            host,
            `/3/device/${row.deviceToken}`,
            {
                authorization: `bearer ${providerToken}`,
                'apns-topic': env.APNS_TOPIC!,
                'apns-push-type': 'alert',
                ...(payload.collapseId ? { 'apns-collapse-id': payload.collapseId } : {}),
            },
            JSON.stringify(body),
        );

        if (res.status >= 200 && res.status < 300) {
            logger.info('apns.sent', {
                component: 'apns',
                subscriptionId: row.id,
                environment: row.apnsEnvironment,
                status: res.status,
                // Apple's own request id. The one thing a support case needs,
                // and it was unavailable before because no response existed.
                apnsId: res.apnsId,
            });
            return 'sent';
        }

        // 410 Unregistered is the ONE status that means the token is dead
        // rather than the request being wrong. 400 BadDeviceToken can mean a
        // malformed token OR the right token sent to the wrong environment,
        // so it is deliberately NOT treated as gone — pruning on it would
        // delete working registrations whenever a host was misconfigured.
        if (res.status === 410) {
            logger.info('apns.token_unregistered', {
                component: 'apns',
                subscriptionId: row.id,
                environment: row.apnsEnvironment,
                apnsId: res.apnsId,
            });
            return 'gone';
        }

        logger.warn('apns.send_failed', {
            component: 'apns',
            subscriptionId: row.id,
            status: res.status,
            environment: row.apnsEnvironment,
            apnsId: res.apnsId,
            // The reason STRING, which names the cause (ExpiredProviderToken,
            // TooManyProviderTokenUpdates, BadDeviceToken). Without it every
            // failure looks the same in the log and an operator has nothing to
            // act on.
            reason: res.body.slice(0, 200),
        });
        return 'failed';
    } catch (err) {
        logger.warn('apns.send_threw', {
            component: 'apns',
            subscriptionId: row.id,
            // The HOST and the environment, because `fetch failed` on its own
            // names nothing an operator can act on — it is what the two real
            // failures of 2026-10-21 07:21 said, and they could not be told
            // apart from a wrong-host misconfiguration without these (#2171).
            environment: row.apnsEnvironment,
            host: row.apnsEnvironment ? APNS_HOSTS[row.apnsEnvironment] : null,
            error: err instanceof Error ? err.message : String(err),
        });
        return 'failed';
    }
}

/**
 * Remove every row holding a token APNs said is gone.
 *
 * KEYED ON THE TOKEN, not on (tenant, token), and that is a measurement rather
 * than a preference. Production holds two rows for one device: the same token
 * registered once per farm — 2 tenants, 1 user, 1 token, measured 2026-10-20.
 * So a 410 kills every row carrying that token, and a tenant-scoped delete
 * would remove one and leave the other to be sent to until it earned its own
 * 410.
 *
 * It runs under `runInTenantContext`, so RLS still bounds it to the caller's
 * tenant — the widening is across that tenant's rows for the token, not across
 * tenants. The other farm's row is removed when a send for that farm gets its
 * own 410, which is the next notification rather than never.
 */
/**
 * Prune dead tokens for a PERSON, across every farm — #2987.
 *
 * Privileged, and it must be. A token APNs reported gone may be stored under a
 * farm this person has since left, and a tenant-scoped `deleteMany` would then
 * remove ZERO rows and return normally — the `rls-delete-is-silent` shape, so
 * the device would keep being pushed to for ever and every send would keep
 * reporting `gone`.
 *
 * The COUNT is logged for the same reason its sibling logs one: "it ran" and
 * "it deleted" are different facts and only the second is useful.
 */
async function pruneDeadTokensForPerson(tokens: string[]): Promise<void> {
    const unique = [...new Set(tokens)];
    try {
        const removed = await runWithoutRls({ reason: 'person-push-devices' }, (db) =>
            db.pushSubscription.deleteMany({
                where: { platform: 'IOS', deviceToken: { in: unique } },
            }),
        );
        logger.info('apns.pruned_dead_tokens', {
            component: 'apns',
            scope: 'person',
            tokens: unique.length,
            rowsRemoved: removed.count,
        });
    } catch (err) {
        // Best-effort, exactly like the tenant-scoped sibling: a failed prune
        // costs a repeated `gone` next time, and throwing here would fail a
        // send that already delivered to the person's other devices.
        logger.warn('apns.prune_failed', {
            component: 'apns',
            scope: 'person',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

async function pruneDeadTokens(ctx: RequestContext, tokens: string[]): Promise<void> {
    try {
        const removed = await runInTenantContext(ctx, (db) =>
            db.pushSubscription.deleteMany({
                where: { platform: 'IOS', deviceToken: { in: [...new Set(tokens)] } },
            }),
        );
        logger.info('apns.pruned_dead_tokens', {
            component: 'apns',
            // The COUNT, because a delete under RLS removes zero rows silently
            // when SELECT hides them — so "it ran" and "it deleted" are
            // different facts and only one of them is useful.
            tokens: new Set(tokens).size,
            rowsRemoved: removed.count,
        });
    } catch (err) {
        logger.warn('apns.prune_failed', {
            component: 'apns',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
