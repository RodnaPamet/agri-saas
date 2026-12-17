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
    /** DERIVATION: was the harvest (child) recorded under the season window? `null` for MERGE / SPLIT. */
    seasonBounded: boolean | null;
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
    depth?: number;
    witness?: TraceLotWitness;
}
export interface TraceDirectionCompleteness {
    status: 'COMPLETE' | 'TRUNCATED';
    reasons: ('DEPTH' | 'WIDTH')[];
}
export interface TraceLotResult {
    root: TraceLotNode;
    ancestors: TraceLotNode[];
    descendants: TraceLotNode[];
    edges?: { parentLotId: string; childLotId: string; type: string }[];
    completeness?: { upstream: TraceDirectionCompleteness; downstream: TraceDirectionCompleteness };
}

type Direction = 'upstream' | 'downstream';

export function TraceEvidenceClient({ tenantSlug, lotId }: { tenantSlug: string; lotId: string }) {
    const t = useTranslations('inventory');
    const { data: trace, error, isLoading } = useTenantSWR<TraceLotResult>(`/inventory/lots/${lotId}/trace`);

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
            title={<span id="trace-evidence-title">{t('traceEvidenceTitle', { code: trace.root.lotCode })}</span>}
            meta={
                <MetaStrip
                    items={[
                        { label: t('product'), value: trace.root.item.name },
                        { label: t('colOnHand'), value: `${trace.root.quantityOnHand} ${trace.root.unitSymbol}` },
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
    const anyUnbounded = [...trace.ancestors, ...trace.descendants].some((n) =>
        n.witness?.steps.some(isUnboundedDerivation),
    );
    const anyWitness = [...trace.ancestors, ...trace.descendants].some((n) => (n.witness?.steps.length ?? 0) > 0);

    return (
        <div className="space-y-section">
            <section aria-labelledby="trace-evidence-completeness" className="space-y-tight">
                <Heading level={2} id="trace-evidence-completeness">{t('traceEvidenceCompleteness')}</Heading>
                <ul className="space-y-tight text-sm">
                    <CompletenessStatement direction="upstream" completeness={trace.completeness?.upstream} />
                    <CompletenessStatement direction="downstream" completeness={trace.completeness?.downstream} />
                </ul>
                {anyWitness && (
                    <p id="trace-witness-one-path" className="text-sm text-content-muted">{t('traceWitnessOnePath')}</p>
                )}
                {anyUnbounded && (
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

function isUnboundedDerivation(s: TraceWitnessStep): boolean {
    return s.type === 'DERIVATION' && s.seasonBounded === false;
}

/**
 * One direction's completeness, in words. Three states, never two: an absent
 * field (an older server) is UNKNOWN and says so, because reading it as
 * complete is the failure a recall cannot afford.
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
                        <span className="font-medium text-content-emphasis">{row.original.lotCode}</span>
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
 * and, between two lots, the link that joins them. A DERIVATION step whose
 * harvest was not recorded under the season window carries the «not
 * season-bounded» label on that step, so the label sits where the doubt is.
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
    return (
        <ol aria-label={t('tracePathLabel', { code: node.lotCode })} className="flex flex-wrap items-center gap-tight text-sm">
            {witness.lotIds.map((lotId, i) => {
                const step = i > 0 ? witness.steps[i - 1] : null;
                return (
                    <li key={`${lotId}-${i}`} className="flex flex-wrap items-center gap-tight">
                        {step && (
                            <span className="text-xs text-content-subtle">
                                <span aria-hidden>{step.parentLotId === lotId ? '↑ ' : '↓ '}</span>
                                {linkLabels[step.type] ?? step.type}
                            </span>
                        )}
                        {step && isUnboundedDerivation(step) && (
                            <StatusBadge variant="warning">{t('traceNotSeasonBoundedLabel')}</StatusBadge>
                        )}
                        <span className="font-medium text-content-emphasis">{codeOf(lotId)}</span>
                    </li>
                );
            })}
        </ol>
    );
}
