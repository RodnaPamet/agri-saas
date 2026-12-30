/**
 * The weekly refresh of the counts of Bulgarian farmers, against a real
 * database: a new report is stored and answered from, a doubtful one is not,
 * and the owner is told only when something is wrong.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const sent: { subject: string; text: string }[] = [];
jest.mock('@/lib/mailer', () => ({
    ...jest.requireActual('@/lib/mailer'),
    sendEmail: jest.fn(async (m: { subject: string; text: string }) => { sent.push(m); }),
}));
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get: (t, prop) => (prop === 'MZH_WATCH_NOTIFY_EMAIL' ? 'owner@example.test' : Reflect.get(t, prop)),
        }),
    };
});

import { runFarmSectorFigures } from '@/app-layer/jobs/farm-sector-figures';
import { getSectorFigures } from '@/app-layer/usecases/farm-sector-statistics';
import { BASELINE_FIGURES, SURVEY_PAGE } from '@/lib/agro/sector-statistics/survey';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const fixture = (name: string) => readFileSync(join(__dirname, '../fixtures/sector-statistics', name), 'utf8');

const MZH = 'https://www.mzh.government.bg';
const REPORT_2026 = BASELINE_FIGURES[0]!.source.url;
const CAMPAIGN_2026 = BASELINE_FIGURES.find((f) => f.period === '2026')!.source.url;
const REPORT_2027 = `${MZH}/media/filer_public/2027/11/26/ad_2027.pdf`;
const CAMPAIGN_2027 = `${MZH}/bg/press-center/novini/kampaniya-2027-priklyuchi/`;

/** The 2026 report's table, a year on: 2025/2026 is final now and a new year is open. */
const report2027 = fixture('report-2026.txt')
    .replace('2025/2026*', '2025/2026   2026/2027*')
    .replace('64 097*', '65 210     63 900*')
    .replace(/юни 2026/g, 'юни 2027');
const campaign2027 = fixture('campaign-2026.txt')
    .replace(/2026/g, '2027').replace(/61 326/g, '60 105').replace('3 850 697', '3 841 002');

type Pages = Record<string, string | number>;
function deps(pages: Pages, now: string) {
    const asked: string[] = [];
    const all: Pages = {
        [REPORT_2026]: fixture('report-2026.txt'),
        [CAMPAIGN_2026]: fixture('campaign-2026.txt'),
        [SURVEY_PAGE]: '<a href="/media/bg_ifs2023_table_1.xlsx">т. 1</a>',
        ...pages,
    };
    return {
        asked,
        now: new Date(now),
        fetchImpl: (async (url: string) => {
            asked.push(url);
            const page = all[url];
            if (typeof page !== 'string') return new Response('', { status: page ?? 404 });
            return new Response(url.endsWith('.pdf') ? `%PDF${page}` : page);
        }) as never,
        extractText: async (pdf: Buffer) => pdf.toString('utf8').slice(4),
    };
}

describeFn('farm-sector-figures', () => {
    const db = prismaTestClient();
    const discover = (url: string, series: string, title: string) =>
        db.sourceDocumentDiscovery.create({ data: { url, series, title, listingUrl: `${MZH}/sector-test/` } });
    const clean = async () => {
        await db.farmSectorFigure.deleteMany({});
        await db.sourceDocumentDiscovery.deleteMany({ where: { series: { in: ['agraren-doklad', 'support-news'] } } });
    };
    beforeEach(async () => { sent.length = 0; await clean(); });
    afterAll(async () => { await clean(); await db.$disconnect(); });

    it('a quiet week reads both documents, changes nothing and writes to nobody', async () => {
        const r = await runFarmSectorFigures(deps({}, '2027-01-04T05:20:00Z'));
        expect(r).toEqual({ read: 2, changed: [], problems: [], mail: 'not-needed' });
        expect(sent).toHaveLength(0);
        expect(await db.farmSectorFigure.count()).toBe(7);
        const again = await runFarmSectorFigures(deps({}, '2027-01-11T05:20:00Z'));
        expect(again.changed).toEqual([]);
        expect(await db.farmSectorFigure.count()).toBe(7);
    });

    it('a new report and a new campaign are answered from the same day', async () => {
        await discover(REPORT_2027, 'agraren-doklad', 'Аграрен доклад `2027');
        await discover(CAMPAIGN_2027, 'support-news', 'Кампания 2027 приключи с подадени 60 105 заявления за подпомагане');
        await discover(`${MZH}/bg/press-center/novini/other/`, 'support-news', 'Преведени са плащания за Кампания 2027');
        const d = deps({ [REPORT_2027]: report2027, [CAMPAIGN_2027]: campaign2027 }, '2027-11-29T05:20:00Z');
        const r = await runFarmSectorFigures(d);
        expect(r.problems).toEqual([]);
        expect(r.changed).toEqual([
            'registered-farmers 2025/2026: 65210',
            'registered-farmers 2026/2027: 63900',
            'direct-payment-applications 2027: 60105',
        ]);
        expect(d.asked).toEqual([REPORT_2027, CAMPAIGN_2027, SURVEY_PAGE]);
        const figures = await getSectorFigures();
        expect(figures.find((f) => f.period === '2025/2026')).toMatchObject({ value: 65_210, provisional: false });
        expect(figures.find((f) => f.period === '2026/2027')).toMatchObject({
            value: 63_900, provisional: true, asOf: '2027-06', source: { title: 'Аграрен доклад 2027', published: '2027-11-26' },
        });
        expect(figures.find((f) => f.period === '2027')).toMatchObject({ value: 60_105, areaHa: 3_841_002 });
    });

    it('passes over a headline that only sounds like the campaign\'s news', async () => {
        const talks = `${MZH}/bg/press-center/novini/informacionnata-kampaniya/`;
        await discover(talks, 'support-news', 'Информационната кампания за директните плащания за 2027 г. приключи');
        const d = deps({ [talks]: '<p>12 Март 2027</p><p>Срещите във всички области приключиха.</p>' }, '2027-03-15T05:20:00Z');
        expect(await runFarmSectorFigures(d)).toEqual({ read: 2, changed: [], problems: [], mail: 'not-needed' });
        expect(d.asked).toEqual([REPORT_2026, talks, CAMPAIGN_2026, SURVEY_PAGE]);
    });

    it('a report that contradicts a known year stores nothing and is reported', async () => {
        await discover(REPORT_2027, 'agraren-doklad', 'Аграрен доклад `2027');
        const wrong = report2027.replace('67 742', '76 742');
        const r = await runFarmSectorFigures(deps({ [REPORT_2027]: wrong }, '2027-11-29T05:20:00Z'));
        expect(r.problems.map((p) => p.code)).toEqual(['refused', 'overdue']);
        expect(await db.farmSectorFigure.count({ where: { kind: 'registered-farmers' } })).toBe(0);
        expect((await getSectorFigures()).find((f) => f.period === '2025/2026')?.value).toBe(64_097);
        expect(sent).toHaveLength(1);
        expect(sent[0]!.text).toContain('не е записано');
        // A key that is missing from the catalogue comes back as itself.
        expect(sent[0]!.text + sent[0]!.subject).not.toContain('farmSectorFigures');
    });

    it('says what it could not read, what is late, and that a new survey is out', async () => {
        const r = await runFarmSectorFigures(deps(
            { [REPORT_2026]: 503, [SURVEY_PAGE]: '<a href="/media/bg_ifs2026_table_1.xlsx">т. 1</a>' },
            '2028-02-07T05:20:00Z',
        ));
        expect(r.problems.map((p) => `${p.code} ${'kind' in p ? p.kind : p.detail}`)).toEqual([
            'unreadable registered-farmers',
            'overdue registered-farmers',
            'overdue direct-payment-applications',
            'new-survey 2026',
        ]);
        expect(r.mail).toBe('sent');
        expect(sent[0]!.text).toContain('2026');
        const blank = await runFarmSectorFigures(deps({ [SURVEY_PAGE]: '<p></p>' }, '2027-01-04T05:20:00Z'));
        expect(blank.problems.map((p) => p.code)).toEqual(['survey-page']);
    });
});
