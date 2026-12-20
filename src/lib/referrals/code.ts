/**
 * Referral codes — P10.5 (#1201).
 *
 * A referral URL is `/r/{code}`, and it gets posted in Viber GROUPS, so the
 * code must be safe to publish: random, carrying no name, id, email or farm,
 * and meaningful only to this server. Ten characters of the access-key
 * alphabet (no 0/O, 1/I/L, U), lower case so the link reads as a link rather
 * than as something to type: 30^10 ≈ 2^49.
 *
 * Pure and edge-safe apart from `generateReferralCode`, which needs the
 * operating system's random source — so the SHAPE check lives here too and is
 * what every reader calls before it touches the database. A string that is not
 * a code is answered exactly like an unknown code.
 */
import { randomInt } from 'node:crypto';

import { ACCESS_KEY_ALPHABET } from '@/lib/access-keys/code';

export const REFERRAL_CODE_ALPHABET = ACCESS_KEY_ALPHABET.toLowerCase();
export const REFERRAL_CODE_LENGTH = 10;

const SHAPE = new RegExp(`^[${REFERRAL_CODE_ALPHABET}]{${REFERRAL_CODE_LENGTH}}$`);

/** A fresh code. */
export function generateReferralCode(): string {
    let out = '';
    for (let i = 0; i < REFERRAL_CODE_LENGTH; i += 1) {
        out += REFERRAL_CODE_ALPHABET[randomInt(REFERRAL_CODE_ALPHABET.length)];
    }
    return out;
}

/** The stored form of `input`, or null when it cannot be a code. */
export function normaliseReferralCode(input: unknown): string | null {
    if (typeof input !== 'string' || input.length > 32) return null;
    const lower = input.trim().toLowerCase();
    return SHAPE.test(lower) ? lower : null;
}

/** The cookie that carries a code from the landing page to farm creation. */
export const REFERRAL_COOKIE = 'agrent_referral';

/**
 * How long the cookie lives: 30 days. Long enough for "I'll register at the
 * weekend", short enough that a link opened in spring does not claim a farm
 * registered at harvest.
 */
export const REFERRAL_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** Where a code is served. Takes `baseUrl` for the `share-links.ts` bundling reason. */
export function referralUrl(code: string, baseUrl: string): string {
    return `${baseUrl.replace(/\/+$/, '')}/r/${code}`;
}
