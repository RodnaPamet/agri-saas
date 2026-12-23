/**
 * Passkeys (#3478, owner 2026-12-10): sign in on the phone or the web with a
 * passkey instead of Google, Microsoft, Apple or a password.
 *
 * Three rulings shape this file:
 *
 *   - EXISTING accounts only. A passkey is ADDED by a signed-in person, so
 *     there is no "sign up with a passkey" path here at all — a new account
 *     still starts with a provider and, where required, an access key.
 *   - Phone AND web: one relying party, the app's own host, so a passkey made
 *     on the iPhone (synced through iCloud Keychain) signs in on the web too.
 *   - A passkey sign-in COUNTS AS THE SECOND FACTOR. It is something you have
 *     (the device) and something you are or know (Face ID or the device PIN),
 *     and it cannot be phished — stronger than a password plus a code. The
 *     callers mint the session as MFA-satisfied; nothing here decides it.
 *
 * Verification is SimpleWebAuthn's (owner-approved), never hand-rolled.
 * `requireUserVerification` is on for both ceremonies: a passkey that skipped
 * Face ID would be a single factor, and the 2FA ruling depends on it not
 * being one.
 */
import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
    type AuthenticationResponseJSON,
    type AuthenticatorTransport,
    type PublicKeyCredentialCreationOptionsJSON,
    type PublicKeyCredentialRequestOptionsJSON,
    type RegistrationResponseJSON,
} from '@simplewebauthn/server';

import { assertWayInRemains } from '@/app-layer/usecases/sign-in-methods';
import { lockUserRow } from '@/lib/db/user-row-lock';
import { prisma } from '@/lib/prisma';
import { getAppBaseUrl } from '@/lib/auth/app-base-url';
import { sendPasskeyChangeEmail } from '@/lib/auth/passkey-change-email';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { sanitizePlainText } from '@/lib/security/sanitize';

/** Shown in the system's passkey sheet as the account's service. */
const RP_NAME = 'Agrent';
/** A ceremony is a tap and a Face ID; five minutes is generous. */
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** A person with more than this many is collecting, not signing in. */
export const MAX_PASSKEYS_PER_PERSON = 20;
const NAME_MAX_LENGTH = 60;

/**
 * The relying party: the app's own host and origin. Derived from the one
 * base URL every auth surface already uses, so the web page, the phone's
 * `webcredentials` association and this check name the same domain — a
 * passkey made for one host does not work on another, by design.
 */
export function passkeyRelyingParty(): { rpID: string; origin: string } {
    const base = getAppBaseUrl();
    if (!base) {
        throw codedBadRequest('PASSKEYS_UNAVAILABLE', 'Passkeys are not configured on this server.');
    }
    const url = new URL(base);
    return { rpID: url.hostname, origin: url.origin };
}

export interface PasskeyView {
    id: string;
    name: string | null;
    deviceType: string;
    backedUp: boolean;
    createdAt: Date;
    lastUsedAt: Date | null;
}

const VIEW_SELECT = {
    id: true, name: true, deviceType: true, backedUp: true, createdAt: true, lastUsedAt: true,
} as const;

export async function listPasskeys(userId: string): Promise<PasskeyView[]> {
    return prisma.passkeyCredential.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: MAX_PASSKEYS_PER_PERSON,
        select: VIEW_SELECT,
    });
}

/**
 * Removing one I do not own answers exactly as one that does not exist. The
 * last way to sign in is refused (#3741).
 */
export async function removePasskey(userId: string, passkeyId: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
        // The lock `disconnectProvider` takes, so removing the last passkey and
        // the last provider in two tabs cannot both succeed.
        await lockUserRow(tx, userId);
        const { count } = await tx.passkeyCredential.deleteMany({ where: { id: passkeyId, userId } });
        if (count === 0) throw codedNotFound('PASSKEY_NOT_FOUND', 'That passkey does not exist.');
        await assertWayInRemains(tx, userId);
    });
    logger.info('passkey.removed', { component: 'passkeys', userId });
    await sendPasskeyChangeEmail(userId, 'removed');
}

/**
 * Take a challenge ONCE. The DELETE is the single-use guarantee: a replayed
 * response finds no row, whatever it carries.
 */
async function consumeChallenge(
    challengeId: string,
    purpose: 'REGISTER' | 'AUTHENTICATE',
    userId: string | null,
): Promise<string> {
    const row = await prisma.passkeyChallenge
        .delete({ where: { id: challengeId }, select: { challenge: true, purpose: true, userId: true, expiresAt: true } })
        .catch(() => null);
    if (!row || row.purpose !== purpose || row.userId !== userId || row.expiresAt.getTime() < Date.now()) {
        throw codedBadRequest('PASSKEY_CHALLENGE_INVALID', 'That passkey request expired. Try again.');
    }
    return row.challenge;
}

/** Old challenges, abandoned mid-ceremony. Cheap, bounded by the index. */
async function sweepExpiredChallenges(): Promise<void> {
    await prisma.passkeyChallenge
        .deleteMany({ where: { expiresAt: { lt: new Date() } } })
        .catch(() => undefined);
}

// ─── Adding a passkey (signed in) ──────────────────────────────────────────

export async function startPasskeyRegistration(
    userId: string,
): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    const { rpID } = passkeyRelyingParty();
    const [user, existing] = await Promise.all([
        prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true } }),
        prisma.passkeyCredential.findMany({
            where: { userId },
            take: MAX_PASSKEYS_PER_PERSON,
            select: { credentialId: true, transports: true },
        }),
    ]);
    if (!user) throw codedNotFound('USER_NOT_FOUND', 'That account does not exist.');
    if (existing.length >= MAX_PASSKEYS_PER_PERSON) {
        throw codedBadRequest('PASSKEY_LIMIT', `An account can hold up to ${MAX_PASSKEYS_PER_PERSON} passkeys.`);
    }

    const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID,
        // The user handle is our id, never the email: it is stored on the
        // device and returned on every sign-in.
        userID: new TextEncoder().encode(userId),
        userName: user.email ?? userId,
        userDisplayName: user.name ?? user.email ?? '',
        attestationType: 'none',
        // The same device twice is refused by the authenticator itself.
        excludeCredentials: existing.map((c) => ({
            id: c.credentialId,
            transports: c.transports as AuthenticatorTransport[],
        })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });

    await sweepExpiredChallenges();
    const row = await prisma.passkeyChallenge.create({
        data: {
            challenge: options.challenge,
            purpose: 'REGISTER',
            userId,
            expiresAt: new Date(Date.now() + PASSKEY_CHALLENGE_TTL_MS),
        },
        select: { id: true },
    });
    return { challengeId: row.id, options };
}

/**
 * `response` is the client's JSON, its envelope checked by the route's schema
 * and its contents by SimpleWebAuthn — which is why it is typed by what the
 * library reads, not by what the schema could promise.
 */
export async function finishPasskeyRegistration(
    userId: string,
    input: { challengeId: string; response: unknown; name?: string | null },
): Promise<PasskeyView> {
    const expectedChallenge = await consumeChallenge(input.challengeId, 'REGISTER', userId);
    const { rpID, origin } = passkeyRelyingParty();

    const verification = await verifyRegistrationResponse({
        response: input.response as RegistrationResponseJSON,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
    }).catch((err: unknown) => {
        logger.warn('passkey.registration_refused', {
            component: 'passkeys',
            reason: err instanceof Error ? err.message : String(err),
        });
        return null;
    });
    if (!verification?.verified || !verification.registrationInfo) {
        throw codedBadRequest('PASSKEY_NOT_VERIFIED', 'The passkey could not be verified. Try again.');
    }

    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    const name = input.name ? sanitizePlainText(input.name).slice(0, NAME_MAX_LENGTH) || null : null;
    let created: PasskeyView;
    try {
        created = await prisma.passkeyCredential.create({
            data: {
                userId,
                credentialId: credential.id,
                publicKey: Buffer.from(credential.publicKey),
                counter: BigInt(credential.counter),
                transports: credential.transports ?? [],
                deviceType: credentialDeviceType,
                backedUp: credentialBackedUp,
                name,
            },
            select: VIEW_SELECT,
        });
    } catch (err) {
        if ((err as { code?: string })?.code === 'P2002') {
            throw codedBadRequest('PASSKEY_ALREADY_ADDED', 'This passkey is already on an account.');
        }
        throw err;
    }
    logger.info('passkey.added', { component: 'passkeys', userId, deviceType: credentialDeviceType });
    await sendPasskeyChangeEmail(userId, 'added');
    return created;
}

// ─── Signing in with a passkey ─────────────────────────────────────────────

/**
 * No account is named: the passkey is DISCOVERABLE, so the device offers
 * the ones it holds for this host and the response says whose it is. That
 * is also why this reveals nothing about which accounts exist.
 */
export async function startPasskeySignIn(): Promise<{
    challengeId: string;
    options: PublicKeyCredentialRequestOptionsJSON;
}> {
    const { rpID } = passkeyRelyingParty();
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
    await sweepExpiredChallenges();
    const row = await prisma.passkeyChallenge.create({
        data: {
            challenge: options.challenge,
            purpose: 'AUTHENTICATE',
            userId: null,
            expiresAt: new Date(Date.now() + PASSKEY_CHALLENGE_TTL_MS),
        },
        select: { id: true },
    });
    return { challengeId: row.id, options };
}

/**
 * The person a verified passkey belongs to — or null for EVERY failure, so a
 * caller cannot tell an unknown passkey from a bad signature from a spent
 * challenge. Whether that person may sign in (suspended, erased, held for an
 * access key) is the session minting's question, not this one's.
 */
export async function verifyPasskeySignIn(input: {
    challengeId: string;
    response: unknown;
}): Promise<{ userId: string } | null> {
    const response = input.response as AuthenticationResponseJSON;
    if (typeof response?.id !== 'string' || response.id.length === 0) return null;
    let expectedChallenge: string;
    try {
        expectedChallenge = await consumeChallenge(input.challengeId, 'AUTHENTICATE', null);
    } catch {
        return null;
    }
    const stored = await prisma.passkeyCredential.findUnique({
        where: { credentialId: response.id },
        select: { id: true, userId: true, credentialId: true, publicKey: true, counter: true, transports: true },
    });
    if (!stored) return null;

    const { rpID, origin } = passkeyRelyingParty();
    const verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
            id: stored.credentialId,
            publicKey: new Uint8Array(stored.publicKey),
            counter: Number(stored.counter),
            transports: stored.transports as AuthenticatorTransport[],
        },
    }).catch((err: unknown) => {
        logger.warn('passkey.signin_refused', {
            component: 'passkeys',
            reason: err instanceof Error ? err.message : String(err),
        });
        return null;
    });
    if (!verification?.verified) return null;

    await prisma.passkeyCredential.update({
        where: { id: stored.id },
        data: { counter: BigInt(verification.authenticationInfo.newCounter), lastUsedAt: new Date() },
    });
    logger.info('passkey.signed_in', { component: 'passkeys', userId: stored.userId });
    return { userId: stored.userId };
}
