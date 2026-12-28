'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { ApiClientError } from '@/lib/api-client';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { EntityDetailLayout } from '@/components/layout/EntityDetailLayout';
import { DataTable, createColumns } from '@/components/ui/table';
import { Heading } from '@/components/ui/typography';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/status-badge';
import { MetaStrip } from '@/components/ui/meta-strip';
import { harvestsWithoutField } from '@/lib/inventory/trace-gaps';
import {
    shareText,
    lotCodesOf,
    otherLinksByLot,
    seasonDoubtOf,
    type OtherLink,
    type SeasonDoubt,
    type TraceDirectionCompleteness,
    type TraceLotNode,
    type TraceLotResult,
} from '@/lib/inventory/trace-contract';
import { TraceUseGaps, useLinkLabel } from '../../../trace-parts';

type Direction = 'upstream' | 'downstream';

export function TraceEvidenceClient({ tenantSlug, lotId }: { tenantSlug: string; lotId: string }) {
    const t = useTranslations('inventory');
    const { formatDecimal } = useNumberFormat();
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
                        { label: t('colOnHand'), value: `${formatDecimal(trace.root.quantityOnHand, 4)} ${trace.root.unitSymbol}` },
                        ...(trace.root.fields.length > 0
                            ? [{ label: t('colTraceFields'), value: fieldNames(trace.root) }]
                            : []),
                    ]}
                />
            }
        >
            <TraceEvidenceBody key={trace.root.id} trace={trace} tenantSlug={tenantSlug} />
        </EntityDetailLayout>
    );
}

/**
 * The evidence itself, given a trace. Separate from the fetch so the labels
 * are what a test drives: each one is a statement about how much of the
 * genealogy this page can vouch for.
 */
export function TraceEvidenceBody({ trace, tenantSlug }: { trace: TraceLotResult; tenantSlug: string }) {
    const t = useTranslations('inventory');
    // Every lot a witness path names is a node of the same trace, so a path's
    // ids resolve to codes without another read.
    const codeById = useMemo(() => lotCodesOf(trace), [trace]);
    const otherLinks = useMemo(() => otherLinksByLot(trace), [trace]);
    // Every link on the page, on a path or listed beside a lot: each label shown is explained.
    const links = [
        ...[...trace.ancestors, ...trace.descendants].flatMap((n) => n.witness?.steps ?? []),
        ...(trace.edges ?? []),
    ];
    const doubts = new Set(links.map(seasonDoubtOf));
    const originsSaid = links.some((l) => l.type === 'DERIVATION' && l.origin);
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
                <TraceUseGaps trace={trace} idPrefix="trace" />
                <p id="trace-links-explained" className="text-sm text-content-muted">{t('traceLinksExplain')}</p>
                {originsSaid && (
                    <p id="trace-origin-explained" className="text-sm text-content-muted">{t('traceOriginExplain')}</p>
                )}
                <p id="trace-documents-not-checked" className="text-sm text-content-muted">{t('traceDocumentsNotChecked')}</p>
                <p id="trace-share-explained" className="text-sm text-content-muted">{t('traceShareExplain')}</p>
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
                otherLinks={otherLinks}
                rootId={trace.root.id}
                tenantSlug={tenantSlug}
            />
            <TraceTable
                direction="downstream"
                title={t('produced')}
                nodes={trace.descendants}
                completeness={trace.completeness?.downstream}
                codeById={codeById}
                otherLinks={otherLinks}
                rootId={trace.root.id}
                tenantSlug={tenantSlug}
            />
        </div>
    );
}

function fieldNames(node: TraceLotNode): string {
    return node.fields.map((f) => f.name).join(', ');
}

/** Why a link is in doubt, on the link itself. Wraps: on a phone card one line ran past the card's edge. */
function SeasonDoubtBadge({ doubt }: { doubt: SeasonDoubt }) {
    const t = useTranslations('inventory');
    const labels: Record<SeasonDoubt, string> = {
        NO_EARLIER_HARVEST: t('traceNoEarlierHarvestLabel'),
        OUTSIDE_SEASON: t('traceOutsideSeasonLabel'),
        NOT_BOUNDED: t('traceNotSeasonBoundedLabel'),
    };
    return (
        <StatusBadge variant="warning" className="whitespace-normal text-left">
            {labels[doubt]}
        </StatusBadge>
    );
}

/** A listed lot's code, opening that lot's own trace. The server asks for access again there. */
function LotTraceLink({ tenantSlug, lotId, code }: { tenantSlug: string; lotId: string; code: string }) {
    return (
        <Link
            href={`/t/${tenantSlug}/inventory/lots/${encodeURIComponent(lotId)}/trace`}
            className="font-medium text-content-emphasis underline underline-offset-2 hover:text-content-default"
        >
            {code}
        </Link>
    );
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
            completeness.reasons.includes('MISSING_LOT') ? t('traceCutMissingLot') : null,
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
    otherLinks,
    rootId,
    tenantSlug,
}: {
    direction: Direction;
    title: string;
    nodes: TraceLotNode[];
    completeness: TraceDirectionCompleteness | undefined;
    codeById: Map<string, string>;
    otherLinks: Map<string, OtherLink[]>;
    rootId: string;
    tenantSlug: string;
}) {
    const t = useTranslations('inventory');
    const linkLabel = useLinkLabel();
    const columns = useMemo(
        () =>
            createColumns<TraceLotNode>([
                {
                    id: 'lotCode',
                    header: t('colLot'),
                    cell: ({ row }) => (
                        <span className="flex flex-wrap items-center gap-tight">
                            <LotTraceLink tenantSlug={tenantSlug} lotId={row.original.id} code={row.original.lotCode} />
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
                    id: 'amount',
                    header: direction === 'upstream' ? t('colTraceShareUp') : t('colTraceShareDown'),
                    cell: ({ row }) => <ShareCell node={row.original} direction={direction} />,
                    meta: { mobileCard: { slot: 'meta', label: direction === 'upstream' ? t('colTraceShareUp') : t('colTraceShareDown') } },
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
                                {last ? linkLabel(last) : '—'}
                            </span>
                        );
                    },
                    meta: { mobileCard: { slot: 'meta', label: t('colTraceLink') } },
                },
                {
                    id: 'path',
                    header: t('traceShowPath'),
                    cell: ({ row }) => (
                        <WitnessPathCell node={row.original} codeById={codeById} />
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('traceShowPath') } },
                },
                {
                    id: 'otherLinks',
                    header: t('colTraceOtherLinks'),
                    cell: ({ row }) => (
                        <OtherLinksCell
                            lotCode={row.original.lotCode}
                            links={otherLinks.get(row.original.id) ?? []}
                            codeById={codeById}
                            rootId={rootId}
                            tenantSlug={tenantSlug}
                        />
                    ),
                    meta: { mobileCard: { slot: 'meta', label: t('colTraceOtherLinks') } },
                },
            ]),
        [t, linkLabel, codeById, otherLinks, rootId, tenantSlug, direction],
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
            {/* Never windowed: a windowed row is one 44 px line, and the paths and
                other links are many. The walk's bounds cap it at 6,000 rows. */}
            <DataTable
                mobileFallback="card"
                virtualize={false}
                data-testid={`trace-${direction === 'upstream' ? 'ancestors' : 'descendants'}-table`}
                data={nodes}
                columns={columns}
                getRowId={(n) => n.id}
                emptyState={<p className="text-sm text-content-subtle">{t('groupNone')}</p>}
            />
        </section>
    );
}

/** How much, over every path, and what of the lot that is still here. */
function ShareCell({ node, direction }: { node: TraceLotNode; direction: Direction }) {
    const t = useTranslations('inventory');
    const locale = useLocale();
    if (!node.amount) return <span className="text-sm text-content-muted">—</span>;
    const { share, overHarvest, atLeast } = node.amount;
    const text = shareText(share, locale);
    if (share === null || text === null) return <span className="text-sm text-content-warning">{t('traceShareUnknown')}</span>;
    const held = direction === 'downstream' && node.quantityOnHand > 0
        ? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(share * node.quantityOnHand) : null;
    return (
        <span className="text-sm">
            <span className="font-medium text-content-emphasis">{atLeast ? t('traceShareAtLeast', { share: text }) : text}</span>
            {overHarvest && <span className="block text-content-muted">{t('traceShareGrownWith')}</span>}
            {held !== null && <span className="block text-content-muted">{t('traceShareOnHand', { amount: held, unit: node.unitSymbol })}</span>}
        </span>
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
}: {
    node: TraceLotNode;
    codeById: Map<string, string>;
}) {
    const t = useTranslations('inventory');
    const linkLabel = useLinkLabel();
    const witness = node.witness;
    if (!witness || witness.steps.length === 0) {
        return <span className="text-sm text-content-subtle">{t('traceNoPath')}</span>;
    }
    const codeOf = (id: string) => codeById.get(id) ?? t('traceLotNotFound');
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
                                {linkLabel(step)}
                            </span>
                        )}
                        {doubt && <SeasonDoubtBadge doubt={doubt} />}
                        <span className="font-medium text-content-emphasis">{codeOf(lotId)}</span>
                    </li>
                );
            })}
        </ol>
    );
}

/** Links shown before «show all»: a harvest may hold hundreds of inputs. */
const OTHER_LINKS_SHOWN = 8;

/**
 * A lot's recorded links apart from the one its path ends with, each with its
 * kind and its doubt, and each lot opening its own trace.
 */
function OtherLinksCell({
    lotCode,
    links,
    codeById,
    rootId,
    tenantSlug,
}: {
    lotCode: string;
    links: OtherLink[];
    codeById: Map<string, string>;
    rootId: string;
    tenantSlug: string;
}) {
    const t = useTranslations('inventory');
    const linkLabel = useLinkLabel();
    const [showAll, setShowAll] = useState(false);
    if (links.length === 0) return <span className="text-sm text-content-subtle">—</span>;
    const shown = showAll ? links : links.slice(0, OTHER_LINKS_SHOWN);
    return (
        <div className="space-y-tight">
            <ul aria-label={t('traceOtherLinksLabel', { code: lotCode })} className="space-y-tight text-sm">
                {shown.map(({ edge, otherLotId, direction }) => {
                    const code = codeById.get(otherLotId);
                    const doubt = seasonDoubtOf(edge);
                    return (
                        <li key={`${edge.parentLotId}-${edge.childLotId}`} className="flex flex-wrap items-center gap-tight">
                            <span className="text-content-muted">
                                {t(direction === 'source' ? 'traceOtherSource' : 'traceOtherProduct')}
                            </span>
                            {code === undefined || otherLotId === rootId ? (
                                <span className="font-medium text-content-emphasis">{code ?? t('traceLotNotFound')}</span>
                            ) : (
                                <LotTraceLink tenantSlug={tenantSlug} lotId={otherLotId} code={code} />
                            )}
                            <span className="text-xs text-content-subtle">{linkLabel(edge)}</span>
                            {doubt && <SeasonDoubtBadge doubt={doubt} />}
                        </li>
                    );
                })}
            </ul>
            {links.length > shown.length && (
                <Button variant="ghost" size="sm" type="button" onClick={() => setShowAll(true)}>
                    {t('traceShowAllLinks', { count: String(links.length) })}
                </Button>
            )}
        </div>
    );
}
