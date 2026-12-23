/**
 * «Изтрий» on a point that superseded another leaves nothing behind, and no
 * older version reaches the provider (screening of #3811, 2026-12-22).
 *
 * A supersede used to KEEP the older row with `supersededAt` set. It still
 * held the person's own sentence, survived «Изтрий» on the newer point, and
 * was passed to the model on every later extraction. Now a supersede deletes
 * the older row, and the extractor reads current points only, so an older
 * version written before the change is not sent either.
 *
 * The model is mocked (its call is the observable: what it was given); the
 * job, the forget usecase and the database are real.
 */
import { randomUUID } from 'crypto';

const mockExtract = jest.fn();
jest.mock('@/app-layer/ai/memory-extractor', () => ({
    ...jest.requireActual('@/app-layer/ai/memory-extractor'),
    extractMemoryPoints: (...a: unknown[]) => mockExtract(...a),
}));
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: jest.fn(async () => true),
}));

import prisma from '@/lib/prisma';
import { runMemoryExtract } from '@/app-layer/jobs/memory-extract';
import { forgetRememberedPoint } from '@/app-layer/usecases/assistant-memory';
import { AI_CONSENT_VERSION } from '@/lib/legal/ai-consent';
import { hashForLookup } from '@/lib/security/encryption';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `mst-${randomUUID().slice(0, 8)}`;
const OLD = new Date(Date.now() - 2 * 60 * 60_000);

let userId = '';
let tenantId = '';

async function conversationSaying(text: string): Promise<string> {
    const c = await prisma.assistantConversation.create({
        data: { tenantId, userId, startedAt: OLD, lastTurnAt: OLD },
        select: { id: true },
    });
    await prisma.assistantTurn.create({ data: { tenantId, conversationId: c.id, role: 'user', content: text } });
    return c.id;
}

describeFn('supersede, then «Изтрий»', () => {
    beforeAll(async () => {
        const email = `${T}@example.test`;
        userId = (await prisma.user.create({
            data: { email, emailHash: hashForLookup(email), aiConsentAt: new Date(), aiConsentVersion: AI_CONSENT_VERSION,
                // Remembered notes need the second switch too (#3789).
                aiExtraDataConsentAt: new Date(), aiExtraDataConsentVersion: AI_CONSENT_VERSION },
        })).id;
        tenantId = (await prisma.tenant.create({ data: { name: `T ${T}`, slug: T } })).id;
    });

    afterAll(async () => {
        await prisma.assistantMemoryFact.deleteMany({ where: { userId } });
        await prisma.$executeRawUnsafe(`DELETE FROM "AssistantTurn" WHERE "tenantId" = $1`, tenantId);
        await prisma.$executeRawUnsafe(`DELETE FROM "AssistantConversation" WHERE "tenantId" = $1`, tenantId);
        await prisma.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, tenantId).catch(() => {});
        await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = $1`, userId).catch(() => {});
    });

    it('leaves no row and sends no older version to the provider', async () => {
        const first = await prisma.assistantMemoryFact.create({
            data: { userId, text: 'Отглежда слънчоглед', sourceQuote: 'Отглеждам слънчоглед', sourceAt: OLD },
            select: { id: true },
        });
        // A version superseded BEFORE the change, still on disk.
        await prisma.assistantMemoryFact.create({
            data: { userId, text: 'Отглежда царевица', sourceQuote: 'Отглеждам царевица', sourceAt: OLD, supersededAt: OLD },
        });

        await conversationSaying('Вече отглеждам пшеница');
        mockExtract.mockResolvedValueOnce({
            points: [{ text: 'Отглежда пшеница', sourceQuote: 'Вече отглеждам пшеница', supersedesId: first.id }],
            discarded: [],
        });
        await runMemoryExtract({ idleMinutes: 1 });

        // What the model was given: the current point only.
        const given = mockExtract.mock.calls[0][2] as Array<{ id: string; text: string; sourceQuote: string }>;
        expect(given.map((g) => g.text)).toEqual(['Отглежда слънчоглед']);
        expect(JSON.stringify(given)).not.toContain('царевица');

        // The supersede deleted the older version.
        const left = await prisma.assistantMemoryFact.findMany({ where: { userId, supersededAt: null }, select: { id: true, text: true } });
        expect(left.map((r) => r.text)).toEqual(['Отглежда пшеница']);
        expect(await prisma.assistantMemoryFact.count({ where: { id: first.id } })).toBe(0);

        // «Изтрий» the new point: no current row is left.
        await forgetRememberedPoint(userId, left[0]!.id);
        expect(await prisma.assistantMemoryFact.count({ where: { userId, supersededAt: null } })).toBe(0);

        // The next extraction is given nothing — not the pre-change version either.
        await conversationSaying('Имам и ечемик');
        mockExtract.mockResolvedValueOnce({ points: [], discarded: [] });
        await runMemoryExtract({ idleMinutes: 1 });
        expect(mockExtract.mock.calls[1][2]).toEqual([]);
    });
});
