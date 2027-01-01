/**
 * What the browser reads from `GET /inventory/lots/{lotId}/trace`, for the lot
 * window and the full trace page alike.
 *
 * Written for every server the client may meet: a field marked optional is
 * absent from a server that predates it, and an absent value is UNKNOWN, never
 * complete, none or zero.
 *
 * @module inventory/trace-contract
 */

import type { EarlyGrain, UnclearGrain } from '@/lib/rules/field-conclusions';

/** What is said of one recorded link, on a witness step and on an edge. */
interface TraceLinkFacts {
    /** What may be said about a DERIVATION link's season; `null` for MERGE / SPLIT. */
    seasonState?: string | null;
    /** `FIELD` (inferred), `NAMED` (a person chose it) or `NOT_RECORDED`; `null` for MERGE / SPLIT. */
    origin?: string | null;
}
export interface TraceWitnessStep extends TraceLinkFacts {
    linkId: string;
    type: string;
    parentLotId: string;
    childLotId: string;
    /** DERIVATION: recorded under the season rule and still in its season? `null` for MERGE / SPLIT. */
    seasonBounded: boolean | null;
}
export interface TraceEdge extends TraceLinkFacts {
    linkId?: string;
    parentLotId: string;
    childLotId: string;
    type: string;
}
export interface TraceLotWitness {
    /** The traced lot first, this lot last; `steps[i]` joins `lotIds[i]` and `lotIds[i + 1]`. */
    lotIds: string[];
    steps: TraceWitnessStep[];
}
export interface TraceLotNode {
    id: string;
    lotCode: string;
    item: { id: string; name: string; category: string };
    unitSymbol: string;
    quantityOnHand: number;
    fields: { id: string; name: string; usedWithoutJournalEntry?: boolean }[];
    /** `false`: the harvest that made this lot named no field. */
    harvestFieldRecorded?: boolean | null;
    /** Set when the harvest that made this lot was withdrawn as a mistake. */
    withdrawnAt?: string | null;
    depth?: number;
    /** One path from the traced lot to this one. Absent on the root. */
    witness?: TraceLotWitness;
    /** How much of the lower lot is from the upper one, over every path. Absent: an older server. */
    amount?: { share: number | null; overHarvest: boolean; atLeast: boolean };
}

/** «30%», «под 0,1%», or null when it is not known. */
export function shareText(share: number | null, locale: string): string | null {
    if (share === null) return null;
    const percent = (value: number) => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(value);
    return share > 0 && share < 0.001 ? `< ${percent(0.001)}` : percent(share);
}
export interface TraceDirectionCompleteness {
    status: 'COMPLETE' | 'TRUNCATED';
    /** `DEPTH`, `WIDTH`, `DERIVATION`, `MISSING_LOT`; a reason this build does not know is still a cut. */
    reasons: string[];
}
export interface TraceUnharvestedUse {
    lotId: string;
    field: { id: string; name: string };
    lastUsedAt: string;
    /** The field was harvested since, but no harvest linked to this lot holds the use. */
    harvestedSince: boolean;
    /** The only harvest was a linked one, earlier on the day of the use. */
    harvestedSameDay?: boolean;
}
/** `INFECTED`: the virus check stopped it. `UNCHECKED`: it has not passed the check yet. Neither can be opened. */
export type TraceDocumentState = 'AVAILABLE' | 'INFECTED' | 'UNCHECKED';
/** A file linked to a lot of the trace. */
export interface TraceDocument {
    lotId: string;
    documentId: string;
    /** Null once a person deleted the file. */
    name: string | null;
    /** Set when the file is gone: only the fact that there was one is left. */
    deletedAt: string | null;
    /** Whether it can be opened. Says nothing about a deleted one. */
    state: TraceDocumentState;
}
export interface TraceLotResult {
    root: TraceLotNode;
    ancestors: TraceLotNode[];
    descendants: TraceLotNode[];
    edges?: TraceEdge[];
    completeness?: { upstream: TraceDirectionCompleteness; downstream: TraceDirectionCompleteness };
    /** Some lots' `fields` lists are short. */
    fieldsTruncated?: boolean;
    /** Absent: not checked, and the screens say so. */
    unharvestedUses?: TraceUnharvestedUse[];
    unharvestedUsesTruncated?: boolean;
    /** Harvests in this lot made inside a spray's waiting period. Absent: an older server, not checked. */
    earlyHarvests?: EarlyGrain[];
    unclearHarvests?: UnclearGrain[];
    earlyHarvestsTruncated?: boolean;
    /** The files linked to every lot here, deleted ones too. Absent: withheld, or an older server. Never «none». */
    documents?: TraceDocument[];
    /** There are more of them than one trace lists. */
    documentsTruncated?: boolean;
    /** This person's role may not see documents. Says nothing about whether there are any. */
    documentsWithheld?: boolean;
}

/** Every listed lot's code. A lot a link reaches but no list holds is absent. */
export function lotCodesOf(trace: TraceLotResult): Map<string, string> {
    return new Map([trace.root, ...trace.ancestors, ...trace.descendants].map((n) => [n.id, n.lotCode]));
}

export interface OtherLink {
    edge: TraceEdge;
    /** The lot at the far end. */
    otherLotId: string;
    /** `source`: the far lot went into this one. `product`: it was made from this one. */
    direction: 'source' | 'product';
}

/**
 * For each listed lot, its recorded links apart from the one its own path
 * already ends with. A witness is one path, so a blend of two harvests names one
 * of them and only this says it also holds the other. Links on no path at all
 * come first: they are stated nowhere else.
 */
export function otherLinksByLot(trace: TraceLotResult): Map<string, OtherLink[]> {
    const key = (l: { parentLotId: string; childLotId: string }) => `${l.parentLotId}|${l.childLotId}`;
    const nodes = [...trace.ancestors, ...trace.descendants];
    const lastStep = new Map(nodes.map((n) => [n.id, n.witness?.steps.at(-1)]));
    const onSomePath = new Set([...lastStep.values()].flatMap((s) => (s ? [key(s)] : [])));
    const edges = [...new Map((trace.edges ?? []).map((e) => [key(e), e])).values()];
    edges.sort((a, b) => Number(onSomePath.has(key(a))) - Number(onSomePath.has(key(b))));

    const byLot = new Map<string, OtherLink[]>(nodes.map((n) => [n.id, []]));
    const add = (lotId: string, link: OtherLink) => {
        const own = lastStep.get(lotId);
        if (own && key(own) === key(link.edge)) return;
        byLot.get(lotId)?.push(link);
    };
    for (const edge of edges) {
        add(edge.childLotId, { edge, otherLotId: edge.parentLotId, direction: 'source' });
        add(edge.parentLotId, { edge, otherLotId: edge.childLotId, direction: 'product' });
    }
    return byLot;
}

export type SeasonDoubt = 'NO_EARLIER_HARVEST' | 'OUTSIDE_SEASON' | 'NOT_BOUNDED';

/** Why a derivation link is not vouched for as an input of its harvest's own season; null when it is. */
export function seasonDoubtOf(l: { type: string; seasonState?: string | null; seasonBounded?: boolean | null }): SeasonDoubt | null {
    if (l.type !== 'DERIVATION') return null;
    if (l.seasonState === 'NO_EARLIER_HARVEST' || l.seasonState === 'OUTSIDE_SEASON') return l.seasonState;
    return l.seasonBounded === false || l.seasonState === 'NOT_BOUNDED' ? 'NOT_BOUNDED' : null;
}
