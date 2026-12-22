/**
 * The Web Push hop, against a real socket and the REAL `web-push`.
 *
 * The endpoint is client-supplied, so whoever answers it is not trusted. A send
 * must finish on its deadline and must not accumulate the response, because it
 * runs in the worker that carries every other queue.
 *
 * `https.request` is pointed at a local plaintext server and nothing else is
 * stubbed on the transport path. Both spellings of the module are mapped, so
 * this would observe the library's own sender as readily as ours.
 */
import * as http from 'node:http';
import { createECDH, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

let port = 0;
const toLocal = (target: URL | http.RequestOptions, ...rest: unknown[]) => {
    const isUrl = target instanceof URL;
    const opts = (isUrl ? rest[0] : target) as http.RequestOptions;
    const cb = (isUrl ? rest[1] : rest[0]) as (res: http.IncomingMessage) => void;
    const path = isUrl ? target.pathname + target.search : target.path;
    return http.request(
        { method: opts.method, headers: opts.headers, timeout: opts.timeout, signal: opts.signal, host: '127.0.0.1', port, path },
        cb,
    );
};
const mockHttps = () => ({ ...jest.requireActual('https'), request: toLocal, default: { request: toLocal } });
jest.mock('https', () => mockHttps());
jest.mock('node:https', () => mockHttps());
jest.mock('node:dns/promises', () => ({
    lookup: jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));

const findMany = jest.fn();
const deleteMany = jest.fn();
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_c: unknown, cb: (db: unknown) => unknown) =>
        cb({ pushSubscription: { findMany, deleteMany } }),
}));
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: {} }));
jest.mock('@/lib/observability/logger', () => ({
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));
jest.mock('@/env', () => {
    const keys = jest.requireActual('web-push').generateVAPIDKeys();
    return {
        env: {
            VAPID_PUBLIC_KEY: keys.publicKey,
            VAPID_PRIVATE_KEY: keys.privateKey,
            VAPID_SUBJECT: 'mailto:ops@example.test',
        },
    };
});

import { sendWebPushToUser } from '@/lib/notifications/web-push';
import type { RequestContext } from '@/app-layer/types';

const ctx = { tenantId: 't1', userId: 'u1', requestId: 'r1' } as unknown as RequestContext;
const FLOOD_BYTES = 64 * 1024 * 1024;

let server: http.Server;
let written = 0;
const seen: Array<{ url?: string; headers: http.IncomingHttpHeaders; bytes: number }> = [];

beforeAll(async () => {
    server = http.createServer((req, res) => {
        let bytes = 0;
        req.on('data', (c: Buffer) => (bytes += c.length));
        req.on('end', () => {
            seen.push({ url: req.url, headers: req.headers, bytes });
            res.on('error', () => undefined);
            if (req.url === '/gone') return void res.writeHead(410).end();
            if (req.url === '/odd-status') return void req.socket.end('HTTP/1.1 999 Odd\r\n\r\n');
            if (req.url === '/drip') {
                const t = setInterval(() => res.write('x'), 200);
                res.on('close', () => clearInterval(t));
                return;
            }
            if (req.url === '/flood') {
                res.writeHead(201);
                const chunk = Buffer.alloc(256 * 1024, 120);
                const pump = () => {
                    while (written < FLOOD_BYTES && !res.destroyed) {
                        written += chunk.length;
                        if (!res.write(chunk)) return void res.once('drain', pump);
                    }
                    res.end();
                };
                return pump();
            }
            res.writeHead(201).end('ok');
        });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
});
afterAll(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
});
beforeEach(() => {
    written = 0;
    seen.length = 0;
    deleteMany.mockReset().mockResolvedValue({ count: 1 });
});

function subscribe(path: string) {
    const browser = createECDH('prime256v1');
    findMany.mockResolvedValue([
        {
            id: 's1',
            endpoint: `https://fcm.googleapis.com${path}`,
            p256dh: browser.generateKeys('base64url'),
            auth: randomBytes(16).toString('base64url'),
        },
    ]);
}
const send = () => sendWebPushToUser(ctx, 'u2', { title: 'T', body: 'B' });

it('CONTROL: an accepted push is counted and carries an encrypted, VAPID-signed body', async () => {
    subscribe('/ok');
    await expect(send()).resolves.toEqual({ sent: 1, retryable: 0 });
    expect(seen).toHaveLength(1);
    expect(seen[0].headers['content-encoding']).toBe('aes128gcm');
    expect(seen[0].headers.authorization).toMatch(/^vapid t=/);
    expect(seen[0].bytes).toBe(Number(seen[0].headers['content-length']));
    expect(seen[0].bytes).toBeGreaterThan(0);
});

it('CONTROL: 410 prunes', async () => {
    subscribe('/gone');
    await expect(send()).resolves.toEqual({ sent: 0, retryable: 0 });
    expect(deleteMany).toHaveBeenCalledTimes(1);
});

it('does not read the response body, however much is sent', async () => {
    subscribe('/flood');
    await expect(send()).resolves.toEqual({ sent: 1, retryable: 0 });
    // Socket buffers hold a few MB at most; the server had 64 to give.
    expect(written).toBeLessThan(FLOOD_BYTES / 2);
});

it('settles when the peer keeps the socket busy without finishing', async () => {
    subscribe('/drip');
    // The status arrives with the first byte and the rest is never waited for.
    await expect(send()).resolves.toMatchObject({ sent: 1 });
}, 15_000);

it('a status outside the HTTP range is a failed send, not an uncaught throw', async () => {
    subscribe('/odd-status');
    await expect(send()).resolves.toEqual({ sent: 0, retryable: 1 });
});
