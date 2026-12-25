/**
 * What a lot trace cannot know, read off the trace itself.
 *
 * A harvest is linked to its inputs through its field. One recorded without a
 * field is linked to nothing, so "nothing listed" would read as "nothing was
 * used" (agr-trace-2). Shared by the lot window and the full trace page.
 */
interface TraceGapNode {
    id: string;
    lotCode: string;
    item: { category: string };
    fields: readonly unknown[];
    harvestFieldRecorded?: boolean | null;
    withdrawnAt?: string | null;
}

export interface TraceGapInput {
    root: TraceGapNode;
    ancestors: readonly TraceGapNode[];
    edges?: readonly { childLotId: string }[];
    completeness?: { upstream: { status: string } };
    fieldsTruncated?: boolean;
}

/**
 * Codes of the harvested lots, the traced one and those above it, whose inputs
 * are unknown because no field was recorded for them.
 *
 * The server's `harvestFieldRecorded` decides where it can. Harvested produce it
 * says nothing about (an older harvest, or an older server) counts only when
 * the trace was read whole and shows neither a field nor a source for it. A
 * withdrawn harvest never happened, so nothing is missing from it.
 */
export function harvestsWithoutField(trace: TraceGapInput): string[] {
    const readWhole = trace.completeness?.upstream.status === 'COMPLETE' && !trace.fieldsTruncated;
    const withSources = new Set((trace.edges ?? []).map((e) => e.childLotId));
    if (trace.ancestors.length > 0) withSources.add(trace.root.id);
    return [trace.root, ...trace.ancestors]
        .filter((n) => {
            if (n.withdrawnAt) return false;
            if (typeof n.harvestFieldRecorded === 'boolean') return !n.harvestFieldRecorded;
            return (
                readWhole &&
                n.item.category === 'HARVESTED_PRODUCE' &&
                n.fields.length === 0 &&
                !withSources.has(n.id)
            );
        })
        .map((n) => n.lotCode);
}
