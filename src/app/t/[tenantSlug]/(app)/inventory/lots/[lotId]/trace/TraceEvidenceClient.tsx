'use client';

import { useMemo } from 'react';
import { useTranslations } from 'next-intl';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { ApiClientError } from '@/lib/api-client';
import { EntityDetailLayout } from '@/components/layout/EntityDetailLayout';
import { DataTable, createColumns } from '@/components/ui/table';
import { Heading } from '@/components/ui/typography';
import { StatusBadge } from '@/components/ui/status-badge';
import { MetaStrip } from '@/components/ui/meta-strip';
import { harvestsWithoutField } from '@/lib/inventory/trace-gaps';

// ─── Contract — GET /inventory/lots/{lotId}/trace ─────────────────────
//
// Written for every server the client may meet: `depth`, `witness` and
// `completeness` are each absent from a server that predates them, and an
// absent value is read as UNKNOWN, never as complete or as zero.

export interface TraceWitnessStep {
    linkId: string;
    type: string;
    parentLotId: string;
    childLotId: string;
    /** DERIVATION: recorded under the season rule and still in its season? `null` for MERGE / SPLIT. */
    seasonBounded: boolean | null;
    /** What may be said about this one link; absent from servers that predate it. */
    seasonState?: string | null;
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
    fields: { id: string; name: string }[];
    /** `false`: the harvest that made this lot named no field. Absent from servers that predate it. */
    harvestFieldRecorded?: boolean | null;
    /** Set when the harvest that made this lot was withdrawn as a mistake. */
    withdrawnAt?: string | null;
    depth?: number;
    witness?: TraceLotWitness;
}
export interface TraceDirectionCompleteness {
    status: 'COMPLETE' | 'TRUNCATED';
    /** `DEPTH`, `WIDTH`, `DERIVATION`; a reason this build does not know is still a cut. */
    reasons: string[];
}
export interface TraceLotResult {
    root: TraceLotNode;
    ancestors: TraceLotNode[];
    descendants: TraceLotNode[];
    edges?: { parentLotId: string; childLotId: string; type: string }[];
    completeness?: { upstream: TraceDirectionCompleteness; downstream: TraceDirectionCompleteness };
    /** Some lots' `fields` lists are short. Absent from servers that predate it. */
    fieldsTruncated?: boolean;
}

type Direction = 'upstream' | 'downstream';

export function TraceEvidenceClient({ tenantSlug, lotId }: { tenantSlug: string; lotId: string }) {
    const t = useTranslations('inventory');
    // Never the previous lot's trace while this one loads, or after it failed to.
    const { data: trace, error, isLoading } = useTenantSWR<TraceLotResult>(`/inventory/lots/${lotId}/trace`, {
        keepPreviousData: false,
    });

    const breadcrumbs = [
        { label: t('breadcrumbDashboard'), href: `/t/${tenantSlug}/dashboard` },
        { label: t('breadcrumbInventory'), href: `/t/${tenantSlug}/inventory?lotId=${encodeURIComponent(lotId)}` },
        { label: t('traceEvidenceBreadcrumb') },
    ];

    if (isLoading && !trace) {
        return <EntityDetailLayout loading title="" breadcrumbs={breadcrumbs}><></></EntityDetailLayout>;
    }
    if (error && !trace) {
        const notFound = error instanceof ApiClientError && error.status === 404;
        return notFound ? (
            <EntityDetailLayout empty={{ message: t('traceEvidenceNotFound') }} title="" breadcrumbs={breadcrumbs}><></></EntityDetailLayout>
        ) : (
            <EntityDetailLayout error={t('traceEvidenceLoadError')} title="" breadcrumbs={breadcrumbs}><></></EntityDetailLayout>
        );
    }
    if (!trace) {
        return <EntityDetailLayout empty={{ message: t('traceEvidenceNotFound') }} title="" breadcrumbs={breadcrumbs}><></></EntityDetailLayout>;
    }

    return (
        <EntityDetailLayout
            id="trace-evidence-page"
            breadcrumbs={breadcrumbs}
            title={
                <span id="trace-evidence-title" className="flex flex-wrap items-center gap-tight">
                    {t('traceEvidenceTitle', { code: trace.root.lotCode })}
                    {trace.root.withdrawnAt && <StatusBadge variant="warning">{t('traceWithdrawnLabel')}</StatusBadge>}
                </span>
            }
            meta={
                <MetaStrip
                    items={[
                        { label: t('product'), value: trace.root.item.name },
                        { label: t('colOnHand'), value: `${trace.root.quantityOnHand} ${trace.root.unitSymbol}` },
                        ...(trace.root.fields.length > 0
                            ? [{ label: t('colTraceFields'), value: fieldNames(trace.root) }]
                            : []),
                    ]}
                />
            }
        >
            <TraceEvidenceBody trace={trace} />
        </EntityDetailLayout>
    );
}

/**
 * The evidence itself, given a trace. Separate from the fetch so the labels
 * are what a test drives: each one is a statement about how much of the
 * genealogy this page can vouch for.
 */
export function TraceEvidenceBody({ trace }: { trace: TraceLotResult }) {
    const t = useTranslations('inventory');
    // Every lot a witness path names is a node of the same trace, so a path's
    // ids resolve to codes without another read.
    const codeById = useMemo(() => {
        const codes = new Map<string, string>();
        for (const n of [trace.root, ...trace.ancestors, ...trace.descendants]) codes.set(n.id, n.lotCode);
        return codes;
    }, [trace]);
    const doubts = new Set(
        [...trace.ancestors, ...trace.descendants].flatMap((n) => n.witness?.steps.map(seasonDoubtOf) ?? []),
    );
    const fieldless = harvestsWithoutField(trace);
    const anyWitness = [...trace.ancestors, ...trace.descendants].some((n) => (n.witness?.steps.length ?? 0) > 0);

    return (
        <div className="space-y-section">
            <section aria-labelledby="trace-evidence-completeness" className="space-y-tight">
                <Heading level={2} id="trace-evidence-completeness">{t('traceEvidenceCompleteness')}</Heading>
                <ul className="space-y-tight text-sm">
                    <CompletenessStatement direction="upstream" completeness={trace.completeness?.upstream} />
                    <CompletenessStatement direction="downstream" completeness={trace.completeness?.downstream} />
                </ul>
                {fieldless.length > 0 && (
                    <p role="note" id="trace-harvest-without-field" className="text-sm text-content-warning">
                        {t('traceHarvestWithoutField', { codes: fieldless.join(', ') })}
                    </p>
                )}
                {trace.fieldsTruncated && (
                    <p role="note" id="trace-fields-cut" className="text-sm text-content-warning">
                        {t('traceFieldsCut')}
                    </p>
                )}
                <p id="trace-links-explained" className="text-sm text-content-muted">{t('traceLinksExplain')}</p>
                {anyWitness && (
                    <p id="trace-witness-one-path" className="text-sm text-content-muted">{t('traceWitnessOnePath')}</p>
                )}
                {doubts.has('NO_EARLIER_HARVEST') && (
                    <p id="trace-no-earlier-harvest-explained" className="text-sm text-content-muted">
                        {t('traceNoEarlierHarvestExplain')}
                    </p>
                )}
                {doubts.has('OUTSIDE_SEASON') && (
                    <p id="trace-outside-season-explained" className="text-sm text-content-muted">
                        {t('traceOutsideSeasonExplain')}
                    </p>
                )}
                {doubts.has('NOT_BOUNDED') && (
                    <p id="trace-not-season-bounded-explained" className="text-sm text-content-muted">
                        {t('traceNotSeasonBoundedExplain')}
                    </p>
                )}
            </section>
            <TraceTable
                direction="upstream"
                title={t('derivedFrom')}
                nodes={trace.ancestors}
                completeness={trace.completeness?.upstream}
                codeById={codeById}
            />
            <TraceTable
                direction="downstream"
                title={t('produced')}
                nodes={trace.descendants}
                completeness={trace.completeness?.downstream}
                codeById={codeById}
            />
        </div>
    );
}

function fieldNames(node: TraceLotNode): string {
    return node.fields.map((f) => f.name).join(', ');
}

type SeasonDoubt = 'NO_EARLIER_HARVEST' | 'OUTSIDE_SEASON' | 'NOT_BOUNDED';

/** Why a derivation step is not vouched for as an input of its harvest's own season; null when it is. */
function seasonDoubtOf(s: TraceWitnessStep): SeasonDoubt | null {
    if (s.type !== 'DERIVATION') return null;
    if (s.seasonState === 'NO_EARLIER_HARVEST' || s.seasonState === 'OUTSIDE_SEASON') return s.seasonState;
    return s.seasonBounded === false ? 'NOT_BOUNDED' : null;
}

/**
 * One direction's completeness, in words. Three states, never two: an absent
 * field (an older server) is UNKNOWN and says so, because reading it as
 * complete is the failure a recall cannot afford. COMPLETE claims only that the
 * recorded links were followed, never that every input was recorded.
 */
function CompletenessStatement({
    direction,
    completeness,
}: {
    direction: Direction;
    completeness: TraceDirectionCompleteness | undefined;
}) {
    const t = useTranslations('inventory');
    const up = direction === 'upstream';
    let text: string;
    let tone: string;
    if (!completeness) {
        text = up ? t('traceStatusUpstreamUnknown') : t('traceStatusDownstreamUnknown');
        tone = 'text-content-warning';
    } else if (completeness.status === 'TRUNCATED') {
        text = [
            up ? t('traceStatusUpstreamCut') : t('traceStatusDownstreamCut'),
            completeness.reasons.includes('DEPTH') ? t('traceCutDepth') : null,
            completeness.reasons.includes('WIDTH') ? t('traceCutWidth') : null,
            completeness.reasons.includes('DERIVATION') ? t('traceCutDerivation') : null,
        ]
            .filter(Boolean)
            .join(' ');
        tone = 'text-content-warning';
    } else {
        text = up ? t('traceStatusUpstreamComplete') : t('traceStatusDownstreamComplete');
        tone = 'text-content-default';
    }
    return (
        <li id={`trace-status-${direction}`} className={tone}>
            {text}
        </li>
    );
}

function TraceTable({
    direction,
    title,
    nodes,
    completeness,
    codeById,
}: {
    direction: Direction;
    title: string;
    nodes: TraceLotNode[];
    completeness: TraceDirectionCompleteness | undefined;
    codeById: Map<string, string>;
}) {
    const t = useTranslations('inventory');
    const linkLabels = useMemo<Record<string, string>>(
        () => ({
            DERIVATION: t('traceLinkType.DERIVATION'),
            MERGE: t('traceLinkType.MERGE'),
            SPLIT: t('traceLinkType.SPLIT'),
        }),
        [t],
    );
    const columns = useMemo(
        () =>
            createColumns<TraceLotNode>([
                {
                    id: 'lotCode',
                    header: t('colLot'),
                    cell: ({ row }) => (
                        <span className="flex flex-wrap items-center gap-tight">
                            <span className="font-medium text-content-emphasis">{row.original.lotCode}</span>
                            {row.original.withdrawnAt && (
                                <StatusBadge variant="warning">{t('traceWithdrawnLabel')}</StatusBadge>
                            )}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'product',
                    header: t('product'),
                    cell: ({ row }) => <span className="text-sm text-content-default">{row.original.item.name}</span>,
                    meta: { mobileCard: { slot: 'subtitle' } },
                },
                {
                    id: 'fields',
                    header: t('colTraceFields'),
                    cell: ({ row }) => (
                        <span className="text-sm text-content-default">{fieldNames(row.original) || '—'}</span>
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colTraceFields') } },
                },
                {
                    id: 'distance',
                    header: t('colTraceDistance'),
                    cell: ({ row }) => {
                        const n = row.original;
                        const d = n.depth ?? n.witness?.steps.length;
                        return <span className="text-sm text-content-muted">{d ?? '—'}</span>;
                    },
                    meta: { mobileCard: { slot: 'meta', label: t('colTraceDistance') } },
                },
                {
                    id: 'link',
                    header: t('colTraceLink'),
                    cell: ({ row }) => {
                        const last = row.original.witness?.steps.at(-1);
                        return (
                            <span className="text-sm text-content-muted">
                                {last ? linkLabels[last.type] ?? last.type : '—'}
                            </span>
                        );
                    },
                    meta: { mobileCard: { slot: 'meta', label: t('colTraceLink') } },
                },
                {
                    id: 'path',
                    header: t('traceShowPath'),
                    cell: ({ row }) => (
                        <WitnessPathCell node={row.original} codeById={codeById} linkLabels={linkLabels} />
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('traceShowPath') } },
                },
            ]),
        [t, linkLabels, codeById],
    );
    const cut = completeness?.status === 'TRUNCATED';
    return (
        <section aria-labelledby={`trace-${direction}-heading`} className="space-y-default">
            <Heading level={2} id={`trace-${direction}-heading`}>{title}</Heading>
            {cut && (
                <p role="note" id={`trace-${direction}-not-reached`} className="text-sm text-content-warning">
                    {t('traceNotReached')}
                </p>
            )}
            <DataTable
                mobileFallback="card"
                data-testid={`trace-${direction === 'upstream' ? 'ancestors' : 'descendants'}-table`}
                data={nodes}
                columns={columns}
                getRowId={(n) => n.id}
                emptyState={<p className="text-sm text-content-subtle">{t('groupNone')}</p>}
            />
        </section>
    );
}

/**
 * «Как е стигнала дотук» — the one witness path, read-only: each lot's code
 * and, between two lots, the link that joins them. A DERIVATION step that is
 * not vouched for as an input of its harvest's own season carries a label saying
 * why on that step, so the label sits where the doubt is.
 * Display-only, because on a phone this renders inside a card.
 */
function WitnessPathCell({
    node,
    codeById,
    linkLabels,
}: {
    node: TraceLotNode;
    codeById: Map<string, string>;
    linkLabels: Record<string, string>;
}) {
    const t = useTranslations('inventory');
    const witness = node.witness;
    if (!witness || witness.steps.length === 0) {
        return <span className="text-sm text-content-subtle">{t('traceNoPath')}</span>;
    }
    const codeOf = (id: string) => codeById.get(id) ?? id;
    const doubtLabels: Record<SeasonDoubt, string> = {
        NO_EARLIER_HARVEST: t('traceNoEarlierHarvestLabel'),
        OUTSIDE_SEASON: t('traceOutsideSeasonLabel'),
        NOT_BOUNDED: t('traceNotSeasonBoundedLabel'),
    };
    return (
        <ol aria-label={t('tracePathLabel', { code: node.lotCode })} className="flex flex-wrap items-center gap-tight text-sm">
            {witness.lotIds.map((lotId, i) => {
                const step = i > 0 ? witness.steps[i - 1] : null;
                const doubt = step ? seasonDoubtOf(step) : null;
                return (
                    <li key={`${lotId}-${i}`} className="flex flex-wrap items-center gap-tight">
                        {step && (
                            <span className="text-xs text-content-subtle">
                                <span aria-hidden>{step.parentLotId === lotId ? '↑ ' : '↓ '}</span>
                                {linkLabels[step.type] ?? step.type}
                            </span>
                        )}
                        {/* Wraps: beside the label on a phone card, one line ran past the card's edge. */}
                        {doubt && (
                            <StatusBadge variant="warning" className="whitespace-normal text-left">
                                {doubtLabels[doubt]}
                            </StatusBadge>
                        )}
                        <span className="font-medium text-content-emphasis">{codeOf(lotId)}</span>
                    </li>
                );
            })}
        </ol>
    );
}
