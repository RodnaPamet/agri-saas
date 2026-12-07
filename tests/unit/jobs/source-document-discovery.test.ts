/**
 * `source-document-discovery` — agri-saas#3146, second slice: МЗХ's listing
 * pages, daily; the first read baselines, later reads announce what is new by
 * email (owner, 2026-11-17), and nothing is stamped before a send succeeded.
 */
type Row = {
    id: string; url: string; series: string; listingUrl: string; title: string | null;
    baseline: boolean; firstSeenAt: Date; notifiedAt: Date | null;
    summary?: string | null; analysedAt?: Date | null;
};
const store = new Map<string, Row>();
const listingsRead = new Set<string>();
let nextId = 0;
/** Every `update` the job made, as it made it — the summary write is asserted from these. */
const updates: Array<{ where: { id: string }; data: Record<string, unknown> }> = [];
/** Set to make the next summary write fail, as a database error would. */
let failUpdate = false;
/** The `orderBy` of the job's last read of pending rows, as it asked for it. */
let pendingOrderBy: unknown;

jest.mock('@/lib/prisma', () => ({
    prisma: {
        sourceListingRead: {
            findMany: async ({ where, take }: { where: { listingUrl: { in: string[] } }; take?: number }) => {
                expect(typeof take).toBe('number');
                return where.listingUrl.in.filter((u) => listingsRead.has(u)).map((listingUrl) => ({ listingUrl }));
            },
            upsert: async ({ where }: { where: { listingUrl: string } }) => {
                listingsRead.add(where.listingUrl);
                return { listingUrl: where.listingUrl };
            },
        },
        sourceDocumentDiscovery: {
            findMany: async ({ where, take, orderBy }: { where: Record<string, unknown>; take?: number; orderBy?: unknown }) => {
                expect(typeof take).toBe('number');
                const rows = [...store.values()];
                if ('listingUrl' in where) {
                    const urls = (where.listingUrl as { in: string[] }).in;
                    return rows.filter((r) => urls.includes(r.listingUrl));
                }
                // The summary catch-up (#3396): never answered for, newest first.
                if ('analysedAt' in where) {
                    return rows
                        .filter((r) => r.summary == null && r.analysedAt == null)
                        .sort((a, b) => b.firstSeenAt.getTime() - a.firstSeenAt.getTime())
                        .slice(0, take);
                }
                pendingOrderBy = orderBy;
                return rows
                    .filter((r) => r.baseline === where.baseline && r.notifiedAt === null)
                    .sort((a, b) => a.firstSeenAt.getTime() - b.firstSeenAt.getTime());
            },
            createMany: async ({ data }: { data: Array<Omit<Row, 'id' | 'firstSeenAt' | 'notifiedAt'> & { firstSeenAt?: Date }> }) => {
                let count = 0;
                for (const d of data) {
                    if (store.has(d.url)) continue;
                    // The instant the job passed; the column default only if
                    // it passed none — a distinct value per row, as Prisma's
                    // per-query `now()` across listings would be.
                    store.set(d.url, { ...d, id: `d${++nextId}`, firstSeenAt: d.firstSeenAt ?? new Date(nextId), notifiedAt: null });
                    count += 1;
                }
                return { count };
            },
            updateMany: async ({ where, data }: { where: { id: { in: string[] } }; data: { notifiedAt: Date } }) => {
                let count = 0;
                for (const r of store.values()) if (where.id.in.includes(r.id)) { r.notifiedAt = data.notifiedAt; count += 1; }
                return { count };
            },
            update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
                if (failUpdate) throw new Error('connection terminated');
                updates.push(args);
                const r = [...store.values()].find((x) => x.id === args.where.id);
                if (!r) throw new Error(`no row ${args.where.id}`);
                Object.assign(r, args.data);
                return r;
            },
        },
    },
}));

const sendEmail = jest.fn();
jest.mock('@/lib/mailer', () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a) }));

let notifyEmail: string | undefined = 'owner@example.test';
jest.mock('@/env', () => {
    // A Proxy over the real env: `@t3-oss/env-nextjs` has no own keys, so a
    // spread would empty it (see p5-8-triage-alert).
    const actual = jest.requireActual('@/env') as { env: Record<string, unknown> };
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get(target, prop, receiver) {
                if (prop === 'MZH_WATCH_NOTIFY_EMAIL') return notifyEmail;
                return Reflect.get(target, prop, receiver);
            },
        }),
    };
});

const warn = jest.fn();
const info = jest.fn();
const error = jest.fn();
jest.mock('@/lib/observability/logger', () => ({
    logger: {
        warn: (...a: unknown[]) => warn(...a),
        info: (...a: unknown[]) => info(...a),
        error: (...a: unknown[]) => error(...a),
    },
}));

import { runSourceDocumentDiscovery } from '@/app-layer/jobs/source-document-discovery';
import type { MzhDocumentAnalysis, MzhDocumentToAnalyse } from '@/app-layer/ai/mzh-document-analyst';
import { MZH_BASE } from '@/lib/sources/mzh-listings';
import { parseSchemaModels } from '../../helpers/prisma-schema-models';

const pdf = (path: string, text: string) => `<a href="/media/filer_public/${path}.pdf">${text}</a>`;
const news = (slug: string, title: string) => `<a href="/bg/press-center/novini/${slug}/">${title}</a>`;
const word = (path: string, text: string) => `<a href="/media/filer_public/${path}.docx">${text}</a>`;
const draft = (slug: string, title: string) =>
    `<a href="/bg/normativni-aktove/proekti-na-normativni-aktove/${slug}/">${title}</a>`;

/** The site as a map from path to HTML; anything absent answers 404. */
let site: Record<string, string>;
const fetchImpl = (async (url: string) => {
    const path = url.replace(MZH_BASE, '');
    const html = site[path];
    return html === undefined
        ? new Response('not found', { status: 404 })
        : new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
}) as never;

const OA = '/bg/ikonomicheski-analizi/tekushi-operativni-analizi-za-osnovni-zemedelski-kulturi/';
const TK = '/bg/sektori/rastenievadstvo/tehnologichni-karti/';
const AD = '/bg/politiki-i-programi/otcheti-i-dokladi/agraren-doklad/';
const NEWS = '/bg/press-center/novini/';
const NAREDBI = '/bg/normativni-aktove/naredbi/';
const PROEKTI = '/bg/normativni-aktove/proekti-na-normativni-aktove/';

function baseSite() {
    site = {
        [OA]: pdf('2026/11/11/operativen_analiz_2026-11-11', 'Оперативен анализ към 11.11.2026'),
        [TK]: pdf('2026/09/01/tk_vineni_lozia', 'Технологични карти — винени лозя'),
        [AD]: pdf('2025/12/08/ad_2025', 'Аграрен доклад 2025'),
        [NEWS]: news('ministr', 'Министър: разговор за ОСП'),
        [`${NEWS}?page=2`]: news('ovce', 'Определена е ставката за преходната национална помощ за овце-майки'),
        [`${NEWS}?page=3`]: news('plashtania', 'Започна изплащането на средства по схемите за директни плащания'),
        // #3399: the ordinances (a Word file), the draft acts (pages).
        [NAREDBI]: word('2026/11/20/naredba_6_ot_2026', 'Наредба № 6 от 18 ноември 2026 г.'),
        [PROEKTI]:
            draft('proekt-na-naredba-za-izmenenie-191126', 'Проект на Наредба за изменение на Наредба № 2')
            // A link back to the listing itself and one with a query are not documents.
            + `<a href="${PROEKTI}">Проекти на нормативни актове</a><a href="${PROEKTI}?page=2">2</a>`,
    };
}

beforeEach(() => {
    store.clear();
    listingsRead.clear();
    nextId = 0;
    updates.length = 0;
    failUpdate = false;
    pendingOrderBy = undefined;
    notifyEmail = 'owner@example.test';
    [sendEmail, warn, info, error].forEach((m) => m.mockReset());
    sendEmail.mockResolvedValue(undefined);
    baseSite();
});

it('the FIRST read baselines what is already listed and announces nothing', async () => {
    const r = await runSourceDocumentDiscovery({ fetchImpl });
    expect(r.listings.map((l) => [l.listing, l.status, l.baselined, l.found])).toEqual([
        ['operativen-analiz', 'read', 1, 0],
        ['technology-card', 'read', 1, 0],
        ['agraren-doklad', 'read', 1, 0],
        // Three news items read, none a watched series: read, nothing recorded.
        ['news', 'read', 0, 0],
        ['naredba', 'read', 1, 0],
        ['proekt-na-akt', 'read', 1, 0],
        // The support listing reads the SAME news pages and baselines its
        // own first read (#3399): the payment news is archive, not news.
        ['support-news', 'read', 1, 0],
    ]);
    expect(r.mail).toBe('nothing-new');
    expect(sendEmail).not.toHaveBeenCalled();
    expect([...store.values()].every((row) => row.baseline)).toBe(true);
});

it('a later read emails ONE message naming what is new, then stamps it', async () => {
    await runSourceDocumentDiscovery({ fetchImpl });
    site[TK] += pdf('2026/11/17/tk_zelenchuci_2026', 'Технологични карти — зеленчуци 2026');
    site[NEWS] += news('stavki-2026', 'Определени са ставките за обвързаното подпомагане за Кампания 2026');

    const r = await runSourceDocumentDiscovery({ fetchImpl, now: new Date('2026-11-18T05:10:00Z') });
    expect(r.found).toBe(2);
    expect(r.notified).toBe(2);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const msg = sendEmail.mock.calls[0][0] as { to: string; subject: string; text: string; purpose: string };
    expect(msg).toMatchObject({ to: 'owner@example.test', purpose: 'mzh-discovery' });
    expect(msg.subject).toBe('МЗХ: нови документи (2)');
    expect(msg.text).toContain('Технологична карта: Технологични карти — зеленчуци 2026');
    expect(msg.text).toContain('Обвързано подпомагане: Определени са ставките за обвързаното подпомагане за Кампания 2026');
    expect(msg.text).toContain(`${MZH_BASE}/media/filer_public/2026/11/17/tk_zelenchuci_2026.pdf`);

    // Nothing is announced twice.
    sendEmail.mockClear();
    const again = await runSourceDocumentDiscovery({ fetchImpl });
    expect(again.mail).toBe('nothing-new');
    expect(sendEmail).not.toHaveBeenCalled();
});

it('a failed send stamps nothing, and the next run announces it', async () => {
    await runSourceDocumentDiscovery({ fetchImpl });
    site[AD] += pdf('2026/12/08/ad_2026', 'Аграрен доклад 2026');
    sendEmail.mockRejectedValueOnce(new Error('smtp refused'));

    const failed = await runSourceDocumentDiscovery({ fetchImpl });
    expect(failed).toMatchObject({ found: 1, notified: 0, mail: 'failed' });
    expect(error).toHaveBeenCalledWith('mzh-discovery.send_failed', expect.anything());

    const next = await runSourceDocumentDiscovery({ fetchImpl });
    expect(next).toMatchObject({ found: 0, notified: 1, mail: 'sent' });
});

it('with no address nothing is sent or stamped, and the log says why', async () => {
    await runSourceDocumentDiscovery({ fetchImpl });
    site[OA] += pdf('2026/11/18/operativen_analiz_2026-11-18', 'Оперативен анализ към 18.11.2026');
    notifyEmail = undefined;
    const r = await runSourceDocumentDiscovery({ fetchImpl });
    expect(r).toMatchObject({ found: 1, notified: 0, mail: 'no-address' });
    expect(warn).toHaveBeenCalledWith('mzh-discovery.no_contact_address', expect.objectContaining({ pending: 1 }));
    expect([...store.values()].every((row) => row.notifiedAt === null)).toBe(true);
});

it('a listing that fails or parses to nothing is named, and the others are still read', async () => {
    delete site[TK];
    site[AD] = '<div>Страницата е преместена</div>';
    const r = await runSourceDocumentDiscovery({ fetchImpl });
    expect(r.listings.map((l) => [l.listing, l.status])).toEqual([
        ['operativen-analiz', 'read'],
        ['technology-card', 'unreachable'],
        ['agraren-doklad', 'empty'],
        ['news', 'read'],
        ['naredba', 'read'],
        ['proekt-na-akt', 'read'],
        ['support-news', 'read'],
    ]);
    expect(warn).toHaveBeenCalledWith('mzh-discovery.run', expect.objectContaining({
        listingsRead: 5,
        listingsTotal: 7,
        broken: expect.stringContaining('technology-card:unreachable(HTTP 404)'),
    }));
    // A listing that was never read has not been baselined: when it comes
    // back, its first good read baselines rather than announcing everything.
    expect([...store.values()].some((row) => row.series === 'technology-card')).toBe(false);
});

describe('one run, one instant — the feed’s `firstSeenAt` contract (#3308)', () => {
    it('every document a run finds shares `firstSeenAt`, whichever listing it was on', async () => {
        await runSourceDocumentDiscovery({ fetchImpl });
        site[TK] += pdf('2026/11/17/tk_zelenchuci_2026', 'Технологични карти — зеленчуци 2026');
        site[AD] += pdf('2026/12/08/ad_2026', 'Аграрен доклад 2026');
        site[NEWS] += news('stavki-2026', 'Определени са ставките за обвързаното подпомагане за Кампания 2026');

        // No clock injected: three listings, three `createMany` calls, and
        // still ONE value — the run's, not each insert's.
        const r = await runSourceDocumentDiscovery({ fetchImpl });
        expect(r.found).toBe(3);
        const found = [...store.values()].filter((row) => !row.baseline);
        expect(found.map((row) => row.series).sort()).toEqual(['agraren-doklad', 'coupled-support', 'technology-card']);
        expect(new Set(found.map((row) => row.firstSeenAt.getTime())).size).toBe(1);
    });

    it('is the injected clock when there is one', async () => {
        await runSourceDocumentDiscovery({ fetchImpl });
        site[OA] += pdf('2026/11/18/operativen_analiz_2026-11-18', 'Оперативен анализ към 18.11.2026');
        const now = new Date('2026-11-18T05:10:00Z');
        await runSourceDocumentDiscovery({ fetchImpl, now });
        const found = [...store.values()].filter((row) => !row.baseline);
        expect(found.map((row) => row.firstSeenAt)).toEqual([now]);
    });

    it('takes pending rows oldest run first, and a run’s own finds in the order it read them', async () => {
        await runSourceDocumentDiscovery({ fetchImpl });
        site[TK] += pdf('2026/11/17/tk_zelenchuci_2026', 'Технологични карти — зеленчуци 2026');
        await runSourceDocumentDiscovery({ fetchImpl });
        // A run's finds all tie on `firstSeenAt`, so `id` (insertion order) is
        // what decides which five are analysed. The sort itself is the
        // database's; the query is what this can hold.
        expect(pendingOrderBy).toEqual([{ firstSeenAt: 'asc' }, { id: 'asc' }]);
    });
});

describe('the analysis of each new document (owner, 2026-11-26)', () => {
    const analysis = {
        summary: 'Технологична карта за домати, пипер и краставици, 2026.',
        whatsNew: 'Нови срокове за засаждане на пипер в Южна България.',
        suggestions: [{ area: 'calendar' as const, title: 'Пипер, засаждане', detail: 'Срок 1–20 май за юг, стр. 12.' }],
        model: 'test',
    };

    async function laterRun(opts: Parameters<typeof runSourceDocumentDiscovery>[0]) {
        await runSourceDocumentDiscovery({ fetchImpl });
        site[TK] += pdf('2026/11/17/tk_zelenchuci_2026', 'Технологични карти — зеленчуци 2026');
        site['/media/filer_public/2026/11/17/tk_zelenchuci_2026.pdf'] = '%PDF-1.5 fake';
        return runSourceDocumentDiscovery({ fetchImpl, ...opts });
    }

    it('puts the summary, what is new and the suggestions under the document', async () => {
        const analyse = jest.fn(async () => analysis);
        await laterRun({ extractText: async () => 'текст на картата', analyse });
        expect(analyse).toHaveBeenCalledWith(expect.objectContaining({ series: 'technology-card', text: 'текст на картата' }));
        const text = (sendEmail.mock.calls[0][0] as { text: string }).text;
        expect(text).toContain('Технологична карта за домати, пипер и краставици, 2026.');
        expect(text).toContain('Ново: Нови срокове за засаждане на пипер в Южна България.');
        expect(text).toContain('Предложения за Agrent:');
        expect(text).toContain('– [Календар] Пипер, засаждане: Срок 1–20 май за юг, стр. 12.');
    });

    it('says so when the document holds nothing for the app', async () => {
        await laterRun({ extractText: async () => 'x', analyse: async () => ({ ...analysis, whatsNew: '', suggestions: [] }) });
        expect((sendEmail.mock.calls[0][0] as { text: string }).text).toContain('Няма какво да се добави в приложението.');
    });

    it('still sends and stamps the email when the analysis fails or the document cannot be read', async () => {
        const r = await laterRun({ extractText: async () => { throw new Error('pdftotext missing'); }, analyse: async () => analysis });
        expect(r.mail).toBe('sent');
        expect(r.notified).toBe(1);
        const text = (sendEmail.mock.calls[0][0] as { text: string }).text;
        expect(text).toContain('Технологична карта: Технологични карти — зеленчуци 2026');
        expect(text).not.toContain('Предложения за Agrent');
        expect(warn).toHaveBeenCalledWith('mzh-discovery.document_unreadable', expect.anything());
    });
});

describe('the summary is kept for the farmers’ feed, and nothing else of the analysis (#3308)', () => {
    const NOW = new Date('2026-11-18T05:10:00Z');
    const analysis = {
        summary: 'Технологична карта за домати, пипер и краставици, 2026.',
        whatsNew: 'Нови срокове за засаждане на пипер в Южна България.',
        suggestions: [{ area: 'calendar' as const, title: 'Пипер, засаждане', detail: 'Срок 1–20 май за юг, стр. 12.' }],
        model: 'test',
    };

    async function laterRun(opts: Parameters<typeof runSourceDocumentDiscovery>[0]) {
        await runSourceDocumentDiscovery({ fetchImpl });
        site[TK] += pdf('2026/11/17/tk_zelenchuci_2026', 'Технологични карти — зеленчуци 2026');
        site['/media/filer_public/2026/11/17/tk_zelenchuci_2026.pdf'] = '%PDF-1.5 fake';
        return runSourceDocumentDiscovery({ fetchImpl, now: NOW, extractText: async () => 'текст', ...opts });
    }
    const theNewRow = () => [...store.values()].find((r) => r.url.endsWith('tk_zelenchuci_2026.pdf'));

    it('writes the summary and when it was written — those two columns and no others', async () => {
        const r = await laterRun({ analyse: async () => analysis });
        expect(r.summarised).toBe(1);
        expect(updates).toHaveLength(1);
        // EXACTLY these keys: the owner's advice has no way onto the row.
        expect(updates[0]).toEqual({ where: { id: theNewRow()?.id }, data: { summary: analysis.summary, analysedAt: NOW } });
        const stored = JSON.stringify(theNewRow());
        expect(stored).toContain(analysis.summary);
        expect(stored).not.toContain(analysis.whatsNew);
        expect(stored).not.toContain(analysis.suggestions[0].detail);
        // …while the owner still gets all three.
        const text = (sendEmail.mock.calls[0][0] as { text: string }).text;
        expect(text).toContain(analysis.whatsNew);
        expect(text).toContain(analysis.suggestions[0].detail);
    });

    it('stores nothing when there is no analysis', async () => {
        const r = await laterRun({ analyse: async () => null });
        expect(r.summarised).toBe(0);
        expect(updates).toEqual([]);
        expect(theNewRow()?.summary).toBeUndefined();
    });

    it('stores it BEFORE the email, so a failed send loses no summary', async () => {
        sendEmail.mockRejectedValue(new Error('smtp refused'));
        const r = await laterRun({ analyse: async () => analysis });
        expect(r.mail).toBe('failed');
        expect(r.summarised).toBe(1);
        expect(theNewRow()).toMatchObject({ summary: analysis.summary, analysedAt: NOW, notifiedAt: null });
    });

    it('a summary that cannot be stored is reported, and the email still goes out with it', async () => {
        failUpdate = true;
        const r = await laterRun({ analyse: async () => analysis });
        expect(r).toMatchObject({ mail: 'sent', notified: 1, summarised: 0 });
        expect(warn).toHaveBeenCalledWith('mzh-discovery.summary_not_stored', expect.objectContaining({ id: theNewRow()?.id }));
        expect((sendEmail.mock.calls[0][0] as { text: string }).text).toContain(analysis.summary);
        // The run line carries both counts, so the gap is visible there too.
        expect(info).toHaveBeenCalledWith('mzh-discovery.run', expect.objectContaining({ analysed: 1, summarised: 0 }));
    });

    it.each([
        ['in Latin', 'Технологична карта за домати за 2026 г. Agrent вече показва сроковете от предишната.'],
        ['in Cyrillic', 'Агрент може да добави новите срокове за засаждане в календара.'],
    ])('refuses a summary that names the app %s — logged, not stored, and still in the owner’s email', async (_script, summary) => {
        // The owner's brief leaking into the one field farmers read: the
        // prompt asks the model not to, and this is what holds if it does.
        const r = await laterRun({ analyse: async () => ({ ...analysis, summary }) });
        expect(r).toMatchObject({ mail: 'sent', summarised: 0 });
        // Stamped as answered, so the catch-up does not pay for it again
        // (#3396) — and nothing else written to it.
        const mine = updates.filter((u) => u.where.id === theNewRow()?.id);
        expect(mine.map((u) => Object.keys(u.data))).toEqual([['analysedAt']]);
        expect(theNewRow()?.summary).toBeUndefined();
        expect(warn).toHaveBeenCalledWith('mzh-discovery.summary_refused', expect.objectContaining({ id: theNewRow()?.id }));
        expect((sendEmail.mock.calls[0][0] as { text: string }).text).toContain(summary);
        // The gap between the two counts is how the run line shows it.
        expect(info).toHaveBeenCalledWith('mzh-discovery.run', expect.objectContaining({ analysed: 1, summarised: 0 }));
    });

    it('CONTROL — «приложение» is a document’s annex, and a summary naming one is stored', async () => {
        const summary = 'Заповед за ставките по схемите за обвързано подпомагане, с приложение № 1 по култури.';
        const r = await laterRun({ analyse: async () => ({ ...analysis, summary }) });
        expect(r.summarised).toBe(1);
        expect(theNewRow()?.summary).toBe(summary);
        expect(warn).not.toHaveBeenCalledWith('mzh-discovery.summary_refused', expect.anything());
    });

    it('keeps the TEXT of a summary that carries markup, and nothing of one that is only markup', async () => {
        await laterRun({ analyse: async () => ({ ...analysis, summary: '<b>Технологична карта</b> за домати.<script>alert(1)</script>' }) });
        expect(theNewRow()?.summary).toBe('Технологична карта за домати.');

        store.clear(); listingsRead.clear(); updates.length = 0; baseSite();
        const r = await laterRun({ analyse: async () => ({ ...analysis, summary: '<img src=x onerror=alert(1)>' }) });
        expect(r.summarised).toBe(0);
        const mine = updates.filter((u) => u.where.id === theNewRow()?.id);
        expect(mine.map((u) => Object.keys(u.data))).toEqual([['analysedAt']]);
        expect(theNewRow()?.summary).toBeUndefined();
    });

    it('the table has no column for the owner’s advice — every column is something a farmer may be shown', () => {
        // The usecase SELECTs explicitly, so a column like this would not leak
        // by itself; it would be the first step, on the one table whose rows a
        // farmer's home screen reads. Adding one should be a decision.
        const model = parseSchemaModels().find((m) => m.name === 'SourceDocumentDiscovery');
        expect(model).toBeDefined();
        const names = model?.fields.map((f) => f.name) ?? [];
        expect(names).toEqual(expect.arrayContaining(['summary', 'analysedAt']));
        expect(names.filter((n) => /whats.?new|suggest|integration|advice/i.test(n))).toEqual([]);
    });
});

// #3399 — the listings added for the «МЗХ» page.
describe('the ordinances, the draft acts and the support news (#3399)', () => {
    it('reads the news list ONCE for both of its listings', async () => {
        const fetched: string[] = [];
        const counting = (async (url: string) => {
            fetched.push(url);
            return (fetchImpl as unknown as (u: string) => Promise<Response>)(url);
        }) as never;
        await runSourceDocumentDiscovery({ fetchImpl: counting });
        expect(fetched.filter((u) => u === `${MZH_BASE}${NEWS}`)).toHaveLength(1);
        // Positive control: the support listing did read it — its item is recorded.
        expect([...store.values()].map((r) => r.series)).toContain('support-news');
    });

    it('a support item that appears later is NEW, filed once, under its own series', async () => {
        await runSourceDocumentDiscovery({ fetchImpl });
        site[NEWS] += news('de-minimis', 'Прием на заявления по схема de minimis за земеделски производители');
        site[NEWS] += news('stavki', 'Определени са ставките за обвързаното подпомагане за Кампания 2026');
        const r = await runSourceDocumentDiscovery({ fetchImpl });
        const fresh = [...store.values()].filter((row) => !row.baseline);
        expect(fresh.map((row) => row.series).sort()).toEqual(['coupled-support', 'support-news']);
        expect(r.found).toBe(2);
    });

    it('a new ordinance and a new draft are announced on a later read', async () => {
        await runSourceDocumentDiscovery({ fetchImpl });
        site[NAREDBI] += pdf('2026/12/01/naredba_7_ot_2026', 'Наредба № 7 от 2026 г.');
        site[PROEKTI] += draft('proekt-na-postanovlenie-0112', 'Проект на Постановление на Министерския съвет');
        const r = await runSourceDocumentDiscovery({ fetchImpl });
        expect(r.listings.find((l) => l.listing === 'naredba')?.found).toBe(1);
        expect(r.listings.find((l) => l.listing === 'proekt-na-akt')?.found).toBe(1);
    });
});

describe('a Word file is not read as a page (#3399)', () => {
    const { isWordFile } = jest.requireActual('@/app-layer/jobs/source-document-discovery') as
        typeof import('@/app-layer/jobs/source-document-discovery');
    it.each([
        ['https://x/n.docx', Buffer.from('PK\x03\x04'), true],
        ['https://x/n.doc', Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), true],
        ['https://x/download', Buffer.from('PK\x03\x04'), true],
        ['https://x/download', Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), true],
        ['https://x/news/', Buffer.from('<html>'), false],
        ['https://x/a.pdf', Buffer.from('%PDF'), false],
    ])('%s', (url, bytes, word) => {
        expect(isWordFile(url, bytes)).toBe(word);
    });
});

// #3396 — the summary catch-up: every document the model never answered for.
describe('the summary catch-up (#3396)', () => {
    const answer: MzhDocumentAnalysis = {
        summary: 'Документ на МЗХ за земеделските стопани.',
        whatsNew: '',
        suggestions: [],
        model: 'test-model',
    };

    it('summarises the back catalogue once, newest first, and never emails it', async () => {
        const seen: string[] = [];
        const analyse = async (doc: MzhDocumentToAnalyse) => {
            seen.push(doc.url);
            return answer;
        };
        const pdfOk = (async (url: string) =>
            url.endsWith('.pdf') ? new Response('%PDF-1.4', { status: 200 }) : (fetchImpl as unknown as (u: string) => Promise<Response>)(url)) as never;
        const first = await runSourceDocumentDiscovery({ fetchImpl: pdfOk, analyse, extractText: async () => 'текст' });
        // The first read baselines; the catch-up summarises what has text.
        expect(first.mail).toBe('nothing-new');
        expect(sendEmail).not.toHaveBeenCalled();
        expect(first.caughtUp).toBeGreaterThan(0);
        const summarised = [...store.values()].filter((r) => r.summary);
        expect(summarised.length).toBe(first.caughtUp);
        expect(summarised.every((r) => r.baseline)).toBe(true);

        // Paid for once: a second run asks the model about nothing already answered.
        seen.length = 0;
        const second = await runSourceDocumentDiscovery({ fetchImpl: pdfOk, analyse, extractText: async () => 'текст' });
        expect(second.caughtUp).toBe(0);
        expect(seen.filter((u) => u.endsWith('.pdf'))).toEqual([]);
    });

    it('a Word file never reaches the model', async () => {
        const seen: string[] = [];
        await runSourceDocumentDiscovery({
            fetchImpl: (async (url: string) =>
                url.endsWith('.docx')
                    ? new Response(Buffer.from('PK\x03\x04'), { status: 200 })
                    : (fetchImpl as unknown as (u: string) => Promise<Response>)(url)) as never,
            analyse: async (doc) => {
                seen.push(doc.url);
                return answer;
            },
        });
        expect(seen.some((u) => u.endsWith('.docx'))).toBe(false);
        // Positive control: the ordinance was listed, so it was a candidate.
        expect([...store.values()].some((r) => r.url.endsWith('.docx'))).toBe(true);
    });
});
