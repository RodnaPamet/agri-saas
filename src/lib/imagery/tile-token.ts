/**
 * The map layers' tile URL is SIGNED, as Earth Engine's mapid was (#3595):
 * it names one farm's block, one index and one day, expires after six hours,
 * and needs no session — so the web map and every phone build already out
 * load it exactly as they loaded Earth Engine's, with no change on either.
 *
 * What it opens is one block's vegetation colours for one day, which the
 * person holding it was entitled to see when it was issued. HMAC-SHA256 under
 * a key derived from `AUTH_SECRET` with its own label, so this MAC is never
 * confused with any other use of that secret.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '@/env';
import type { VegetationIndex } from '@/lib/agro/vegetation-indices';
import { INDEX_RECIPES } from '@/lib/agro/index-recipes';

export const TILE_TOKEN_TTL_SECONDS = 6 * 3600;

export interface TileClaims {
    /** Tenant, location, index, the composite's end day, expiry (epoch s). */
    t: string;
    l: string;
    i: VegetationIndex;
    d: string;
    e: number;
}

function key(secret: string = env.AUTH_SECRET ?? ''): Buffer {
    if (!secret) throw new Error('AUTH_SECRET is required to sign map tiles');
    return createHmac('sha256', secret).update('agrent/index-tiles/v1').digest();
}

export function signTileToken(claims: TileClaims, secret?: string): string {
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const mac = createHmac('sha256', key(secret)).update(body).digest('base64url');
    return `${body}.${mac}`;
}

/** The claims, or null for a forged, malformed or expired token. */
export function verifyTileToken(token: string, now: Date = new Date(), secret?: string): TileClaims | null {
    const [body, mac] = token.split('.');
    if (!body || !mac) return null;
    const expected = createHmac('sha256', key(secret)).update(body).digest();
    const given = Buffer.from(mac, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
        const c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TileClaims;
        if (typeof c.t !== 'string' || typeof c.l !== 'string' || typeof c.d !== 'string' || typeof c.e !== 'number') return null;
        if (!Object.hasOwn(INDEX_RECIPES, c.i)) return null;
        if (c.e * 1000 <= now.getTime()) return null;
        return c;
    } catch {
        return null;
    }
}
