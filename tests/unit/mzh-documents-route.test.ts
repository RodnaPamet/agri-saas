/**
 * `GET /api/t/[tenantSlug]/mzh/documents` (#3308) — the «Начало» feed of
 * newly published МЗХ documents.
 *
 * The shape is a contract agrent-ios built against in parallel, so these
 * EXECUTE the route over mocked rows and hold the response to that contract:
 * exactly seven keys per document, newest first, baseline rows asked away in
 * the query, a Bulgarian series name, an absolute https link, an ISO instant —
 * and `limit` outside 1..100 refused with the coded, translated
 * `INVALID_LIMIT` rather than clamped.
 *
 * The real database half (the job writes, the route reads, Postgres orders)
 * is `tests/integration/mzh-documents-feed.test.ts`.
 */
const findMany = jest.fn();
jest.mock('@/lib/prisma', () => ({
    prisma: { sourceDocumentDiscovery: { findMany: (...a: unknown[]) => findMany(...a) } },
}));
const getTenantCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({ getTenantCtx: (...a: unknown[]) => getTenantCtx(...a) }));

import { NextRequest } from 'next/server';
import { z } from 'zod';

import { GET } from '@/app/api/t/[tenantSlug]/mzh/documents/route';
import {
    MZH_DOCUMENTS_DEFAULT_LIMIT,
    MZH_DOCUMENTS_MAX_LIMIT,
    MzhDocumentSchema,
} from '@/app-layer/schemas/mzh-documents.schemas';
import { asHttpsUrl, listMzhDocuments } from '@/app-layer/usecases/mzh-documents';
import { unauthorized } from '@/lib/errors/types';
import { MZH_SERIES } from '@/lib/sources/mzh-listings';
import { makeRequestContext } from '../helpers/make-context';

const call = (qs = '', headers: Record<string, string> = {}) =>
    GET(new NextRequest(`http://localhost/api/t/acme/mzh/documents${qs}`, { headers }), {
        params: Promise.resolve({ tenantSlug: 'acme' }),
    });

/**
 * A row as Prisma would return it — plus the columns the feed must NOT carry,
 * so a mapper that spread the row would be caught rather than merely untested.
 */
const row = (over: Record<string, unknown> = {}) => ({
    id: 'doc-2',
    series: 'technology-card',
    title: 'Технологични карти — зеленчуци 2026',
    url: 'https://www.mzh.government.bg/media/filer_public/2026/11/17/tk_zelenchuci_2026.pdf',
    firstSeenAt: new Date('2026-11-18T05:10:03Z'),
    summary: 'Технологична карта за домати, пипер и краставици за 2026 г.',
    listingUrl: 'https://www.mzh.government.bg/bg/sektori/rastenievadstvo/tehnologichni-karti/',
    baseline: false,
    notifiedAt: new Date('2026-11-18T05:11:00Z'),
    analysedAt: new Date('2026-11-18T05:10:40Z'),
    keyPoints: ['Технологична карта за домати, пипер и краставици за 2026 г.', 'Засаждане на пипер 1–20 май.', 'Поливане по график.'],
    keyPointsAt: new Date('2026-12-08T09:00:00Z'),
    ...over,
});

/** The contract, with nothing extra allowed — `.strict()` on top of the documented schema. */
const StrictFeed = z
    .object({
        documents: z.array(MzhDocumentSchema.strict()),
        topics: z.array(z.object({ key: z.string(), label: z.string() }).strict()),
    })
    .strict();

/** The topic catalogue every 200 carries (#3390). */
const CATALOGUE = [
    { key: 'subsidies', label: 'Субсидии и плащания' },
    { key: 'technology', label: 'Технологии и растениевъдство' },
    { key: 'markets', label: 'Пазари и анализи' },
    { key: 'legislation', label: 'Законодателство' },
];

beforeEach(() => {
    findMany.mockReset();
    getTenantCtx.mockReset();
    getTenantCtx.mockResolvedValue(makeRequestContext('READER'));
    findMany.mockResolvedValue([row()]);
});

describe('the 200 is the contract', () => {
    it('serves exactly the ten contract fields, values as stored, and the topic catalogue', async () => {
        const res = await call();
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(() => StrictFeed.parse(body)).not.toThrow();
        expect(body).toEqual({
            documents: [
                {
                    id: 'doc-2',
                    series: 'technology-card',
                    seriesLabel: 'Технологична карта',
                    title: 'Технологични карти — зеленчуци 2026',
                    url: 'https://www.mzh.government.bg/media/filer_public/2026/11/17/tk_zelenchuci_2026.pdf',
                    firstSeenAt: '2026-11-18T05:10:03.000Z',
                    // Retired (#3457): null whatever the row still holds.
                    summary: null,
                    keyPoints: ['Технологична карта за домати, пипер и краставици за 2026 г.', 'Засаждане на пипер 1–20 май.', 'Поливане по график.'],
                    baseline: false,
                    // Derived on the read from the series and the words (#3390).
                    topics: ['technology'],
                },
            ],
            topics: CATALOGUE,
        });
    });

    it('asks for non-baseline rows, newest first with a stable tie-break, and only the columns it serves', async () => {
        await call();
        expect(findMany).toHaveBeenCalledTimes(1);
        const args = findMany.mock.calls[0][0];
        expect(args.where).toEqual({ baseline: false });
        // `id` ASCENDING: a run's finds tie on `firstSeenAt`, and ascending
        // ids are the order the run inserted them — МЗХ's own page order.
        // What that order IS on a real database is the integration suite's.
        expect(args.orderBy).toEqual([{ firstSeenAt: 'desc' }, { id: 'asc' }]);
        expect(args.take).toBe(MZH_DOCUMENTS_DEFAULT_LIMIT);
        // The SELECT is the second wall after the mapper: a column it does not
        // name never leaves the database.
        expect(Object.keys(args.select).sort()).toEqual([
            'baseline', 'firstSeenAt', 'id', 'keyPoints', 'keyPointsAt', 'series', 'title', 'url',
        ]);
    });

    // The «МЗХ» page's archive (#3398): the back catalogue only when asked
    // for by name, so «Начало»'s one row never shows an old document as news.
    it.each([
        ['archive=1 adds the baseline rows', '?archive=1', {}],
        ['no archive: new documents only', '', { baseline: false }],
        ['any other value is no archive', '?archive=true', { baseline: false }],
        ['an empty value is no archive', '?archive=', { baseline: false }],
    ])('%s', async (_name, query, where) => {
        await call(query);
        expect(findMany.mock.calls[0][0].where).toEqual(where);
    });

    it('marks a baseline row as one, so the phone shows it no date', async () => {
        findMany.mockResolvedValue([row({ baseline: true })]);
        const { documents } = await (await call('?archive=1')).json();
        expect(documents[0].baseline).toBe(true);
    });

    it('keeps a null title null, and no key points null — a document nobody asked about is still listed', async () => {
        findMany.mockResolvedValue([row({ title: null, keyPoints: [], keyPointsAt: null })]);
        const { documents } = await (await call()).json();
        expect(documents[0]).toMatchObject({ title: null, summary: null, keyPoints: null });
    });

    it('an empty feed is an empty array, not an error', async () => {
        findMany.mockResolvedValue([]);
        const res = await call();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ documents: [], topics: CATALOGUE });
    });

    it('keeps the order the query returned', async () => {
        findMany.mockResolvedValue([
            row({ id: 'newer', firstSeenAt: new Date('2026-12-01T05:10:00Z') }),
            row({ id: 'older', firstSeenAt: new Date('2026-11-18T05:10:00Z') }),
        ]);
        const { documents } = await (await call()).json();
        expect(documents.map((d: { id: string }) => d.id)).toEqual(['newer', 'older']);
    });
});

describe('seriesLabel — the Bulgarian name, never the slug while a name exists', () => {
    it.each(MZH_SERIES.map((s) => [s]))('%s is named in Bulgarian', async (series) => {
        findMany.mockResolvedValue([row({ series })]);
        const { documents } = await (await call()).json();
        expect(documents[0].seriesLabel).not.toBe(series);
        expect(documents[0].seriesLabel).toMatch(/^[А-Яа-я«»„“ ,.-]+$/);
    });

    it('a series with no name comes back as its slug, not as a dotted catalogue key', async () => {
        findMany.mockResolvedValue([row({ series: 'series-added-later' })]);
        const { documents } = await (await call()).json();
        expect(documents[0].seriesLabel).toBe('series-added-later');
    });
});

describe('url — absolute https, as the contract states', () => {
    it('upgrades an http:// link МЗХ wrote on its page', async () => {
        findMany.mockResolvedValue([row({ url: 'http://www.mzh.government.bg/media/filer_public/x.pdf' })]);
        const { documents } = await (await call()).json();
        expect(documents[0].url).toBe('https://www.mzh.government.bg/media/filer_public/x.pdf');
    });

    it('drops a row whose link the parser could not have written, and serves the rest', async () => {
        findMany.mockResolvedValue([
            row({ id: 'not-a-url', url: 'not a url' }),
            row({ id: 'elsewhere', url: 'https://mzh-government.example/a.pdf' }),
            row({ id: 'good' }),
        ]);
        const { documents } = await (await call()).json();
        expect(documents.map((d: { id: string }) => d.id)).toEqual(['good']);
    });

    it.each([
        ['https kept', 'https://www.mzh.government.bg/a.pdf', 'https://www.mzh.government.bg/a.pdf'],
        ['http upgraded', 'http://mzh.government.bg/a.pdf', 'https://mzh.government.bg/a.pdf'],
        ['another scheme refused', 'ftp://www.mzh.government.bg/a.pdf', null],
        ['another host refused', 'https://example.com/a.pdf', null],
        // WHATWG parsing reads the first path segment as the HOST here, so
        // this is `https://a.pdf/` — refused by the host rule, not by luck.
        ['an empty authority refused', 'https:///a.pdf', null],
        ['garbage refused', '::', null],
    ])('asHttpsUrl: %s', (_label, raw, expected) => {
        expect(asHttpsUrl(raw)).toBe(expected);
    });
});

describe('limit — a range, refused outside it', () => {
    it.each([
        ['absent', '', MZH_DOCUMENTS_DEFAULT_LIMIT],
        ['1', '?limit=1', 1],
        ['5', '?limit=5', 5],
        ['the ceiling', `?limit=${MZH_DOCUMENTS_MAX_LIMIT}`, MZH_DOCUMENTS_MAX_LIMIT],
    ])('%s → take %s', async (_label, qs, take) => {
        await call(qs);
        expect(findMany.mock.calls[0][0].take).toBe(take);
    });

    it.each([
        ['one over the ceiling', `?limit=${MZH_DOCUMENTS_MAX_LIMIT + 1}`, 'out_of_range'],
        ['far over it', '?limit=1000', 'out_of_range'],
        ['digits too long to be exact', '?limit=99999999999999999999', 'out_of_range'],
        ['zero', '?limit=0', 'not_an_integer'],
        ['negative', '?limit=-1', 'not_an_integer'],
        ['a decimal', '?limit=1.5', 'not_an_integer'],
        ['letters', '?limit=abc', 'not_an_integer'],
        ['empty', '?limit=', 'empty'],
    ])('%s → 400 INVALID_LIMIT (%s), and nothing is read', async (_label, qs, reason) => {
        const res = await call(qs);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error.code).toBe('INVALID_LIMIT');
        expect(body.error.params).toMatchObject({ reason, label: 'limit' });
        expect(findMany).not.toHaveBeenCalled();
    });

    it('out of range names the ceiling, in Bulgarian', async () => {
        const body = await (await call(`?limit=${MZH_DOCUMENTS_MAX_LIMIT + 1}`)).json();
        expect(body.error.params).toEqual({ reason: 'out_of_range', label: 'limit', max: MZH_DOCUMENTS_MAX_LIMIT });
        // No session language in this request, so the server's fallback — the
        // farmer's language, Bulgarian — is what a client receives.
        expect(body.error.message).toBe(
            `Невалидна стойност за параметъра „limit“: трябва да е цяло число от 1 до ${MZH_DOCUMENTS_MAX_LIMIT}.`,
        );
    });

    it('the caller is resolved BEFORE the query: an anonymous request is a 401 whatever its limit', async () => {
        getTenantCtx.mockRejectedValue(unauthorized());
        const res = await call('?limit=abc');
        expect(res.status).toBe(401);
        expect(findMany).not.toHaveBeenCalled();
    });
});

describe('conditional revalidation', () => {
    it('carries a weak ETag and answers 304 to it', async () => {
        const first = await call();
        const etag = first.headers.get('ETag');
        expect(etag).toMatch(/^W\//);
        expect(first.headers.get('Cache-Control')).toBe('private, no-cache');

        const again = await call('', { 'If-None-Match': etag as string });
        expect(again.status).toBe(304);
        expect(await again.text()).toBe('');
    });

    it('key points arriving change the ETag', async () => {
        findMany.mockResolvedValue([row({ keyPoints: [], keyPointsAt: null })]);
        const before = (await call()).headers.get('ETag');
        findMany.mockResolvedValue([row()]);
        const after = (await call()).headers.get('ETag');
        expect(after).not.toBe(before);
    });
});

describe('the usecase on its own', () => {
    it('clamps a limit no route validated, so a second caller cannot read unbounded', async () => {
        const ctx = makeRequestContext('READER');
        await listMzhDocuments(ctx, 10_000);
        await listMzhDocuments(ctx, 0);
        await listMzhDocuments(ctx, Number.NaN);
        expect(findMany.mock.calls.map((c) => c[0].take)).toEqual([MZH_DOCUMENTS_MAX_LIMIT, 1, 1]);
    });

    it.each(['READER', 'AUDITOR', 'EDITOR', 'ADMIN', 'OWNER'])('any member may read — %s', async (role) => {
        await expect(listMzhDocuments(makeRequestContext(role), 5)).resolves.toEqual({
            documents: [expect.objectContaining({ id: 'doc-2' })],
            topics: CATALOGUE,
        });
    });
});
