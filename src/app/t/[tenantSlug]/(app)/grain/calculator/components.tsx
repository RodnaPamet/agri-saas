'use client';

/**
 * Presentational pieces of the grain calculator, split out of the island.
 *
 * These render; they do not decide. Every value they show arrives already
 * resolved — the sum's terms and their signs, the cost's composition, the
 * uncertainty state — because `calculator/page.tsx` makes those decisions
 * server-side and `CalculatorClient` only arranges them.
 *
 * They live here rather than inline because the island's job is the PAGE:
 * which surfaces exist, in what order, under what conditions. A sixty-line
 * definition of how one row of a definition list looks is a different
 * concern, and having it in the same file made the page's shape hard to
 * read at a glance.
 *
 * @module grain/calculator/components
 */
import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Heading, TextLink } from '@/components/ui/typography';
import { useExactMoneyFormatter } from '@/lib/tenant-context-provider';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { UNCERTAINTY, type UncertaintyState } from '@/lib/grain/uncertainty';
import type { BreakEvenFigures } from '@/lib/grain/break-even';
import type { MarginScaleGroup, MarginScaleResult } from '@/lib/grain/margin-scale';
import { ProgressBar } from '@/components/ui/progress-bar';
import { DivergingBar } from '@/components/ui/diverging-bar';
import { cn } from '@/lib/cn';

import type {
    CalculatorData,
    CalculatorExclusions,
    CalculatorRow,
    CalculatorStockUse,
    ExclusionEntry,
} from './CalculatorClient';

/**
 * There is nothing left to describe.
 *
 * This branched on the entry's STRUCTURE to work out what it was holding —
 * a bare string, a `{lotId, unitKey}`, a `{leaseId, reason}` — and printed
 * a cuid whichever it found. The usecase now resolves a label against rows
 * it already read, so the renderer reads a field.
 */
function describeEntry(entry: ExclusionEntry): string {
    return entry.label;
}

// ─── One line of the sum ────────────────────────────────────────────

interface SumLineProps {
    /** Rendered before the amount so the column can be added by eye. */
    sign: '+' | '−';
    label: string;
    /** EXPECTED / ACTUAL — the term's basis, not decoration. */
    badge?: string;
    /**
     * The quantities behind the money (area, tonnes, kg) — a LIST, each
     * rendered as its own node. Joining them into one string would make
     * "125 dca" unfindable as a fact in its own right, by a test or by
     * anything else reading the DOM.
     */
    details?: readonly string[];
    amount: number | null;
    /** Shown instead of the amount when the term exists but could not be priced. */
    unavailableText?: string;
    /**
     * Wraps the amount in the shared bound phrasing when this term is not
     * exact. `atLeast` is the only one a term ever carries — a floor cost.
     * The matching `atMost` rides the RESULT, not a term.
     */
    bound?: 'atLeast';
}

/**
 * Which sentence explains a refused per-decare MARGIN (#2259).
 *
 * One mapping because there are two renderers — the per-commodity detail and
 * the margin scale's undrawable rows — and they were both reading
 * `refusalCode`, which describes the VALUE side. A crop with a fine market
 * price and costs in two currencies therefore read «Няма пазарна цена», which
 * is false and sends the farmer to fix the wrong thing.
 *
 * The cost-side codes get their own sentences rather than reusing
 * `costPerDcaMixedCurrency`: those say the COST per decare is not computed,
 * which is true but is not what this line is about.
 */
export function marginRefusalCopyKey(code: string | null): string {
    switch (code) {
        case 'NO_STANDING_CROP_AREA':
            return 'perAreaNoArea';
        case 'COST_CURRENCY_MIXED':
            return 'marginPerDcaMixedCurrency';
        case 'COST_CURRENCY_UNRECORDED':
            return 'marginPerDcaCurrencyUnrecorded';
        case 'NO_OCCUPIED_AREA':
            return 'marginPerDcaNoCostArea';
        case 'COST_PRICE_CURRENCY_MISMATCH':
            return 'marginPerDcaMismatch';
        default:
            // NO_STANDING_CROP_VALUE, and the null fallback.
            return 'perAreaNoValue';
    }
}

/**
 * One term of `standing + onHand − produceRent − cost = netWorth`.
 *
 * The sign is rendered, not implied by colour or position, because the
 * whole point of the layout is that a reader can add the column
 * themselves and arrive at the figure below it. A minus that exists only
 * as red text is not a minus on a monochrome print-out or to anyone who
 * does not distinguish the hue.
 *
 * `−` is U+2212, not a hyphen: it is the character that aligns with the
 * `+` at the same optical weight in a tabular-nums column.
 */
export function SumLine({ sign, label, badge, details, amount, unavailableText, bound }: SumLineProps) {
    const tc = useTranslations('grain.calculator');
    const money = useExactMoneyFormatter();

    return (
        <div className="flex items-baseline justify-between gap-tight">
            <dt className="flex flex-wrap items-baseline gap-tight text-content-muted">
                <span>{label}</span>
                {badge != null && (
                    <Badge variant="outline" size="sm">
                        {badge}
                    </Badge>
                )}
                {details?.map((d) => (
                    <span key={d} className="tabular-nums text-content-subtle">
                        {d}
                    </span>
                ))}
            </dt>
            <dd className="font-medium tabular-nums text-content-emphasis">
                {unavailableText != null ? (
                    <span className="text-xs font-normal text-content-attention">
                        {unavailableText}
                    </span>
                ) : amount == null ? (
                    // The em-dash every formatter on this page already uses
                    // for a null. Signing it would assert a direction for a
                    // quantity we do not have.
                    money(null)
                ) : bound === 'atLeast' ? (
                    tc('uncertaintyAtLeast', { value: `${sign}${money(amount)}` })
                ) : (
                    `${sign}${money(amount)}`
                )}
            </dd>
        </div>
    );
}

// ─── Used from the store ────────────────────────────────────────────

/** One name and its money, as every other list on this page draws it. */
function AmountRow({ label, amount }: { label: string; amount: string }) {
    return (
        <div className="flex items-baseline justify-between gap-tight">
            <dt className="text-content-muted">{label}</dt>
            <dd className="font-medium tabular-nums text-content-emphasis">{amount}</dd>
        </div>
    );
}

/**
 * One line that opens to its kinds: «Използвано от склада», for the farm and
 * for one crop. Closed by default, because the kinds explain a cost already
 * counted above and are not a further term of it.
 */
function StockUseLine({
    byCategory,
    format,
    children,
}: {
    byCategory: CalculatorRow['stockUseByCategory'];
    format: (amount: number) => string;
    children?: ReactNode;
}) {
    const t = useTranslations('grainEnums');
    const tc = useTranslations('grain.calculator');
    // In cents: this is money printed beside its own parts.
    const total = byCategory.reduce((sum, c) => sum + Math.round(c.amount * 100), 0) / 100;

    return (
        <Accordion type="single" collapsible>
            <AccordionItem value="stock-use" density="compact">
                <AccordionTrigger size="sm">
                    <span className="flex grow items-baseline justify-between gap-tight pr-2">
                        <span className="text-left">{tc('stockUseLabel')}</span>
                        <span className="tabular-nums">{format(total)}</span>
                    </span>
                </AccordionTrigger>
                <AccordionContent size="sm">
                    <dl className="space-y-tight pt-2 text-sm">
                        {byCategory.map((c) => (
                            <AmountRow
                                key={c.category}
                                label={t(`costCategory.${c.category}`)}
                                amount={format(c.amount)}
                            />
                        ))}
                        {children}
                    </dl>
                </AccordionContent>
            </AccordionItem>
        </Accordion>
    );
}

/**
 * «Субсидии» for one crop: the sum, folded to one line until it is opened
 * (owner, 2026-12-26). Under the crop's result and in none of its figures.
 * The sums are the server's: only it knows how the farm's first 300 decares
 * are shared between the crops.
 */
export function CropSupportLine({
    support,
    currency,
}: {
    support: CalculatorData['support']['crops'][number];
    currency: string;
}) {
    const tc = useTranslations('grain.calculator');
    const { formatDecimal } = useNumberFormat();
    // The code the server sent: these are euro whatever sign the farm uses.
    const format = (amount: number) => `${formatDecimal(amount, 2)} ${currency}`;

    return (
        <Accordion type="single" collapsible>
            <AccordionItem value="support" density="compact">
                <AccordionTrigger size="sm">
                    <span className="flex grow items-baseline justify-between gap-tight pr-2">
                        <span className="text-left">{tc('supportLabel')}</span>
                        <span className="tabular-nums">{format(support.amount)}</span>
                    </span>
                </AccordionTrigger>
                <AccordionContent size="sm">
                    <div className="space-y-compact pt-2 text-sm">
                        {support.lines.map((line) => (
                            <div key={line.scheme} className="space-y-tight">
                                {/* The scheme's name and note are the
                                    Ministry's, published in Bulgarian only. */}
                                <dl lang="bg">
                                    <AmountRow label={line.label.bg} amount={format(line.amount)} />
                                </dl>
                                <p className="text-xs text-content-muted">
                                    {tc(line.converted ? 'supportBasisConverted' : 'supportBasis', {
                                        area: formatDecimal(line.areaDca, 2),
                                        rate: `${formatDecimal(line.perDaEurCents / 100, 2)} ${currency}`,
                                        year: String(line.campaign),
                                    })}{' '}
                                    {line.note?.bg && <span lang="bg">{line.note.bg}</span>}{' '}
                                    {line.shared && tc('supportShared')}{' '}
                                    {line.smallParcelsDca > 0 &&
                                        tc('supportSmallParcels', { area: formatDecimal(line.smallParcelsDca, 2) })}
                                </p>
                            </div>
                        ))}
                        <p className="text-xs text-content-muted">{tc('supportEstimate')}</p>
                    </div>
                </AccordionContent>
            </AccordionItem>
        </Accordion>
    );
}

/**
 * What a typed cost stands in for. Shown rather than dropped: the farmer sees
 * the measured figure go missing from the crop and is told where it went.
 */
function ReplacedByTyped({
    rows,
    format,
}: {
    rows: ReadonlyArray<{ key: string; label: string; amount: number }>;
    format: (amount: number) => string;
}) {
    const tc = useTranslations('grain.calculator');
    if (rows.length === 0) return null;
    return (
        <div className="space-y-tight">
            <p className="text-xs text-content-muted">{tc('stockUseReplaced')}</p>
            <dl className="space-y-tight text-sm">
                {rows.map((r) => (
                    <AmountRow key={r.key} label={r.label} amount={format(r.amount)} />
                ))}
            </dl>
        </div>
    );
}

/** The stock one crop used, inside that crop's cost. Absent when it used none. */
export function CropStockUse({
    byCategory,
    replaced,
}: {
    byCategory: CalculatorRow['stockUseByCategory'];
    replaced: CalculatorStockUse['replacedByTyped'];
}) {
    const t = useTranslations('grainEnums');
    const money = useExactMoneyFormatter();
    if (byCategory.length === 0 && replaced.length === 0) return null;
    return (
        <div className="space-y-tight">
            {byCategory.length > 0 && <StockUseLine byCategory={byCategory} format={money} />}
            <ReplacedByTyped
                rows={replaced.map((r) => ({
                    key: r.category,
                    label: t(`costCategory.${r.category}`),
                    amount: r.amount,
                }))}
                format={money}
            />
        </div>
    );
}

/**
 * The farm's used stock, directly above what it PAID. The same bag is in both
 * figures, so they sit apart and nothing on the page adds them.
 */
export function StockUseCard({
    stockUse,
    cropLabel,
    hrefFor,
}: {
    stockUse: CalculatorStockUse;
    cropLabel: (slug: string) => string;
    /** Tenant-scoped href builder, passed in so this stays presentational. */
    hrefFor: (path: string) => string;
}) {
    const t = useTranslations('grainEnums');
    const tc = useTranslations('grain.calculator');
    const { formatDecimal } = useNumberFormat();
    // The CODE, as the paid figure below prints it: this total is in the
    // currency it names, not in whichever sign the tenant is set to.
    const format = (amount: number) => `${formatDecimal(amount, 2)} ${stockUse.currency}`;
    const withoutCrop = stockUse.byCrop.find((c) => c.commodity == null)?.amount ?? 0;
    const { unpriced, otherCurrencies } = stockUse;

    if (stockUse.byCategory.length === 0 && unpriced.count === 0 && otherCurrencies.length === 0) return null;
    return (
        <Card as="section" density="compact" className="space-y-default border-border-subtle">
            {stockUse.byCategory.length > 0 ? (
                <StockUseLine byCategory={stockUse.byCategory} format={format}>
                    {/* The part no crop above carries, so the crops and this
                        still add up to the line that was opened. */}
                    {withoutCrop > 0 && (
                        <AmountRow label={tc('stockUseWithoutCrop')} amount={format(withoutCrop)} />
                    )}
                    {stockUse.withoutParcel > 0 && (
                        <AmountRow label={tc('stockUseWithoutParcel')} amount={format(stockUse.withoutParcel)} />
                    )}
                </StockUseLine>
            ) : (
                // Something was used and none of it has a price. No figure is
                // printed, because 0 would be a claim.
                <Heading level={3} as="h2" tone="muted">
                    {tc('stockUseLabel')}
                </Heading>
            )}
            <ReplacedByTyped
                rows={stockUse.replacedByTyped.map((r) => ({
                    key: `${r.commodity}-${r.category}`,
                    label: `${cropLabel(r.commodity)} · ${t(`costCategory.${r.category}`)}`,
                    amount: r.amount,
                }))}
                format={format}
            />
            {unpriced.count > 0 && (
                <div className="space-y-tight">
                    <p className="text-xs text-content-attention">
                        {tc('stockUseUnpriced', { count: unpriced.count })}
                    </p>
                    <ul className="space-y-tight text-xs text-content-muted">
                        {unpriced.lots.map((lot) => (
                            <li key={lot.lotId}>
                                {lot.productName} · {lot.lotCode}{' '}
                                <TextLink tone="link" href={hrefFor(`/inventory?lotId=${lot.lotId}`)}>
                                    {tc('exclOpenLot')}
                                </TextLink>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            {otherCurrencies.length > 0 && (
                <p className="text-xs text-content-attention">
                    {tc('stockUseOtherCurrencies', { currencies: otherCurrencies.join(', ') })}
                </p>
            )}
            <p className="text-xs text-content-subtle">{tc('stockUseNote')}</p>
        </Card>
    );
}

// ─── Exclusions ─────────────────────────────────────────────────────

interface ExclusionsCardProps {
    count: number;
    classes: ReadonlyArray<{
        key: keyof CalculatorExclusions;
        labelKey: string;
        entries: ReadonlyArray<ExclusionEntry>;
        /** Where a farmer fixes this class — see EXCLUSION_CLASSES. */
        destination: { path: string; labelKey: string };
    }>;
    /** Tenant-scoped href builder, passed in so this stays presentational. */
    hrefFor: (path: string) => string;
}

/**
 * The exclusion count is ALWAYS rendered, including when it is zero —
 * "0 records excluded" is a statement; an absent line is not. The
 * accordion is the "which ones" affordance the count is useless
 * without.
 */
export function ExclusionsCard({ count, classes, hrefFor }: ExclusionsCardProps) {
    const tc = useTranslations('grain.calculator');

    return (
        <Card as="section" density="compact" className="space-y-default border-border-subtle">
            <div className="flex flex-wrap items-baseline gap-default">
                <Heading level={3} as="h2" tone="muted">
                    {tc('exclusionsTitle')}
                </Heading>
                {/* PARTIAL, in the vocabulary's one treatment for it —
                    the same badge the header wears when a read limit
                    truncated the scan. The COUNT stays and is still
                    rendered at zero: "0 records excluded" is a statement,
                    an absent line is not. Folded in, not replaced. */}
                {count > 0 && (
                    <Badge variant="warning" size="sm">
                        {tc('uncertaintyPartialBadge')}
                    </Badge>
                )}
                <Badge variant={count > 0 ? 'attention' : 'neutral'} size="md">
                    {tc('exclusionsCount', { count })}
                </Badge>
            </div>
            {count === 0 ? (
                <p className="text-xs text-content-muted">{tc('exclusionsNone')}</p>
            ) : (
                <>
                    <p className="text-xs text-content-muted">{tc('exclusionsHint')}</p>
                    <Accordion type="single" collapsible>
                        {classes.map((cls) => (
                            <AccordionItem key={cls.key} value={cls.key} density="compact">
                                <AccordionTrigger size="sm">
                                    <span className="text-left">
                                        {tc(cls.labelKey)} ({cls.entries.length})
                                    </span>
                                </AccordionTrigger>
                                <AccordionContent size="sm">
                                    <ul className="space-y-tight pt-2 text-xs text-content-muted">
                                        {cls.entries.map((entry, i) => {
                                            // Only LOTS support a per-entry
                                            // deep link: /inventory?lotId
                                            // opens that lot's detail modal,
                                            // an affordance built for QR
                                            // codes. /rent takes a location
                                            // id and /planning a crop-plan
                                            // id, neither of which these
                                            // entries carry — so those get
                                            // the class destination below
                                            // rather than a link that would
                                            // silently ignore its argument.
                                            //
                                            // Keyed on the CLASS, not the
                                            // entry's shape: lotsUnresolvedUnit
                                            // carries {lotId, unitKey} while
                                            // lotsUnknownCommodity carries a
                                            // bare id string, and a bare lot
                                            // id is indistinguishable from a
                                            // bare planting id. The class
                                            // knows what its entries are.
                                            const lotId = cls.key.startsWith('lots')
                                                ? entry.id
                                                : null;
                                            const lotHref =
                                                lotId != null
                                                    ? hrefFor(`/inventory?lotId=${lotId}`)
                                                    : null;
                                            return (
                                                <li key={`${cls.key}-${i}`}>
                                                    {describeEntry(entry)}
                                                    {lotHref != null && (
                                                        <>
                                                            {' '}
                                                            <TextLink tone="link" href={lotHref}>
                                                                {tc('exclOpenLot')}
                                                            </TextLink>
                                                        </>
                                                    )}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                    {/* The class destination. Present for
                                        every class — EXCLUSION_CLASSES makes
                                        it required — so no diagnosis is a
                                        dead end. It does not soften the
                                        finding: the count and the class name
                                        above are unchanged, this only adds
                                        somewhere to go. */}
                                    <p className="pt-2">
                                        <TextLink
                                            tone="link"
                                            href={hrefFor(cls.destination.path)}
                                            className="text-xs"
                                        >
                                            {tc(cls.destination.labelKey)}
                                        </TextLink>
                                    </p>
                                </AccordionContent>
                            </AccordionItem>
                        ))}
                    </Accordion>
                </>
            )}
        </Card>
    );
}

// ─── Per-crop comparison ─────────────────────────────────────────────

export interface CommodityStripItem {
    commodity: string;
    label: string;
    netWorth: number | null;
    currency: string | null;
    uncertainty: UncertaintyState;
    /** Market price against the price that clears cost. */
    breakEven: BreakEvenFigures;
}

interface CommodityStripProps {
    items: readonly CommodityStripItem[];
    /**
     * `null` marks NOTHING, which is «Всички» (#2249): every crop is rendered
     * below, so highlighting one would claim a focus the page does not have.
     */
    selected: string | null;
    onSelect: (commodity: string) => void;
}

/**
 * Every crop's net worth, side by side, without clicking anything.
 *
 * `commodityOptions` fed a ToggleGroup, so a farmer with five crops saw
 * ONE at a time and could not answer "which crop is actually carrying this
 * farm?" without stepping through them. An appendix table did show every
 * row, but it sat below the sum, the breakdown, the KPI and the
 * exclusions — the comparison they most want was the last thing on the
 * page. This strip took its place near the top, and the table was deleted
 * rather than kept alongside.
 *
 * This REPLACES the ToggleGroup rather than joining it. The toggle's only
 * job was selection, which these rows also do; keeping both would put two
 * controls for one decision on the same screen, and a farmer would try to
 * click the numbers anyway.
 *
 * ── Where a comparison view most easily lies ────────────────────────
 *
 * By making unlike things look alike. A refused net and a bounded net
 * rendered as bare figures sit in the same column as exact ones and invite
 * exactly the comparison they cannot support, so each row carries its own
 * state in the shared vocabulary: "at most" rides the value, a refusal
 * shows the em-dash every formatter here already uses.
 *
 * Currency code, not the tenant symbol — the farm card's reasoning applies
 * unchanged, and this column can genuinely mix currencies.
 */
export function CommodityStrip({ items, selected, onSelect }: CommodityStripProps) {
    const tc = useTranslations('grain.calculator');
    const { formatDecimal } = useNumberFormat();

    return (
        <Card as="section" density="compact" className="space-y-default border-border-subtle">
            <div className="flex flex-wrap items-baseline justify-between gap-tight">
                <Heading level={2}>{tc('comparisonTitle')}</Heading>
                {/* The order is a claim, so it is stated. CANONICAL_COMMODITIES
                    order is arbitrary to a farmer; contribution is not. */}
                <span className="text-xs text-content-subtle">
                    {tc('comparisonOrderNote')}
                </span>
            </div>
            <ul className="space-y-tight" aria-label={tc('comparisonAria')}>
                {items.map((item) => {
                    const isSelected = item.commodity === selected;
                    const amount =
                        item.netWorth == null
                            ? '—'
                            : `${formatDecimal(item.netWorth, 2)}${item.currency ? ` ${item.currency}` : ''}`;
                    return (
                        <li key={item.commodity}>
                            <button
                                type="button"
                                aria-pressed={isSelected}
                                onClick={() => onSelect(item.commodity)}
                                className={cn(
                                    'flex w-full items-baseline justify-between gap-tight rounded-md px-2 py-1 text-sm',
                                    isSelected
                                        ? 'border border-border-emphasis bg-bg-muted'
                                        : 'border border-transparent hover:bg-bg-muted',
                                )}
                            >
                                <span className="text-content-default">{item.label}</span>
                                <span
                                    className={cn(
                                        'font-medium tabular-nums',
                                        item.uncertainty === UNCERTAINTY.EXACT
                                            ? 'text-content-emphasis'
                                            : 'text-content-attention',
                                    )}
                                >
                                    {item.uncertainty === UNCERTAINTY.AT_MOST
                                        ? tc('uncertaintyAtMost', { value: amount })
                                        : amount}
                                </span>
                            </button>
                            <BreakEvenRow commodityLabel={item.label} figures={item.breakEven} />
                        </li>
                    );
                })}
            </ul>
        </Card>
    );
}

// ─── Break-even cover ────────────────────────────────────────────────

/**
 * How far the market price goes toward clearing this crop's cost.
 *
 * `ProgressBar`, per the platform decision table: "a single value that
 * advances toward a max". Break-even IS that max, and the primitive
 * already marks a value beyond it — which here is the good case, a crop
 * fetching more than it cost. `StatusBreakdown` was the tempting
 * alternative and is wrong for the reason its own doc section gives: its
 * rows share a total, and crops share nothing.
 *
 * ── The scale carries no currency ───────────────────────────────────
 *
 * The bar plots a RATIO. Both sides of `market / breakEven` are in the
 * same currency by construction — the usecase refuses a row whose cost
 * currency differs from its price currency — so the quotient is
 * dimensionless and a EUR crop and a BGN crop are comparable without
 * anything being blended. The money is stated beside it, each in its own
 * code, because the ratio is the comparison and the figures are the
 * evidence.
 *
 * ── The text is not a fallback ──────────────────────────────────────
 *
 * A bar conveys nothing to a screen reader, and this page deleted the
 * table that used to be its text equivalent. The percentage, the verdict
 * and both prices are rendered as text for every row, so the ranking and
 * the magnitudes survive without the visual entirely.
 */
export function BreakEvenRow({
    commodityLabel,
    figures,
}: {
    commodityLabel: string;
    figures: BreakEvenFigures;
}) {
    const tc = useTranslations('grain.calculator');
    const { formatDecimal } = useNumberFormat();

    if (figures.refusalCode != null) {
        // Absent-and-named. A crop with no yield estimate must not simply
        // vanish from the comparison, or the picture quietly describes a
        // smaller farm than the one being read about.
        return (
            <p className="px-2 pb-1 text-xs text-content-attention">
                {figures.refusalCode === 'NO_EXPECTED_TONNAGE'
                    ? tc('breakEvenNoTonnage')
                    : tc('breakEvenNoPrice')}
            </p>
        );
    }

    const money = (v: number | null) =>
        v == null ? '—' : `${formatDecimal(v, 2)}${figures.currency ? ` ${figures.currency}` : ''}`;
    const detail = tc('breakEvenDetail', {
        market: money(figures.marketPricePerTonne),
        breakEven: money(figures.breakEvenPricePerTonne),
    });

    if (figures.coverPercent == null) {
        return (
            <p className="px-2 pb-1 text-xs text-content-muted">
                {tc('breakEvenCostless')} {detail}
            </p>
        );
    }

    const percent = Math.round(figures.coverPercent);
    return (
        <div className="space-y-tight px-2 pb-1">
            <ProgressBar
                value={figures.coverPercent}
                variant={figures.covered ? 'success' : 'warning'}
                size="sm"
                aria-label={tc('breakEvenBarAria', {
                    commodity: commodityLabel,
                    percent: String(percent),
                })}
            />
            <p className="text-xs text-content-muted">
                <span
                    className={
                        figures.covered ? 'text-content-success' : 'text-content-warning'
                    }
                >
                    {percent}% — {figures.covered ? tc('breakEvenCovered') : tc('breakEvenShort')}
                </span>{' '}
                <span className="tabular-nums">{detail}</span>
                {figures.uncertainty === UNCERTAINTY.AT_LEAST && (
                    // The bound does NOT invert here, unlike the per-dca
                    // margin: an understated cost understates the price
                    // needed to clear it, so the true break-even is this or
                    // higher and the cover is this or LOWER.
                    <> — {tc('uncertaintyAtLeast', { value: `${percent}%` })}</>
                )}
            </p>
        </div>
    );
}

// ─── Margin per decare ───────────────────────────────────────────────

/**
 * Profit per unit of LAND, one bar per crop, diverging around zero.
 *
 * ── Why this sits beside the cover bars and does not replace them ───
 *
 * The two rank crops differently, and both rankings are real. Cover is
 * `value / cost`: return on the money spent. Margin per decare is
 * `(value − cost) / area`: return on the land used. A cheap crop with a
 * tiny outlay can lead on cover and trail on margin, and which one
 * matters depends on which input is scarce. On a Bulgarian farm that is
 * usually the land, which is the case for showing this one at all — but
 * it is not a reason to hide the other, so the disagreement is stated
 * rather than resolved by deleting a figure.
 *
 * ── Why the bar is decorative here ──────────────────────────────────
 *
 * Every figure it encodes is already printed as text beside it, with its
 * sign, its currency and its qualifier. Leaving the meter in the
 * accessibility tree would announce each crop twice, so the row is the
 * labelled unit and the bar is marked away from assistive tech. The
 * primitive itself is fully described for callers that have no text.
 *
 * ── Where a signed comparison most easily lies ──────────────────────
 *
 * By making the scale invisible. Bar lengths are meaningless without the
 * number they are relative to, so the axis ends are printed; and they are
 * relative to the largest crop in THIS currency group, never across
 * groups.
 */
export function MarginPerDcaCard({
    scales,
    labelFor,
}: {
    scales: MarginScaleResult;
    /** Commodity key → the farmer's word for it. Kept out of the fold, which
        is arithmetic and has no business knowing about translations. */
    labelFor: (commodity: string) => string;
}) {
    const tc = useTranslations('grain.calculator');

    if (scales.groups.length === 0 && scales.unscaled.length === 0) return null;

    return (
        <Card as="section" density="compact" className="space-y-default border-border-subtle">
            <div className="space-y-tight">
                <Heading level={2}>{tc('marginScaleTitle')}</Heading>
                {/* Two visuals that order the crops differently have to say
                    why, or they are two confident answers to one question. */}
                <p className="text-xs text-content-subtle">{tc('marginScaleVsCover')}</p>
            </div>

            {scales.groups.map((group) => (
                <MarginScaleGroupRows key={group.currency} group={group} labelFor={labelFor} />
            ))}

            {scales.unscaled.length > 0 && (
                // Named, not omitted — the farm total's rule. A comparison
                // that quietly shrinks describes a smaller farm.
                <p className="text-xs text-content-attention">
                    {tc('marginScaleUnpriced', {
                        commodities: scales.unscaled.map(labelFor).join(', '),
                    })}
                </p>
            )}
        </Card>
    );
}

function MarginScaleGroupRows({
    group,
    labelFor,
}: {
    group: MarginScaleGroup;
    labelFor: (commodity: string) => string;
}) {
    const tc = useTranslations('grain.calculator');
    const { formatDecimal } = useNumberFormat();

    return (
        <div className="space-y-tight">
            {group.comparable ? (
                // The axis, stated. Both ends carry the currency, so no
                // reader has to work out which money this group is in.
                <div className="flex items-baseline justify-between text-xs text-content-subtle">
                    <span className="tabular-nums">
                        {tc('marginScaleEnd', {
                            value: `\u2212${formatDecimal(group.maxAbs, 2)}`,
                            currency: group.currency,
                        })}
                    </span>
                    <span>{tc('marginScaleZero')}</span>
                    <span className="tabular-nums">
                        {tc('marginScaleEnd', {
                            value: `+${formatDecimal(group.maxAbs, 2)}`,
                            currency: group.currency,
                        })}
                    </span>
                </div>
            ) : (
                // One crop fills its own scale because it IS the scale.
                // The figures still stand; only the comparison is withheld.
                <p className="text-xs text-content-subtle">{tc('marginScaleTooFew')}</p>
            )}

            <ul className="space-y-tight" aria-label={tc('marginScaleAria', { currency: group.currency })}>
                {group.items.map((item) => {
                    const margin = item.marginPerDca;

                    if (!item.drawable || margin == null) {
                        return (
                            <li
                                key={item.commodity}
                                className="flex flex-wrap items-baseline justify-between gap-tight text-xs">
                                <span className="text-content-default">
                                    {labelFor(item.commodity)}
                                </span>
                                <span className="text-content-attention">
                                    {tc(marginRefusalCopyKey(item.marginRefusalCode))}
                                </span>
                            </li>
                        );
                    }

                    // U+2212, not a hyphen: beside tabular numerals a hyphen
                    // reads as a dash. `KpiCard` already made this choice.
                    const money = tc('marginPerDcaSigned', {
                        value: `${margin < 0 ? '\u2212' : '+'}${formatDecimal(Math.abs(margin), 2)}`,
                        currency: group.currency,
                    });

                    return (
                        <li key={item.commodity} className="space-y-tight">
                            <div className="flex flex-wrap items-baseline justify-between gap-tight text-xs">
                                <span className="text-content-default">
                                    {labelFor(item.commodity)}
                                </span>
                                <span
                                    className={cn(
                                        'font-medium tabular-nums',
                                        item.uncertainty !== UNCERTAINTY.EXACT
                                            ? 'text-content-attention'
                                            : margin < 0
                                              ? 'text-content-error'
                                              : 'text-content-success',
                                    )}>
                                    {item.uncertainty === UNCERTAINTY.AT_MOST
                                        ? tc('uncertaintyAtMost', { value: money })
                                        : money}
                                </span>
                            </div>
                            {group.comparable && (
                                <div aria-hidden="true">
                                    <DivergingBar
                                        value={margin}
                                        max={group.maxAbs}
                                        size="sm"
                                        aria-label={labelFor(item.commodity)}
                                    />
                                </div>
                            )}
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}
