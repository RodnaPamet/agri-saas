/**
 * A lot trace put into words for a file. The PDF and the CSV are both drawn from
 * this one report, and its sentences are the trace page's own
 * (`@/lib/inventory/trace-statements`), so a file cannot say less than the screen.
 */
import type { RequestContext } from '@/app-layer/types';
import { resolveReaderLocale } from '@/app-layer/usecases/reader-locale';
import { getRentPayer } from '@/app-layer/usecases/rent-payouts';
import { traceLot } from '@/app-layer/usecases/inventory';
import { createDateFormatters } from '@/lib/format-date';
import type { Locale } from '@/lib/i18n/locales';
import { interpolate, translateFor } from '@/lib/i18n/server-messages';
import { lotCodesOf, otherLinksByLot, type TraceLotNode, type TraceLotResult } from '@/lib/inventory/trace-contract';
import {
    headWords,
    inWords,
    linkWords,
    listNotes,
    otherLinkLines,
    pathLines,
    readingOf,
    shareWords,
    statusWords,
    traceStatements,
    TRACE_KEYS,
    TRACE_NAMESPACE,
    type TraceDirection,
    type TraceKey,
    type TraceReading,
    type TraceSay,
    type TraceStatement,
    type TraceTone,
} from '@/lib/inventory/trace-statements';

export interface ReportStatement {
    id: string;
    tone: TraceTone;
    text: string;
    items: string[];
}

export interface ReportLot {
    code: string;
    withdrawn: boolean;
    product: string;
    onHand: number;
    unit: string;
    fields: string[];
    /** Empty on the traced lot, which has no share of itself. */
    share: string;
    shareNotes: string[];
    distance: number | null;
    link: string;
    path: string[];
    others: string[];
}

export interface ReportSection {
    id: 'root' | TraceDirection;
    title: string;
    /** Said above the list when lots are missing from it. */
    note: string | null;
    /** Said in place of an empty list. */
    empty: string;
    lots: ReportLot[];
}

export interface LotTraceReport {
    locale: Locale;
    say: TraceSay;
    state: TraceReading['state'];
    /** How much was read, in one line. On every page and every row. */
    status: string;
    lotCode: string;
    farmName: string;
    madeAt: string;
    root: ReportLot;
    statements: ReportStatement[];
    /** The statements above that were shortened, whole. */
    inFull: ReportStatement[];
    sections: ReportSection[];
}

export interface ReportOptions {
    locale: Locale;
    say: TraceSay;
    farmName: string;
    madeAt: Date;
    /** At most this many lots in each direction, nearest first. What is left out is said. */
    maxLots?: number;
    /** At most this many entries under each warning at the start; the rest go to `inFull`. */
    maxEntries?: number;
    /** Name the linked files. Only when the person asked for it: otherwise they are counted. */
    documentNames?: boolean;
}

export function buildLotTraceReport(trace: TraceLotResult, options: ReportOptions): LotTraceReport {
    const { locale, say, maxLots, maxEntries, documentNames = false } = options;
    const dates = createDateFormatters(locale);
    const codes = lotCodesOf(trace);
    const otherLinks = otherLinksByLot(trace);
    const [up, down] = [trace.ancestors.slice(0, maxLots), trace.descendants.slice(0, maxLots)];
    const [shown, total] = [1 + up.length + down.length, 1 + trace.ancestors.length + trace.descendants.length];
    const fileCut = shown < total ? { shown, total } : undefined;

    const wording = { formatDate: (value: string) => dates.formatDate(value), lotNotFound: say('traceLotNotFound'), fileCut, documentNames };
    const written = (s: TraceStatement): ReportStatement => ({
        id: s.id,
        tone: s.tone,
        text: s.items ? headWords(s, say) : [inWords(s, say), ...moreOf(s, say)].join(' '),
        items: s.items ? [...s.items.map((item) => inWords(item, say)), ...moreOf(s, say), ...(s.also ?? []).map((key) => say(key))] : [],
    });
    const statements = traceStatements(trace, { ...wording, max: maxEntries });
    const shortened = new Set(statements.filter((s) => s.more).map((s) => s.id));
    const inFull = shortened.size === 0 ? [] : traceStatements(trace, wording).filter((s) => shortened.has(s.id));

    const lotOf = (n: TraceLotNode, direction: TraceDirection | null): ReportLot => {
        const share = direction && shareWords(n, direction, locale, say);
        const last = n.witness?.steps.at(-1);
        return {
            code: n.lotCode,
            withdrawn: Boolean(n.withdrawnAt),
            product: n.item.name,
            onHand: n.quantityOnHand,
            unit: n.unitSymbol,
            fields: n.fields.map((f) => f.name),
            share: share ? share.text : '',
            shareNotes: share ? share.notes : [],
            distance: direction ? n.depth ?? n.witness?.steps.length ?? null : 0,
            link: last ? linkWords(last, say) : '',
            path: direction ? pathLines(n, codes, say) : [],
            others: otherLinkLines(otherLinks.get(n.id) ?? [], codes, say),
        };
    };
    const section = (id: TraceDirection, title: TraceKey, nodes: readonly TraceLotNode[]): ReportSection => {
        const notes = listNotes(trace.completeness?.[id]);
        return { id, title: say(title), note: notes.cut && say(notes.cut), empty: say(notes.empty), lots: nodes.map((n) => lotOf(n, id)) };
    };

    const reading = readingOf(trace, { fileCut: fileCut !== undefined });
    const root = lotOf(trace.root, null);
    return {
        locale,
        say,
        state: reading.state,
        status: statusWords(reading, statements.filter((s) => s.tone === 'warning').length).map((w) => inWords(w, say)).join(' '),
        lotCode: trace.root.lotCode,
        farmName: options.farmName,
        madeAt: dates.formatDateTime(options.madeAt),
        root,
        statements: statements.map(written),
        inFull: inFull.map(written),
        sections: [
            { id: 'root', title: say('thisLot'), note: null, empty: '', lots: [root] },
            section('upstream', 'derivedFrom', up),
            section('downstream', 'produced', down),
        ],
    };
}

function moreOf(s: TraceStatement, say: TraceSay): string[] {
    return s.more ? [say('traceMoreAtEnd', { count: String(s.more) })] : [];
}

/** Every message a trace needs, read once: a wide trace says the same few thousands of times. */
export async function traceTexts(locale: Locale): Promise<TraceSay> {
    const texts = new Map(await Promise.all(TRACE_KEYS.map(async (key) => [key, await translateFor(locale, `${TRACE_NAMESPACE}.${key}`)] as const)));
    return (key, params) => interpolate(texts.get(key)!, params);
}

/** The trace, in the reader's language. Asks for access to the lot itself (`traceLot`). */
export async function gatherLotTraceReport(
    ctx: RequestContext,
    lotId: string,
    options: Pick<ReportOptions, 'maxLots' | 'maxEntries' | 'documentNames'> = {},
): Promise<LotTraceReport> {
    const trace = await traceLot(ctx, lotId);
    const [{ name }, locale] = await Promise.all([getRentPayer(ctx), resolveReaderLocale(ctx)]);
    // What the browser reads, exactly: the wire turns its dates into text.
    const sent = JSON.parse(JSON.stringify(trace)) as TraceLotResult;
    return buildLotTraceReport(sent, { locale, say: await traceTexts(locale), farmName: name, madeAt: new Date(), ...options });
}
