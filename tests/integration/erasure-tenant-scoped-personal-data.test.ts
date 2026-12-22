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
 * everything would satisfy the first half alone. The platform chain is written
 * to first and verified afterwards: verifying an empty chain proves nothing.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { eraseAccount } from '@/app-layer/usecases/account-erasure';
import { exportPersonalData } from '@/app-layer/usecases/personal-data-export';
import { appendPlatformAuditEntry, verifyPlatformChain } from '@/lib/audit/platform-audit-writer';
import { encryptField, hashForLookup } from '@/lib/security/encryption';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SFX = randomUUID().slice(0, 8);
const tenantId = `t-erase-ts-${SFX}`;
const made = { users: [] as string[] };

interface Seeded {
    userId: string;
    email: string;
    conversationId: string;
    turnId: string;
    sessionId: string;
    pushId: string;
    outboxId: string;
    aiUsageId: string;
    notificationId: string;
}

async function seedPerson(label: string): Promise<Seeded> {
    const userId = `u-erase-ts-${label}-${SFX}`;
    const email = `erase-ts-${label}-${SFX}@example.test`;
    await db.$executeRawUnsafe(
        `INSERT INTO "User"("id","emailEncrypted","emailHash","nameEncrypted","updatedAt")
         VALUES ($1,$2,$3,$4,NOW())`,
        userId, encryptField(email), hashForLookup(email), encryptField(`Person ${label}`),
    );
    made.users.push(userId);

    const conversationId = `ac-${label}-${SFX}`;
    const turnId = `at-${label}-${SFX}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "AssistantConversation"("id","tenantId","userId") VALUES ($1,$2,$3)`,
        conversationId, tenantId, userId,
    );
    await db.$executeRawUnsafe(
        `INSERT INTO "AssistantTurn"("id","tenantId","conversationId","role","content")
         VALUES ($1,$2,$3,'user',$4)`,
        turnId, tenantId, conversationId, `what should ${label} spray on wheat`,
    );

    const sessionId = `us-${label}-${SFX}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "UserSession"("id","sessionId","userId","tenantId","ipAddress","userAgent","expiresAt")
         VALUES ($1,$2,$3,$4,'203.0.113.7','Mozilla/5.0',NOW() + INTERVAL '1 day')`,
        sessionId, `sess-${label}-${SFX}`, userId, tenantId,
    );

    const pushId = `ps-${label}-${SFX}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "PushSubscription"("id","tenantId","userId","endpoint","p256dh","auth","userAgent")
         VALUES ($1,$2,$3,$4,'p256dh-key','auth-key','Mozilla/5.0')`,
        pushId, tenantId, userId, `https://push.example.test/${label}-${SFX}`,
    );

    const outboxId = `nob-${label}-${SFX}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "NotificationOutbox"("id","tenantId","type","toEmail","subject","bodyText","dedupeKey","status")
         VALUES ($1,$2,'TASK_ASSIGNED'::"EmailNotificationType",$3,'A task','Body text',$4,'SENT'::"EmailOutboxStatus")`,
        // Upper-cased on purpose: the match is case-insensitive.
        outboxId, tenantId, email.toUpperCase(), `dk-${label}-${SFX}`,
    );

    const aiUsageId = `aiu-${label}-${SFX}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "AiUsageEvent"("id","tenantId","userId","task","model","backend",
            "promptTokens","completionTokens","totalTokens","costMicros","promptHash")
         VALUES ($1,$2,$3,'assistant','m','b',10,20,30,5,'h')`,
        aiUsageId, tenantId, userId,
    );

    const notificationId = `n-${label}-${SFX}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "Notification"("id","tenantId","userId","title","message")
         VALUES ($1,$2,$3,'Title','Message')`,
        notificationId, tenantId, userId,
    );

    return {
        userId, email, conversationId, turnId, sessionId, pushId, outboxId, aiUsageId,
        notificationId,
    };
}

const count = async (table: string, id: string) =>
    Number((await db.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM "${table}" WHERE id = $1`, id,
    ))[0]!.n);

describeFn('erasure reaches tenant-scoped personal data', () => {
    let erased: Seeded;
    let other: Seeded;

    beforeAll(async () => {
        await db.$executeRawUnsafe(
            `INSERT INTO "Tenant"("id","name","slug","updatedAt") VALUES ($1,'Farm',$2,NOW())`,
            tenantId, `erase-ts-${SFX}`,
        );
        erased = await seedPerson('a');
        other = await seedPerson('b');
    });

    afterAll(async () => {
        if (DB_AVAILABLE) {
            for (const t of ['AssistantTurn', 'AssistantConversation', 'NotificationOutbox',
                'AiUsageEvent', 'Notification', 'PushSubscription', 'UserSession']) {
                await db.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tenantId" = $1`, tenantId);
            }
            await db.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1)`, made.users);
            await db.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, tenantId);
        }
        await db.$disconnect();
    });

    it('the export includes the assistant conversations before erasure', async () => {
        const exp = await exportPersonalData(erased.userId);
        const conv = exp.assistantConversations.rows.find((c) => c.id === erased.conversationId);
        expect(conv).toBeDefined();
        const turns = conv!.turns as { content: string | null }[];
        expect(turns.map((t) => t.content)).toEqual(['what should a spray on wheat']);
        // The other person's conversation is not in the first person's export.
        expect(exp.assistantConversations.rows.some((c) => c.id === other.conversationId)).toBe(false);
    });

    it('deletes the erased person\'s rows, clears AiUsageEvent, and leaves the other person alone', async () => {
        await appendPlatformAuditEntry({
            scope: 'moderation',
            action: 'ACCOUNT_SUSPENDED',
            actorUserId: null,
            detailsJson: { note: `erasure-tenant-scoped ${SFX}` },
        });

        const outcome = await eraseAccount(erased.userId);
        expect(outcome.applied).toBe(true);

        for (const [table, id] of [
            ['AssistantConversation', erased.conversationId],
            ['AssistantTurn', erased.turnId],
            ['UserSession', erased.sessionId],
            ['PushSubscription', erased.pushId],
            ['NotificationOutbox', erased.outboxId],
            ['Notification', erased.notificationId],
        ] as const) {
            expect([table, await count(table, id)]).toEqual([table, 0]);
        }
        for (const [table, id] of [
            ['AssistantConversation', other.conversationId],
            ['AssistantTurn', other.turnId],
            ['UserSession', other.sessionId],
            ['PushSubscription', other.pushId],
            ['NotificationOutbox', other.outboxId],
            ['Notification', other.notificationId],
        ] as const) {
            expect([table, await count(table, id)]).toEqual([table, 1]);
        }

        // AiUsageEvent: the row (the farm's budget record) stays, the person goes.
        const usage = await db.$queryRawUnsafe<{ id: string; userId: string | null; totalTokens: number }[]>(
            `SELECT id, "userId", "totalTokens" FROM "AiUsageEvent" WHERE id = ANY($1) ORDER BY id`,
            [erased.aiUsageId, other.aiUsageId],
        );
        expect(usage).toEqual([
            { id: erased.aiUsageId, userId: null, totalTokens: 30 },
            { id: other.aiUsageId, userId: other.userId, totalTokens: 30 },
        ]);

        const chain = await verifyPlatformChain('moderation', db as never);
        expect(chain.entries).toBeGreaterThan(0);
        expect(chain.intact).toBe(true);
    });
});
