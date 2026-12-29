/**
 * The official counts of Bulgarian farmers (owner, 2026-12-29): the readers
 * against real extracts of three yearly reports and three campaign news items,
 * the checks that refuse a misread number, and what the assistant is given.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const findMany = jest.fn();
jest.mock('@/lib/prisma', () => ({ prisma: { farmSectorFigure: { findMany: (...a: unknown[]) => findMany(...a) } } }));

import { ASSISTANT_TOOLS, TOOL_RESULT_MAX_CHARS, runTool } from '@/app-layer/ai/assistant/tools';
import { getFarmSectorStatistics } from '@/app-layer/usecases/farm-sector-statistics';
import {
    acceptCampaign,
    acceptRegister,
    closedCampaignYear,
    newestSurveyYear,
    readClosedCampaign,
    readRegisteredFarmers,
} from '@/lib/agro/sector-statistics/read';
import { BASELINE_FIGURES, SECTOR_TOPICS, SURVEY } from '@/lib/agro/sector-statistics/survey';

import { makeRequestContext } from '../helpers/make-context';

const fixture = (name: string) => readFileSync(join(__dirname, '../fixtures/sector-statistics', name), 'utf8');
const sum = (ns: readonly number[]) => ns.reduce((a, b) => a + b, 0);

beforeEach(() => findMany.mockReset().mockResolvedValue([]));

describe('the survey, as transcribed', () => {
    it('adds up to its own totals, give or take the publication\'s rounding', () => {
        expect(sum(SURVEY.legalForms.map((l) => l.farms))).toBe(SURVEY.farms);
        expect(sum(SURVEY.legalForms.map((l) => l.areaHa))).toBe(SURVEY.areaHa);
        expect(sum(SURVEY.sizes.map((c) => c.farms))).toBe(SURVEY.farms);
        expect(Math.abs(sum(SURVEY.sizes.map((c) => c.outputThousandEur)) - SURVEY.outputThousandEur)).toBeLessThanOrEqual(1);
        expect(Math.abs(sum(SURVEY.regions.map((r) => r.farms)) - SURVEY.farms)).toBeLessThanOrEqual(1);
        expect(sum(SURVEY.regions.map((r) => r.farms2020))).toBe(SURVEY.farms2020);
        expect(Math.abs(sum(SURVEY.regions.map((r) => r.areaHa)) - SURVEY.areaHa)).toBeLessThanOrEqual(1);
    });
});

describe('the register\'s table in «Аграрен доклад»', () => {
    it.each([
        ['report-2024.txt', '2018/2019', 88_162, '2023/2024', 65_057, '2024-06'],
        ['report-2025.txt', '2019/2020', 80_905, '2024/2025', 66_310, '2025-06'],
        ['report-2026.txt', '2020/2021', 76_965, '2025/2026', 64_097, '2026-06'],
    ])('%s', (file, first, firstCount, last, lastCount, asOf) => {
        const read = readRegisteredFarmers(fixture(file))!;
        expect(read).toHaveLength(6);
        expect(read[0]).toMatchObject({ period: first, value: firstCount, provisional: false, asOf: null });
        expect(read[5]).toMatchObject({ period: last, value: lastCount, provisional: true, asOf });
        expect(read.filter((r) => r.provisional)).toHaveLength(1);
        expect(acceptRegister(read, BASELINE_FIGURES)).toBeNull();
    });

    it('is what the code carries for 2026', () => {
        const read = readRegisteredFarmers(fixture('report-2026.txt'))!;
        const held = BASELINE_FIGURES.filter((f) => f.kind === 'registered-farmers');
        expect(read).toEqual(held.map(({ period, value, areaHa, provisional, asOf }) => ({ period, value, areaHa, provisional, asOf })));
    });

    it('reads nothing where a column is missing or the table is not there', () => {
        const text = fixture('report-2026.txt');
        expect(readRegisteredFarmers(text.replace('72 371', ''))).toBeNull();
        expect(readRegisteredFarmers(text.replace('2021/2022', '2031/2032'))).toBeNull();
        expect(readRegisteredFarmers('регистрирани по реда на Наредба № 3 от 1999 г.')).toBeNull();
    });

    it('is refused when a known year reads differently, or a year jumps', () => {
        const read = readRegisteredFarmers(fixture('report-2026.txt'))!;
        const with_ = (period: string, value: number) => read.map((r) => (r.period === period ? { ...r, value } : r));
        expect(acceptRegister(with_('2022/2023', 70_678), BASELINE_FIGURES)).toContain('2022/2023');
        expect(acceptRegister(with_('2025/2026', 34_097), BASELINE_FIGURES)).toContain('too far');
        expect(acceptRegister(read.slice(-2), BASELINE_FIGURES)).toContain('two known years');
    });
});

describe('the news that a campaign has closed', () => {
    it.each([
        ['campaign-2024.txt', 'Кампания 2024 приключи с подадени 63 431 заявления за подпомагане', '2024'],
        ['campaign-2025.txt', 'Kампания `2025 за директни плащания приключи', '2025'],
        ['campaign-2026.txt', 'Кампания 2026 приключи с подадени 61 326 заявления за подпомагане', '2026'],
    ])('%s', (file, title, year) => {
        const held = BASELINE_FIGURES.find((f) => f.period === year)!;
        const read = readClosedCampaign(title, fixture(file))!;
        expect(read).toMatchObject({ period: year, value: held.value, areaHa: held.areaHa, published: held.source.published });
        expect(acceptCampaign(read, BASELINE_FIGURES)).toBeNull();
    });

    it('is not the news of a campaign still open, or of anything else', () => {
        expect(closedCampaignYear('До момента 702 производители са подали заявления по Кампания`2025')).toBeNull();
        expect(closedCampaignYear('Приключи приемът на заявления за 2026 г.')).toBeNull();
        expect(readClosedCampaign('Кампания 2027 приключи', 'Общо 8 264 заявления за животни са подадени.')).toBeNull();
    });

    it('is refused when it is far from the campaign before', () => {
        const read = readClosedCampaign('Кампания 2026 приключи', fixture('campaign-2026.txt'))!;
        expect(acceptCampaign({ ...read, period: '2027', value: 7_950 }, BASELINE_FIGURES)).toContain('applications');
        expect(acceptCampaign({ ...read, period: '2027', areaHa: 385_069 }, BASELINE_FIGURES)).toContain('ha');
    });
});

it('a newer survey is known by its file names', () => {
    const page = '<a href="/x/bg_ifs2023_table_1.xlsx">1</a><a href="/x/ra461-bg_IFS2023_results.pdf">2</a>';
    expect(newestSurveyYear(page)).toBe(2023);
    expect(newestSurveyYear(page + '<a href="/y/bg_ifs2026_table_1.xlsx">')).toBe(2026);
    expect(newestSurveyYear('<p>нищо</p>')).toBeNull();
});

describe('farm_sector_statistics, the assistant tool', () => {
    const ctx = makeRequestContext('READER');
    const ACCESS = { farmData: false, proposals: [], pageForms: [] } as unknown as Parameters<typeof runTool>[3];

    it.each(SECTOR_TOPICS)('%s arrives whole, with a year and a source', async (topic) => {
        const text = JSON.stringify(await getFarmSectorStatistics(topic));
        console.log(`[farm-sector-statistics] ${topic}=${text.length} chars`);
        expect(text.length).toBeLessThan(TOOL_RESULT_MAX_CHARS);
        expect(text).toContain('МЗХ');
        expect(text).toContain('2023');
        expect(text).not.toContain('http');
    });

    it('gives the overview when no topic is named, to a person who shares no farm data', async () => {
        const out = JSON.stringify(await runTool(ctx, 'farm_sector_statistics', '{}', ACCESS));
        expect(out).toContain('64097');
        expect(out).toContain('61326');
        expect(out).toContain('69742');
    });

    it('works the steps out itself', async () => {
        const size = (await getFarmSectorStatistics('size')) as { atLeast: { eur: number; farms: number; productionPercent: number }[] };
        expect(size.atLeast.find((a) => a.eur === 25_000)).toMatchObject({ farms: 19_742, productionPercent: 91.8 });
        expect(size.atLeast.find((a) => a.eur === 100_000)).toMatchObject({ farms: 6_791 });
    });

    it('prefers a stored count, unless the code was corrected after it', async () => {
        const row = {
            kind: 'registered-farmers', period: '2025/2026', value: 65_000, areaHa: null, provisional: false, asOf: null,
            sourceTitle: 'Аграрен доклад 2027', sourceUrl: 'https://www.mzh.government.bg/x.pdf',
        };
        findMany.mockResolvedValue([{ ...row, sourcePublished: new Date('2027-11-26') }]);
        expect(JSON.stringify(await getFarmSectorStatistics('overview'))).toContain('65000');
        findMany.mockResolvedValue([{ ...row, sourcePublished: new Date('2026-11-01') }]);
        expect(JSON.stringify(await getFarmSectorStatistics('overview'))).not.toContain('65000');
    });

    it('is told to name the source and never to add the counts up', () => {
        const { description } = ASSISTANT_TOOLS.farm_sector_statistics!.def;
        expect(description).toContain('МЗХ');
        expect(description).toContain('never add them up');
    });
});
