/**
 * What is said about a lot trace, once, for every place that says it: the trace
 * page, the lot window, the PDF and the CSV. Pure.
 *
 * A statement is a message key with its values, so no surface has words of its
 * own for how much was read. Warnings come first. Three states, never two: a
 * bound CUT the trace, the server did NOT SAY, or every recorded link was
 * followed. The last is never called «complete»: a use nobody recorded is in no
 * trace.
 *
 * @module inventory/trace-statements
 */
import { harvestsWithoutField } from './trace-gaps';
import {
    lotCodesOf,
    seasonDoubtOf,
    shareText,
    type OtherLink,
    type SeasonDoubt,
    type TraceDirectionCompleteness,
    type TraceDocument,
    type TraceLotNode,
    type TraceLotResult,
    type TraceUnharvestedUse,
} from './trace-contract';

export type TraceDirection = 'upstream' | 'downstream';

/** The message namespace every key here lives in. */
export const TRACE_NAMESPACE = 'inventory';

/** Every message a trace is worded with. A server render reads exactly these. */
export const TRACE_KEYS = [
    'traceStateFollowed', 'traceStateCut', 'traceStateUnknown', 'traceStateWarnings',
    'tracePart.UPSTREAM', 'tracePart.DOWNSTREAM', 'tracePart.FIELDS', 'tracePart.USES', 'tracePart.EARLY', 'tracePart.FILE', 'tracePart.DOCUMENTS',
    'traceStatusUpstreamComplete', 'traceStatusUpstreamCut', 'traceStatusUpstreamUnknown',
    'traceStatusDownstreamComplete', 'traceStatusDownstreamCut', 'traceStatusDownstreamUnknown',
    'traceCutDepth', 'traceCutWidth', 'traceCutDerivation', 'traceCutMissingLot', 'traceFileCut',
    'traceHarvestWithoutField', 'traceFieldsCut', 'traceFieldsUnknown',
    'traceEarlyIntro', 'traceEarlyHarvest', 'traceEarlyOpen', 'traceEarlyUnknown', 'traceEarlyCut', 'traceEarlyNotChecked',
    'traceUnharvestedIntro', 'traceUseHarvestNotLinked', 'traceUseSameDayHarvest', 'traceUseNoHarvest', 'traceUnharvestedCut', 'traceUnharvestedUnknown',
    'traceWithoutJournalIntro', 'traceWithoutJournalItem', 'traceMoreNotShown', 'traceMoreAtEnd',
    'traceDocumentsLinked', 'traceDocumentsOfLot', 'traceDocumentsCount', 'traceDocumentsNone', 'traceDocumentsWithheld', 'traceDocumentsUnknown',
    'traceDocumentsCut', 'traceDocumentsDeleted', 'traceDocumentsDeletedCount', 'traceDocumentsInfected', 'traceDocumentsUnchecked', 'traceDocumentUnnamed', 'traceAtLeast', 'traceMaybeMore', 'traceLinksExplain', 'traceOriginExplain', 'traceShareExplain', 'traceWitnessOnePath',
    'traceNoEarlierHarvestExplain', 'traceOutsideSeasonExplain', 'traceNotSeasonBoundedExplain',
    'traceNoEarlierHarvestLabel', 'traceOutsideSeasonLabel', 'traceNotSeasonBoundedLabel',
    'traceNotReached', 'traceNoneListed', 'groupNone', 'traceNoPath', 'traceLotNotFound', 'traceWithdrawnLabel',
    'traceShareUnknown', 'traceShareAtLeast', 'traceShareGrownWith', 'traceShareOnHand',
    'traceLinkType.DERIVATION', 'traceLinkType.MERGE', 'traceLinkType.SPLIT',
    'traceOrigin.FIELD', 'traceOrigin.NAMED', 'traceOrigin.NOT_RECORDED',
    'traceOtherSource', 'traceOtherProduct',
    'traceEvidenceTitle', 'traceEvidenceCompleteness', 'thisLot', 'derivedFrom', 'produced',
    'colLot', 'product', 'colOnHand', 'colTraceFields', 'colTraceShareUp', 'colTraceShareDown', 'colTraceDistance',
    'colTraceLink', 'traceShowPath', 'colTraceOtherLinks',
    'traceFileWarnings', 'traceFileMade', 'traceFilePage', 'traceFileAllEntries', 'traceFileContinued',
    'traceFileColStatus', 'traceFileColRow', 'traceFileColUnit', 'traceFileColShare', 'traceFileColWithdrawn', 'traceFileColText',
    'traceFileRowWarning', 'traceFileRowNote',
] as const;
export type TraceKey = (typeof TRACE_KEYS)[number];
export type TraceSay = (key: TraceKey, params?: Record<string, string>) => string;

export interface TraceWords {
    key: TraceKey;
    params?: Record<string, string>;
    /** Messages of their own, joined into `{parts}`. */
    parts?: TraceKey[];
    /** Whole sentences that follow. */
    also?: TraceKey[];
    /** Files, listed as `{names}`. One with no name left is said to have none. */
    names?: (string | null)[];
    /** The list was cut: `{count}` is the fewest there can be, and `{names}` may not be all. */
    atLeast?: boolean;
}

/** `warning`: something is missing or needs a check. `plain`: what was read. `note`: how to read the rest. */
export type TraceTone = 'warning' | 'plain' | 'note';

export interface TraceStatement extends TraceWords {
    /** Stable, and the element id on the page. */
    id: string;
    tone: TraceTone;
    items?: (TraceWords & { id: string })[];
    /** Entries `max` left out. Whoever shows the statement has to say so. */
    more?: number;
}

export function inWords(words: TraceWords, say: TraceSay): string {
    const params = {
        ...words.params,
        ...(words.parts ? { parts: words.parts.map((key) => say(key)).join('; ') } : {}),
        ...(words.names ? {
            names: [...words.names.map((name) => name ?? say('traceDocumentUnnamed')), ...(words.atLeast ? [say('traceMaybeMore')] : [])].join('; '),
        } : {}),
        ...(words.atLeast && words.params?.count ? { count: say('traceAtLeast', { count: words.params.count }) } : {}),
    };
    return [say(words.key, params), ...(words.also ?? []).map((key) => say(key))].join(' ');
}

/** The sentence over a list of items. What follows the list (`also`) is not in it. */
export const headWords = (s: TraceStatement, say: TraceSay): string => inWords({ ...s, also: undefined }, say);

// ── How much was read ──────────────────────────────────────────────

export type TracePart = 'UPSTREAM' | 'DOWNSTREAM' | 'FIELDS' | 'USES' | 'EARLY' | 'FILE' | 'DOCUMENTS';

export interface TraceReading {
    /** A cut wins over an unknown: it is certain. */
    state: 'followed' | 'cut' | 'unknown';
    cut: TracePart[];
    unknown: TracePart[];
}

export function readingOf(trace: TraceLotResult, { fileCut = false }: { fileCut?: boolean } = {}): TraceReading {
    const cut: TracePart[] = [];
    const unknown: TracePart[] = [];
    const part = (name: TracePart, isCut: boolean | undefined) => {
        if (isCut === undefined) unknown.push(name);
        else if (isCut) cut.push(name);
    };
    const { upstream, downstream } = trace.completeness ?? {};
    part('UPSTREAM', upstream && upstream.status !== 'COMPLETE');
    part('DOWNSTREAM', downstream && downstream.status !== 'COMPLETE');
    part('FIELDS', trace.fieldsTruncated);
    part('USES', trace.unharvestedUses && trace.unharvestedUsesTruncated === true);
    part('EARLY', trace.earlyHarvests && trace.earlyHarvestsTruncated === true);
    part('FILE', fileCut);
    // Withheld is no cut and no silence of the server: it is a warning of its own.
    if (!trace.documentsWithheld) part('DOCUMENTS', trace.documents && trace.documentsTruncated === true);
    return { state: cut.length > 0 ? 'cut' : unknown.length > 0 ? 'unknown' : 'followed', cut, unknown };
}

/** The whole trace in one line, for every page and every row of a file that may be read apart from the rest. */
export function statusWords({ state, cut, unknown }: TraceReading, warnings: number): TraceWords[] {
    const parts = (names: TracePart[]) => names.map((name) => `tracePart.${name}` as const);
    return [
        ...(cut.length > 0 ? [{ key: 'traceStateCut' as const, parts: parts(cut) }] : []),
        ...(unknown.length > 0 ? [{ key: 'traceStateUnknown' as const, parts: parts(unknown) }] : []),
        ...(state === 'followed' ? [{ key: 'traceStateFollowed' as const }] : []),
        ...(warnings > 0 ? [{ key: 'traceStateWarnings' as const, params: { count: String(warnings) } }] : []),
    ];
}

/** COMPLETE claims that the recorded links were followed, never that every input was recorded. */
function directionStatement(direction: TraceDirection, completeness: TraceDirectionCompleteness | undefined): TraceStatement {
    const up = direction === 'upstream';
    const id = `status-${direction}`;
    if (!completeness) return { id, tone: 'warning', key: up ? 'traceStatusUpstreamUnknown' : 'traceStatusDownstreamUnknown' };
    if (completeness.status === 'COMPLETE') return { id, tone: 'plain', key: up ? 'traceStatusUpstreamComplete' : 'traceStatusDownstreamComplete' };
    const reasons = { DEPTH: 'traceCutDepth', WIDTH: 'traceCutWidth', DERIVATION: 'traceCutDerivation', MISSING_LOT: 'traceCutMissingLot' } as const;
    return {
        id,
        tone: 'warning',
        key: up ? 'traceStatusUpstreamCut' : 'traceStatusDownstreamCut',
        also: (Object.keys(reasons) as (keyof typeof reasons)[]).filter((r) => completeness.reasons.includes(r)).map((r) => reasons[r]),
    };
}

// ── What the lists cannot show ─────────────────────────────────────

export interface TraceWording {
    formatDate: (value: string) => string;
    /** Stands for a lot that a link reaches and no list holds. */
    lotNotFound: string;
    /** At most this many entries in each statement; `more` counts the rest. */
    max?: number;
    /**
     * Name the linked files, not only count them. Off unless asked for: a file
     * leaves the farm, and a document's name is often a person's.
     */
    documentNames?: boolean;
}

const productsOf = (sprays: readonly { product: string }[]) => [...new Set(sprays.map((spray) => spray.product))].join(', ');

const useKey = (u: TraceUnharvestedUse): TraceKey =>
    u.harvestedSince ? 'traceUseHarvestNotLinked' : u.harvestedSameDay ? 'traceUseSameDayHarvest' : 'traceUseNoHarvest';

function limited<T>(all: readonly T[], max: number | undefined): { shown: T[]; more?: number } {
    const shown = all.slice(0, max);
    return all.length > shown.length ? { shown, more: all.length - shown.length } : { shown };
}

function withItems(
    head: Pick<TraceStatement, 'id' | 'key'>,
    all: (TraceWords & { id: string })[],
    max: number | undefined,
    last?: TraceKey,
): TraceStatement {
    const { shown, more } = limited(all, max);
    return { ...head, tone: 'warning', items: shown, ...(more ? { more } : {}), ...(last ? { also: [last] } : {}) };
}

/**
 * Harvests inside a waiting period, stock used where no linked harvest holds it,
 * and stock used with the journal off. A server that does not say is unknown.
 */
export function gapStatements(trace: TraceLotResult, { formatDate, lotNotFound, max }: TraceWording): TraceStatement[] {
    const codes = lotCodesOf(trace);
    const codeOf = (lotId: string) => codes.get(lotId) ?? lotNotFound;
    const out: TraceStatement[] = [];

    const early = [...(trace.earlyHarvests ?? []), ...(trace.unclearHarvests ?? []).map((h) => ({ ...h, from: null, periodUnknown: true }))];
    if (trace.earlyHarvests === undefined) out.push({ id: 'early-unknown', tone: 'warning', key: 'traceEarlyNotChecked' });
    if (early.length > 0 || trace.earlyHarvestsTruncated) {
        out.push(withItems({ id: 'early-harvests', key: 'traceEarlyIntro' }, early.map((e) => ({
            id: e.lotId,
            key: e.from === null ? 'traceEarlyUnknown' as const : e.periodUnknown ? 'traceEarlyOpen' as const : 'traceEarlyHarvest' as const,
            params: {
                code: codeOf(e.lotId), field: e.parcel, harvested: formatDate(e.harvestedOn),
                from: e.from === null ? '' : formatDate(e.from),
                products: productsOf(e.because.filter((spray) => spray.periodDays !== null)),
                unknown: productsOf(e.because.filter((spray) => spray.periodDays === null)),
            },
        })), max, trace.earlyHarvestsTruncated ? 'traceEarlyCut' : undefined));
    }

    const uses = trace.unharvestedUses ?? [];
    if (trace.unharvestedUses === undefined) out.push({ id: 'unharvested-unknown', tone: 'warning', key: 'traceUnharvestedUnknown' });
    if (uses.length > 0 || trace.unharvestedUsesTruncated) {
        out.push(withItems({ id: 'unharvested-uses', key: 'traceUnharvestedIntro' }, uses.map((u) => ({
            id: `${u.lotId}-${u.field.id}-${useKey(u)}`,
            key: useKey(u),
            params: { code: codeOf(u.lotId), field: u.field.name, date: formatDate(u.lastUsedAt) },
        })), max, trace.unharvestedUsesTruncated ? 'traceUnharvestedCut' : undefined));
    }

    const withoutEntry = [trace.root, ...trace.ancestors, ...trace.descendants].flatMap((n) => {
        const fields = n.fields.filter((f) => f.usedWithoutJournalEntry).map((f) => f.name);
        return fields.length > 0
            ? [{ id: n.id, key: 'traceWithoutJournalItem' as const, params: { code: n.lotCode, fields: fields.join(', ') } }] : [];
    });
    if (withoutEntry.length > 0) out.push(withItems({ id: 'used-without-journal', key: 'traceWithoutJournalIntro' }, withoutEntry, max));
    return out;
}

/**
 * What a trace says about papers, and never a silent «none»: the role may not
 * see them, the server did not say, some are not listed, some are deleted or
 * cannot be opened, or this is how many each lot has. One file can belong to
 * several lots: a lot counts its own, and a headline counts each file once.
 */
export function documentsStatements(
    trace: TraceLotResult,
    { lotNotFound, max, documentNames }: Pick<TraceWording, 'lotNotFound' | 'max' | 'documentNames'>,
): TraceStatement[] {
    if (trace.documentsWithheld) return [{ id: 'documents-withheld', tone: 'warning', key: 'traceDocumentsWithheld' }];
    if (!trace.documents) return [{ id: 'documents-unknown', tone: 'warning', key: 'traceDocumentsUnknown' }];
    const codes = lotCodesOf(trace);
    const atLeast = trace.documentsTruncated ? { atLeast: true } : {};

    /** One statement over some of the files, a line for each lot. Nothing when there are none. */
    const about = (
        id: string, tone: TraceTone, key: TraceKey, files: TraceDocument[], countKey: TraceKey, named = documentNames,
    ): TraceStatement[] => {
        if (files.length === 0) return [];
        const lots = new Map<string, TraceDocument[]>();
        for (const d of files) lots.set(d.lotId, [...(lots.get(d.lotId) ?? []), d]);
        const { shown, more } = limited([...lots].map(([lotId, held]): TraceWords & { id: string } => {
            const code = codes.get(lotId) ?? lotNotFound;
            return named
                ? { id: lotId, key: 'traceDocumentsOfLot', params: { code }, names: held.map((d) => d.name), ...atLeast }
                : { id: lotId, key: countKey, params: { code, count: String(held.length) }, ...atLeast };
        }), max);
        const count = String(new Set(files.map((d) => d.documentId)).size);
        return [{ id, tone, key, params: { count }, ...atLeast, items: shown, ...(more ? { more } : {}) }];
    };

    const there = trace.documents.filter((d) => d.deletedAt === null);
    const inState = (state: TraceDocument['state']) => there.filter((d) => d.state === state);
    return [
        // A deleted file has often lost its name, so it is only counted.
        ...about('documents-deleted', 'warning', 'traceDocumentsDeleted', trace.documents.filter((d) => d.deletedAt !== null), 'traceDocumentsDeletedCount', false),
        ...about('documents-infected', 'warning', 'traceDocumentsInfected', inState('INFECTED'), 'traceDocumentsCount'),
        ...about('documents-unchecked', 'warning', 'traceDocumentsUnchecked', inState('UNCHECKED'), 'traceDocumentsCount'),
        ...(trace.documentsTruncated ? [{ id: 'documents-cut', tone: 'warning' as const, key: 'traceDocumentsCut' as const }] : []),
        ...about('documents', 'plain', 'traceDocumentsLinked', inState('AVAILABLE'), 'traceDocumentsCount'),
        ...(trace.documents.length === 0 && !trace.documentsTruncated ? [{ id: 'documents-none', tone: 'plain' as const, key: 'traceDocumentsNone' as const }] : []),
    ];
}

/** A file that lists fewer lots than the trace holds. */
export interface TraceFileCut { shown: number; total: number }

/** Everything there is to say about the trace as a whole, the warnings first. */
export function traceStatements(trace: TraceLotResult, wording: TraceWording & { fileCut?: TraceFileCut }): TraceStatement[] {
    const { max, fileCut } = wording;
    const nodes = [...trace.ancestors, ...trace.descendants];
    // Every link listed, on a path or beside a lot: each label used is explained.
    const links = [...nodes.flatMap((n) => n.witness?.steps ?? []), ...(trace.edges ?? [])];
    const doubts = new Set(links.map(seasonDoubtOf));
    const fieldless = limited(harvestsWithoutField(trace), max);
    const note = (id: string, key: TraceKey): TraceStatement => ({ id, tone: 'note', key });

    const all: TraceStatement[] = [
        directionStatement('upstream', trace.completeness?.upstream),
        directionStatement('downstream', trace.completeness?.downstream),
        ...(fileCut ? [{ id: 'file-cut', tone: 'warning' as const, key: 'traceFileCut' as const, params: { shown: String(fileCut.shown), total: String(fileCut.total) } }] : []),
        ...(fieldless.shown.length > 0 ? [{
            id: 'harvest-without-field', tone: 'warning' as const, key: 'traceHarvestWithoutField' as const,
            params: { codes: fieldless.shown.join(', ') }, ...(fieldless.more ? { more: fieldless.more } : {}),
        }] : []),
        ...(trace.fieldsTruncated ? [{ id: 'fields-cut', tone: 'warning' as const, key: 'traceFieldsCut' as const }] : []),
        ...(trace.fieldsTruncated === undefined ? [{ id: 'fields-unknown', tone: 'warning' as const, key: 'traceFieldsUnknown' as const }] : []),
        ...gapStatements(trace, wording),
        ...documentsStatements(trace, wording),
        note('links-explained', 'traceLinksExplain'),
        ...(links.some((l) => l.type === 'DERIVATION' && l.origin) ? [note('origin-explained', 'traceOriginExplain')] : []),
        note('share-explained', 'traceShareExplain'),
        ...(nodes.some((n) => (n.witness?.steps.length ?? 0) > 0) ? [note('witness-one-path', 'traceWitnessOnePath')] : []),
        ...(doubts.has('NO_EARLIER_HARVEST') ? [note('no-earlier-harvest-explained', 'traceNoEarlierHarvestExplain')] : []),
        ...(doubts.has('OUTSIDE_SEASON') ? [note('outside-season-explained', 'traceOutsideSeasonExplain')] : []),
        ...(doubts.has('NOT_BOUNDED') ? [note('not-season-bounded-explained', 'traceNotSeasonBoundedExplain')] : []),
    ];
    return (['warning', 'plain', 'note'] as const).flatMap((tone) => all.filter((s) => s.tone === tone));
}

/** What one list has to say for itself: that lots are missing from it, and what an empty one means. */
export function listNotes(completeness: TraceDirectionCompleteness | undefined): { cut: TraceKey | null; empty: TraceKey } {
    const followed = completeness?.status === 'COMPLETE';
    return { cut: completeness && !followed ? 'traceNotReached' : null, empty: followed ? 'groupNone' : 'traceNoneListed' };
}

// ── One lot ────────────────────────────────────────────────────────

export interface TraceShareWords {
    text: string;
    unknown: boolean;
    /** «Grown with it», and what of the lot that is still here. */
    notes: string[];
}

/** How much, over every path. Not known is said, never a dash, a zero or a guess. */
export function shareWords(node: TraceLotNode, direction: TraceDirection, locale: string, say: TraceSay): TraceShareWords {
    const text = shareText(node.amount?.share ?? null, locale);
    if (!node.amount || node.amount.share === null || text === null) return { text: say('traceShareUnknown'), unknown: true, notes: [] };
    const { share, overHarvest, atLeast } = node.amount;
    return {
        text: atLeast ? say('traceShareAtLeast', { share: text }) : text,
        unknown: false,
        notes: [
            ...(overHarvest ? [say('traceShareGrownWith')] : []),
            ...(direction === 'downstream' && node.quantityOnHand > 0 ? [say('traceShareOnHand', {
                amount: new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(share * node.quantityOnHand), unit: node.unitSymbol,
            })] : []),
        ],
    };
}

/** A link's kind, with how a harvest's input came to be linked. A server that does not say adds nothing. */
export function linkWords(link: { type: string; origin?: string | null }, say: TraceSay): string {
    const kinds: Record<string, TraceKey> = { DERIVATION: 'traceLinkType.DERIVATION', MERGE: 'traceLinkType.MERGE', SPLIT: 'traceLinkType.SPLIT' };
    const kind = kinds[link.type] ? say(kinds[link.type]) : link.type;
    if (link.type !== 'DERIVATION' || !link.origin) return kind;
    const origins: Record<string, TraceKey> = { FIELD: 'traceOrigin.FIELD', NAMED: 'traceOrigin.NAMED' };
    return `${kind} · ${say(origins[link.origin] ?? 'traceOrigin.NOT_RECORDED')}`;
}

/** Why a link is in doubt, said on the link itself. */
export const DOUBT_LABEL: Record<SeasonDoubt, TraceKey> = {
    NO_EARLIER_HARVEST: 'traceNoEarlierHarvestLabel',
    OUTSIDE_SEASON: 'traceOutsideSeasonLabel',
    NOT_BOUNDED: 'traceNotSeasonBoundedLabel',
};

const linkWithDoubt = (link: Parameters<typeof seasonDoubtOf>[0] & { origin?: string | null }, say: TraceSay) => {
    const doubt = seasonDoubtOf(link);
    return doubt ? `${linkWords(link, say)}; ${say(DOUBT_LABEL[doubt])}` : linkWords(link, say);
};

/** The one witness path as text, an entry a lot, each after the first with the link that reached it. */
export function pathLines(node: TraceLotNode, codes: ReadonlyMap<string, string>, say: TraceSay): string[] {
    const { witness } = node;
    if (!witness || witness.steps.length === 0) return [say('traceNoPath')];
    return witness.lotIds.map((lotId, i) => {
        const code = codes.get(lotId) ?? say('traceLotNotFound');
        if (i === 0) return code;
        const step = witness.steps[i - 1];
        return `${step.parentLotId === lotId ? '↑' : '↓'} ${code} (${linkWithDoubt(step, say)})`;
    });
}

/** The lot's other recorded links as text. */
export function otherLinkLines(links: readonly OtherLink[], codes: ReadonlyMap<string, string>, say: TraceSay): string[] {
    return links.map(({ edge, otherLotId, direction }) =>
        `${say(direction === 'source' ? 'traceOtherSource' : 'traceOtherProduct')} ${codes.get(otherLotId) ?? say('traceLotNotFound')} (${linkWithDoubt(edge, say)})`);
}
