/**
 * Keep the two yearly counts of Bulgarian farmers current (owner, 2026-12-29:
 * "wire it so that it refreshes regularly").
 *
 * Weekly. The documents are found by `source-document-discovery`, which reads
 * МЗХ's listing pages daily; this job reads the numbers out of them: registered
 * farmers from the newest «Аграрен доклад» (November to January), applications
 * for direct payments from the news that the campaign has closed (June, July).
 *
 * The newest document of each kind is read EVERY week, not only when it is new.
 * It costs one download, and it is what shows that the reader still works in
 * the months when nothing is published.
 *
 * ## A doubtful number is refused, and the owner is told
 *
 * A read number is stored only if `acceptRegister` / `acceptCampaign` finds it
 * consistent with the ones already known. Anything else keeps the old figure,
 * whose year the assistant always says. The email repeats weekly until the
 * cause is gone, so nothing has to be remembered between runs.
 *
 * The survey that runs every three years is transcribed in the code. This job
 * only notices that the next one is out.
 *
 * Tenantless for `source-document-discovery`'s reason: a published count is one
 * fact for every farm.
 *
 * @module app-layer/jobs/farm-sector-figures
 */
import { getSectorFigures } from '@/app-layer/usecases/farm-sector-statistics';
import { env } from '@/env';
import {
    acceptCampaign,
    acceptRegister,
    closedCampaignYear,
    newestSurveyYear,
    readClosedCampaign,
    readRegisteredFarmers,
} from '@/lib/agro/sector-statistics/read';
import { SURVEY, SURVEY_PAGE, type FigureKind, type SectorFigure } from '@/lib/agro/sector-statistics/survey';
import { RECIPIENT_FALLBACK_LOCALE } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { sendEmail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { fetchPublicUrl } from '@/lib/security/safe-fetch';
import { readMzhDocumentText, type DocumentTextDeps } from '@/lib/sources/mzh-document-text';

const FETCH_TIMEOUT_MS = 30_000;
const DOCUMENTS_TAKE = 500;
/** Campaign headlines tried a week, newest first. */
const CAMPAIGNS_TRIED = 5;

export type SectorProblem =
    /** The newest document could not be fetched, or its table was not where it always was. */
    | { readonly code: 'unreadable'; readonly kind: FigureKind; readonly detail: string }
    /** Read, and inconsistent with what is known. */
    | { readonly code: 'refused'; readonly kind: FigureKind; readonly detail: string }
    /** МЗХ should have published the next one by now. */
    | { readonly code: 'overdue'; readonly kind: FigureKind; readonly detail: string }
    | { readonly code: 'survey-page'; readonly detail: string }
    | { readonly code: 'new-survey'; readonly detail: string };

export interface FarmSectorFiguresResult {
    /** Documents read, of the two looked for. */
    readonly read: number;
    /** Figures that are new, or differ from what was known. */
    readonly changed: string[];
    readonly problems: SectorProblem[];
    readonly mail: 'sent' | 'not-needed' | 'no-address' | 'failed';
}

export interface FarmSectorFiguresOptions extends DocumentTextDeps {
    now?: Date;
}

interface Document {
    readonly url: string;
    readonly title: string;
}

/** The publish date МЗХ files its PDFs under, `/2026/11/27/`. */
const filedOn = (url: string): string | null => {
    const m = /\/(20\d\d)\/(\d\d)\/(\d\d)\//.exec(url);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
};

const newestOf = (figures: readonly SectorFigure[], kind: FigureKind): SectorFigure =>
    // Never empty: the code carries figures of both kinds.
    figures.filter((f) => f.kind === kind).sort((a, b) => b.period.localeCompare(a.period))[0]!;

/**
 * What to read for each kind, newest first: discovered, or cited in the code.
 *
 * One report: a new one that cannot be read must be reported, not passed over.
 * Several campaign headlines: «Информационната кампания … 2027 приключи» looks
 * like the news wanted and is not it, so the first that states the number is
 * taken. A real one that could not be read shows as `overdue` in September.
 */
async function newestDocuments(figures: readonly SectorFigure[]): Promise<Record<FigureKind, Document[]>> {
    const found = await prisma.sourceDocumentDiscovery.findMany({
        where: { series: { in: ['agraren-doklad', 'support-news'] } },
        orderBy: [{ firstSeenAt: 'desc' }, { id: 'desc' }],
        select: { url: true, title: true, series: true },
        take: DOCUMENTS_TAKE,
    });
    const cited = (kind: FigureKind): Document => {
        const { source } = newestOf(figures, kind);
        return { url: source.url, title: source.title };
    };
    const reports = [
        cited('registered-farmers'),
        ...found.filter((d) => d.series === 'agraren-doklad').map((d) => ({ url: d.url, title: d.title ?? '' })),
    ].sort((a, b) => (filedOn(b.url) ?? '').localeCompare(filedOn(a.url) ?? ''));
    const campaigns = [
        ...found.filter((d) => d.series === 'support-news').map((d) => ({ url: d.url, title: d.title ?? '' })),
        cited('direct-payment-applications'),
    ]
        .filter((d) => closedCampaignYear(d.title) !== null)
        .sort((a, b) => closedCampaignYear(b.title)! - closedCampaignYear(a.title)!);
    return {
        'registered-farmers': reports.slice(0, 1),
        'direct-payment-applications': campaigns.slice(0, CAMPAIGNS_TRIED),
    };
}

function readRegister(doc: Document, text: string, known: readonly SectorFigure[]): SectorFigure[] | { refused: string } | null {
    const read = readRegisteredFarmers(text);
    const published = filedOn(doc.url);
    if (!read || !published) return null;
    const refused = acceptRegister(read, known);
    if (refused) return { refused };
    // A generic link text would name nothing; the year in the title does.
    const year = /20\d\d/.exec(doc.title)?.[0] ?? published.slice(0, 4);
    const source = { title: `Аграрен доклад ${year}`, publisher: 'МЗХ' as const, published, url: doc.url };
    return read.map((r) => ({ kind: 'registered-farmers' as const, ...r, source }));
}

function readCampaign(doc: Document, text: string, known: readonly SectorFigure[]): SectorFigure[] | { refused: string } | null {
    const read = readClosedCampaign(doc.title, text);
    if (!read?.published) return null;
    const refused = acceptCampaign(read, known);
    if (refused) return { refused };
    const { published, ...count } = read;
    const source = { title: `Кампания ${read.period} приключи`, publisher: 'МЗХ' as const, published, url: doc.url };
    return [{ kind: 'direct-payment-applications', ...count, source }];
}

/**
 * When the next publication is late. The report on a farming year ending in Y
 * is followed by the next one by January of Y+2 (the 2024 one came out on 16
 * January 2025); a campaign closes in June or July.
 */
function overdue(newest: SectorFigure, now: Date): boolean {
    const year = Number(newest.period.slice(-4));
    const due = newest.kind === 'registered-farmers' ? Date.UTC(year + 2, 1, 1) : Date.UTC(year + 1, 8, 1);
    return now.getTime() >= due;
}

async function surveyProblem(opts: FarmSectorFiguresOptions): Promise<SectorProblem | null> {
    let year: number | null = null;
    let detail = 'no survey files on the page';
    try {
        const res = await (opts.fetchImpl ?? fetchPublicUrl)(SURVEY_PAGE, {
            method: 'GET', timeoutMs: FETCH_TIMEOUT_MS, headers: { Accept: 'text/html' },
        });
        if (res.ok) year = newestSurveyYear(await res.text());
        else detail = `HTTP ${res.status}`;
    } catch (err) {
        detail = err instanceof Error ? err.message : String(err);
    }
    if (year === null) return { code: 'survey-page', detail };
    return year > SURVEY.year ? { code: 'new-survey', detail: String(year) } : null;
}

async function tellOwner(problems: readonly SectorProblem[]): Promise<FarmSectorFiguresResult['mail']> {
    if (problems.length === 0) return 'not-needed';
    const to = env.MZH_WATCH_NOTIFY_EMAIL;
    if (!to) return 'no-address';
    const locale = RECIPIENT_FALLBACK_LOCALE;
    const lines: string[] = [];
    for (const p of problems) {
        const what = 'kind' in p ? await translateFor(locale, `farmSectorFigures.kind.${p.kind}`) : '';
        lines.push(`• ${await translateFor(locale, `farmSectorFigures.problem.${p.code}`, { what, detail: p.detail })}`);
    }
    try {
        await sendEmail({
            to,
            subject: await translateFor(locale, 'farmSectorFigures.subject'),
            text: [
                await translateFor(locale, 'farmSectorFigures.intro'), '', ...lines, '',
                await translateFor(locale, 'farmSectorFigures.outro'),
            ].join('\n'),
            purpose: 'farm-sector-figures',
        });
        return 'sent';
    } catch (err) {
        logger.error('farm_sector_figures.send_failed', {
            component: 'farm-sector-figures',
            error: err instanceof Error ? err.message : String(err),
        });
        return 'failed';
    }
}

export async function runFarmSectorFigures(opts: FarmSectorFiguresOptions = {}): Promise<FarmSectorFiguresResult> {
    const now = opts.now ?? new Date();
    const known = await getSectorFigures();
    const documents = await newestDocuments(known);
    const problems: SectorProblem[] = [];
    const accepted: SectorFigure[] = [];
    let read = 0;

    const readers = [
        ['registered-farmers', readRegister],
        ['direct-payment-applications', readCampaign],
    ] as const;
    for (const [kind, reader] of readers) {
        let figures: ReturnType<typeof reader> = null;
        let from = documents[kind][0]!.url;
        for (const doc of documents[kind]) {
            const text = await readMzhDocumentText(doc.url, opts);
            figures = text === null ? null : reader(doc, text, known);
            if (figures !== null) {
                from = doc.url;
                break;
            }
        }
        if (figures === null) problems.push({ code: 'unreadable', kind, detail: from });
        else if ('refused' in figures) problems.push({ code: 'refused', kind, detail: `${figures.refused} (${from})` });
        else {
            read += 1;
            accepted.push(...figures);
        }
    }

    const before = new Map(known.map((f) => [`${f.kind} ${f.period}`, f]));
    const changed = accepted
        .filter((f) => {
            const b = before.get(`${f.kind} ${f.period}`);
            return !b || b.value !== f.value || b.areaHa !== f.areaHa || b.provisional !== f.provisional;
        })
        .map((f) => `${f.kind} ${f.period}: ${f.value}`);
    if (accepted.length > 0) {
        await prisma.$transaction(
            accepted.map((f) => {
                const data = {
                    value: f.value,
                    areaHa: f.areaHa,
                    provisional: f.provisional,
                    asOf: f.asOf,
                    sourceTitle: f.source.title,
                    sourceUrl: f.source.url,
                    sourcePublished: new Date(`${f.source.published}T00:00:00Z`),
                    checkedAt: now,
                };
                return prisma.farmSectorFigure.upsert({
                    where: { kind_period: { kind: f.kind, period: f.period } },
                    create: { kind: f.kind, period: f.period, ...data },
                    update: data,
                });
            }),
        );
    }

    const today = await getSectorFigures();
    for (const [kind] of readers) {
        const newest = newestOf(today, kind);
        if (overdue(newest, now)) problems.push({ code: 'overdue', kind, detail: newest.period });
    }
    const survey = await surveyProblem(opts);
    if (survey) problems.push(survey);

    const mail = await tellOwner(problems);
    const result: FarmSectorFiguresResult = { read, changed, problems, mail };
    logger[problems.length > 0 ? 'warn' : 'info']('farm_sector_figures.reading', {
        component: 'farm-sector-figures',
        documentsRead: read,
        documentsTotal: readers.length,
        stored: accepted.length,
        changed,
        problems,
        newestRegister: newestOf(today, 'registered-farmers').period,
        newestCampaign: newestOf(today, 'direct-payment-applications').period,
        mail,
    });
    return result;
}
