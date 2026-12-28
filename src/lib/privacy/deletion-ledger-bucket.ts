/**
 * Writing one ledger object to Google Cloud Storage.
 *
 * The key can CREATE objects in one bucket and can neither read nor delete
 * them, so this side of the ledger is append-only by permission. Two things
 * follow from that. Every object gets a new name, because writing over an
 * existing one needs the delete permission, and a second copy of the same entry
 * changes nothing when it is read back. And nothing here can check what was
 * written, so a 2xx is the whole evidence.
 *
 * Signed with Node's own `crypto`, as `lib/speech/google-token` does, with the
 * token address pinned here and the key's own `token_uri` ignored.
 */
import { createSign, randomBytes } from 'node:crypto';

import { z } from 'zod';

import { env } from '@/env';

import { serialiseLedgerEvent, type DeletionLedgerEvent } from './deletion-ledger';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write';
const TIMEOUT_MS = 10_000;

const KeySchema = z.object({
    client_email: z.string().min(3),
    private_key: z.string().min(1),
    private_key_id: z.string().optional(),
});
type Key = z.infer<typeof KeySchema>;

export type LedgerConfig =
    | { readonly state: 'off' }
    | { readonly state: 'misconfigured' }
    | { readonly state: 'on'; readonly bucket: string; readonly key: Key };

/** Both variables unset is off. One of two, or an unusable key, is a mistake. */
export function deletionLedgerConfig(): LedgerConfig {
    const bucket = env.DELETION_LEDGER_BUCKET;
    const raw = env.DELETION_LEDGER_SERVICE_ACCOUNT_KEY;
    if (!bucket && !raw) return { state: 'off' };
    if (!bucket || !raw || !/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(bucket)) return { state: 'misconfigured' };
    try {
        const key = KeySchema.safeParse(JSON.parse(raw));
        return key.success ? { state: 'on', bucket, key: key.data } : { state: 'misconfigured' };
    } catch {
        return { state: 'misconfigured' };
    }
}

/** Carries the step and an HTTP status. Never a response body, never the key. */
export class LedgerWriteError extends Error {
    constructor(readonly step: 'sign' | 'token' | 'upload', readonly status: number | null) {
        super(`deletion ledger: ${step} failed${status === null ? '' : ` (${status})`}`);
        this.name = 'LedgerWriteError';
    }
}

const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

async function call(step: 'token' | 'upload', url: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
        res = await fetch(url, { ...init, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
        throw new LedgerWriteError(step, null);
    }
    if (!res.ok) throw new LedgerWriteError(step, res.status);
    return res;
}

async function accessToken(key: Key): Promise<string> {
    const iat = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT', kid: key.private_key_id })}.${b64({
        iss: key.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600,
    })}`;
    let assertion: string;
    try {
        assertion = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key.private_key, 'base64url')}`;
    } catch {
        // The original error is about the private key, so it is dropped.
        throw new LedgerWriteError('sign', null);
    }
    const res = await call('token', TOKEN_URL, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
        }).toString(),
    });
    try {
        return z.object({ access_token: z.string().min(1) }).parse(await res.json()).access_token;
    } catch {
        throw new LedgerWriteError('token', res.status);
    }
}

/** A name says when, and nothing about whom or what: names reach access logs. */
export function ledgerObjectName(at: Date): string {
    const iso = at.toISOString();
    return `deletions/${iso.slice(0, 10)}/${iso.replace(/[:.]/g, '-')}-${randomBytes(8).toString('hex')}.json`;
}

export type LedgerWriter = (event: DeletionLedgerEvent) => Promise<void>;

/** One token for the run: it lasts an hour and a run lasts seconds. */
export async function openLedgerWriter(config: Extract<LedgerConfig, { state: 'on' }>): Promise<LedgerWriter> {
    const token = await accessToken(config.key);
    return async (event) => {
        const query = new URLSearchParams({ uploadType: 'media', name: ledgerObjectName(event.at) });
        await call('upload', `https://storage.googleapis.com/upload/storage/v1/b/${config.bucket}/o?${query}`, {
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: serialiseLedgerEvent(event),
        });
    };
}
