/**
 * How a person signs in: adding Google or Apple to an account that already
 * exists, and removing one (#3741, owner ruling 2026-12-23).
 *
 * Until this, a farmer with an account who tapped «Вход с Apple» and chose
 * «Hide My Email» got a second, empty account, and that Apple identity then
 * belonged to it for good.
 *
 * TWO PROOFS. The live session, signed in within the last
 * {@link RECENT_SIGN_IN_MS}, and the provider's own answer. They are joined by a
 * `SignInLinkAttempt`: the provider's answer produces a one-time code, never a
 * link, and only the session that started the attempt can spend it. So a
 * provider answer obtained from somebody else's browser, or a code sent to
 * somebody else, attaches nothing.
 *
 * MOVING. When the identity already belongs to another account, it moves only
 * if that account is empty (`isAccountEmpty`), and the empty account is then
 * closed through the ordinary erasure request. Nothing is ever merged.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';

import { DELETION_CHANNEL, finishWebAppleConfirm, keepAppleLinkOnTx } from '@/app-layer/usecases/apple-link';
import { requestAccountDeletionOnTx } from '@/app-layer/usecases/account-erasure';
import { hasPendingInvitation, isAccountEmpty } from '@/app-layer/usecases/empty-account';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import type { AppleLinkOutcome } from '@/lib/auth/apple-link-outcome';
import { appleSignInConfigured, verifyAppleIdentityToken } from '@/lib/auth/apple';
import { getAppBaseUrl } from '@/lib/auth/app-base-url';
import { invalidateDeletionPendingCache } from '@/lib/auth/deletion-pending';
import {
    CONNECT_PROVIDERS,
    authorizeUrl,
    connectAvailability,
    resolveProviderSubject,
    sha256,
    stateForTicket,
    type ConnectProvider,
} from '@/lib/auth/connect/provider-answer';
import { classifyRedirect, nativeRedirectAllowlist } from '@/lib/auth/native/auth-codes';
import { passwordAccountsClosed } from '@/lib/auth/password-accounts';
import { sendAccountClosedEmail, sendSignInMethodEmail } from '@/lib/auth/sign-in-method-email';
import type { PrismaTx } from '@/lib/db-context';
import { lockUserRow, lockUserRows } from '@/lib/db/user-row-lock';
import { codedBadRequest, codedConflict, codedForbidden, codedNotFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';

/** How long ago the session may have been opened to change how one signs in. */
export const RECENT_SIGN_IN_MS = 15 * 60 * 1000;
/** Long enough to choose an account and read a question, no longer. */
export const CONNECT_ATTEMPT_TTL_MS = 10 * 60 * 1000;
/** The provider a person may still have from before, and may remove. */
const MICROSOFT = 'microsoft-entra-id';

export type SignInProvider = ConnectProvider | typeof MICROSOFT;

/** The person and the session every one of these acts belongs to. */
export interface Actor {
    userId: string;
    userSessionId?: string | null;
}

const token = () => randomBytes(32).toString('base64url');

function sameHash(a: string, b: string): boolean {
    return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// ─── Proof of the session ──────────────────────────────────────────────────

async function signedInRecently(actor: Actor, withinMs = RECENT_SIGN_IN_MS): Promise<boolean> {
    if (!actor.userSessionId) return false;
    const row = await prisma.userSession.findFirst({
        where: { sessionId: actor.userSessionId, userId: actor.userId, revokedAt: null },
        select: { createdAt: true },
    });
    return row !== null && Date.now() - row.createdAt.getTime() <= withinMs;
}

/**
 * The step-up. A session row is written at a sign-in and kept through every
 * refresh, so its age is the time since the person last proved who they are.
 * A session with no row cannot show it and is refused.
 *
 * Every change to how a person signs in asks it, passkeys included.
 * `finishingWithinMs` is the time allowed to finish a step that passed it.
 */
export async function assertRecentSignIn(actor: Actor, finishingWithinMs = 0): Promise<string> {
    if (!(await signedInRecently(actor, RECENT_SIGN_IN_MS + finishingWithinMs))) {
        throw codedForbidden('RECENT_SIGN_IN_REQUIRED', 'Sign in again to change how you sign in.');
    }
    return actor.userSessionId as string;
}

/**
 * May this account take a new way in now? Asked at the start, and again under
 * the row lock, because ten minutes pass in between.
 */
async function assertAccountMayChange(db: Pick<PrismaTx, 'user'>, userId: string): Promise<void> {
    const user = await db.user.findUnique({
        where: { id: userId },
        select: {
            suspendedAt: true, terminatedAt: true, pseudonymisedAt: true,
            deletionRequestedAt: true, emailVerified: true,
        },
    });
    if (!user || user.suspendedAt || user.terminatedAt || user.pseudonymisedAt) {
        throw codedForbidden('ACCOUNT_SUSPENDED', 'Your account is suspended.');
    }
    if (user.deletionRequestedAt) {
        throw codedForbidden('ACCOUNT_DELETION_PENDING', 'Your account is scheduled for deletion.');
    }
    // An address nobody has proved may be somebody else's, and its owner is
    // given the account when they prove it. A provider added before then would
    // stay on it.
    if (!user.emailVerified) {
        throw codedForbidden('ADDRESS_NOT_PROVEN', 'Confirm your email address first.');
    }
}

// ─── Listing ───────────────────────────────────────────────────────────────

/** Is the email and password form offered on this deployment? */
const passwordOffered = () => !passwordAccountsClosed();

interface WaysIn {
    providers: string[];
    passkeys: number;
    password: boolean;
}

async function waysIn(db: Pick<PrismaTx, 'account' | 'passkeyCredential' | 'user'>, userId: string): Promise<WaysIn> {
    const accounts = await db.account.findMany({ where: { userId }, select: { provider: true }, take: 50 });
    const passkeys = await db.passkeyCredential.count({ where: { userId } });
    const user = await db.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    return {
        providers: [...new Set(accounts.map((a) => a.provider))],
        passkeys,
        password: Boolean(user?.passwordHash) && passwordOffered(),
    };
}

/**
 * Would this person still be able to sign in? Counts only ways this deployment
 * offers: Microsoft has no button (ruling 2026-12-21), so it keeps nobody in.
 */
function canStillSignIn(ways: WaysIn): boolean {
    const offered = ways.providers.some((p) => {
        const known = CONNECT_PROVIDERS.find((c) => c === p);
        if (!known) return false;
        const { web, app } = connectAvailability(known);
        return web || app;
    });
    return offered || ways.passkeys > 0 || ways.password;
}

export interface SignInMethodView {
    provider: SignInProvider;
    connected: boolean;
    /** False for the last way in. */
    canDisconnect: boolean;
    connectableOnWeb: boolean;
    connectableInApp: boolean;
}

export interface SignInMethodsView {
    methods: SignInMethodView[];
    passkeys: number;
    /** False means every change answers `RECENT_SIGN_IN_REQUIRED` first. */
    signedInRecently: boolean;
}

export async function listSignInMethods(actor: Actor): Promise<SignInMethodsView> {
    const [ways, recent] = await Promise.all([waysIn(prisma, actor.userId), signedInRecently(actor)]);
    const view = (provider: SignInProvider, web: boolean, app: boolean): SignInMethodView => {
        const connected = ways.providers.includes(provider);
        const without = { ...ways, providers: ways.providers.filter((p) => p !== provider) };
        return {
            provider,
            connected,
            canDisconnect: connected && canStillSignIn(without),
            connectableOnWeb: !connected && web,
            connectableInApp: !connected && app,
        };
    };
    const methods = CONNECT_PROVIDERS.map((provider) => {
        const { web, app } = connectAvailability(provider);
        return view(provider, web, app);
    });
    if (ways.providers.includes(MICROSOFT)) methods.push(view(MICROSOFT, false, false));
    return { methods, passkeys: ways.passkeys, signedInRecently: recent };
}

// ─── Starting ──────────────────────────────────────────────────────────────

export type ConnectStart =
    | { kind: 'web'; authorizeUrl: string; browserSecret: string; expiresAt: Date }
    | { kind: 'app_browser'; launchUrl: string; expiresAt: Date }
    | { kind: 'app_apple'; attemptId: string; nonce: string; expiresAt: Date };

export async function startConnect(
    actor: Actor,
    input: { provider: ConnectProvider; client: 'web' | 'app'; redirectUri?: string | null },
): Promise<ConnectStart> {
    const userSessionId = await assertRecentSignIn(actor);
    await assertAccountMayChange(prisma, actor.userId);
    const { provider, client } = input;

    if (!connectAvailability(provider)[client]) {
        throw codedBadRequest('SIGN_IN_METHOD_UNAVAILABLE', 'This way to sign in is not available here.');
    }
    const held = await prisma.account.findFirst({ where: { userId: actor.userId, provider }, select: { id: true } });
    if (held) throw alreadyConnected();

    const channel = client === 'web' ? 'WEB' : provider === 'apple' ? 'NATIVE_APPLE' : 'NATIVE_BROWSER';
    if (channel === 'NATIVE_BROWSER') assertRedirectAllowed(input.redirectUri);

    // Abandoned attempts, everybody's. Bounded by the index, and never a reason
    // to refuse a new one.
    await prisma.signInLinkAttempt.deleteMany({ where: { expiresAt: { lt: new Date() } } }).catch(() => undefined);

    const ticket = token();
    const state = stateForTicket(ticket);
    const browserSecret = token();
    const expiresAt = new Date(Date.now() + CONNECT_ATTEMPT_TTL_MS);
    const attempt = await prisma.signInLinkAttempt.create({
        data: {
            userId: actor.userId,
            userSessionId,
            provider,
            channel,
            ticketHash: sha256(ticket),
            stateHash: sha256(state),
            browserHash: channel === 'WEB' ? sha256(browserSecret) : null,
            redirectUri: channel === 'NATIVE_BROWSER' ? input.redirectUri : null,
            expiresAt,
        },
        select: { id: true },
    });

    if (channel === 'WEB') return { kind: 'web', authorizeUrl: authorizeUrl(provider, state), browserSecret, expiresAt };
    if (channel === 'NATIVE_APPLE') return { kind: 'app_apple', attemptId: attempt.id, nonce: ticket, expiresAt };
    const launchUrl = `${getAppBaseUrl()}/api/auth/connect/launch?ticket=${ticket}`;
    return { kind: 'app_browser', launchUrl, expiresAt };
}

function assertRedirectAllowed(uri: string | null | undefined): asserts uri is string {
    if (!uri || classifyRedirect(uri, nativeRedirectAllowlist()) !== 'allowed') {
        throw codedBadRequest('REDIRECT_URI_NOT_ALLOWED', 'That return address is not allowed.');
    }
}

/**
 * The phone's browser opens the link the app was given. That browser has no
 * session, so it is tied to the attempt here: whichever browser opens the link
 * FIRST is the only one that can bring the provider's answer back.
 */
export async function launchConnect(ticket: string): Promise<{ authorizeUrl: string; browserSecret: string } | null> {
    const browserSecret = token();
    const where = {
        ticketHash: sha256(ticket),
        // The deletion screen's own confirmation starts here too (#3881): it has
        // just signed itself out, so that browser has no session either.
        channel: { in: ['NATIVE_BROWSER', DELETION_CHANNEL] },
        browserHash: null,
        expiresAt: { gt: new Date() },
    };
    const row = await prisma.signInLinkAttempt.findFirst({ where, select: { provider: true } });
    const claimed = await prisma.signInLinkAttempt.updateMany({ where, data: { browserHash: sha256(browserSecret) } });
    if (!row || claimed.count !== 1) return null;
    return { authorizeUrl: authorizeUrl(row.provider as ConnectProvider, stateForTicket(ticket)), browserSecret };
}

// ─── The provider's answer ─────────────────────────────────────────────────

export type ConnectError = 'cancelled' | 'expired' | 'failed';
export interface ConnectReturn {
    /** NULL is the web security page. */
    redirectUri: string | null;
    result: { code: string } | { error: ConnectError } | { appleLink: AppleLinkOutcome; erasesAt: string };
}

async function recordAnswer(attemptId: string, providerAccountId: string): Promise<string | null> {
    const code = token();
    const { count } = await prisma.signInLinkAttempt.updateMany({
        where: { id: attemptId, codeHash: null, expiresAt: { gt: new Date() } },
        data: { providerAccountId, codeHash: sha256(code) },
    });
    return count === 1 ? code : null;
}

/**
 * The browser is back from the provider. Produces a code and nothing else: this
 * request carries no proof of who is signed in to Agrent.
 */
export async function answerConnectCallback(input: {
    provider: string;
    state: string;
    code: string | null;
    providerError: string | null;
    browserSecret: string | null;
}): Promise<ConnectReturn> {
    const attempt = await prisma.signInLinkAttempt.findUnique({ where: { stateHash: sha256(input.state) } });
    if (!attempt || attempt.provider !== input.provider || !attempt.browserHash) {
        return { redirectUri: null, result: { error: 'expired' } };
    }
    // Before anything else is said or spent: a stolen state, opened in another
    // browser, learns nothing and does not use the attempt up.
    if (!input.browserSecret || !sameHash(sha256(input.browserSecret), attempt.browserHash)) {
        logger.warn('sign-in-connect.browser_mismatch', { component: 'sign-in-connect', userId: attempt.userId });
        return { redirectUri: null, result: { error: 'failed' } };
    }
    if (attempt.channel === DELETION_CHANNEL) {
        const ended = await finishWebAppleConfirm(attempt, input.code, input.state);
        return { redirectUri: null, result: ended ?? { error: 'expired' } };
    }
    const allowed = attempt.redirectUri
        && classifyRedirect(attempt.redirectUri, nativeRedirectAllowlist()) === 'allowed';
    if (attempt.redirectUri && !allowed) return { redirectUri: null, result: { error: 'failed' } };
    const back = (result: ConnectReturn['result']): ConnectReturn => ({ redirectUri: attempt.redirectUri, result });

    if (attempt.codeHash || attempt.expiresAt.getTime() <= Date.now()) return back({ error: 'expired' });
    if (input.providerError || !input.code) return back({ error: input.providerError ? 'cancelled' : 'failed' });

    const subject = await resolveProviderSubject(attempt.provider as ConnectProvider, input.code, input.state);
    if (!subject) return back({ error: 'failed' });
    const code = await recordAnswer(attempt.id, subject);
    return back(code ? { code } : { error: 'expired' });
}

/** The phone's own Apple sheet. The nonce is ours, so no older token fits. */
export async function answerNativeApple(
    actor: Actor,
    input: { attemptId: string; nonce: string; identityToken: string },
): Promise<{ code: string }> {
    const attempt = await prisma.signInLinkAttempt.findFirst({
        where: {
            id: input.attemptId,
            userId: actor.userId,
            userSessionId: actor.userSessionId ?? '',
            channel: 'NATIVE_APPLE',
            codeHash: null,
            expiresAt: { gt: new Date() },
        },
        select: { id: true, ticketHash: true },
    });
    if (!attempt || !sameHash(sha256(input.nonce), attempt.ticketHash)) throw attemptInvalid();

    if (!appleSignInConfigured('native')) {
        throw codedBadRequest('SIGN_IN_METHOD_UNAVAILABLE', 'This way to sign in is not available here.');
    }
    const verified = await verifyAppleIdentityToken({
        identityToken: input.identityToken,
        rawNonce: input.nonce,
        flow: 'native',
    });
    if (!verified.ok) {
        throw codedBadRequest('PROVIDER_ANSWER_INVALID', 'Apple’s answer could not be verified. Try again.');
    }
    const code = await recordAnswer(attempt.id, verified.identity.appleUserId);
    if (!code) throw attemptInvalid();
    return { code };
}

// ─── Finishing ─────────────────────────────────────────────────────────────

const attemptInvalid = () =>
    codedBadRequest('CONNECT_ATTEMPT_INVALID', 'That request expired. Start again.');
const alreadyConnected = () =>
    codedConflict('PROVIDER_ALREADY_CONNECTED', 'Your account already has this way to sign in.');

export interface ConnectOutcome {
    provider: ConnectProvider;
    outcome: 'connected' | 'moved' | 'already_connected';
    /** When the emptied account is erased. Only with `moved`. */
    otherAccountErasesAt: string | null;
}

export async function completeConnect(
    actor: Actor,
    input: { code: string; move: boolean },
): Promise<ConnectOutcome> {
    const attempt = await prisma.signInLinkAttempt.findUnique({ where: { codeHash: sha256(input.code) } });
    // One answer for unknown, expired, another person's and another session's.
    if (
        !attempt?.providerAccountId
        || attempt.userId !== actor.userId
        || !actor.userSessionId
        || attempt.userSessionId !== actor.userSessionId
        || attempt.expiresAt.getTime() <= Date.now()
    ) {
        throw attemptInvalid();
    }
    const provider = attempt.provider as ConnectProvider;
    const identity = {
        provider_providerAccountId: { provider, providerAccountId: attempt.providerAccountId },
    };
    const mine = actor.userId;

    let done: { outcome: ConnectOutcome['outcome']; closed: string | null; erasesAt: string | null };
    try {
        done = await prisma.$transaction(async (tx) => {
            const seen = await tx.account.findUnique({ where: identity, select: { userId: true } });
            await lockUserRows(tx, seen && seen.userId !== mine ? [mine, seen.userId] : [mine]);
            // Read again now that nobody can move it: a second tab may have.
            const owner = await tx.account.findUnique({ where: identity, select: { id: true, userId: true } });
            if (owner?.userId === mine) return { outcome: 'already_connected' as const, closed: null, erasesAt: null };
            if (owner?.userId !== seen?.userId) throw conflict();

            await assertAccountMayChange(tx, mine);
            // Single use, in the transaction that uses it: a refusal below
            // rolls this back, so «move it?» can be answered with the same code.
            const spent = await tx.signInLinkAttempt.updateMany({
                where: { id: attempt.id, consumedAt: null },
                data: { consumedAt: new Date() },
            });
            if (spent.count !== 1) throw attemptInvalid();
            const held = await tx.account.findFirst({ where: { userId: mine, provider }, select: { id: true } });
            if (held) throw alreadyConnected();

            if (!owner) {
                await tx.account.create({
                    data: { userId: mine, type: 'oauth', provider, providerAccountId: attempt.providerAccountId! },
                });
                return { outcome: 'connected' as const, closed: null, erasesAt: null };
            }

            await assertMovable(tx, owner.userId, input.move);
            await tx.account.update({ where: { id: owner.id }, data: { userId: mine } });
            // The other account may have been leaving already, with Apple still to
            // be asked to end this very link. It is this account's way in now.
            if (provider === 'apple') await keepAppleLinkOnTx(tx, owner.userId);
            const closing = await requestAccountDeletionOnTx(tx, owner.userId, 'SELF');
            // Already leaving means the request above ended nothing.
            await tx.userSession.updateMany({
                where: { userId: owner.userId, revokedAt: null },
                data: { revokedAt: new Date(), revokedReason: 'account:sign-in-moved' },
            });
            return { outcome: 'moved' as const, closed: owner.userId, erasesAt: closing.erasesAt };
        });
    } catch (err) {
        // Somebody signed in with this identity for the first time meanwhile.
        if ((err as { code?: string })?.code === 'P2002') throw conflict();
        throw err;
    }

    if (done.outcome !== 'already_connected') {
        if (done.closed) await invalidateDeletionPendingCache(done.closed);
        await record(done.closed ? 'SIGN_IN_METHOD_MOVED' : 'SIGN_IN_METHOD_CONNECTED', mine, {
            provider, channel: attempt.channel, ...(done.closed ? { closedUserId: done.closed } : {}),
        });
        await sendSignInMethodEmail(mine, 'connected', provider);
        if (done.closed) await sendAccountClosedEmail(done.closed, provider, done.erasesAt);
    }
    return { provider, outcome: done.outcome, otherAccountErasesAt: done.erasesAt };
}

const conflict = () =>
    codedConflict('CONNECT_CONFLICT', 'This changed while you were connecting it. Start again.');

/** The identity belongs to another account. Refuse, ask, or let it move. */
async function assertMovable(tx: PrismaTx, otherUserId: string, move: boolean): Promise<void> {
    const other = await tx.user.findUnique({
        where: { id: otherUserId },
        select: { suspendedAt: true, terminatedAt: true, deletionRequestedAt: true, deletionRequestedBy: true },
    });
    // A sanction stays on the identity it was given to.
    const sanctioned = !other || other.suspendedAt || other.terminatedAt
        || (other.deletionRequestedAt && other.deletionRequestedBy === 'MODERATION');
    if (sanctioned) {
        throw codedForbidden('IDENTITY_NOT_MOVABLE', 'This sign-in belongs to an account that cannot be changed.');
    }
    if (!(await isAccountEmpty(tx, otherUserId))) {
        throw codedConflict('IDENTITY_ON_ACTIVE_ACCOUNT', 'This sign-in belongs to another account that is in use.');
    }
    // Whoever sent it is still waiting for that address, and closing the account
    // would leave the invitation with nobody to accept it.
    if (await hasPendingInvitation(tx, otherUserId)) {
        throw codedConflict('IDENTITY_HAS_INVITATION', 'An invitation is waiting for that account’s address.');
    }
    if (!move) {
        throw codedConflict('IDENTITY_ON_EMPTY_ACCOUNT', 'This sign-in belongs to another, empty account. Move it here?');
    }
}

// ─── Removing ──────────────────────────────────────────────────────────────

/** Throws unless the person could still sign in. Run with the row locked. */
export async function assertWayInRemains(tx: PrismaTx, userId: string): Promise<void> {
    if (canStillSignIn(await waysIn(tx, userId))) return;
    throw codedConflict('LAST_SIGN_IN_METHOD', 'This is your only way to sign in. Add another one first.');
}

/**
 * Remove a provider. Every OTHER session ends: whoever could sign in that way
 * may be signed in now, and this list cannot say which session they opened.
 */
export async function disconnectProvider(
    actor: Actor,
    provider: SignInProvider,
): Promise<{ sessionsRevoked: number }> {
    const userSessionId = await assertRecentSignIn(actor);
    const revoked = await prisma.$transaction(async (tx) => {
        await lockUserRow(tx, actor.userId);
        const { count } = await tx.account.deleteMany({ where: { userId: actor.userId, provider } });
        if (count === 0) {
            throw codedNotFound('SIGN_IN_METHOD_NOT_FOUND', 'Your account does not have this way to sign in.');
        }
        await assertWayInRemains(tx, actor.userId);
        const sessions = await tx.userSession.updateMany({
            where: { userId: actor.userId, revokedAt: null, sessionId: { not: userSessionId } },
            data: { revokedAt: new Date(), revokedReason: 'user:sign-in-method-removed' },
        });
        return sessions.count;
    });
    await record('SIGN_IN_METHOD_DISCONNECTED', actor.userId, { provider });
    await sendSignInMethodEmail(actor.userId, 'disconnected', provider);
    return { sessionsRevoked: revoked };
}

/** After the commit and best effort: the change has already happened. */
async function record(
    action: 'SIGN_IN_METHOD_CONNECTED' | 'SIGN_IN_METHOD_MOVED' | 'SIGN_IN_METHOD_DISCONNECTED',
    userId: string,
    detailsJson: Record<string, string>,
): Promise<void> {
    logger.info('sign-in-methods.changed', { component: 'sign-in-methods', action, userId, ...detailsJson });
    try {
        await appendPlatformAuditEntry({
            scope: 'account', action, actorUserId: userId, actorType: 'USER', detailsJson,
        });
    } catch (err) {
        logger.error('sign-in-methods.audit_append_failed', {
            component: 'sign-in-methods', action, userId, error: err instanceof Error ? err.message : String(err),
        });
    }
}
