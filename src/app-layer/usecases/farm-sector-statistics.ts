/**
 * How many farmers and farms Bulgaria has, for the assistant (owner,
 * 2026-12-29). МЗХ's published figures only: every number carries its year and
 * its source, and what this file adds is arithmetic over them, so the model
 * never has to add up a table itself.
 *
 * Global reference data read with the global client: `FarmSectorFigure` has no
 * tenant to bind (see `no-direct-prisma`'s entry for this file).
 *
 * @module app-layer/usecases/farm-sector-statistics
 */
import { prisma } from '@/lib/prisma';
import {
    BASELINE_FIGURES,
    SURVEY,
    type FigureKind,
    type SectorFigure,
    type SectorTopic,
    type StatisticsSource,
} from '@/lib/agro/sector-statistics/survey';

/** Two kinds, one row a year each. */
const FIGURES_TAKE = 200;
/** Years of each count an answer carries. */
const YEARS_SERVED = 6;

/** The counts known today: the stored ones, and the checked-in ones for years not stored. */
export async function getSectorFigures(): Promise<SectorFigure[]> {
    const rows = await prisma.farmSectorFigure.findMany({
        orderBy: [{ kind: 'asc' }, { period: 'desc' }],
        take: FIGURES_TAKE,
    });
    const known = new Map<string, SectorFigure>(BASELINE_FIGURES.map((f) => [`${f.kind} ${f.period}`, f]));
    for (const r of rows) {
        const published = r.sourcePublished.toISOString().slice(0, 10);
        const held = known.get(`${r.kind} ${r.period}`);
        // A figure corrected in the code after the row was written wins.
        if (held && held.source.published > published) continue;
        known.set(`${r.kind} ${r.period}`, {
            kind: r.kind as FigureKind,
            period: r.period,
            value: r.value,
            areaHa: r.areaHa,
            provisional: r.provisional,
            asOf: r.asOf,
            source: { title: r.sourceTitle, publisher: 'МЗХ', published, url: r.sourceUrl },
        });
    }
    return [...known.values()].sort((a, b) => a.kind.localeCompare(b.kind) || b.period.localeCompare(a.period));
}

const share = (part: number, of: number): number => Math.round((part / of) * 1000) / 10;
const named = (s: StatisticsSource) => ({ title: s.title, publisher: s.publisher, published: s.published });

const SURVEY_NOTE =
    'Изследването е за 2023 г. и не включва най-дребните стопанства (под праговете на Регламент (ЕС) 2018/1091).';

function yearly(figures: readonly SectorFigure[], kind: FigureKind) {
    const rows = figures.filter((f) => f.kind === kind).slice(0, YEARS_SERVED);
    return {
        years: rows.map((f) => ({
            period: f.period,
            count: f.value,
            ...(f.areaHa === null ? {} : { declaredAreaHa: f.areaHa }),
            ...(f.provisional ? { provisional: true, countedAt: f.asOf } : {}),
        })),
        source: rows[0] ? named(rows[0].source) : null,
    };
}

async function overview() {
    const figures = await getSectorFigures();
    const s = SURVEY;
    return {
        note: 'Трите броя се припокриват и не се събират. ' + SURVEY_NOTE,
        registeredFarmers: { what: 'регистрирани земеделски стопани по Наредба № 3/1999', ...yearly(figures, 'registered-farmers') },
        directPaymentApplications: {
            what: 'заявления за директни плащания при затваряне на кампанията',
            ...yearly(figures, 'direct-payment-applications'),
        },
        farmSurvey: {
            year: s.year,
            farms: s.farms,
            farms2020: s.farms2020,
            usedAreaHa: s.areaHa,
            averageHaPerFarm: Math.round((s.areaHa / s.farms) * 10) / 10,
            averageHaPerFarm2020: Math.round((s.areaHa2020 / s.farms2020) * 10) / 10,
            byLegalForm: s.legalForms.map((l) => ({
                form: l.name,
                farms: l.farms,
                farmsPercent: share(l.farms, s.farms),
                areaPercent: share(l.areaHa, s.areaHa),
            })),
            withLivestock: s.withLivestock,
            withInternet: { farms: s.withInternet, percent: share(s.withInternet, s.farms) },
            withManagementSoftware: { farms: s.withManagementSoftware, percent: share(s.withManagementSoftware, s.farms) },
            source: named(s.source),
        },
    };
}

function size() {
    const s = SURVEY;
    return {
        year: s.year,
        note: 'По стандартна продукция: изчислена стойност на годишното производство, не продажби и не печалба. ' + SURVEY_NOTE,
        farms: s.farms,
        classes: s.sizes.map((c, i) => ({
            fromEur: c.fromEur,
            underEur: s.sizes[i + 1]?.fromEur ?? null,
            farms: c.farms,
            farmsPercent: share(c.farms, s.farms),
        })),
        atLeast: s.sizes.slice(1).map((c) => {
            const up = s.sizes.filter((x) => x.fromEur >= c.fromEur);
            const farms = up.reduce((n, x) => n + x.farms, 0);
            return {
                eur: c.fromEur,
                farms,
                farmsPercent: share(farms, s.farms),
                productionPercent: share(up.reduce((n, x) => n + x.outputThousandEur, 0), s.outputThousandEur),
            };
        }),
        source: named(s.source),
    };
}

function regions() {
    const s = SURVEY;
    return {
        year: s.year,
        note: 'По шестте статистически района; по области няма данни тук. ' + SURVEY_NOTE,
        regions: s.regions.map((r) => ({
            name: r.name,
            farms: r.farms,
            farms2020: r.farms2020,
            usedAreaHa: r.areaHa,
            averageHaPerFarm: Math.round((r.areaHa / r.farms) * 10) / 10,
        })),
        source: named(s.source),
    };
}

function production() {
    const s = SURVEY;
    return {
        year: s.year,
        note: 'Едно стопанство е на няколко реда, редовете не се събират. ' + SURVEY_NOTE,
        crops: s.crops,
        withLivestock: s.withLivestock,
        withLivestock2020: s.withLivestock2020,
        animals: s.animals,
        source: named(s.source),
    };
}

export async function getFarmSectorStatistics(topic: SectorTopic): Promise<unknown> {
    switch (topic) {
        case 'overview': return overview();
        case 'size': return size();
        case 'regions': return regions();
        case 'production': return production();
    }
}
