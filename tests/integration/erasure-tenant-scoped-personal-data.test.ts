/**
 * Erasure reaches the TENANT-SCOPED personal data (2026-12-22).
 *
 * The tenantless registry was the whole of erasure until this change, and a
 * person's assistant conversations, sessions, device tokens, e-mail outbox rows
 * and AI usage attribution all sat on tenant-scoped tables it never looked at.
 *
 * Two people are seeded with the same set of rows. The first is erased; every
 * assertion that their rows are gone is paired with one that the second
 * person's identical rows are untouched, because an erasure that deleted
 * everything would satisfy the first half alone.
 *
 * The DELETE_ROW population is DRIVEN by `TENANT_SCOPED_PERSONAL_DATA`: the
 * seeders below must cover exactly that set, so a model added to the registry
 * with no seeder fails here rather than going unexercised.
 *
 * The address-keyed deletes are probed with look-alike survivors: `a_b@x`,
 * `a.b@x`, `axb@x` and an address containing `%`. `_` and `%` are ILIKE
 * wildcards, so an insensitive match would delete the survivors too.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { eraseDue } from '../helpers/erase-due';
import { exportPersonalData } from '@/app-layer/usecases/personal-data-export';
import { appendPlatformAuditEntry, verifyPlatformChain } from '@/lib/audit/platform-audit-writer';
import { runInTenantContext } from '@/lib/db-context';
import { encryptField, hashForLookup } from '@/lib/security/encryption';
import { TENANT_SCOPED_PERSONAL_DATA } from '@/lib/privacy/personal-data-registry';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SFX = randomUUID().slice(0, 8);
const tenantId = `t-erase-ts-${SFX}`;
const made = { users: [] as string[] };

/** The erased person's address, with `_` — an ILIKE wildcard. */
const ERASED_EMAIL = `a_b-${SFX}@example.test`;

interface Person { userId: string; email: string; label: string }

async function mkUser(label: string, email: string): Promise<Person> {
    const userId = `u-erase-ts-${label}-${SFX}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "User"("id","emailEncrypted","emailHash","nameEncrypted","updatedAt")
         VALUES ($1,$2,$3,$4,NOW())`,
        userId, encryptField(email), hashForLookup(email), encryptField(`Person ${label}`),
    );
    made.users.push(userId);
    return { userId, email, label };
}

const tenantCtx = (userId: string) =>
    ({ userId, tenantId, requestId: `r-${randomUUID()}`, role: 'EDITOR' }) as never;

let taskId = '';
let threadId = '';
let providerId = '';
let orgId = '';

/** One seeder per DELETE_ROW model; returns the row id. */
const SEEDERS: Record<string, (p: Person) => Promise<string>> = {
    AssistantConversation: async (p) => {
        // Through the ENCRYPTING client, so the turn is stored as the app
        // stores it and the export has something real to decrypt.
        return runInTenantContext(tenantCtx(p.userId), async (tx) => {
            const c = await tx.assistantConversation.create({ data: { tenantId, userId: p.userId } });
            await tx.assistantTurn.create({
                data: { tenantId, conversationId: c.id, role: 'user', content: `what should ${p.label} spray on wheat` },
            });
            return c.id;
        });
    },
    NativeRefreshToken: async (p) => {
        const s = await db.userSession.create({
            data: { sessionId: `rt-sess-${p.label}-${SFX}`, userId: p.userId, tenantId, expiresAt: new Date(Date.now() + 86_400_000) },
        });
        return (await db.nativeRefreshToken.create({
            data: { tokenHash: `rth-${p.label}-${SFX}`, userSessionId: s.id, userId: p.userId, familyId: `f-${p.label}-${SFX}`, expiresAt: new Date(Date.now() + 86_400_000) },
        })).id;
    },
    NativeAuthCode: async (p) => (await db.nativeAuthCode.create({
        data: { codeHash: `ach-${p.label}-${SFX}`, userId: p.userId, codeChallenge: 'c', redirectUri: 'agrent://cb', expiresAt: new Date(Date.now() + 60_000) },
    })).id,
    UserMfaEnrollment: async (p) => (await db.userMfaEnrollment.create({
        data: { userId: p.userId, tenantId, secretEncrypted: 'v1:not-a-real-secret' },
    })).id,
    UserIdentityLink: async (p) => (await db.userIdentityLink.create({
        data: { userId: p.userId, tenantId, providerId, externalSubject: `sub-${p.label}-${SFX}`,
            // The bare client has no PII middleware: write what it would.
            emailAtLinkTime: encryptField(p.email), emailAtLinkTimeHash: hashForLookup(p.email) },
    })).id,
    GoogleOAuthState: async (p) => (await db.googleOAuthState.create({
        data: { stateHash: `gs-${p.label}-${SFX}`, tenantId, userId: p.userId, redirectUri: 'https://x.test/cb', expiresAt: new Date(Date.now() + 60_000) },
    })).id,
    PushSubscription: async (p) => (await db.pushSubscription.create({
        data: { tenantId, userId: p.userId, endpoint: `https://push.example.test/${p.label}-${SFX}`, p256dh: 'p256dh-key', auth: 'auth-key' },
    })).id,
    Notification: async (p) => (await db.notification.create({
        data: { tenantId, userId: p.userId, title: 'Title', message: 'Message' },
    })).id,
    UserNotificationPreference: async (p) => (await db.userNotificationPreference.create({
        data: { userId: p.userId, tenantId },
    })).id,
    UserInterest: async (p) => (await db.userInterest.create({
        data: { tenantId, userId: p.userId, keyword: `wheat-${p.label}` },
    })).id,
    TaskWatcher: async (p) => (await db.taskWatcher.create({
        data: { tenantId, taskId, userId: p.userId },
    })).id,
    ExchangeThreadRead: async (p) => (await db.exchangeThreadRead.create({
        data: { threadId, userId: p.userId, tenantId },
    })).id,
};

const DELETE_ROW_MODELS = TENANT_SCOPED_PERSONAL_DATA
    .filter((e) => e.action === 'DELETE_ROW')
    .map((e) => e.model)
    .sort();

const countById = async (model: string, id: string): Promise<number> =>
    Number((await db.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM "${model}" WHERE id = $1`, id,
    ))[0]!.n);

async function outboxRow(toEmail: string, type = 'TASK_ASSIGNED'): Promise<string> {
    const id = `nob-${randomUUID()}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "NotificationOutbox"("id","tenantId","type","toEmail","subject","bodyText","dedupeKey","status")
         VALUES ($1,$2,$3::"EmailNotificationType",$4,'A subject','Body text',$5,'SENT'::"EmailOutboxStatus")`,
        id, tenantId, type, toEmail, `dk-${id}`,
    );
    return id;
}

describeFn('erasure reaches tenant-scoped personal data', () => {
    let erased: Person;
    let other: Person;
    const seeded: Record<string, Record<string, string>> = { a: {}, b: {} };
    const extra: Record<string, string> = {};

    beforeAll(async () => {
        await db.$executeRawUnsafe(
            `INSERT INTO "Tenant"("id","name","slug","updatedAt") VALUES ($1,'Farm',$2,NOW())`,
            tenantId, `erase-ts-${SFX}`,
        );
        erased = await mkUser('a', ERASED_EMAIL);
        other = await mkUser('b', `other-${SFX}@example.test`);
        // Look-alikes of the erased address: each would match ILIKE 'a_b-…'.
        const lookalikeDot = await mkUser('dot', `a.b-${SFX}@example.test`);
        const lookalikeX = await mkUser('x', `axb-${SFX}@example.test`);

        orgId = (await db.organization.create({ data: { name: `Org ${SFX}`, slug: `org-ets-${SFX}` } })).id;
        providerId = (await db.tenantIdentityProvider.create({
            data: { tenantId, type: 'OIDC', name: `idp-${SFX}` },
        })).id;
        taskId = (await db.task.create({
            data: { tenantId, title: `Task ${SFX}`, createdByUserId: other.userId },
        })).id;
        const listing = await db.exchangeListing.create({
            data: {
                sellerTenantId: tenantId, sellerUserId: erased.userId, side: 'SELL', commodity: 'wheat',
                quantityTonnes: 10, regionCode: 'BG-04', regionName: 'Велико Търново', lat: 43, lon: 25,
                sellerDisplayName: 'Иван', sellerContact: '+359 88 000 0000',
            },
        });
        extra.listing = listing.id;
        threadId = (await db.exchangeThread.create({
            data: { listingId: listing.id, inquirerTenantId: tenantId, inquirerUserId: other.userId },
        })).id;
        extra.inquiry = (await db.exchangeInquiry.create({
            data: { listingId: listing.id, inquirerTenantId: tenantId, inquirerUserId: erased.userId, message: 'Interested', inquirerContact: 'a_b phone' },
        })).id;

        for (const person of [erased, other]) {
            for (const model of Object.keys(SEEDERS)) {
                seeded[person.label]![model] = await SEEDERS[model]!(person);
            }
            seeded[person.label]!.UserSession = (await db.userSession.create({
                data: {
                    sessionId: `us-${person.label}-${SFX}`, userId: person.userId, tenantId,
                    ipAddress: '203.0.113.7', userAgent: 'Mozilla/5.0', expiresAt: new Date(Date.now() + 86_400_000),
                },
            })).id;
            seeded[person.label]!.AiUsageEvent = (await db.aiUsageEvent.create({
                data: {
                    tenantId, userId: person.userId, task: 'assistant', model: 'm', backend: 'b',
                    promptTokens: 10, completionTokens: 20, totalTokens: 30, costMicros: 5, promptHash: 'h',
                },
            })).id;
            // Upper-cased on purpose: the match is on the lower-cased value.
            seeded[person.label]!.NotificationOutbox = await outboxRow(person.email.toUpperCase());
            seeded[person.label]!.TenantInvite = (await db.tenantInvite.create({
                data: { tenantId, email: person.email, role: 'EDITOR', token: `ti-${person.label}-${SFX}`, invitedById: other.userId, expiresAt: new Date(Date.now() + 86_400_000) },
            })).id;
            await db.verificationToken.create({
                data: { identifier: person.email, token: `vt-${person.label}-${SFX}`, expires: new Date(Date.now() + 86_400_000) },
            });
            seeded[person.label]!.OrgInvite = (await db.orgInvite.create({
                data: { organizationId: orgId, email: person.email.toUpperCase(), role: 'ORG_READER', token: `oi-${person.label}-${SFX}`, invitedById: other.userId, expiresAt: new Date(Date.now() + 86_400_000) },
            })).id;
        }
        extra.dotOutbox = await outboxRow(lookalikeDot.email);
        extra.xOutbox = await outboxRow(lookalikeX.email);
        extra.percentOutbox = await outboxRow(`a%b-${SFX}@example.test`);
        // Platform-audience mail to the erased address is about a farm, not them.
        extra.platformOutbox = await outboxRow(ERASED_EMAIL, 'INSURANCE_LEAD');
        extra.apiKey = (await db.tenantApiKey.create({
            data: { tenantId, name: 'CI', keyPrefix: 'iflk_x', keyHash: `kh-${SFX}`, createdById: erased.userId, lastUsedIp: '198.51.100.9' },
        })).id;
        // The farm's compliance mailbox is the erased person's own address
        // (upper-cased, as typed); a pending sign-up code for the erased
        // address, and one for the look-alike, which must survive.
        await db.tenantNotificationSettings.create({
            data: { tenantId, complianceMailbox: ERASED_EMAIL.toUpperCase() },
        });
        extra.codeErased = (await db.emailVerificationCode.create({
            data: { emailHash: hashForLookup(ERASED_EMAIL), codeHash: 'c1', expiresAt: new Date(Date.now() + 600_000) },
        })).id;
        extra.codeOther = (await db.emailVerificationCode.create({
            data: { emailHash: hashForLookup(lookalikeDot.email), codeHash: 'c2', expiresAt: new Date(Date.now() + 600_000) },
        })).id;
    });

    afterAll(async () => {
        if (DB_AVAILABLE) {
            for (const t of ['AssistantTurn', 'AssistantConversation', 'NotificationOutbox', 'AiUsageEvent',
                'Notification', 'PushSubscription', 'NativeRefreshToken', 'UserSession', 'UserMfaEnrollment',
                'UserIdentityLink', 'TenantIdentityProvider', 'GoogleOAuthState', 'UserNotificationPreference',
                'UserInterest', 'TaskWatcher', 'ExchangeThreadRead', 'TenantInvite', 'TenantApiKey', 'Task']) {
                await db.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tenantId" = $1`, tenantId);
            }
            await db.$executeRawUnsafe(`DELETE FROM "NativeAuthCode" WHERE "userId" = ANY($1)`, made.users);
            await db.$executeRawUnsafe(`DELETE FROM "ExchangeInquiry" WHERE "inquirerTenantId" = $1`, tenantId);
            await db.$executeRawUnsafe(`DELETE FROM "ExchangeThread" WHERE "inquirerTenantId" = $1`, tenantId);
            await db.$executeRawUnsafe(`DELETE FROM "ExchangeListing" WHERE "sellerTenantId" = $1`, tenantId);
            await db.$executeRawUnsafe(`DELETE FROM "VerificationToken" WHERE token LIKE $1`, `vt-%-${SFX}`);
            await db.$executeRawUnsafe(`DELETE FROM "OrgInvite" WHERE "organizationId" = $1`, orgId);
            await db.$executeRawUnsafe(`DELETE FROM "Organization" WHERE id = $1`, orgId).catch(() => {});
            await db.$executeRawUnsafe(`DELETE FROM "TenantNotificationSettings" WHERE "tenantId" = $1`, tenantId);
            await db.$executeRawUnsafe(`DELETE FROM "EmailVerificationCode" WHERE id = ANY($1)`, [extra.codeErased, extra.codeOther]);
            // The Tenant and User rows stay: the encrypting client wrote
            // append-only AuditLog rows that reference them.
        }
        await db.$disconnect();
    });

    it('the seeders cover exactly the DELETE_ROW models of the registry', () => {
        expect(Object.keys(SEEDERS).sort()).toEqual(DELETE_ROW_MODELS);
    });

    it('the assistant turn is stored under the farm key, and the export decrypts it', async () => {
        const raw = await db.$queryRawUnsafe<{ content: string }[]>(
            `SELECT t.content FROM "AssistantTurn" t WHERE t."conversationId" = $1`,
            seeded.a!.AssistantConversation,
        );
        expect(raw[0]!.content).toMatch(/^v2:/);

        const exp = await exportPersonalData(erased.userId);
        const conv = exp.assistantConversations.rows.find((c) => c.id === seeded.a!.AssistantConversation);
        expect(conv).toBeDefined();
        expect((conv!.turns as { text: string | null }[]).map((t) => t.text))
            .toEqual(['what should a spray on wheat']);
        expect(exp.assistantConversations.truncated).toBe(false);
        expect(exp.assistantConversations.rows.some((c) => c.id === seeded.b!.AssistantConversation)).toBe(false);
    });

    it('erases the person\'s rows, leaves the other person and every look-alike alone', async () => {
        await appendPlatformAuditEntry({
            scope: 'moderation',
            action: 'ACCOUNT_SUSPENDED',
            actorUserId: null,
            detailsJson: { note: `erasure-tenant-scoped ${SFX}` },
        });

        await db.user.update({
            where: { id: erased.userId }, data: {
                aiConsentAt: new Date(), aiConsentVersion: 'v-test',
                aiExtraDataConsentAt: new Date(), aiExtraDataConsentVersion: 'v-test',
                voiceConsentAt: new Date(), voiceConsentVersion: 'v-test',
            },
        });
        const turnsBefore = await db.assistantTurn.count({ where: { conversationId: seeded.a!.AssistantConversation! } });
        expect(turnsBefore).toBe(1);

        const outcome = await eraseDue(erased.userId);
        expect(outcome.applied).toBe(true);

        // The conversation's turns went with it, by the FK cascade.
        expect(await db.assistantTurn.count({ where: { conversationId: seeded.a!.AssistantConversation! } })).toBe(0);
        expect(await db.assistantTurn.count({ where: { conversationId: seeded.b!.AssistantConversation! } })).toBe(1);
        // A consent records nothing about anyone once the person is gone.
        expect(await db.user.findUnique({
            where: { id: erased.userId }, select: {
                aiConsentAt: true, aiConsentVersion: true,
                aiExtraDataConsentAt: true, aiExtraDataConsentVersion: true,
                voiceConsentAt: true, voiceConsentVersion: true,
            },
        })).toEqual({
            aiConsentAt: null, aiConsentVersion: null,
            aiExtraDataConsentAt: null, aiExtraDataConsentVersion: null,
            voiceConsentAt: null, voiceConsentVersion: null,
        });

        const gone: string[] = [];
        const kept: string[] = [];
        for (const model of [...DELETE_ROW_MODELS, 'NotificationOutbox', 'TenantInvite', 'OrgInvite']) {
            if (await countById(model, seeded.a![model]!) !== 0) gone.push(model);
            if (await countById(model, seeded.b![model]!) !== 1) kept.push(model);
        }
        expect({ notDeleted: gone, otherPersonLost: kept }).toEqual({ notDeleted: [], otherPersonLost: [] });

        // Look-alike addresses keep their mail; platform mail to the address stays.
        for (const k of ['dotOutbox', 'xOutbox', 'percentOutbox', 'platformOutbox']) {
            expect([k, await countById('NotificationOutbox', extra[k]!)]).toEqual([k, 1]);
        }
        const tokens = await db.verificationToken.findMany({
            where: { token: { in: [`vt-a-${SFX}`, `vt-b-${SFX}`] } }, select: { token: true },
        });
        expect(tokens.map((t) => t.token)).toEqual([`vt-b-${SFX}`]);

        // Sessions are KEPT, revoked and stripped — never deleted.
        const sessions = await db.userSession.findMany({
            where: { id: { in: [seeded.a!.UserSession!, seeded.b!.UserSession!] } },
            select: { id: true, ipAddress: true, userAgent: true, revokedAt: true },
        });
        const sa = sessions.find((s) => s.id === seeded.a!.UserSession)!;
        const sb = sessions.find((s) => s.id === seeded.b!.UserSession)!;
        expect(sa).toMatchObject({ ipAddress: null, userAgent: null });
        expect(sa.revokedAt).not.toBeNull();
        expect(sb).toMatchObject({ ipAddress: '203.0.113.7', userAgent: 'Mozilla/5.0', revokedAt: null });

        // AiUsageEvent: the row (the farm's budget record) stays, the person goes.
        const usage = await db.aiUsageEvent.findMany({
            where: { id: { in: [seeded.a!.AiUsageEvent!, seeded.b!.AiUsageEvent!] } },
            select: { id: true, userId: true, totalTokens: true },
        });
        expect(usage.find((u) => u.id === seeded.a!.AiUsageEvent)).toMatchObject({ userId: null, totalTokens: 30 });
        expect(usage.find((u) => u.id === seeded.b!.AiUsageEvent)).toMatchObject({ userId: other.userId });

        // Exchange free text goes; the listing and inquiry stay.
        expect(await db.exchangeListing.findUnique({
            where: { id: extra.listing }, select: { sellerDisplayName: true, sellerContact: true },
        })).toEqual({ sellerDisplayName: null, sellerContact: null });
        expect(await db.exchangeInquiry.findUnique({
            where: { id: extra.inquiry }, select: { inquirerContact: true },
        })).toEqual({ inquirerContact: null });

        // An API key the person created no longer works in their name.
        const key = await db.tenantApiKey.findUnique({
            where: { id: extra.apiKey }, select: { revokedAt: true, lastUsedIp: true },
        });
        expect(key!.revokedAt).not.toBeNull();
        expect(key!.lastUsedIp).toBeNull();
        expect(outcome.apiKeysRevoked).toBe(1);

        // The compliance mailbox that was this person's address is cleared,
        // and only this person's pending sign-up code goes.
        expect((await db.tenantNotificationSettings.findUnique({
            where: { tenantId }, select: { complianceMailbox: true },
        }))!.complianceMailbox).toBeNull();
        expect(await db.emailVerificationCode.count({ where: { id: extra.codeErased } })).toBe(0);
        expect(await db.emailVerificationCode.count({ where: { id: extra.codeOther } })).toBe(1);
        // …and the farm's audit log says so, by count.
        const audit = await db.auditLog.findFirst({
            where: { tenantId, action: 'MEMBER_ACCOUNT_ERASED' },
            select: { detailsJson: true },
        });
        expect((audit!.detailsJson as { after: { apiKeysRevoked: number } }).after.apiKeysRevoked).toBe(1);

        const chain = await verifyPlatformChain('moderation', db as never);
        expect(chain.entries).toBeGreaterThan(0);
        expect(chain.intact).toBe(true);
    });
});
