/**
 * Adding, moving and removing Google and Apple (#3741), against a real
 * database, with the providers' REAL signature checks: only the network is
 * replaced (their key set and token endpoint). Each refusal sits beside the
 * same act done right.
 */
jest.mock('@/lib/auth/app-base-url', () => ({ getAppBaseUrl: () => 'https://app.agrent.test' }));

const keys: { set?: (...a: unknown[]) => unknown } = {};
jest.mock('jose', () => ({
    ...jest.requireActual('jose'),
    createRemoteJWKSet: () => (...args: unknown[]) => keys.set!(...args),
}));

import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';

import { contentColumns, isAccountEmpty } from '@/app-layer/usecases/empty-account';
import { listPasskeys, removePasskey } from '@/app-layer/usecases/passkeys';
import {
    answerConnectCallback,
    answerNativeApple,
    completeConnect,
    disconnectProvider,
    launchConnect,
    listSignInMethods,
    startConnect,
    type Actor,
} from '@/app-layer/usecases/sign-in-methods';
import { requestAccountDeletion } from '@/app-layer/usecases/account-erasure';
import { verifyPlatformChain } from '@/lib/audit/platform-audit-writer';
import { StubEmailProvider, setEmailProvider } from '@/lib/mailer';
import { hashForLookup } from '@/lib/security/encryption';

import { DB_AVAILABLE, DB_URL } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const APP_REDIRECT = 'bg.agrent.test:/oauth';
const ENV = {
    AUTH_SECRET: 'test-secret-for-sign-in-connect-0123456789', // pragma: allowlist secret -- made-up value for this test
    NEXTAUTH_URL: 'https://app.agrent.test',
    GOOGLE_CLIENT_ID: 'google-client',
    GOOGLE_CLIENT_SECRET: 'google-secret',
    APPLE_BUNDLE_ID: 'bg.agrent.app.test',
    APPLE_SERVICES_ID: 'bg.agrent.web.test',
    APPLE_TEAM_ID: 'TEAM',
    APPLE_KEY_ID: 'KEY',
    APPLE_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'P-256' })
        .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    NATIVE_AUTH_REDIRECT_ALLOWLIST: APP_REDIRECT,
    AUTH_CREDENTIALS_UI_HIDDEN: '1',
};

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
const mail = new StubEmailProvider();
const users: string[] = [];
const tenants: string[] = [];

async function person(over: Record<string, unknown> = {}): Promise<Actor & { userSessionId: string }> {
    const userId = `u-3741-${randomUUID()}`;
    const email = `${userId}@example.test`;
    users.push(userId);
    await prisma.user.create({
        data: { id: userId, email, emailHash: hashForLookup(email), emailVerified: new Date(), ...over },
    });
    return { userId, userSessionId: await session(userId) };
}

async function session(userId: string, minutesOld = 0): Promise<string> {
    const sessionId = randomUUID();
    await prisma.userSession.create({
        data: {
            sessionId, userId,
            createdAt: new Date(Date.now() - minutesOld * 60_000),
            expiresAt: new Date(Date.now() + 86_400_000),
        },
    });
    return sessionId;
}

const link = (userId: string, provider: string, sub: string = randomUUID()) =>
    prisma.account.create({ data: { userId, type: 'oauth', provider, providerAccountId: sub } });

const ownerOf = async (provider: string, sub: string) =>
    (await prisma.account.findUnique({
        where: { provider_providerAccountId: { provider, providerAccountId: sub } },
    }))?.userId ?? null;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function idToken(iss: string, aud: string, sub: string, nonce: string) {
    return new SignJWT({ nonce })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(iss).setAudience(aud).setSubject(sub).setIssuedAt().setExpirationTime('5m')
        .sign(privateKey);
}
const appleToken = (sub: string, rawNonce: string) =>
    idToken('https://appleid.apple.com', ENV.APPLE_BUNDLE_ID, sub, sha(rawNonce));

/** The phone's Apple sheet, up to the one-time code. */
async function appleCode(actor: Actor, sub: string): Promise<string> {
    const started = await startConnect(actor, { provider: 'apple', client: 'app' });
    if (started.kind !== 'app_apple') throw new Error('kind');
    const { attemptId, nonce } = started;
    return (await answerNativeApple(actor, { attemptId, nonce, identityToken: await appleToken(sub, nonce) })).code;
}

/** The provider's token endpoint, answering for one identity. */
function providerAnswers(sub: string, over: { nonce?: string } = {}) {
    const calls: URLSearchParams[] = [];
    const spy = jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const body = new URLSearchParams(String((init as RequestInit).body));
        calls.push(body);
        const google = String(url).includes('google');
        return new Response(JSON.stringify({
            id_token: await idToken(
                google ? 'https://accounts.google.com' : 'https://appleid.apple.com',
                google ? ENV.GOOGLE_CLIENT_ID : ENV.APPLE_SERVICES_ID,
                sub,
                over.nonce ?? body.get('code')!.replace(/^nonce:/, ''),
            ),
        }), { status: 200 });
    });
    return { calls, spy };
}

/** What the browser carries back: the authorize URL's state, and the nonce as the "code". */
function fromAuthorize(authorizeUrl: string) {
    const q = new URL(authorizeUrl).searchParams;
    return { state: q.get('state')!, code: `nonce:${q.get('nonce')}`, challenge: q.get('code_challenge')! };
}

async function webCode(actor: Actor, provider: 'google' | 'apple', sub: string): Promise<string> {
    const started = await startConnect(actor, { provider, client: 'web' });
    if (started.kind !== 'web') throw new Error('kind');
    const { state, code } = fromAuthorize(started.authorizeUrl);
    providerAnswers(sub);
    const back = await answerConnectCallback({
        provider, state, code, providerError: null, browserSecret: started.browserSecret,
    });
    if (!('code' in back.result)) throw new Error(JSON.stringify(back.result));
    return back.result.code;
}

const refusal = (code: string) => expect.objectContaining({ code });

describeFn('sign-in methods (#3741)', () => {
    const before: Record<string, string | undefined> = {};

    beforeAll(async () => {
        for (const [k, v] of Object.entries(ENV)) {
            before[k] = process.env[k];
            process.env[k] = v;
        }
        const pair = await generateKeyPair('RS256', { extractable: true });
        privateKey = pair.privateKey;
        const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
        keys.set = createLocalJWKSet({ keys: [jwk] }) as unknown as typeof keys.set;
        setEmailProvider(mail);
        await prisma.$connect();
    });

    afterEach(() => jest.restoreAllMocks());

    afterAll(async () => {
        for (const [k, v] of Object.entries(before)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await prisma.exchangeListing.deleteMany({ where: { sellerUserId: { in: users } } });
        await prisma.tenantMembership.deleteMany({ where: { tenantId: { in: tenants }, role: { not: 'OWNER' } } });
        await prisma.user.deleteMany({ where: { id: { in: users } } }).catch(() => undefined);
        await prisma.$disconnect();
    });

    describe('connecting', () => {
        it('attaches the Apple identity the phone proved, and nothing before the last step', async () => {
            const me = await person();
            const sub = randomUUID();
            const code = await appleCode(me, sub);
            expect(await ownerOf('apple', sub)).toBeNull();

            const done = await completeConnect(me, { code, move: false });
            expect(done).toEqual({ provider: 'apple', outcome: 'connected', otherAccountErasesAt: null });
            expect(await ownerOf('apple', sub)).toBe(me.userId);
            // Connecting signs nobody out.
            expect(await prisma.userSession.count({ where: { userId: me.userId, revokedAt: null } })).toBe(1);
        });

        it.each(['google', 'apple'] as const)('attaches %s from the web', async (provider) => {
            const me = await person();
            const sub = randomUUID();
            const code = await webCode(me, provider, sub);
            await completeConnect(me, { code, move: false });
            expect(await ownerOf(provider, sub)).toBe(me.userId);
        });

        it('attaches Google from the phone: one opening, back to the app', async () => {
            const me = await person();
            const sub = randomUUID();
            const started = await startConnect(me, { provider: 'google', client: 'app', redirectUri: APP_REDIRECT });
            if (started.kind !== 'app_browser') throw new Error('kind');
            const ticket = new URL(started.launchUrl).searchParams.get('ticket')!;
            const opened = await launchConnect(ticket);
            expect(await launchConnect(ticket)).toBeNull();

            const { state, code, challenge } = fromAuthorize(opened!.authorizeUrl);
            const { calls } = providerAnswers(sub);
            const back = await answerConnectCallback({
                provider: 'google', state, code, providerError: null, browserSecret: opened!.browserSecret,
            });
            expect(back.redirectUri).toBe(APP_REDIRECT);
            // PKCE: the verifier sent is the one the challenge was made from.
            expect(createHash('sha256').update(calls[0].get('code_verifier')!).digest('base64url')).toBe(challenge);
            await completeConnect(me, { code: (back.result as { code: string }).code, move: false });
            expect(await ownerOf('google', sub)).toBe(me.userId);
        });

        it('a lost answer is safe to retry, and nobody else can use the spent code', async () => {
            const me = await person();
            const code = await appleCode(me, randomUUID());
            await completeConnect(me, { code, move: false });
            await expect(completeConnect(me, { code, move: false })).resolves.toMatchObject({ outcome: 'already_connected' });
            await disconnectAnyway(me.userId);
            await expect(completeConnect(me, { code, move: false })).rejects.toEqual(refusal('CONNECT_ATTEMPT_INVALID'));
        });
        const disconnectAnyway = (userId: string) => prisma.account.deleteMany({ where: { userId } });

        it('stores no raw secret and refuses an address nobody proved', async () => {
            const me = await person();
            const started = await startConnect(me, { provider: 'apple', client: 'app' });
            const row = await prisma.signInLinkAttempt.findFirst({ where: { userId: me.userId } });
            expect(JSON.stringify(row)).not.toContain((started as { nonce: string }).nonce);

            const unproven = await person({ emailVerified: null });
            await expect(startConnect(unproven, { provider: 'apple', client: 'app' }))
                .rejects.toEqual(refusal('ADDRESS_NOT_PROVEN'));
        });
    });

    describe('the two proofs', () => {
        it('wants a recent sign-in, for connecting and for removing', async () => {
            const me = await person();
            const old = { userId: me.userId, userSessionId: await session(me.userId, 16) };
            for (const actor of [old, { ...me, userSessionId: null }, { ...me, userSessionId: randomUUID() }]) {
                await expect(startConnect(actor, { provider: 'apple', client: 'app' }))
                    .rejects.toEqual(refusal('RECENT_SIGN_IN_REQUIRED'));
                await expect(disconnectProvider(actor, 'google')).rejects.toEqual(refusal('RECENT_SIGN_IN_REQUIRED'));
            }
            expect((await listSignInMethods(old)).signedInRecently).toBe(false);
            expect((await listSignInMethods(me)).signedInRecently).toBe(true);
        });

        it("another person's session cannot spend the code, and neither can my other device", async () => {
            const me = await person();
            const thief = await person();
            const sub = randomUUID();
            const code = await appleCode(me, sub);
            const mine2 = { userId: me.userId, userSessionId: await session(me.userId) };
            for (const actor of [thief, mine2]) {
                await expect(completeConnect(actor, { code, move: true }))
                    .rejects.toEqual(refusal('CONNECT_ATTEMPT_INVALID'));
            }
            expect(await ownerOf('apple', sub)).toBeNull();
            await expect(completeConnect(me, { code, move: false })).resolves.toMatchObject({ outcome: 'connected' });
        });

        it('a stolen state is worth nothing in another browser, and does not use the attempt up', async () => {
            const me = await person();
            const sub = randomUUID();
            const started = await startConnect(me, { provider: 'google', client: 'web' });
            if (started.kind !== 'web') throw new Error('kind');
            const { state, code } = fromAuthorize(started.authorizeUrl);
            const { spy } = providerAnswers(sub);
            for (const browserSecret of [null, 'planted']) {
                const back = await answerConnectCallback({ provider: 'google', state, code, providerError: null, browserSecret });
                expect(back).toEqual({ redirectUri: null, result: { error: 'failed' } });
            }
            expect(spy).not.toHaveBeenCalled();

            const mine = { provider: 'google', state, code, providerError: null, browserSecret: started.browserSecret };
            expect((await answerConnectCallback(mine)).result).toHaveProperty('code');
            // Answered once.
            expect((await answerConnectCallback(mine)).result).toEqual({ error: 'expired' });
        });

        it('refuses a provider answer made for another request', async () => {
            const me = await person();
            const started = await startConnect(me, { provider: 'google', client: 'web' });
            if (started.kind !== 'web') throw new Error('kind');
            const { state, code } = fromAuthorize(started.authorizeUrl);
            providerAnswers(randomUUID(), { nonce: 'from-another-request' });
            const back = await answerConnectCallback({
                provider: 'google', state, code, providerError: null, browserSecret: started.browserSecret,
            });
            expect(back.result).toEqual({ error: 'failed' });
        });

        it("refuses a replayed Apple token, another attempt's nonce, and a nonce of the caller's own", async () => {
            const me = await person();
            const sub = randomUUID();
            const first = await startConnect(me, { provider: 'apple', client: 'app' });
            const second = await startConnect(me, { provider: 'apple', client: 'app' });
            if (first.kind !== 'app_apple' || second.kind !== 'app_apple') throw new Error('kind');
            const token = await appleToken(sub, first.nonce);

            // The token of attempt one, offered to attempt two either way round.
            await expect(answerNativeApple(me, { attemptId: second.attemptId, nonce: first.nonce, identityToken: token }))
                .rejects.toEqual(refusal('CONNECT_ATTEMPT_INVALID'));
            await expect(answerNativeApple(me, { attemptId: second.attemptId, nonce: second.nonce, identityToken: token }))
                .rejects.toEqual(refusal('PROVIDER_ANSWER_INVALID'));
            const own = randomBytes(16).toString('hex');
            await expect(answerNativeApple(me, {
                attemptId: second.attemptId, nonce: own, identityToken: await appleToken(sub, own),
            })).rejects.toEqual(refusal('CONNECT_ATTEMPT_INVALID'));

            const good = { attemptId: first.attemptId, nonce: first.nonce, identityToken: token };
            await expect(answerNativeApple(me, good)).resolves.toHaveProperty('code');
            await expect(answerNativeApple(me, good)).rejects.toEqual(refusal('CONNECT_ATTEMPT_INVALID'));
        });

        it('expires', async () => {
            const me = await person();
            const code = await appleCode(me, randomUUID());
            await prisma.signInLinkAttempt.updateMany({ where: { userId: me.userId }, data: { expiresAt: new Date(0) } });
            await expect(completeConnect(me, { code, move: false })).rejects.toEqual(refusal('CONNECT_ATTEMPT_INVALID'));
        });

        it('returns only to an allowlisted app address', async () => {
            const me = await person();
            await expect(startConnect(me, { provider: 'google', client: 'app', redirectUri: 'https://evil.test/' }))
                .rejects.toEqual(refusal('REDIRECT_URI_NOT_ALLOWED'));
        });
    });

    describe('moving from an empty account', () => {
        it('asks first, then moves the identity and closes the empty account through the erasure', async () => {
            const me = await person();
            const stray = await person({ isPrivateRelay: true });
            const sub = randomUUID();
            await link(stray.userId, 'apple', sub);
            const code = await appleCode(me, sub);

            await expect(completeConnect(me, { code, move: false })).rejects.toEqual(refusal('IDENTITY_ON_EMPTY_ACCOUNT'));
            expect(await ownerOf('apple', sub)).toBe(stray.userId);

            const done = await completeConnect(me, { code, move: true });
            expect(done.outcome).toBe('moved');
            expect(await ownerOf('apple', sub)).toBe(me.userId);
            const closed = await prisma.user.findUniqueOrThrow({ where: { id: stray.userId } });
            // Closed and waiting for the ordinary sweep, not deleted.
            expect(closed.deletionRequestedAt).not.toBeNull();
            expect(closed.deletionRequestedBy).toBe('SELF');
            expect(closed.pseudonymisedAt).toBeNull();
            expect(done.otherAccountErasesAt).toBe(
                new Date(closed.deletionRequestedAt!.getTime() + 30 * 86_400_000).toISOString(),
            );
            expect(await prisma.userSession.count({ where: { userId: stray.userId, revokedAt: null } })).toBe(0);

            const told = mail.sentMessages.filter((m) => m.to === `${stray.userId}@example.test`);
            expect(told).toHaveLength(1);
            // The reader's language, a readable date.
            expect(told[0].text).toMatch(/ще бъде изтрит на \d{1,2} \p{L}+ 20\d\d/u);

            const entry = await prisma.platformAuditLog.findFirstOrThrow({
                where: { scope: 'account', actorUserId: me.userId },
            });
            expect(entry.action).toBe('SIGN_IN_METHOD_MOVED');
            expect(JSON.stringify(entry.detailsJson)).not.toContain(sub);
            expect((await verifyPlatformChain('account')).intact).toBe(true);
        });

        it.each(['farm', 'left farm', 'listing', 'message', 'report', 'photo'])(
            'refuses when the other account has a %s, whatever the person agrees to',
            async (what) => {
                const me = await person();
                const other = await person(what === 'photo' ? { image: '/api/account/avatar/x' } : {});
                const sub = randomUUID();
                await link(other.userId, 'apple', sub);
                await give(what, other.userId);

                const code = await appleCode(me, sub);
                await expect(completeConnect(me, { code, move: true }))
                    .rejects.toEqual(refusal('IDENTITY_ON_ACTIVE_ACCOUNT'));
                expect(await ownerOf('apple', sub)).toBe(other.userId);
                const untouched = await prisma.user.findUniqueOrThrow({ where: { id: other.userId } });
                expect(untouched.deletionRequestedAt).toBeNull();
            },
        );

        async function give(what: string, userId: string) {
            if (what === 'photo') return;
            if (what === 'message') {
                const c = await prisma.conversation.create({ data: { initiatedByUserId: userId } });
                await prisma.directMessage.create({ data: { conversationId: c.id, senderUserId: userId, body: 'x' } });
                return;
            }
            if (what === 'report') {
                await prisma.contentReport.create({
                    data: { subjectKind: 'LISTING', subjectId: 'x', reasonCode: 'OTHER', reporterUserId: userId },
                });
                return;
            }
            const slug = `t-3741-${randomUUID()}`;
            const tenant = await prisma.tenant.create({ data: { name: slug, slug } });
            tenants.push(tenant.id);
            if (what === 'listing') {
                await prisma.exchangeListing.create({
                    data: {
                        sellerTenantId: tenant.id, sellerUserId: userId, side: 'SELL', commodity: 'wheat',
                        quantityTonnes: 1, regionCode: 'x', regionName: 'x', lat: 42, lon: 25,
                    },
                });
                return;
            }
            await prisma.tenantMembership.create({
                data: { tenantId: tenant.id, userId, role: 'EDITOR', status: what === 'farm' ? 'ACTIVE' : 'REMOVED' },
            });
        }

        it.each(['tenantInvite', 'orgInvite'] as const)(
            'refuses while an invitation waits for the other address (%s), and not once it is over',
            async (kind) => {
                const me = await person();
                const stray = await person();
                const sub = randomUUID();
                await link(stray.userId, 'apple', sub);
                const slug = `t-3741-${randomUUID()}`;
                const base = {
                    // As typed by the inviter: the case differs from the account's.
                    email: `${stray.userId}@example.test`.toUpperCase(),
                    token: randomUUID(), invitedById: me.userId, expiresAt: new Date(Date.now() + 86_400_000),
                };
                const over = { expired: { expiresAt: new Date(0) }, withdrawn: { revokedAt: new Date() } };
                let end: (data: object) => Promise<unknown>;
                let clean: () => Promise<unknown>;
                if (kind === 'tenantInvite') {
                    const farm = await prisma.tenant.create({ data: { name: slug, slug } });
                    const row = await prisma.tenantInvite.create({ data: { ...base, tenantId: farm.id } });
                    end = (data) => prisma.tenantInvite.update({ where: { id: row.id }, data });
                    clean = () => prisma.tenantInvite.delete({ where: { id: row.id } });
                } else {
                    const org = await prisma.organization.create({ data: { name: slug, slug } });
                    const row = await prisma.orgInvite.create({ data: { ...base, organizationId: org.id } });
                    end = (data) => prisma.orgInvite.update({ where: { id: row.id }, data });
                    clean = () => prisma.organization.delete({ where: { id: org.id } });
                }

                const code = await appleCode(me, sub);
                for (const move of [false, true]) {
                    await expect(completeConnect(me, { code, move })).rejects.toEqual(refusal('IDENTITY_HAS_INVITATION'));
                }
                expect(await ownerOf('apple', sub)).toBe(stray.userId);

                await end(over.expired);
                await expect(completeConnect(me, { code, move: false })).rejects.toEqual(refusal('IDENTITY_ON_EMPTY_ACCOUNT'));
                await end({ ...over.withdrawn, expiresAt: base.expiresAt });
                await expect(completeConnect(me, { code, move: true })).resolves.toMatchObject({ outcome: 'moved' });
                await clean();
            },
        );

        it.each([
            ['suspended', { suspendedAt: new Date() }],
            ['closed by moderation', { deletionRequestedAt: new Date(), deletionRequestedBy: 'MODERATION' }],
        ])('a sanction stays on its identity: %s', async (_what, state) => {
            const me = await person();
            const other = await person(state);
            const sub = randomUUID();
            await link(other.userId, 'apple', sub);
            const code = await appleCode(me, sub);
            await expect(completeConnect(me, { code, move: true })).rejects.toEqual(refusal('IDENTITY_NOT_MOVABLE'));
            expect(await ownerOf('apple', sub)).toBe(other.userId);
        });

        it('an empty account its owner already asked to delete can still give the identity up', async () => {
            const me = await person();
            const stray = await person();
            const sub = randomUUID();
            await link(stray.userId, 'apple', sub);
            await requestAccountDeletion(stray.userId);
            const code = await appleCode(me, sub);
            await expect(completeConnect(me, { code, move: true })).resolves.toMatchObject({ outcome: 'moved' });
        });

        // #3881: the leaving account may still have Apple to ask again, and that
        // would end the link which is MY way in from now on.
        it('an Apple link still waiting to be ended is left alone once it is mine', async () => {
            const me = await person();
            const stray = await person();
            const sub = randomUUID();
            await link(stray.userId, 'apple', sub);
            await requestAccountDeletion(stray.userId);
            await prisma.appleLinkRevocation.create({
                data: { userId: stray.userId, clientId: 'made-up', refreshTokenEncrypted: 'v1:made-up', lastAttemptAt: new Date() },
            });
            const code = await appleCode(me, sub);
            await expect(completeConnect(me, { code, move: false })).rejects.toEqual(refusal('IDENTITY_ON_EMPTY_ACCOUNT'));
            expect(await prisma.appleLinkRevocation.count({ where: { userId: stray.userId } })).toBe(1);
            await expect(completeConnect(me, { code, move: true })).resolves.toMatchObject({ outcome: 'moved' });
            expect(await prisma.appleLinkRevocation.count({ where: { userId: stray.userId } })).toBe(0);
        });

        it.each([
            ['suspended', { suspendedAt: new Date() }, 'ACCOUNT_SUSPENDED'],
            ['leaving', { deletionRequestedAt: new Date() }, 'ACCOUNT_DELETION_PENDING'],
        ])('MY account, %s after I started, takes nothing', async (_what, state, code) => {
            const me = await person();
            const sub = randomUUID();
            const answer = await appleCode(me, sub);
            await prisma.user.update({ where: { id: me.userId }, data: state });
            await expect(completeConnect(me, { code: answer, move: true })).rejects.toEqual(refusal(code));
            expect(await ownerOf('apple', sub)).toBeNull();
        });

        it('the emptiness question covers the whole registry and runs', async () => {
            const columns = contentColumns();
            console.log(`[empty-account] ${columns.length} person columns count as content`);
            expect(columns.length).toBeGreaterThan(60);
            const me = await person();
            await expect(prisma.$transaction((tx) => isAccountEmpty(tx as never, me.userId))).resolves.toBe(true);
        });
    });

    describe('two tabs', () => {
        it('two identities at once: one is attached, the other told so', async () => {
            const me = await person();
            const a = await appleCode(me, randomUUID());
            const b = await appleCode(me, randomUUID());
            const results = await Promise.allSettled([a, b].map((code) => completeConnect(me, { code, move: false })));
            expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
            expect(results.find((r) => r.status === 'rejected')).toMatchObject({
                reason: refusal('PROVIDER_ALREADY_CONNECTED'),
            });
            expect(await prisma.account.count({ where: { userId: me.userId } })).toBe(1);
        });

        it('two people moving the same identity: it lands on exactly one', async () => {
            const [x, y, stray] = [await person(), await person(), await person()];
            const sub = randomUUID();
            await link(stray.userId, 'apple', sub);
            const codes = [await appleCode(x, sub), await appleCode(y, sub)];
            const results = await Promise.allSettled([
                completeConnect(x, { code: codes[0], move: true }),
                completeConnect(y, { code: codes[1], move: true }),
            ]);
            const won = results.filter((r) => r.status === 'fulfilled');
            expect(won.length).toBeGreaterThanOrEqual(1);
            expect([x.userId, y.userId]).toContain(await ownerOf('apple', sub));
            expect(await prisma.account.count({ where: { providerAccountId: sub } })).toBe(1);
        });
    });

    describe('removing', () => {
        it('refuses the last way in; with another one, removes it and signs the other devices out', async () => {
            const me = await person();
            await link(me.userId, 'google');
            await expect(disconnectProvider(me, 'google')).rejects.toEqual(refusal('LAST_SIGN_IN_METHOD'));
            expect(await prisma.account.count({ where: { userId: me.userId } })).toBe(1);

            await link(me.userId, 'apple');
            await session(me.userId);
            await expect(disconnectProvider(me, 'google')).resolves.toEqual({ sessionsRevoked: 1 });
            const live = await prisma.userSession.findMany({ where: { userId: me.userId, revokedAt: null } });
            expect(live.map((s) => s.sessionId)).toEqual([me.userSessionId]);
            await expect(disconnectProvider(me, 'google')).rejects.toEqual(refusal('SIGN_IN_METHOD_NOT_FOUND'));
        });

        it('Microsoft and a hidden password keep nobody in', async () => {
            const me = await person({ passwordHash: 'x' });
            await link(me.userId, 'google');
            await link(me.userId, 'microsoft-entra-id');
            await expect(disconnectProvider(me, 'google')).rejects.toEqual(refusal('LAST_SIGN_IN_METHOD'));
            const { methods } = await listSignInMethods(me);
            expect(methods.map((m) => [m.provider, m.connected, m.canDisconnect])).toEqual([
                ['google', true, false], ['apple', false, false], ['microsoft-entra-id', true, true],
            ]);
            process.env.AUTH_CREDENTIALS_UI_HIDDEN = '0';
            await expect(disconnectProvider(me, 'google')).resolves.toBeDefined();
            process.env.AUTH_CREDENTIALS_UI_HIDDEN = '1';
        });

        it('the last passkey and the last provider cannot both go, from two tabs', async () => {
            const me = await person();
            await link(me.userId, 'google');
            const key = await prisma.passkeyCredential.create({
                data: { userId: me.userId, credentialId: randomUUID(), publicKey: Buffer.from('x'), deviceType: 'multiDevice' },
            });
            const results = await Promise.allSettled([
                disconnectProvider(me, 'google'),
                removePasskey(me.userId, key.id),
            ]);
            expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
            expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: refusal('LAST_SIGN_IN_METHOD') });
            const left = (await listPasskeys(me.userId)).length + (await prisma.account.count({ where: { userId: me.userId } }));
            expect(left).toBe(1);
        });
    });
});
