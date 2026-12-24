/**
 * An access token for the speech service, from the service-account key.
 *
 * Signed with Node's own `crypto`: the exchange is one signed statement and one
 * POST, which is not worth a dependency. The address is pinned here and the
 * key's own `token_uri` is ignored, so a key file cannot choose where a signed
 * statement goes.
 *
 * @module lib/speech/google-token
 */
import { createSign } from 'crypto';

import { z } from 'zod';

import type { SpeechCredentials } from './config';
import { SpeechError } from './types';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
/** Renewed this long before it ends, so a token never expires mid-call. */
const RENEW_BEFORE_MS = 5 * 60_000;
const TOKEN_TIMEOUT_MS = 10_000;

const TokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });

let cached: { token: string; renewAt: number } | null = null;
let inFlight: Promise<string> | null = null;

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

function signedStatement(key: SpeechCredentials): string {
    const iat = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT', kid: key.private_key_id })}.${b64({
        iss: key.client_email,
        scope: SCOPE,
        aud: TOKEN_URL,
        iat,
        exp: iat + 3600,
    })}`;
    try {
        return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key.private_key, 'base64url')}`;
    } catch {
        // A key that cannot sign is a deployment fault. The original error is
        // dropped: it is about the private key.
        throw new SpeechError('unavailable');
    }
}

async function fetchToken(key: SpeechCredentials): Promise<string> {
    const assertion = signedStatement(key);
    try {
        const res = await fetch(TOKEN_URL, {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                assertion,
            }).toString(),
            // Its own limit and not the caller's signal: others may be waiting
            // for this same refresh, and one of them leaving must not fail it.
            signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        });
        if (!res.ok) throw new SpeechError('service', res.status);
        const { access_token, expires_in } = TokenSchema.parse(await res.json());
        cached = { token: access_token, renewAt: Date.now() + expires_in * 1000 - RENEW_BEFORE_MS };
        return access_token;
    } catch (err) {
        throw err instanceof SpeechError ? err : new SpeechError('service');
    }
}

/**
 * @param rejected the token the service just refused. Named rather than a plain
 *   "force", so two calls refused together cause one refresh and not two.
 */
export async function googleAccessToken(key: SpeechCredentials, rejected?: string): Promise<string> {
    if (cached && cached.token !== rejected && Date.now() < cached.renewAt) return cached.token;
    inFlight ??= fetchToken(key).finally(() => {
        inFlight = null;
    });
    return inFlight;
}

/** For tests. */
export function resetGoogleTokenCache(): void {
    cached = null;
    inFlight = null;
}
