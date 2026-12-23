/**
 * What the person does while the memory sweep runs, or before it reaches a
 * conversation, holds (screening of #3811, 2026-12-22).
 *
 *   - Rule 6 at the write: a point the person edited, or deleted, while the
 *     model was answering is not replaced. The supersede deletes only an
 *     unedited row, and when nothing matches the replacement is not written.
 *   - «Изтрий всичко» marks every conversation not yet read as read, so a
 *     conversation that ended before the press cannot bring a point back.
 *     A conversation after the press is read as usual.
 *
 * The model is mocked; the job, the usecase and the database are real.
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
import { forgetAllRememberedPoints } from '@/app-layer/usecases/assistant-memory';
import { AI_CONSENT_VERSION } from '@/lib/legal/ai-consent';
import { hashForLookup } from '@/lib/security/encryption';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `mfh-${randomUUID().slice(0, 8)}`;
const OLD = new Date(Date.now() - 2 * 60 * 60_000);

let userId = '';
let tenantId = '';

async function conversationSaying(text: string, at: Date = OLD): Promise<string> {
    const c = await prisma.assistantConversation.create({
        data: { tenantId, userId, startedAt: at, lastTurnAt: at },
        select: { id: true },
    });
    await prisma.assistantTurn.create({ data: { tenantId, conversationId: c.id, role: 'user', content: text } });
    return c.id;
}

/** The calls to the model whose turns contain `text`. */
const callsSaying = (text: string) =>
    mockExtract.mock.calls.filter((c) => JSON.stringify(c[1]).includes(text));

describeFn('the person\'s action holds against the memory sweep', () => {
    beforeAll(async () => {
        const email = `${T}@example.test`;
        userId = (await prisma.user.create({
            data: { email, emailHash: hashForLookup(email), aiConsentAt: new Date(), aiConsentVersion: AI_CONSENT_VERSION,
                aiExtraDataConsentAt: new Date(), aiExtraDataConsentVersion: AI_CONSENT_VERSION },
        })).id;
        tenantId = (await prisma.tenant.create({ data: { name: `T ${T}`, slug: T } })).id;
    });

    beforeEach(() => {
        mockExtract.mockReset();
        mockExtract.mockResolvedValue({ points: [], discarded: [] });
    });

    afterEach(async () => {
        await prisma.assistantMemoryFact.deleteMany({ where: { userId } });
        await prisma.$executeRawUnsafe(`DELETE FROM "AssistantTurn" WHERE "tenantId" = $1`, tenantId);
        await prisma.$executeRawUnsafe(`DELETE FROM "AssistantConversation" WHERE "tenantId" = $1`, tenantId);
    });

    afterAll(async () => {
        await prisma.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, tenantId).catch(() => {});
        await prisma.$executeRawUnsafe(`DELETE FROM "User" WHERE id = $1`, userId).catch(() => {});
    });

    it('a point edited while the model answered is kept, and its replacement is not written', async () => {
        const point = await prisma.assistantMemoryFact.create({
            data: { userId, text: 'Отглежда слънчоглед', sourceQuote: 'Отглеждам слънчоглед', sourceAt: OLD },
            select: { id: true },
        });
        const conv = await conversationSaying('Вече отглеждам пшеница');
        mockExtract.mockImplementation(async () => {
            // The person edits the point while the model is answering.
            await prisma.assistantMemoryFact.update({
                where: { id: point.id }, data: { text: 'Отглежда слънчоглед и рапица', editedByPerson: true },
            });
            return {
                points: [{ text: 'Отглежда пшеница', sourceQuote: 'Вече отглеждам пшеница', supersedesId: point.id }],
                discarded: [],
            };
        });
        await runMemoryExtract({ idleMinutes: 1 });
        expect(callsSaying('Вече отглеждам пшеница')).toHaveLength(1);

        const rows = await prisma.assistantMemoryFact.findMany({ where: { userId }, select: { id: true, text: true } });
        expect(rows).toEqual([{ id: point.id, text: 'Отглежда слънчоглед и рапица' }]);
        // The conversation is still stamped: it was read.
        expect((await prisma.assistantConversation.findUnique({ where: { id: conv }, select: { extractedAt: true } }))
            ?.extractedAt).not.toBeNull();
    });

    it('a point deleted while the model answered is not brought back by its replacement', async () => {
        const point = await prisma.assistantMemoryFact.create({
            data: { userId, text: 'Отглежда овес', sourceQuote: 'Отглеждам овес', sourceAt: OLD },
            select: { id: true },
        });
        await conversationSaying('Вече отглеждам ръж');
        mockExtract.mockImplementation(async () => {
            await prisma.assistantMemoryFact.delete({ where: { id: point.id } });
            return {
                points: [{ text: 'Отглежда ръж', sourceQuote: 'Вече отглеждам ръж', supersedesId: point.id }],
                discarded: [],
            };
        });
        await runMemoryExtract({ idleMinutes: 1 });
        expect(callsSaying('Вече отглеждам ръж')).toHaveLength(1);
        expect(await prisma.assistantMemoryFact.count({ where: { userId } })).toBe(0);
    });

    it('«Изтрий всичко» marks waiting conversations as read; a later one is read', async () => {
        await prisma.assistantMemoryFact.create({
            data: { userId, text: 'Отглежда лавандула', sourceQuote: 'Отглеждам лавандула', sourceAt: OLD },
        });
        const waiting = await conversationSaying('Отглеждам лавандула от три години');

        expect(await forgetAllRememberedPoints(userId)).toBe(1);
        expect((await prisma.assistantConversation.findUnique({ where: { id: waiting }, select: { extractedAt: true } }))
            ?.extractedAt).not.toBeNull();

        await runMemoryExtract({ idleMinutes: 1 });
        expect(callsSaying('Отглеждам лавандула от три години')).toHaveLength(0);
        expect(await prisma.assistantMemoryFact.count({ where: { userId } })).toBe(0);

        // A conversation after the press is read as usual.
        await conversationSaying('Започнах и с мента');
        await runMemoryExtract({ idleMinutes: 1 });
        expect(callsSaying('Започнах и с мента')).toHaveLength(1);
    });

    it('«Изтрий всичко» pressed while the model answers: nothing from that conversation is kept', async () => {
        const answering = await conversationSaying('Отглеждам и тиквички');
        mockExtract.mockImplementation(async (_ctx: unknown, turns: unknown) => {
            if (JSON.stringify(turns).includes('Отглеждам и тиквички')) {
                await forgetAllRememberedPoints(userId);
                return { points: [{ text: 'Отглежда тиквички', sourceQuote: 'Отглеждам и тиквички' }], discarded: [] };
            }
            return { points: [], discarded: [] };
        });
        await runMemoryExtract({ idleMinutes: 1 });
        expect(callsSaying('Отглеждам и тиквички')).toHaveLength(1);
        // Its point rolled back with the stamp that matched nothing.
        expect(await prisma.assistantMemoryFact.count({ where: { userId } })).toBe(0);
        expect((await prisma.assistantConversation.findUnique({ where: { id: answering }, select: { extractedAt: true } }))
            ?.extractedAt).not.toBeNull();
    });

    it('«Изтрий всичко» pressed during the run: a conversation still waiting is not sent', async () => {
        await conversationSaying('Имам и пчели', new Date(OLD.getTime() - 60_000));
        await conversationSaying('Имам и кози', OLD);
        mockExtract.mockImplementation(async (_ctx: unknown, turns: unknown) => {
            // The first one the sweep reaches; the other is still waiting.
            if (mockExtract.mock.calls.length === 1 && /пчели|кози/.test(JSON.stringify(turns))) {
                await forgetAllRememberedPoints(userId);
            }
            return { points: [], discarded: [] };
        });
        await runMemoryExtract({ idleMinutes: 1 });
        const sent = mockExtract.mock.calls.filter((c) => /Имам и (пчели|кози)/.test(JSON.stringify(c[1])));
        expect(sent).toHaveLength(1);
        expect(await prisma.assistantMemoryFact.count({ where: { userId } })).toBe(0);
    });

    it('two new points replacing the same one are both written', async () => {
        const point = await prisma.assistantMemoryFact.create({
            data: { userId, text: 'Отглежда зеленчуци', sourceQuote: 'Отглеждам зеленчуци', sourceAt: OLD },
            select: { id: true },
        });
        await conversationSaying('Отглеждам домати и чушки');
        mockExtract.mockResolvedValue({
            points: [
                { text: 'Отглежда домати', sourceQuote: 'Отглеждам домати и чушки', supersedesId: point.id },
                { text: 'Отглежда чушки', sourceQuote: 'Отглеждам домати и чушки', supersedesId: point.id },
            ],
            discarded: [],
        });
        await runMemoryExtract({ idleMinutes: 1 });
        const texts = (await prisma.assistantMemoryFact.findMany({ where: { userId }, select: { text: true } }))
            .map((r) => r.text).sort();
        expect(texts).toEqual(['Отглежда домати', 'Отглежда чушки']);
    });
});
