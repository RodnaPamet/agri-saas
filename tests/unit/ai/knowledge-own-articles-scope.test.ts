/**
 * Without «Асистентът да вижда данните на стопанството», a knowledge question
 * is answered from the shared catalogue ALONE: the farm's own articles are
 * farm data, and their excerpts would go to the AI provider in the prompt.
 *
 * Asserted on the OUTGOING PROMPT, not on an option: the fake database answers
 * the keyword SQL with the farm's own article whenever the statement can see
 * this farm's rows, and with the catalogue article otherwise, and the test
 * reads what `completeWithRouting` was handed.
 */
interface SqlArg {
    sql: string;
    values: unknown[];
}
const OWN = {
    id: 'own-1',
    source: 'Knowledge base: Нашата схема за торене',
    sourceType: 'TENANT',
    text: 'СОБСТВЕНА СТАТИЯ: торим с 22 кг азот на декар в поле Север.',
    language: 'bg',
    hits: 1,
};
const SHARED = {
    id: 'cat-1',
    source: 'Agri-SaaS agronomy desk (original)',
    sourceType: 'EXTERNAL',
    text: 'КАТАЛОГ: пшеницата се тори през пролетта.',
    language: 'bg',
    hits: 1,
};
const fakeDb = {
    $queryRaw: jest.fn(async (q: SqlArg) => {
        if (!/ILIKE/.test(q.sql)) return [];
        const seesFarm = q.values.includes('tenant-1');
        return seesFarm ? [OWN, SHARED] : [SHARED];
    }),
};
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, cb: (db: unknown) => unknown) => cb(fakeDb),
}));
jest.mock('@/app-layer/ai/provider', () => ({
    ...jest.requireActual('@/app-layer/ai/provider'),
    embeddingBackendConfigured: () => false,
}));
const sent: unknown[] = [];
jest.mock('@/app-layer/ai/routing', () => ({
    completeWithRouting: jest.fn(async (_ctx: unknown, _task: string, opts: unknown) => {
        sent.push(opts);
        return { text: 'Отговор [1]' };
    }),
}));
jest.mock('@/lib/observability/logger', () => ({
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { askKnowledgeBase } from '@/app-layer/usecases/rag';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('EDITOR', { tenantId: 'tenant-1' });

beforeEach(() => {
    sent.length = 0;
    fakeDb.$queryRaw.mockClear();
});

const prompt = () => JSON.stringify(sent[0]);

describe('the farm\u2019s own articles reach the prompt only with the second switch', () => {
    it('ON: the own article and the catalogue article are both sent', async () => {
        await askKnowledgeBase(ctx, 'торене пшеница', { includeOwn: true });
        expect(prompt()).toContain('СОБСТВЕНА СТАТИЯ');
        expect(prompt()).toContain('КАТАЛОГ');
    });

    it('OFF: only the catalogue article is sent, and the SQL never binds this farm', async () => {
        const out = await askKnowledgeBase(ctx, 'торене пшеница', { includeOwn: false });
        expect(prompt()).not.toContain('СОБСТВЕНА СТАТИЯ');
        expect(prompt()).toContain('КАТАЛОГ');
        expect(out.sources.map((s) => s.id)).toEqual(['cat-1']);
        for (const [q] of fakeDb.$queryRaw.mock.calls) {
            expect(q.values).not.toContain('tenant-1');
            expect(q.sql).toMatch(/"tenantId" IS NULL/);
        }
    });
});
