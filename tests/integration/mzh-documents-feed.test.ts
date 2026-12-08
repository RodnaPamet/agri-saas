/**
 * #3308 — the МЗХ documents feed end to end against a REAL database: the
 * discovery job writes, Postgres orders, the route reads.
 *
 * The unit suites drive an in-memory store and a mocked `findMany`, so they
 * prove each half's logic and nothing about the two halves meeting. These do:
 *
 *   1. `source_document_discovery_summary_is_dated` refuses a summary with no
 *      `analysedAt` — and accepts the two shapes it must (positive controls:
 *      a CHECK that refused everything would pass a negative-only suite).
 *   2. A run whose analysis carries all three fields stores the SUMMARY on the
 *      row, and the route then serves it — while neither the owner's "what is
 *      new" nor a suggestion appears anywhere in the response bytes. That is
 *      the owner's rule for this feed, asserted on what actually leaves the
 *      server rather than on a mapper.
 *   3. Baseline rows are absent, newest-first holds across runs, and the
 *      documents one run found — which share that run's `firstSeenAt` — come
 *      back in МЗХ's own page order, the same on every read (the ETag depends
 *      on it). That order is `id` ascending over the ids PRISMA generates
 *      (cuid: timestamp, then a counter), which no mocked suite can show.
 *
 * The caller is mocked (`getTenantCtx`): membership resolution has its own
 * suites, and the payload is identical for every farm.
 */
const getTenantCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({ getTenantCtx: (...a: unknown[]) => getTenantCtx(...a) }));

const sendEmail = jest.fn();
jest.mock('@/lib/mailer', () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a) }));

jest.mock('@/env', () => {
    // A Proxy over the real env: `@t3-oss/env-nextjs` has no own keys, so a
    // spread would empty it (see p5-8-triage-alert).
    const actual = jest.requireActual('@/env') as { env: Record<string, unknown> };
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get(target, prop, receiver) {
                if (prop === 'MZH_WATCH_NOTIFY_EMAIL') return 'owner@example.test';
                return Reflect.get(target, prop, receiver);
            },
        }),
    };
});

import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';

import { runSourceDocumentDiscovery } from '@/app-layer/jobs/source-document-discovery';
import { keyPointsForMzhDocument } from '@/app-layer/usecases/mzh-key-points';
import { GET } from '@/app/api/t/[tenantSlug]/mzh/documents/route';
import { MZH_BASE } from '@/lib/sources/mzh-listings';
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const OA = '/bg/ikonomicheski-analizi/tekushi-operativni-analizi-za-osnovni-zemedelski-kulturi/';
const TK = '/bg/sektori/rastenievadstvo/tehnologichni-karti/';
const AD = '/bg/politiki-i-programi/otcheti-i-dokladi/agraren-doklad/';
const NEWS = '/bg/press-center/novini/';
const pdf = (path: string, text: string) => `<a href="/media/filer_public/${path}.pdf">${text}</a>`;
const news = (slug: string, title: string) => `<a href="/bg/press-center/novini/${slug}/">${title}</a>`;

/** МЗХ's site as a map from path to body; anything absent answers 404. */
let site: Record<string, string>;
const fetchImpl = (async (url: string) => {
    const body = site[url.replace(MZH_BASE, '')];
    return body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
}) as never;

/** The owner's advice — the strings that must never reach the feed. */
const WHATS_NEW = 'Нови срокове за засаждане на пипер в Южна България.';
const SUGGESTION = 'Срок 1–20 май за юг, стр. 12 — добави в календара.';
const analyse = async (doc: { url: string }) => ({
    summary: `Резюме на ${doc.url.split('/').filter(Boolean).pop()}.`,
    whatsNew: WHATS_NEW,
    suggestions: [{ area: 'calendar' as const, title: 'Пипер', detail: SUGGESTION }],
    model: 'test',
});

const call = (qs = '') =>
    GET(new NextRequest(`http://localhost/api/t/acme/mzh/documents${qs}`), {
        params: Promise.resolve({ tenantSlug: 'acme' }),
    });

describeFn('МЗХ documents feed (integration — real DB)', () => {
    let prisma: PrismaClient;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
    });

    beforeEach(async () => {
        await prisma.sourceDocumentDiscovery.deleteMany({});
        await prisma.sourceListingRead.deleteMany({});
        sendEmail.mockReset();
        sendEmail.mockResolvedValue(undefined);
        getTenantCtx.mockReset();
        getTenantCtx.mockResolvedValue(makeRequestContext('READER'));
        site = {
            [OA]: pdf('2026/11/11/operativen_analiz_2026-11-11', 'Оперативен анализ към 11.11.2026'),
            [TK]: pdf('2026/09/01/tk_vineni_lozia', 'Технологични карти — винени лозя'),
            [AD]: pdf('2025/12/08/ad_2025', 'Аграрен доклад 2025'),
            [NEWS]: news('ministr', 'Министър: разговор за ОСП'),
            [`${NEWS}?page=2`]: '',
            [`${NEWS}?page=3`]: '',
        };
    });

    afterAll(async () => {
        await prisma.sourceDocumentDiscovery.deleteMany({});
        await prisma.sourceListingRead.deleteMany({});
        await prisma.$disconnect();
    });

    describe('the summary CHECK', () => {
        const row = (over: Record<string, unknown>) => ({
            url: `${MZH_BASE}/media/t/${process.pid}-${Math.random().toString(36).slice(2)}.pdf`,
            series: 'technology-card',
            listingUrl: `${MZH_BASE}${TK}`,
            ...over,
        });

        it('CONTROL — a summary WITH its date inserts', async () => {
            const r = await prisma.sourceDocumentDiscovery.create({
                data: row({ summary: 'Карта.', analysedAt: new Date() }),
            });
            expect(r.summary).toBe('Карта.');
        });

        it('CONTROL — neither, and a date alone, insert (the rule is one-directional)', async () => {
            await expect(prisma.sourceDocumentDiscovery.create({ data: row({}) })).resolves.toBeTruthy();
            await expect(
                prisma.sourceDocumentDiscovery.create({ data: row({ analysedAt: new Date() }) }),
            ).resolves.toBeTruthy();
        });

        it('refuses a summary with no date', async () => {
            // Matched on the constraint NAME, so this asserts that constraint and
            // not merely that something failed.
            await expect(
                prisma.sourceDocumentDiscovery.create({ data: row({ summary: 'Карта.' }) }),
            ).rejects.toThrow(/source_document_discovery_summary_is_dated/);
        });
    });

    it('the analysis stays in the owner’s email, «Обобщи» writes the key points, the route serves them (#3457)', async () => {
        await runSourceDocumentDiscovery({ fetchImpl }); // baseline
        site[TK] += pdf('2026/11/17/tk_zelenchuci_2026', 'Технологични карти — зеленчуци 2026');
        site[`${NEWS}?page=2`] = news('stavki-2026', 'Определени са ставките за обвързаното подпомагане за Кампания 2026');
        site['/media/filer_public/2026/11/17/tk_zelenchuci_2026.pdf'] = '%PDF-1.5 fake';
        site[`${NEWS}stavki-2026/`] = '<html><body><p>Ставките за 2026 г.</p></body></html>';

        const at = new Date('2026-11-18T05:10:30Z');
        const run = await runSourceDocumentDiscovery({ fetchImpl, now: at, extractText: async () => 'текст', analyse });
        expect(run).toMatchObject({ found: 2, notified: 2, mail: 'sent' });

        // The job writes nothing of the analysis onto the rows any more.
        const stored = await prisma.sourceDocumentDiscovery.findMany({ where: { baseline: false } });
        expect(stored).toHaveLength(2);
        for (const r of stored) {
            expect(r.summary).toBeNull();
            expect(r.keyPoints).toEqual([]);
            expect(JSON.stringify(r)).not.toContain(WHATS_NEW);
        }
        // A farmer taps «Обобщи» on the technology card: the points are
        // written once, kept, and a second tap does not ask the model again.
        const card = stored.find((r) => r.series === 'technology-card');
        let asked = 0;
        const write = async () => {
            asked += 1;
            return ['Технологична карта за зеленчуци.', 'Засаждане на пипер 1–20 май.', 'Поливане по график.'];
        };
        const ctx = makeRequestContext('READER');
        const deps = { readText: async () => 'текст', write, configured: () => true, now: () => at };
        expect(await keyPointsForMzhDocument(ctx, card!.id, deps)).toMatchObject({ state: 'ok' });
        expect(await keyPointsForMzhDocument(ctx, card!.id, deps)).toMatchObject({ state: 'ok' });
        expect(asked).toBe(1);
        expect(await keyPointsForMzhDocument(ctx, 'no-such-document', deps)).toBeNull();
        // …while the owner's email still carried all of it.
        const mail = (sendEmail.mock.calls[0][0] as { text: string }).text;
        expect(mail).toContain(WHATS_NEW);
        expect(mail).toContain(SUGGESTION);

        const res = await call();
        expect(res.status).toBe(200);
        const raw = await res.text();
        expect(raw).not.toContain(WHATS_NEW);
        expect(raw).not.toContain(SUGGESTION);
        expect(raw).not.toContain('Пипер');

        const { documents } = JSON.parse(raw) as { documents: Array<Record<string, unknown>> };
        // The three baseline documents are not here; the two new ones are…
        expect(documents).toHaveLength(2);
        // …with ONE instant, the run's, although two `createMany` calls a
        // fetch apart inserted them (the contract: "found in one run share
        // it")…
        expect(new Set(documents.map((d) => d.firstSeenAt))).toEqual(new Set([at.toISOString()]));
        // …in the order the run read them: the technology-card page before
        // the news list.
        expect(documents.map((d) => d.series)).toEqual(['technology-card', 'coupled-support']);
        for (const d of documents) {
            expect(Object.keys(d).sort()).toEqual([
                'baseline', 'firstSeenAt', 'id', 'keyPoints', 'series', 'seriesLabel', 'summary', 'title', 'topics', 'url',
            ]);
            expect(d.summary).toBeNull();
            expect(d.url).toMatch(/^https:\/\/www\.mzh\.government\.bg\//);
            expect(d.seriesLabel).toMatch(/[А-Яа-я]/);
        }
        expect(documents.find((d) => d.series === 'coupled-support')?.seriesLabel).toBe('Обвързано подпомагане');
        expect(documents.find((d) => d.series === 'technology-card')?.keyPoints).toHaveLength(3);
        expect(documents.find((d) => d.series === 'coupled-support')?.keyPoints).toBeNull();
        // Our topics (#3390), from the series at least: coupled support is
        // about subsidies, a technology card about growing.
        expect(documents.find((d) => d.series === 'coupled-support')?.topics).toContain('subsidies');
        expect(documents.find((d) => d.series === 'technology-card')?.topics).toContain('technology');
    });

    it('newest run first, a run’s finds in МЗХ’s page order on every read, and `limit` takes from the top', async () => {
        await runSourceDocumentDiscovery({ fetchImpl }); // baseline
        // Three cards appear between two runs, listed on the page as А, Б, В.
        site[TK] +=
            pdf('2026/11/17/tk_a', 'Технологична карта А') +
            pdf('2026/11/17/tk_b', 'Технологична карта Б') +
            pdf('2026/11/17/tk_c', 'Технологична карта В');
        const earlier = new Date('2026-11-18T05:10:00Z');
        await runSourceDocumentDiscovery({ fetchImpl, now: earlier });
        site[AD] += pdf('2026/12/08/ad_2026', 'Аграрен доклад 2026');
        await runSourceDocumentDiscovery({ fetchImpl, now: new Date('2026-12-09T05:10:00Z') });

        const first = await call();
        const { documents } = (await first.json()) as { documents: Array<{ title: string; summary: unknown; firstSeenAt: string }> };
        // The later run on top. Then the earlier run's three, which TIE on
        // `firstSeenAt` and come back as МЗХ listed them: `id` ascending over
        // Prisma's insertion-ordered cuids. Descending would read В, Б, А —
        // on a newest-first page, the older document above the newer one.
        expect(documents.map((d) => d.title)).toEqual([
            'Аграрен доклад 2026',
            'Технологична карта А',
            'Технологична карта Б',
            'Технологична карта В',
        ]);
        expect(new Set(documents.slice(1).map((d) => d.firstSeenAt))).toEqual(new Set([earlier.toISOString()]));
        // Not analysed (no `analyse` injected, no API key in tests): listed
        // anyway, with a null summary.
        expect(documents.every((d) => d.summary === null)).toBe(true);
        // One order on every read — which is what keeps the ETag stable.
        const again = await call();
        expect(again.headers.get('ETag')).toBe(first.headers.get('ETag'));

        const top = (await (await call('?limit=1')).json()) as { documents: Array<{ title: string }> };
        expect(top.documents.map((d) => d.title)).toEqual(['Аграрен доклад 2026']);
    });

    it('an empty feed before anything new is found is a 200 with no documents', async () => {
        await runSourceDocumentDiscovery({ fetchImpl }); // baseline only
        expect(await prisma.sourceDocumentDiscovery.count()).toBe(3);
        const res = await call();
        expect(res.status).toBe(200);
        // The catalogue is served whatever the page holds (#3390).
        const body = (await res.json()) as { documents: unknown[]; topics: Array<{ key: string }> };
        expect(body.documents).toEqual([]);
        expect(body.topics.map((t) => t.key)).toEqual(['subsidies', 'technology', 'markets', 'legislation']);
        // The «МЗХ» page's archive (#3398) lists the baseline, each marked.
        const archive = (await (await call('?archive=1')).json()) as { documents: Array<{ baseline: boolean }> };
        expect(archive.documents).toHaveLength(3);
        expect(archive.documents.every((d) => d.baseline)).toBe(true);
    });
});
