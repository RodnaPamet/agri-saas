/**
 * Grain calculator — the report must SAY what it left out and WHICH
 * cost it is reporting.
 *
 * `GRAIN_NET_WORTH` is the fourth cost definition this product ships
 * and the only one that charges land rent and payroll. Two failure
 * modes are therefore specific to this page, and both look like a
 * perfectly healthy render:
 *
 *   1. an unnamed money figure — a farmer comparing this page with
 *      /grain/costs sees two different totals and no way to tell which
 *      question each answers;
 *   2. silently-dropped records — plantings with no yield estimate,
 *      lots in a unit that isn't a weight, leases whose rent could not
 *      be read. The usecase returns every one of them as a NAMED count
 *      precisely so the page can show them; a page that ignores that
 *      payload reports a confident, smaller number.
 *
 * So these tests assert VISIBILITY, not "it rendered": the metric name
 * is on screen, the exclusion total is on screen, each non-empty
 * exclusion class is named with its own count, and an empty class is
 * absent rather than printed as a zero row.
 *
 * ── Which viewport each test means ──────────────────────────────────
 *
 * `tests/rendered/setup.ts` answers `matches: false` to every media
 * query, so the jsdom default is a PHONE. That is the operator's real
 * device on this product, so most of the file pins `setViewport('mobile')`
 * DELIBERATELY rather than inheriting it — the two value panels stack
 * there and everything below must still be reachable.
 *
 * The per-commodity `<DataTable>` is `mobileFallback="scroll"`, so it
 * renders the real `<table>` at BOTH viewports (there is no
 * `MobileCardList` branch to miss here). The table assertions still pin
 * `setViewport('desktop')` and say so, because that is the viewport
 * whose column layout they describe.
 */

import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { formatDate, formatDateTime } from '@/lib/format-date';

import { farmSupport } from '@/lib/agro/benchmarks/farm-support';
import { foldFarmTotals } from '@/lib/grain/farm-total';
import { foldFarmPerArea } from '@/lib/grain/farm-per-area';
import { UNKNOWN_RENT_CURRENCY } from '@/lib/grain/cost-metrics';
import { computePerArea } from '@/lib/grain/per-area';
import { computeBreakEven } from '@/lib/grain/break-even';
import { costUncertainty, netWorthUncertainty } from '@/lib/grain/uncertainty';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(),
        replace: jest.fn(),
        back: jest.fn(),
        forward: jest.fn(),
        refresh: jest.fn(),
        prefetch: jest.fn(),
    }),
    usePathname: () => '/t/acme/grain/calculator',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

let mockCanWrite = true;
jest.mock('@/lib/tenant-context-provider', () => {
    // The tenant CONTEXT is what needs stubbing here (there is no provider
    // in this render); the money FORMATTER does not. Binding the mock hook
    // to the real `formatExactCurrency` keeps the string assertions below
    // ('€18,750') anchored to production behaviour — a hand-reproduced
    // formatter in the mock would let the two drift and quietly turn every
    // money assertion in this file into a test of the mock.
    const { formatExactCurrency } = jest.requireActual('@/lib/format-currency');
    return {
        useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
        useTenantHref: () => (p: string) => `/t/acme${p}`,
        useTenantCurrencySymbol: () => '€',
        // EXACT, not compact: the compact hook would round €18,750 to €19K.
        useExactMoneyFormatter: () => (v: number | null | undefined) =>
            formatExactCurrency(v, '€', 'en'),
        useTenantContext: () => ({
            tenantName: 'Acme Farms',
            tenantSlug: 'acme',
            currencySymbol: '€',
            permissions: { canWrite: mockCanWrite },
        }),
    };
});

import {
    CalculatorClient,
    EXCLUSION_CLASS_DESTINATIONS,
    type CalculatorData,
    type CalculatorExclusions,
    type CalculatorRow,
} from '@/app/t/[tenantSlug]/(app)/grain/calculator/CalculatorClient';
const enMessages = readCatalogue('en');

const COPY = enMessages.grain.calculator;
/** The commodity catalogue the refusal params are resolved through. */
const COPY_COMMODITY = enMessages.trends.commodities;

/**
 * Applies the SAME derivations `calculator/page.tsx` applies.
 *
 * Those three fields moved server-side, so a fixture that hardcoded them
 * would let a test set `unvaluedNoUnitCost: 2` and still assert against an
 * EXACT headline — passing while production showed a bound. Deriving them
 * here keeps the fixture a model of the server rather than a wish about
 * it. An explicit override still wins, for the cases that mean to pin a
 * state directly.
 */
function withServerDerived(
    row: Omit<
        CalculatorRow,
        'netUncertainty' | 'costUncertainty' | 'showProduceRent' | 'perArea' | 'breakEven'
    > &
        Partial<
            Pick<
                CalculatorRow,
                | 'netUncertainty'
                | 'costUncertainty'
                | 'showProduceRent'
                | 'perArea'
                | 'breakEven'
            >
        >,
): CalculatorRow {
    return {
        ...row,
        // Folded with the SAME function the usecase calls. Hardcoding it
        // would let a fixture claim a margin its own numerator and
        // denominator do not produce.
        breakEven:
            row.breakEven ??
            computeBreakEven({
                standingCropExpectedKg: row.standingCropExpectedKg,
                attributableCost: row.cashCostTotal,
                pricePerTonne: row.pricePerTonne,
                priceCurrency: row.priceCurrency,
                standingCropExcludedCount: 0,
                unvaluedNoUnitCost: row.unvaluedNoUnitCost,
                unvaluedUnitMismatch: row.unvaluedUnitMismatch,
                unattributedCostEntries: row.unattributedCostEntries,
                payrollAllocated: row.payrollAllocated,
            }),
        perArea:
            row.perArea ??
            computePerArea({
                standingCropAreaHa: row.standingCropAreaHa,
                // RECOMBINED from the row's own two fields, because that is
                // what the server splits apart: `cashCostCurrencies` mixes real
                // ISO codes with the money-rent sentinel, and `page.tsx` splits
                // them into `costCurrencyCodes` + `rentCurrencyUnknown` for
                // display. Putting `[]` here instead would make every fixture
                // claim "no currency recorded" — the one input that resolves
                // rather than refuses — so a mixed-currency row would render a
                // blended rate in the test and a refusal in production.
                costCurrencies: [
                    ...row.costCurrencyCodes,
                    ...(row.rentCurrencyUnknown ? [UNKNOWN_RENT_CURRENCY] : []),
                ],
                // #1512: the cost rate's denominator, taken from the row's OWN
                // field. It used to reuse `standingCropAreaHa`, which made the
                // two areas identical in every fixture and left the divergence
                // this page now renders untestable here — the exact case the
                // feature exists for.
                occupiedAreaHa: row.occupiedAreaHa,
                standingCropValue: row.standingCropValue,
                supportValue: row.supportValue,
                attributableCost: row.cashCostTotal,
                // #2259: taken from the row, like the rest. The margin is only
                // subtractable when the cost currency agrees with this, and a
                // hardcoded value here would make every fixture agree.
                priceCurrency: row.priceCurrency,
                standingCropExcludedCount: 0,
                unvaluedNoUnitCost: row.unvaluedNoUnitCost,
                unvaluedUnitMismatch: row.unvaluedUnitMismatch,
                unattributedCostEntries: row.unattributedCostEntries,
                payrollAllocated: row.payrollAllocated,
            }),
        netUncertainty: row.netUncertainty ?? netWorthUncertainty(row),
        costUncertainty: row.costUncertainty ?? costUncertainty(row),
        showProduceRent: row.showProduceRent ?? row.rentCostProduceKg > 0,
    };
}

/** An excluded record as the usecase now returns it: id + human label. */
function ex(id: string, label?: string) {
    return { id, label: label ?? id };
}

function emptyExclusions(): CalculatorExclusions {
    return {
        plantingsMissingYieldEstimate: [],
        plantingsUnknownCommodity: [],
        lotsUnresolvedUnit: [],
        lotsUnknownCommodity: [],
        commoditiesWithNoPrice: [],
        leasesUnresolvedRent: [],
        leasesUnattributed: [],
        leasesProduceRentUnpriced: [],
        payrollUnattributable: [],
    };
}

/**
 * Wheat, fully priced and fully certified: one currency on both sides,
 * so the usecase would have computed `netWorth`.
 *
 *   standing  60 t × €250   = €15,000
 *   on hand   40 t × €250   = €10,000
 *   grain rent 3,000 kg      =    €750  (priced, so subtracted)
 *   cash cost 4,000 + 1,500  =  €5,500
 *   net worth 24,250 − 5,500 = €18,750
 */
function wheatRow(over: Partial<CalculatorRow> = {}): CalculatorRow {
    return withServerDerived({
        commodity: 'wheat',
        pricePerTonne: 250,
        priceCurrency: 'EUR',
        // DATE-ONLY, matching production: trends.ts builds observedAt as
        // `latest.date.toISOString().slice(0, 10)`. An earlier fixture used a
        // full ISO timestamp, which made a formatDateTime render look correct
        // in the test while fabricating a 00:00 observation time in the app.
        priceObservedAt: '2026-08-01',
        priceSource: 'sofia-exchange',

        standingCropAreaHa: 12.5,
        occupiedAreaHa: 12.5,
        standingCropExpectedKg: 60_000,
        farmYieldKgPerDca: null,
        standingCropValue: 15_000,

        grainOnHandTonnes: 40,
        grainOnHandValue: 10_000,
        supportValue: 0,

        costBreakdown: [
            { id: 'field', labelKey: 'costFieldLabel', value: 4_000, variant: 'brand' },
            { id: 'rent', labelKey: 'costRentLabel', value: 0, variant: 'warning' },
            { id: 'payroll', labelKey: 'costPayrollLabel', value: 1_500, variant: 'info' },
        ],

        rentCostProduceKg: 3_000,
        rentCostProduceValue: 750,

        payrollAllocated: true,

        cashCostTotal: 5_500,

        unvaluedNoUnitCost: 0,
        unattributedCostEntries: 0,
        unvaluedUnitMismatch: 0,
        netWorth: 18_750,
        netWorthUnavailableReason: null,
        netWorthUnavailableCode: null,
        netWorthUnavailableParams: null,

        costCurrencyCodes: ['EUR'],
        rentCurrencyUnknown: false,
        stockUseByCategory: [],
        ...over,
    });
}

/** Maize with no market price — the usecase's stated refusal. */
function maizeRow(over: Partial<CalculatorRow> = {}): CalculatorRow {
    return withServerDerived({
        commodity: 'maize',
        pricePerTonne: null,
        priceCurrency: null,
        priceObservedAt: null,
        priceSource: null,

        standingCropAreaHa: 8,
        occupiedAreaHa: 8,
        standingCropExpectedKg: 32_000,
        farmYieldKgPerDca: null,
        standingCropValue: null,

        grainOnHandTonnes: 0,
        grainOnHandValue: null,
        supportValue: 0,

        costBreakdown: [
            { id: 'field', labelKey: 'costFieldLabel', value: 900, variant: 'brand' },
            { id: 'rent', labelKey: 'costRentLabel', value: 0, variant: 'warning' },
            { id: 'payroll', labelKey: 'costPayrollLabel', value: 0, variant: 'info' },
        ],

        rentCostProduceKg: 0,
        rentCostProduceValue: 0,

        payrollAllocated: false,

        cashCostTotal: 900,

        unvaluedNoUnitCost: 0,
        unattributedCostEntries: 0,
        unvaluedUnitMismatch: 0,
        netWorth: null,
        netWorthUnavailableReason: 'No market price is available for maize.',
        netWorthUnavailableCode: 'NO_MARKET_PRICE',
        netWorthUnavailableParams: { commodity: 'maize' },

        costCurrencyCodes: ['EUR'],
        rentCurrencyUnknown: false,
        stockUseByCategory: [],
        ...over,
    });
}

function noStockUse(): CalculatorData['stockUse'] {
    return {
        total: 0,
        currency: 'EUR',
        byCategory: [],
        byCrop: [],
        unpriced: { count: 0, products: [], lots: [] },
        withoutParcel: 0,
        replacedByTyped: [],
        otherCurrencies: [],
        capped: false,
    };
}

function data(over: Partial<CalculatorData> = {}): CalculatorData {
    // `farm` is FOLDED from the rows, exactly as the usecase folds it.
    // Hardcoding it would let a fixture claim a farm total that its own
    // rows do not add up to — the fixture would pass while production
    // disagreed with itself. Same reason `withServerDerived` exists above.
    const rows = over.rows ?? [wheatRow(), maizeRow()];
    return {
        generatedAt: '2026-08-11T06:00:00.000Z',
        seasonId: null,
        harvestYear: 2027,
        rows,
        farm: {
            totals: foldFarmTotals(rows),
            // The REAL fold, not a stub: these tests render the farm block, so
            // a hand-written zero would exercise the empty branch only.
            perArea: foldFarmPerArea(rows),
            refusedWithoutCurrency: rows
                .filter((r) => r.netWorth == null && r.priceCurrency == null)
                .map((r) => r.commodity)
                .sort(),
        },
        exclusions: {
            ...emptyExclusions(),
            plantingsMissingYieldEstimate: [
                ex('planting-a', 'Нива 3 · Пшеница'),
                ex('planting-b', 'Нива 4 · Пшеница'),
            ],
            lotsUnresolvedUnit: [ex('lot-1', 'Пшеница, реколта 2026 (bag)')],
            leasesUnresolvedRent: [ex('lease-1', 'Иван Петров · Нива 7')],
            commoditiesWithNoPrice: [ex('maize')],
        },
        unvalued: { noUnitCost: 0, unitMismatch: 0 },
        cashOut: [],
        // Empty by default: a farm that records no use of stock sees no line.
        stockUse: noStockUse(),
        // Both empty by default: a farm with every parcel cropped and no
        // owned land has neither figure, and the card carrying them stays
        // off the page entirely.
        unallocatedToCrop: { amount: 0, areaHa: 0, parcelIds: [], currencies: [] },
        imputedLandCharge: { perHa: null, areaHa: 0, totalAmount: null, refusalCode: null },
        support: { currency: 'EUR', amount: 0, crops: [] },
        truncated: false,
        ...over,
    };
}

/** The note is behind the «ⓘ» of the title it explains, and opens there. */
function expectFolded(note: string | RegExp, title?: string) {
    expect(screen.getByText(note)).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: title ? `About ${title}` : 'Explanation' }));
    expect(screen.getByText(note)).toBeVisible();
}

function renderPage(payload: CalculatorData = data()) {
    return render(<CalculatorClient tenantSlug="acme" data={payload} />);
}

afterEach(restoreViewport);

// ─────────────────────────────────────────────────────────────────────
// PHONE — the operator's real device. Panels stack; everything below
// the fold still has to be present in the DOM and readable.
// ─────────────────────────────────────────────────────────────────────

/**
 * The FIRST crop's net-worth sum.
 *
 * «Всички» is the default view since #2249 and renders one section per crop,
 * so there are as many of these groups as there are crops. Every assertion
 * below is about the shape of ONE sum — one signed column, exactly one net
 * figure, both asset terms named — which is a per-crop property, so the first
 * one is a fair witness and `within()` keeps the others out.
 *
 * Deliberately NOT a page-wide `getByText`: that was what these tests did, and
 * it started throwing "found multiple elements" the moment the page began
 * answering for every crop at once — which is the feature, not a regression.
 */
function firstSum(): HTMLElement {
    return screen.getAllByRole('group', { name: COPY.waterfallAria })[0];
}

describe('grain calculator — on a PHONE (setViewport("mobile"))', () => {
    it('names the cost metric on screen', () => {
        setViewport('mobile');
        renderPage();

        // COST_METRIC_LABEL_KEYS[GRAIN_NET_WORTH] → grain.calculator.metricGrainNetWorth
        expect(screen.getByText(COPY.metricGrainNetWorth)).toBeVisible();
    });

    it('explains WHY its total differs from the costs page', () => {
        setViewport('mobile');
        renderPage();

        expectFolded(/its cost total is meant to be larger than the one shown there/, COPY.title);
    });

    it('shows the exclusion TOTAL as a visible count', () => {
        setViewport('mobile');
        renderPage();

        // 2 plantings + 1 lot + 1 lease + 1 unpriced commodity = 5.
        expect(screen.getByText('5 records excluded')).toBeVisible();
    });

    it('names every non-empty exclusion class with its own count', () => {
        setViewport('mobile');
        renderPage();

        expect(
            screen.getByText(`${COPY.exclPlantingsMissingYieldEstimate} (2)`),
        ).toBeVisible();
        expect(screen.getByText(`${COPY.exclLotsUnresolvedUnit} (1)`)).toBeVisible();
        expect(screen.getByText(`${COPY.exclLeasesUnresolvedRent} (1)`)).toBeVisible();
        expect(screen.getByText(`${COPY.exclCommoditiesWithNoPrice} (1)`)).toBeVisible();
    });

    it('omits an empty exclusion class rather than printing a zero row', () => {
        setViewport('mobile');
        renderPage();

        expect(
            screen.queryByText(new RegExp(COPY.exclPayrollUnattributable)),
        ).not.toBeInTheDocument();
    });

    it('still states the count when nothing was excluded', () => {
        setViewport('mobile');
        renderPage(data({ exclusions: emptyExclusions() }));

        expect(screen.getByText('0 records excluded')).toBeVisible();
        expect(screen.getByText(COPY.exclusionsNone)).toBeVisible();
    });

    it('states both asset terms — expected and actual — inside the one sum', () => {
        setViewport('mobile');
        renderPage();

        // Still both named. What changed is that they are TERMS in one
        // arithmetic, not two panels each ending in their own total.
        const sum = firstSum();
        expect(within(sum).getByText(COPY.panelStandingTitle)).toBeVisible();
        expect(within(sum).getByText(COPY.panelOnHandTitle)).toBeVisible();
        expect(within(sum).getByText(COPY.panelStandingSubtitle)).toBeVisible();
        expect(within(sum).getByText(COPY.panelOnHandSubtitle)).toBeVisible();
    });

    it('displays the standing-crop area in DECARES (storage stays hectares)', () => {
        setViewport('mobile');
        renderPage();

        // 12.5 ha × DCA_PER_HA = 125 dca.
        // Scoped to one crop's sum: every crop in the fixture is 125 dca, so
        // the all-crops page shows the figure once per section.
        expect(within(firstSum()).getByText(`125 ${COPY.areaUnit}`)).toBeVisible();
    });

    it('says that a payroll figure is an allocation, not a measurement', () => {
        setViewport('mobile');
        renderPage();

        // ONCE now. There is one cost line, so there is one place to say
        // the payroll inside it was apportioned rather than measured.
        expect(screen.getByText(COPY.payrollAllocatedBadge)).toBeVisible();
        expectFolded(COPY.payrollAllocatedNote, COPY.payrollAllocatedBadge);
    });

    it('shows the certified net worth once, and no per-panel nets', () => {
        setViewport('mobile');
        renderPage();

        // The headline figure appears in the sum and again in the table
        // row — those must agree, and the table is an appendix listing
        // every commodity, not a second answer to the same question.
        const netWorth = screen.getAllByText('€18,750'); // 24,250 − 5,500
        expect(netWorth.length).toBeGreaterThan(0);
        netWorth.forEach((node) => expect(node).toBeVisible());

        // THE DEFECT THIS PAGE SHIPPED WITH. Two panels each ending in a
        // net line is the universal idiom for "these sum" — and they did
        // not: both charged the same cashCostTotal, so 9,500 and 4,500
        // were each the whole farm cost taken off one asset. Neither is a
        // quantity anyone can act on, and their sum is meaningless.
        expect(screen.queryByText('€9,500')).not.toBeInTheDocument();
        expect(screen.queryByText('€4,500')).not.toBeInTheDocument();
    });

    // ─────────────────────────────────────────────────────────────────
    // ONE ANSWER. The page previously rendered two ValuePanels side by
    // side, each ending in a net line, plus a sentence explaining that
    // the two nets could not be added. Side-by-side panels each ending
    // in a total is the universal idiom for "these sum"; a prose
    // disclaimer cannot beat a layout.
    // ─────────────────────────────────────────────────────────────────

    it('states exactly ONE net figure', () => {
        setViewport('mobile');
        renderPage();

        // The net label is the page's answer, and it is claimed once.
        // Still scoped to the sum. The appendix table that used to carry
        // a second "Net worth" is gone, but the scoping is what makes the
        // assertion mean "claimed once HERE" rather than "appears once on
        // the page" — the weaker claim would start passing the day a
        // second surface repeats the figure.
        const sum = firstSum();
        expect(within(sum).getAllByText(COPY.netWorthLabel)).toHaveLength(1);

        // And the retired idiom is gone in both its parts — the per-asset
        // net line, and the note that existed only to disclaim it. Their
        // i18n keys are deleted, so the retired COPY is spelled out here:
        // the assertion is that this wording never returns, and a key
        // reference could not express that once the key is gone.
        expect(screen.queryByText('Net after cost')).not.toBeInTheDocument();
        expect(
            screen.queryByText(/the two nets cannot be added/i),
        ).not.toBeInTheDocument();
    });

    it('puts every money figure in the sum on one signed column', () => {
        setViewport('mobile');
        renderPage();

        // No two figures sit in a layout implying summation UNLESS they
        // genuinely sum. Here they do, so each is signed and the reader
        // can add them down the column:
        //   +15,000  standing
        //   +10,000  on hand
        //     −750   rent paid in grain
        //   −5,500   farm cost
        //   =18,750  net worth
        const sum = firstSum();
        expect(within(sum).getByText('+€15,000')).toBeVisible();
        expect(within(sum).getByText('+€10,000')).toBeVisible();
        expect(within(sum).getByText('−€750')).toBeVisible();
        expect(within(sum).getByText('−€5,500')).toBeVisible();
        expect(within(sum).getByText('€18,750')).toBeVisible();
    });

    it('subtracts rent-paid-in-grain visibly, not as a footnote', () => {
        // netAssetPosition = standing + onHand − rentCostProduceValue, so
        // this 750 is already inside the headline. It used to appear only
        // as a note under a panel's cost breakdown, which put a term of
        // the arithmetic somewhere the arithmetic could not be read.
        setViewport('mobile');
        renderPage();

        const sum = firstSum();
        expect(within(sum).getByText(COPY.produceRentLabel)).toBeVisible();
        expect(within(sum).getByText('−€750')).toBeVisible();
    });

    it('omits the rent term entirely when no rent is paid in grain', () => {
        // A line reading "− €0" is ceremony: it states a term that is not
        // part of this farm's arithmetic.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow({ rentCostProduceKg: 0, rentCostProduceValue: 0 })] }));

        expect(screen.queryByText(COPY.produceRentLabel)).not.toBeInTheDocument();
    });

    // ─────────────────────────────────────────────────────────────────
    // ONE UNCERTAINTY VOCABULARY. The page spoke four dialects for "this
    // number is not what it appears" — an em-dash plus English for a
    // refusal, a badge for an allocation, a count for exclusions, a
    // header takeover for truncation. And the hero could be an UPPER
    // BOUND while printing as a definite figure, with the caveat two
    // surfaces below it.
    // ─────────────────────────────────────────────────────────────────

    it('changes the HERO’s claim when the cost is a floor, not just a footnote', () => {
        // THE DEFECT. `unvaluedNoUnitCost` makes cashCostTotal a floor,
        // which makes net worth a MAXIMUM. The old page printed €18,750
        // flat and put the explanation under a panel's cost line — a
        // qualifier on a different surface from the number it qualifies
        // is not a qualifier.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow({ unvaluedNoUnitCost: 2 })] }));

        const sum = firstSum();
        expect(
            within(sum).getByText(
                COPY.uncertaintyAtMost.replace('{value}', '€18,750'),
            ),
        ).toBeVisible();
        // The bare figure is NOT on screen as the headline claim.
        expect(within(sum).queryByText('€18,750')).not.toBeInTheDocument();
    });

    it('bounds the COST the other way — a floor is "at least"', () => {
        // Same cause, opposite direction: cost ≥ X ⇒ net ≤ assets − X.
        // Calling the floor "at most" would be plainly wrong.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow({ unvaluedUnitMismatch: 1 })] }));

        const sum = firstSum();
        expect(
            within(sum).getByText(
                COPY.uncertaintyAtLeast.replace('{value}', '−€5,500'),
            ),
        ).toBeVisible();
    });

    it('leaves an exact figure unqualified', () => {
        // The vocabulary has to be able to say nothing. If every figure
        // wore a hedge, none of them would carry information.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow()] }));

        const sum = firstSum();
        expect(within(sum).getByText('€18,750')).toBeVisible();
        expect(
            within(sum).queryByText(
                COPY.uncertaintyAtMost.replace('{value}', '€18,750'),
            ),
        ).not.toBeInTheDocument();
    });

    it('renders PARTIAL in its one treatment, and keeps the count at zero', () => {
        // Folded into the vocabulary, not replaced by it. The badge is the
        // shared PARTIAL marker; the count stays because "0 records
        // excluded" is a statement and an absent line is not.
        setViewport('mobile');
        const { unmount } = renderPage();
        expect(screen.getByText(COPY.uncertaintyPartialBadge)).toBeVisible();
        unmount();

        // Nothing excluded: no PARTIAL marker, but the count still states
        // itself — asserted in full by "still states the count when
        // nothing was excluded" above.
        renderPage(data({ exclusions: emptyExclusions() }));
        expect(screen.queryByText(COPY.uncertaintyPartialBadge)).not.toBeInTheDocument();
        expect(screen.getByText('0 records excluded')).toBeVisible();
    });

    it('renders ALLOCATED in its one treatment — badge in sight, sentence behind it', () => {
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow({ payrollAllocated: true })] }));

        expect(screen.getByText(COPY.payrollAllocatedBadge)).toBeVisible();
        expectFolded(COPY.payrollAllocatedNote, COPY.payrollAllocatedBadge);
    });

    it('renders REFUSED in its one treatment — em-dash, named, explained', () => {
        setViewport('mobile');
        renderPage(data({ rows: [maizeRow()] }));

        const sum = firstSum();
        // The RESULT's em-dash specifically. The two asset terms also show
        // one — maize has no price, so neither is valued — and that is
        // correct, which is why this cannot be a bare text query.
        expect(sum.querySelector('[data-metric-value="true"]')).toHaveTextContent('—');
        // Scoped for the same reason: the refusal wording is shared
        // vocabulary and any surface may legitimately repeat it, so the
        // assertion has to name which one it is about.
        expect(within(sum).getByText(COPY.netWorthUnavailableTitle)).toBeVisible();
        // TRANSLATED from the code, not the server's English — and so is the
        // PARAM. `{commodity}` is the canonical slug, so substituting it raw
        // produced a translated sentence with an untranslated key inside it
        // ("за wheat" on the Bulgarian locale). `localiseRefusalParams`
        // resolves it through `trends.commodities` first, which is why this
        // expects "Maize" and not "maize".
        expect(
            screen.getByText(
                COPY.refusal.NO_MARKET_PRICE.replace('{commodity}', COPY_COMMODITY.maize),
            ),
        ).toBeVisible();
    });

    it('explains a refusal whose code this client has never heard of', () => {
        // The fallback, end to end. A newer server emits a code this
        // bundle does not know; the page must still say WHY rather than
        // show a bare em-dash. Unit-proven in
        // tests/unit/grain/uncertainty-vocabulary.test.ts; asserted here
        // through the render that actually depends on it.
        setViewport('mobile');
        renderPage(
            data({
                rows: [
                    maizeRow({
                        netWorthUnavailableCode: 'SOME_FUTURE_REASON',
                        netWorthUnavailableParams: null,
                        netWorthUnavailableReason:
                            'A reason this client cannot translate yet.',
                    }),
                ],
            }),
        );

        expect(
            screen.getByText('A reason this client cannot translate yet.'),
        ).toBeVisible();
    });

    // ─────────────────────────────────────────────────────────────────
    // THE FARM ANSWER. The page's docblock claims it answers "what is the
    // grain worth, after everything it cost me?" — and answered it per
    // COMMODITY, so a three-crop farm got three figures behind a toggle
    // and had to add them in its head.
    // ─────────────────────────────────────────────────────────────────

    it('answers for the whole FARM without touching the toggle', () => {
        setViewport('mobile');
        renderPage(
            data({
                rows: [
                    wheatRow(),
                    wheatRow({ commodity: 'barley', netWorth: 5_000, cashCostTotal: 1_000 }),
                    wheatRow({ commodity: 'sunflower', netWorth: 3_250, cashCostTotal: 900 }),
                ],
            }),
        );

        // 18,750 + 5,000 + 3,250 = 27,000. Present on first paint, no
        // interaction — which is the whole complaint.
        expect(screen.getByText(COPY.farmTotalTitle)).toBeVisible();
        expect(screen.getByText('27,000 EUR')).toBeVisible();
    });

    it('shows no farm card for a single-crop farm', () => {
        // It would restate the commodity sum below it exactly. An
        // affordance that says nothing must not occupy space on a simple
        // farm — the same instinct the toggle already had.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow()] }));
        expect(screen.queryByText(COPY.farmTotalTitle)).not.toBeInTheDocument();
    });

    it('keeps currencies apart and says why, never summing them', () => {
        setViewport('mobile');
        renderPage(
            data({
                rows: [
                    wheatRow(),
                    wheatRow({ commodity: 'barley', priceCurrency: 'BGN', costCurrencyCodes: ['BGN'], netWorth: 4_000 }),
                ],
            }),
        );

        // Scoped to the farm card: the per-crop strip below legitimately
        // shows the same figures — with one crop per currency, each total
        // IS its crop's net — and that agreement is the point, not a
        // duplicate to assert around.
        const farmCard = screen.getByText(COPY.farmTotalTitle).closest('section')!;
        expect(within(farmCard).getByText('18,750 EUR')).toBeVisible();
        expect(within(farmCard).getByText('4,000 BGN')).toBeVisible();
        // No blended figure anywhere — 22,750 would reconcile against
        // nothing, since this product applies no exchange rate.
        expect(screen.queryByText(/22750/)).not.toBeInTheDocument();
        expectFolded(COPY.farmCurrencyNote, COPY.farmTotalTitle);
    });

    it('names the commodities missing from the total, never going silently short', () => {
        // maize is REFUSED (no market price). Its standing crop is real,
        // but its cost cannot be subtracted, so folding its value in would
        // overstate the farm — and dropping it silently would report a
        // smaller number with nothing saying it is not the whole farm.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow(), maizeRow(), wheatRow({ commodity: 'barley', netWorth: 5_000 })] }));

        // One element, matched whole: "maize" alone also appears in the
        // comparison strip, which is a different claim on a different
        // surface.
        expect(
            screen.getByText(/1 commodity is not in this total:.*maize/i),
        ).toBeVisible();
    });

    it('bounds the FARM total when any contributing cost is a floor', () => {
        // Composed, not invented: one crop's unpriced consumption makes
        // the farm net a ceiling too.
        setViewport('mobile');
        renderPage(
            data({
                rows: [
                    wheatRow({ unvaluedNoUnitCost: 2 }),
                    wheatRow({ commodity: 'barley', netWorth: 5_000 }),
                ],
            }),
        );

        expect(
            screen.getByText(COPY.uncertaintyAtMost.replace('{value}', '23,750 EUR')),
        ).toBeVisible();
    });

    // ─────────────────────────────────────────────────────────────────
    // DIAGNOSES BECOME DESTINATIONS. The only href in the whole feature
    // was the dashboard breadcrumb: nine named classes of excluded record
    // and no way to reach one. Knowing what is wrong never became fixing
    // it, which is the gap between an honest report and a tool.
    // ─────────────────────────────────────────────────────────────────

    it('gives EVERY exclusion class with entries somewhere to go', () => {
        // DERIVED from the class table, not nine hand-listed cases — a
        // tenth class added later without a destination must fail here,
        // and a hand-written list would simply not mention it.
        setViewport('mobile');
        renderPage(
            data({
                exclusions: {
                    plantingsMissingYieldEstimate: [ex('p-1')],
                    plantingsUnknownCommodity: [ex('p-2')],
                    lotsUnresolvedUnit: [ex('lot-1')],
                    lotsUnknownCommodity: [ex('lot-2')],
                    commoditiesWithNoPrice: [ex('maize')],
                    leasesUnresolvedRent: [ex('l-1')],
                    leasesUnattributed: [ex('l-2')],
                    leasesProduceRentUnpriced: [ex('l-3')],
                    payrollUnattributable: [ex('c-1')],
                },
            }),
        );

        // The accordion is `type="single"`, so only the OPEN item's content
        // is mounted — the destination lives with the entries it relates to,
        // which means opening each class in turn is what a farmer does and
        // what this asserts.
        const triggers = screen.getAllByRole('button', { name: /\(\d+\)$/ });
        expect(triggers.length).toBe(9); // every class has entries in this fixture

        const seen = new Set<string>();
        for (const trigger of triggers) {
            fireEvent.click(trigger);
            for (const a of Array.from(document.querySelectorAll('a[href^="/t/acme"]'))) {
                seen.add(a.getAttribute('href')!);
            }
        }

        // Every destination the TABLE declares was reachable. Derived, so a
        // tenth class added without one fails here.
        for (const path of EXCLUSION_CLASS_DESTINATIONS) {
            expect(seen).toContain(`/t/acme${path}`);
        }
        // Non-trivial — a table that lost its destinations would make the
        // loop above vacuously true.
        expect(EXCLUSION_CLASS_DESTINATIONS.length).toBeGreaterThanOrEqual(4);
    });

    it('deep-links a LOT to its own detail, the one entry type that supports it', () => {
        // /inventory?lotId opens that lot's modal — an affordance built for
        // QR codes. /rent takes a locationId and /planning a cropPlanId,
        // neither of which these entries carry, so those stay class-level.
        setViewport('mobile');
        renderPage(
            data({
                exclusions: {
                    ...emptyExclusions(),
                    lotsUnresolvedUnit: [ex('lot-42', 'Ечемик, склад 2 (bag)')],
                },
            }),
        );

        fireEvent.click(screen.getByRole('button', { name: /\(1\)$/ }));
        expect(
            document.querySelector('a[href="/t/acme/inventory?lotId=lot-42"]'),
        ).not.toBeNull();
    });

    it('offers a way out of the empty state, not just a precondition', () => {
        setViewport('mobile');
        renderPage(data({ rows: [] }));

        const action = screen.getByText(COPY.emptyAction);
        expect(action).toBeVisible();
        expect(action.closest('a')).toHaveAttribute('href', '/t/acme/planning');
    });

    it('links a FIXABLE refusal, and leaves an unfixable one explanatory', () => {
        setViewport('mobile');
        // NO_MARKET_PRICE is fixable — prices live on /trends.
        renderPage(data({ rows: [maizeRow()] }));
        expect(
            document.querySelector('a[href="/t/acme/trends"]'),
        ).not.toBeNull();

        // A mixed cost currency is NOT: it needs an FX rate this product
        // deliberately does not have. Offering a destination that cannot
        // resolve the cause would be worse than the plain explanation.
        renderPage(
            data({
                rows: [
                    maizeRow({
                        netWorthUnavailableCode: 'MIXED_COST_CURRENCY',
                        netWorthUnavailableParams: null,
                        netWorthUnavailableReason: 'Costs in more than one currency.',
                    }),
                ],
            }),
        );
        expect(screen.getAllByText(COPY.refusal.MIXED_COST_CURRENCY).length).toBeGreaterThan(0);
    });

    it('shows NAMES in the accordion, never a raw database id', () => {
        // Open "3 plantings missing a yield estimate" and you used to get
        // three cuids in a monospace list — no parcel, no crop, nothing a
        // person can recognise. The count was honest; the detail was
        // decoration.
        setViewport('mobile');
        renderPage();

        // The accordion is `type="single"`, so only the item just clicked
        // is mounted — the text has to be gathered as each opens, not read
        // once at the end when eight of the nine have closed again.
        let seen = '';
        for (const trigger of screen.getAllByRole('button', { name: /\(\d+\)$/ })) {
            fireEvent.click(trigger);
            seen += document.body.textContent ?? '';
        }

        // A cuid is 25 lowercase alphanumerics starting `c`. None should
        // reach the page for records that resolved to a name.
        expect(seen).not.toMatch(/\bc[a-z0-9]{24}\b/);
        expect(seen).toContain('Нива 3 · Пшеница');
        expect(seen).toContain('Иван Петров · Нива 7');
    });

    it('falls back to the id rather than an empty bullet', () => {
        // A record deleted between the read and the label, or beyond a
        // TAKE cap. A blank bullet loses even the count.
        setViewport('mobile');
        renderPage(
            data({
                exclusions: {
                    ...emptyExclusions(),
                    plantingsMissingYieldEstimate: [ex('cmslvwqsj0000j44se0pwtxns')],
                },
            }),
        );

        fireEvent.click(screen.getByRole('button', { name: /\(1\)$/ }));
        expect(screen.getByText('cmslvwqsj0000j44se0pwtxns')).toBeVisible();
    });

    it('renders entries as prose, not as machine identifiers', () => {
        // Monospace signals "this is an id". These have stopped being ids.
        setViewport('mobile');
        const { container } = renderPage();
        fireEvent.click(screen.getAllByRole('button', { name: /\(\d+\)$/ })[0]);
        expect(container.querySelector('.font-mono')).toBeNull();
    });

    // ─────────────────────────────────────────────────────────────────
    // THE SHAPE OF THE FARM. commodityOptions fed a ToggleGroup, so a
    // five-crop farm saw ONE crop at a time and could not answer "which
    // crop is carrying this farm?" without stepping through them.
    // ─────────────────────────────────────────────────────────────────

    const threeCrops = () =>
        data({
            rows: [
                wheatRow(),
                wheatRow({ commodity: 'barley', netWorth: 5_000 }),
                wheatRow({ commodity: 'sunflower', netWorth: 30_000 }),
            ],
        });

    it.each(['mobile', 'desktop'] as const)(
        'compares every crop without interacting — %s',
        (viewport) => {
            // BOTH viewports, named. jsdom answers matches:false to every
            // query so the default is a phone; the desktop case has to be
            // asked for or it is never executed.
            setViewport(viewport);
            renderPage(threeCrops());

            const strip = screen.getByLabelText(COPY.comparisonAria);
            // All three present on first paint, no clicks.
            expect(within(strip).getAllByRole('button')).toHaveLength(3);
            expect(within(strip).getByText('30,000 EUR')).toBeVisible();
            expect(within(strip).getByText('18,750 EUR')).toBeVisible();
            expect(within(strip).getByText('5,000 EUR')).toBeVisible();
        },
    );

    it('orders by contribution, biggest first, and says so', () => {
        setViewport('desktop');
        renderPage(threeCrops());

        const strip = screen.getByLabelText(COPY.comparisonAria);
        const amounts = within(strip)
            .getAllByRole('button')
            .map((b) => b.textContent);
        expect(amounts[0]).toContain('30,000');
        expect(amounts[1]).toContain('18,750');
        expect(amounts[2]).toContain('5,000');
        expectFolded(COPY.comparisonOrderNote, COPY.comparisonTitle);
    });

    it('gives a single-crop farm neither toggle nor comparison furniture', () => {
        // A simpler farm should see a simpler page, not the same page with
        // empty affordances — the instinct the ToggleGroup already had.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow()] }));

        expect(screen.queryByLabelText(COPY.comparisonAria)).not.toBeInTheDocument();
        expect(screen.queryByText(COPY.comparisonTitle)).not.toBeInTheDocument();
    });

    it('carries uncertainty into the compact view, where it most easily lies', () => {
        // A refused net and a bounded net rendered as bare figures sit in
        // the same column as exact ones and invite exactly the comparison
        // they cannot support.
        setViewport('mobile');
        renderPage(
            data({
                rows: [
                    wheatRow({ unvaluedNoUnitCost: 2 }),
                    maizeRow(),
                    wheatRow({ commodity: 'barley', netWorth: 5_000 }),
                ],
            }),
        );

        const strip = screen.getByLabelText(COPY.comparisonAria);
        // AT_MOST rides the value, exactly as it does on the headline.
        expect(
            within(strip).getByText(COPY.uncertaintyAtMost.replace('{value}', '18,750 EUR')),
        ).toBeVisible();
        // REFUSED shows the em-dash, never a bare number that looks
        // comparable — and sorts last, having no figure to rank.
        const rows_ = within(strip).getAllByRole('button');
        expect(rows_[rows_.length - 1].textContent).toContain('—');
    });

    it('selecting a crop expands it below', () => {
        setViewport('mobile');
        renderPage(threeCrops());

        const strip = screen.getByLabelText(COPY.comparisonAria);
        const barley = within(strip)
            .getAllByRole('button')
            .find((b) => /barley/i.test(b.textContent ?? ''))!;
        fireEvent.click(barley);
        expect(barley).toHaveAttribute('aria-pressed', 'true');
    });

    // ─────────────────────────────────────────────────────────────────
    // PER DECARE — the unit a Bulgarian farmer plans in.
    // ─────────────────────────────────────────────────────────────────

    it('states the standing-crop margin per dca', () => {
        setViewport('mobile');
        // 12.5 ha = 125 dca; (15,000 − 5,500) / 125 = 76.
        renderPage(data({ rows: [wheatRow()] }));

        expect(screen.getByText(COPY.marginPerDcaLabel)).toBeVisible();
        expect(
            screen.getByText(COPY.marginPerDcaValue.replace('{value}', '76 EUR')),
        ).toBeVisible();
    });

    it('never presents it as net worth per dca', () => {
        // netWorth/area would be 18,750/125 = 150. That number must not
        // appear: net worth carries grain in store, which has no area.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow()] }));
        expect(screen.queryByText(/150 EUR \/ dca/)).not.toBeInTheDocument();
        expectFolded(COPY.marginPerDcaHint, COPY.marginPerDcaLabel);
    });

    it('carries AT_MOST into the per-dca figure when the cost is a floor', () => {
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow({ unvaluedNoUnitCost: 2 })] }));

        expect(
            screen.getByText(
                COPY.uncertaintyAtMost.replace(
                    '{value}',
                    COPY.marginPerDcaValue.replace('{value}', '76 EUR'),
                ),
            ),
        ).toBeVisible();
    });

    it('states WHICH denominator was missing rather than printing a dash', () => {
        // A commodity only in store: real value, no standing-crop area.
        setViewport('mobile');
        renderPage(
            data({
                rows: [
                    wheatRow({
                        standingCropAreaHa: 0,
                        standingCropExpectedKg: 0,
                        standingCropValue: 0,
                    }),
                ],
            }),
        );

        // Scoped to the answer card: the margin comparison below now names
        // the same refusal for the same crop, which is the point of it —
        // an undrawable crop is listed there rather than vanishing. Two
        // surfaces stating one refusal is agreement, not duplication.
        const answer = firstSum();
        expect(within(answer).getByText(COPY.perAreaNoArea)).toBeVisible();
        // And where to enter one (#4085).
        expect(within(answer).getByRole('button', { name: 'Expected yield: Wheat' })).toBeVisible();
    });

    // ─────────────────────────────────────────────────────────────────
    // BREAK-EVEN COVER. ProgressBar per the platform decision table — a
    // single value advancing toward a max, where the max is the price
    // that clears cost. The appendix table was deleted to pay for it, so
    // the text beside each bar is now the ONLY text equivalent.
    // ─────────────────────────────────────────────────────────────────

    /** The cover bars only — not the cost-breakdown bars beside them. */
    const coverBars = () => screen.queryAllByRole('progressbar', { name: /of break-even/ });

    const mixedCrops = () =>
        data({
            rows: [
                // 60 t, cost 5,500 ⇒ break-even 91.67; market 250 ⇒ 273%
                wheatRow(),
                // 60 t, cost 30,000 ⇒ break-even 500; market 250 ⇒ 50%
                wheatRow({ commodity: 'barley', cashCostTotal: 30_000, netWorth: -5_000 }),
            ],
        });

    it('shows the cover for a SINGLE-crop farm, which has nothing to compare', () => {
        // The comparison strip is suppressed below two crops. The cover is
        // not a comparison — for a monoculture it is the whole question.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow()] }));
        expect(coverBars()).toHaveLength(1);
        expect(screen.getByText(/273% — covers cost/)).toBeVisible();
    });

    it('shows cover as a bar AND as text, so the visual is not the only reading', () => {
        setViewport('mobile');
        renderPage(mixedCrops());

        // A real ProgressBar per crop. Queried BY NAME, not by role alone:
        // the cost-breakdown bars are progressbars too, and a bare role
        // query would count them and pass for the wrong reason.
        expect(coverBars()).toHaveLength(2);

        // The text equivalent: percentage, verdict and both prices. This
        // is what a screen reader gets, and since the appendix table is
        // gone it is the only thing that conveys the ranking.
        expect(screen.getByText(/273% — covers cost/)).toBeVisible();
        expect(screen.getByText(/50% — short of cost/)).toBeVisible();
    });

    it('distinguishes a covered crop from one short of cost', () => {
        setViewport('mobile');
        renderPage(mixedCrops());
        expect(screen.getByText(/covers cost/)).toBeVisible();
        expect(screen.getByText(/short of cost/)).toBeVisible();
    });

    it('marks an AT_LEAST crop as bounded, in the text as well as the bar', () => {
        // An unpriced consumption understates the cost, so it understates
        // the price needed to clear it — the true cover is this or LOWER.
        // Note the bound does NOT invert here, unlike the per-dca margin.
        setViewport('mobile');
        renderPage(
            data({
                rows: [wheatRow({ unvaluedNoUnitCost: 2 }), wheatRow({ commodity: 'barley' })],
            }),
        );
        expect(screen.getByText(/at least 273%/)).toBeVisible();
    });

    it('gives a REFUSED crop no bar at all, and names why', () => {
        // Not a zero-length bar — that would sit in the comparison looking
        // like a crop that covers nothing, which is a different claim from
        // "we could not work it out".
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow(), maizeRow()] }));

        // maize has no market price.
        expect(screen.getByText(COPY.breakEvenNoPrice)).toBeVisible();
        // One cover bar, for wheat — not two.
        expect(coverBars()).toHaveLength(1);
    });

    it('puts no currency on the shared scale', () => {
        // The bar plots a RATIO, which is dimensionless — both sides of
        // market/break-even are in the same currency by construction. So a
        // EUR crop and a BGN crop are comparable without blending, and the
        // money beside each carries its OWN code.
        setViewport('mobile');
        renderPage(
            data({
                rows: [
                    wheatRow(),
                    wheatRow({ commodity: 'barley', priceCurrency: 'BGN', costCurrencyCodes: ['BGN'], netWorth: 4_000 }),
                ],
            }),
        );

        expect(screen.getByText(/250 EUR market/)).toBeVisible();
        expect(screen.getByText(/250 BGN market/)).toBeVisible();
        // Both cover bars are on the same 0-100 percent scale, carrying no
        // currency at all — so nothing is blended by putting them side by
        // side. The true figure survives the clamp in `aria-valuetext`.
        const bars = coverBars();
        expect(bars).toHaveLength(2);
        for (const bar of bars) {
            expect(bar.getAttribute('aria-valuemax')).toBe('100');
        }
    });

    // ─────────────────────────────────────────────────────────────────
    // MARGIN PER DECARE. The second visual, kept BESIDE cover rather than
    // replacing it: cover ranks by return on the money spent, this by
    // return on the land used, and on a farm where land is the scarce
    // input they are two real answers that can disagree.
    //
    // wheatRow: 125 dca, value 15,000, cost 5,500 ⇒ +76/dca.
    // ─────────────────────────────────────────────────────────────────

    /** The bars are decorative, so they are NOT in the accessibility tree. */
    const marginBars = () => Array.from(document.querySelectorAll('[role="meter"]'));

    const lossRow = (over: Partial<CalculatorRow> = {}) =>
        // 125 dca, value 1,000, cost 15,000 ⇒ −112/dca.
        wheatRow({
            commodity: 'barley',
            standingCropValue: 1_000,
            cashCostTotal: 15_000,
            netWorth: -4_000,
            ...over,
        });

    it('shows a loss as a loss, signed, and never floored to zero', () => {
        // The defect that forced a new primitive: ProgressBar floors a
        // negative to 0 before it computes anything, so a losing crop
        // would have rendered exactly like one that broke even.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow(), lossRow()] }));

        expect(screen.getByText('+76 EUR/dca')).toBeVisible();
        expect(screen.getByText('\u2212112 EUR/dca')).toBeVisible();

        const signs = marginBars().map((b) => b.getAttribute('data-sign'));
        expect(signs).toContain('positive');
        expect(signs).toContain('negative');
    });

    it('prints the axis, because bar lengths mean nothing without it', () => {
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow(), lossRow()] }));

        // Scale is the largest MAGNITUDE in the group — the 112 loss, not
        // the 76 profit — so the loss sits on-axis instead of past its end.
        expect(screen.getByText('\u2212112 EUR')).toBeVisible();
        expect(screen.getByText('+112 EUR')).toBeVisible();
        expect(screen.getByText(COPY.marginScaleZero)).toBeVisible();
    });

    it('never puts two currencies on one scale', () => {
        setViewport('mobile');
        renderPage(
            data({
                rows: [
                    wheatRow(),
                    lossRow(),
                    // 125 dca, value 40,000, cost 15,000 ⇒ +200 BGN/dca.
                    wheatRow({
                        commodity: 'rapeseed',
                        priceCurrency: 'BGN',
                        // #2259: the COST currency has to move with the price
                        // one, or this is a BGN crop whose costs are in EUR and
                        // its margin is correctly refused rather than blended.
                        costCurrencyCodes: ['BGN'],
                        standingCropValue: 40_000,
                        cashCostTotal: 15_000,
                        netWorth: 20_000,
                    }),
                    // A second BGN crop, so that group is comparable too and
                    // both axes get drawn. 125 dca, 20,000 − 15,000 ⇒ +40.
                    wheatRow({
                        commodity: 'sunflower',
                        priceCurrency: 'BGN',
                        // #2259: the COST currency has to move with the price
                        // one, or this is a BGN crop whose costs are in EUR and
                        // its margin is correctly refused rather than blended.
                        costCurrencyCodes: ['BGN'],
                        standingCropValue: 20_000,
                        cashCostTotal: 15_000,
                        netWorth: 5_000,
                    }),
                ],
            }),
        );

        // Two axes, each ending at its OWN group maximum. If the BGN 200
        // had stretched the EUR axis, this EUR end would read 200.
        expect(screen.getByText('+112 EUR')).toBeVisible();
        expect(screen.getByText('+200 BGN')).toBeVisible();
        expect(screen.getByText('+200 BGN/dca')).toBeVisible();
    });

    it('withholds the bars when a single crop would only measure itself', () => {
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow()] }));

        expect(marginBars()).toHaveLength(0);
        expect(screen.getByText(COPY.marginScaleTooFew)).toBeVisible();
        // The figure itself is NOT withheld — only the comparison is.
        expect(screen.getByText('+76 EUR/dca')).toBeVisible();
    });

    it('names a crop that has no currency instead of dropping it', () => {
        // maize has no market price, so there is no axis it could sit on.
        // A comparison that quietly shrinks describes a smaller farm.
        setViewport('mobile');
        renderPage();
        expect(screen.getByText(/Not on any scale, for want of a market price/)).toBeVisible();
    });

    it('marks a bounded margin as a ceiling, not a figure', () => {
        setViewport('mobile');
        renderPage(
            data({ rows: [wheatRow({ unvaluedNoUnitCost: 2 }), lossRow()] }),
        );
        // Cost understated ⇒ margin overstated ⇒ the margin is a ceiling.
        expect(screen.getByText(/at most \+76 EUR\/dca/)).toBeVisible();
    });

    it('states that cover and margin rank crops differently', () => {
        // Two visuals that order the same crops differently must say why,
        // or the page gives two confident answers to one question.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow(), lossRow()] }));
        expectFolded(COPY.marginScaleVsCover, COPY.marginScaleTitle);
    });

    it('announces each crop once — the bar is decorative, the text is the record', () => {
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow(), lossRow()] }));

        // Present in the DOM as a visual...
        expect(marginBars().length).toBeGreaterThan(0);
        // ...and absent from the accessibility tree, because every figure
        // it encodes is already printed as text beside it.
        expect(screen.queryAllByRole('meter')).toHaveLength(0);
    });

    it('stamps WHEN the report was priced, and when the price was observed', () => {
        setViewport('mobile');
        renderPage();

        // Two stamps at two different SCOPES, and the gap between them is
        // the point: a valuation generated on 11 Aug off a quote observed
        // on 1 Aug is arithmetically correct and ten days stale. A reader
        // can only see that if BOTH dates are on screen.
        //
        // Expected strings are built with the real formatters rather than
        // hardcoded, so this asserts the WIRING (right value, right slot) and
        // not the shared formatter's output format — but the two fixture
        // dates differ, so swapping the slots still fails.
        //
        // Note the two use DIFFERENT helpers, deliberately: generatedAt is a
        // real instant (formatDateTime), priceObservedAt is date-only
        // (formatDate). Asserting formatDateTime on the observation would
        // pass while the app printed a midnight nobody observed.
        expect(
            screen.getByText(`Priced ${formatDateTime('2026-08-11T06:00:00.000Z')}`),
        ).toBeVisible();
        expect(screen.getByText(`Observed ${formatDate('2026-08-01')}`)).toBeVisible();
        expect(screen.queryByText(/Observed .*00:00/)).not.toBeInTheDocument();
    });

    it('omits the observation stamp when the price carries no date', () => {
        setViewport('mobile');
        // Maize has priceObservedAt: null — an absent date must not render
        // as "Observed —", which reads like a recorded value of nothing.
        renderPage(data({ rows: [maizeRow()] }));

        expect(screen.queryByText(/^Observed /)).not.toBeInTheDocument();
        // The report stamp is report-level, so it survives the row change.
        expect(
            screen.getByText(`Priced ${formatDateTime('2026-08-11T06:00:00.000Z')}`),
        ).toBeVisible();
    });

    it('never prints an unlabelled money figure in the cost breakdown', () => {
        setViewport('mobile');
        renderPage();

        // <StatusBreakdown>'s count slot prints `item.value` verbatim — no
        // symbol, no separator — and it defaults to ON. Left at the default
        // this page rendered "4000" directly above "Total farm cost €5,500":
        // the unnamed-money-figure failure the whole surface exists to avoid.
        //
        // Asserted as ABSENCE of the raw string plus PRESENCE of the
        // formatted one, because turning showCount back on would restore the
        // raw string while every other assertion in this file stayed green.
        expect(screen.queryByText('4000')).not.toBeInTheDocument();
        expect(screen.queryByText('1500')).not.toBeInTheDocument();
        expect(
            screen.getAllByText(`${COPY.costFieldLabel} · €4,000`).length,
        ).toBeGreaterThan(0);
        expect(
            screen.getAllByText(`${COPY.costPayrollLabel} · €1,500`).length,
        ).toBeGreaterThan(0);
    });

    it('never shows the internal UNKNOWN rent-currency sentinel', () => {
        setViewport('mobile');
        // Money rent present ⇒ the usecase pushes UNKNOWN_RENT_CURRENCY into
        // cashCostCurrencies. Joining that array verbatim printed a farmer
        // "Costs in EUR, UNKNOWN".
        //
        // The sentinel no longer reaches this island at all: page.tsx
        // filters it and hands over `costCurrencyCodes` plus a boolean, so
        // the fixture states what the server would state. That IS the fix
        // — the island cannot print a sentinel it is never given — and the
        // assertion stays because the wording it guards is still ours.
        renderPage(
            data({
                rows: [
                    wheatRow({
                        costBreakdown: [
                            { id: 'field', labelKey: 'costFieldLabel', value: 4_000, variant: 'brand' },
                            { id: 'rent', labelKey: 'costRentLabel', value: 300, variant: 'warning' },
                            { id: 'payroll', labelKey: 'costPayrollLabel', value: 1_500, variant: 'info' },
                        ],
                        costCurrencyCodes: ['EUR'],
                        rentCurrencyUnknown: true,
                    }),
                ],
            }),
        );

        expect(screen.queryByText(/UNKNOWN/)).not.toBeInTheDocument();
        expect(screen.getByText('Costs in EUR')).toBeVisible();
        expect(screen.getByText(COPY.currencyRentUnrecorded)).toBeVisible();
    });

    it('states an absent currency as a sentence, not inside a preposition slot', () => {
        setViewport('mobile');
        // The fallback used to be the clause "not recorded" substituted into
        // "Price in {currency}", yielding "Price in not recorded" — and in
        // Bulgarian a preposition followed by a finite verb.
        renderPage(
            data({
                rows: [wheatRow({ priceCurrency: null, costCurrencyCodes: [] })],
            }),
        );

        expect(screen.getByText(COPY.currencyPriceUnrecorded)).toBeVisible();
        expect(screen.getByText(COPY.currencyCostsUnrecorded)).toBeVisible();
        expect(screen.queryByText(/in not recorded/)).not.toBeInTheDocument();
    });

    it('states the refusal verbatim when net worth was withheld', () => {
        setViewport('mobile');
        // Maize first, so it is the selected commodity on mount.
        renderPage(data({ rows: [maizeRow()] }));

        expect(
            // "Maize", not "maize" — the refusal's commodity param is now
            // resolved to its label before substitution. The fixture keeps the
            // lowercase server prose in `netWorthUnavailableReason` on purpose:
            // that string is the fallback for a code the client does NOT
            // recognise, and this code IS recognised.
            screen.getByText('No market price is available for Maize.'),
        ).toBeVisible();
        // …and never a zero in its place.
        expect(screen.queryByText('€0')).not.toBeInTheDocument();
    });
});

// ─────────────────────────────────────────────────────────────────────
// Unvalued consumptions.
//
// A consumption the usecase could not price leaves `cashCostTotal` SHORT,
// which pushes net worth UP — the one direction a farmer must not take on
// trust. The page renders a floor and has to say so.
//
// Deliberately NOT in the exclusions accordion: nothing was excluded. The
// stock moved and the planting is counted; only the money is missing. So
// these assertions check the caveat is beside the COST, and that the
// exclusion count is unchanged by it.
// ─────────────────────────────────────────────────────────────────────

describe('grain calculator — unvalued consumptions (setViewport("mobile"))', () => {
    const withUnvalued = () =>
        data({
            rows: [wheatRow({ unvaluedNoUnitCost: 2, unvaluedUnitMismatch: 1 })],
            unvalued: { noUnitCost: 2, unitMismatch: 1 },
        });

    it('says the cost is a floor, and splits the reasons', () => {
        setViewport('mobile');
        renderPage(withUnvalued());

        // Both panels charge the same cost, so both carry the caveat.
        expect(
            screen.getAllByText(/3 consumptions could not be valued/).length,
        ).toBeGreaterThan(0);
        expect(
            screen.getAllByText(COPY.unvaluedReasonNoUnitCost.replace('{count}', '2')).length,
        ).toBeGreaterThan(0);
        expect(
            screen.getAllByText(COPY.unvaluedReasonUnitMismatch.replace('{count}', '1')).length,
        ).toBeGreaterThan(0);
    });

    it('states the farm-wide count in the header, before any toggling', () => {
        setViewport('mobile');
        renderPage(withUnvalued());

        expect(screen.getByText('3 unvalued consumptions farm-wide')).toBeVisible();
    });

    it('renders NOTHING when every consumption was valued', () => {
        setViewport('mobile');
        renderPage();

        // Absence, not a zero row — "0 unvalued" would be noise on the
        // overwhelmingly common healthy case, unlike the exclusion count
        // which is deliberately stated at zero.
        expect(screen.queryByText(/could not be valued/)).not.toBeInTheDocument();
        // `/unvalued consumption/`, not `/farm-wide/`. The looser matcher
        // was standing in for the `unvaluedFarmWide` string and started
        // catching the per-dca hint, which says "farm-wide overhead" for
        // an unrelated and accurate reason. A matcher broad enough to hit
        // innocent copy tests the copy, not the behaviour.
        expect(screen.queryByText(/unvalued consumption/)).not.toBeInTheDocument();
    });

    it('omits a reason line whose count is zero', () => {
        setViewport('mobile');
        renderPage(
            data({
                rows: [wheatRow({ unvaluedNoUnitCost: 4, unvaluedUnitMismatch: 0 })],
                unvalued: { noUnitCost: 4, unitMismatch: 0 },
            }),
        );

        expect(
            screen.getAllByText(COPY.unvaluedReasonNoUnitCost.replace('{count}', '4')).length,
        ).toBeGreaterThan(0);
        expect(screen.queryByText(/unit differs from/)).not.toBeInTheDocument();
    });

    it('does NOT fold into the exclusion count — different kind of thing', () => {
        setViewport('mobile');
        renderPage(withUnvalued());

        // The fixture's five exclusions stay five: an unvalued consumption
        // was not excluded from anything.
        expect(screen.getByText('5 records excluded')).toBeVisible();
    });

    it('shows the farm-wide count even when it disagrees with the panel', () => {
        setViewport('mobile');
        // One transaction attributed to two commodities: 1 farm-wide,
        // 1 on each row. The two figures differ BY DESIGN, and the page
        // must not "reconcile" them by summing the rows.
        renderPage(
            data({
                rows: [
                    wheatRow({ unvaluedNoUnitCost: 1, unvaluedUnitMismatch: 0 }),
                    maizeRow({ unvaluedNoUnitCost: 1, unvaluedUnitMismatch: 0 }),
                ],
                unvalued: { noUnitCost: 1, unitMismatch: 0 },
            }),
        );

        expect(screen.getByText('1 unvalued consumption farm-wide')).toBeVisible();
    });
});

// ─────────────────────────────────────────────────────────────────────
// Cash out — a DIFFERENT question, kept visibly apart.
//
// Everything else on this page answers "what is the grain worth after
// what it cost". This answers "what left the bank". They must never be
// added: crop cost is CONSUMPTION-based and rent cost is a lease-terms
// accrual, so a fertiliser purchase or a rent payment folded into either
// would bill the same money twice.
// ─────────────────────────────────────────────────────────────────────

describe('grain calculator — cash out (setViewport("mobile"))', () => {
    it('names the metric and states why it is kept apart', () => {
        setViewport('mobile');
        renderPage(
            data({ cashOut: [{ currency: 'BGN', amount: 1250, categories: ['FUEL'] }] }),
        );

        expect(screen.getByText(COPY.metricGrainCashOut)).toBeVisible();
        // The note is the whole point of the card's separateness.
        expectFolded(/would charge the same money twice/, COPY.metricGrainCashOut);
    });

    it('reports ONE ROW PER CURRENCY, never a blended total', () => {
        setViewport('mobile');
        renderPage(
            data({
                cashOut: [
                    { currency: 'BGN', amount: 1250, categories: ['FUEL', 'SEED'] },
                    { currency: 'EUR', amount: 400, categories: ['PESTICIDE'] },
                ],
            }),
        );

        // There is no FX table in this product, so a single figure would
        // reconcile against nothing.
        expect(screen.getByText('1,250 BGN')).toBeVisible();
        expect(screen.getByText('400 EUR')).toBeVisible();
        expect(screen.queryByText('1,650')).not.toBeInTheDocument();
    });

    it('is ABSENT when the farm entered no costs', () => {
        setViewport('mobile');
        renderPage();
        expect(screen.queryByText(COPY.metricGrainCashOut)).not.toBeInTheDocument();
    });

    it('does not move the net worth', () => {
        setViewport('mobile');
        // Cash out is a disclosure beside the answer, not part of it.
        renderPage(
            data({ cashOut: [{ currency: 'BGN', amount: 99_999, categories: ['FUEL'] }] }),
        );
        expect(screen.getAllByText('€18,750').length).toBeGreaterThan(0);
    });
});

// ─────────────────────────────────────────────────────────────────────
// USED FROM THE STORE — a cost of use, already inside the crop costs.
//
// It sits above what was PAID and the same bag is in both, so the page has to
// name each and add neither. What has no price is said in words with the lot
// to open; a zero there would be a claim nobody made.
// ─────────────────────────────────────────────────────────────────────

describe('grain calculator — used from the store (setViewport("mobile"))', () => {
    const used = (over: Partial<CalculatorData['stockUse']> = {}): CalculatorData['stockUse'] => ({
        ...noStockUse(),
        total: 1_260,
        byCategory: [
            { category: 'FERTILIZER', amount: 1_200 },
            { category: 'SEED', amount: 60 },
        ],
        byCrop: [
            { commodity: 'wheat', amount: 1_200 },
            { commodity: null, amount: 40 },
        ],
        withoutParcel: 20,
        ...over,
    });

    it('is ABSENT, for the farm and for every crop, when nothing was used', () => {
        setViewport('mobile');
        renderPage();
        expect(screen.queryByText(COPY.stockUseLabel)).not.toBeInTheDocument();
        expect(screen.queryByText(COPY.stockUseNote)).not.toBeInTheDocument();
    });

    it('prints one total and opens to the kinds and to what no crop carries', () => {
        setViewport('mobile');
        renderPage(data({ stockUse: used() }));

        const line = screen.getByRole('button', { name: new RegExp(COPY.stockUseLabel) });
        expect(line).toHaveTextContent('1,260 EUR');
        expect(screen.queryByText('1,200 EUR')).not.toBeInTheDocument();

        fireEvent.click(line);
        expect(screen.getByText('1,200 EUR')).toBeVisible();
        expect(screen.getByText('60 EUR')).toBeVisible();
        expect(screen.getByText(COPY.stockUseWithoutCrop).nextSibling).toHaveTextContent('40 EUR');
        expect(screen.getByText(COPY.stockUseWithoutParcel).nextSibling).toHaveTextContent('20 EUR');
    });

    it('leads from each use without a price to its lot, and prints no zero for it', () => {
        setViewport('mobile');
        renderPage(
            data({
                stockUse: {
                    ...noStockUse(),
                    unpriced: {
                        count: 2,
                        products: ['Product A'],
                        lots: [{ lotId: 'lot-7', lotCode: 'L-7', productName: 'Product A' }],
                    },
                },
            }),
        );

        const card = screen.getByRole('heading', { name: COPY.stockUseLabel }).closest('section')!;
        expect(card).toHaveTextContent('No price: 2.');
        expect(card).toHaveTextContent('Product A · L-7');
        expect(within(card).getByRole('link')).toHaveAttribute('href', '/t/acme/inventory?lotId=lot-7');
        expect(card).not.toHaveTextContent('0 EUR');
    });

    it('puts the crop’s own part inside that crop, and says what a typed cost replaced', () => {
        setViewport('mobile');
        renderPage(
            data({
                rows: [wheatRow({ stockUseByCategory: [{ category: 'SEED', amount: 60 }] }), maizeRow()],
                stockUse: used({
                    replacedByTyped: [{ commodity: 'wheat', category: 'FERTILIZER', amount: 1_200 }],
                }),
            }),
        );

        const [wheat, maize] = screen.getAllByRole('group', { name: COPY.waterfallAria });
        expect(within(wheat).getByRole('button', { name: new RegExp(COPY.stockUseLabel) })).toHaveTextContent('€60');
        expect(within(wheat).getByText(COPY.stockUseReplaced)).toBeVisible();
        expect(within(wheat).getByText('€1,200')).toBeVisible();
        expect(within(maize).queryByText(COPY.stockUseLabel)).not.toBeInTheDocument();
        expect(within(maize).queryByText(COPY.stockUseReplaced)).not.toBeInTheDocument();
    });

    it('is not added to what was paid', () => {
        setViewport('mobile');
        renderPage(
            data({
                stockUse: used(),
                cashOut: [{ currency: 'EUR', amount: 1_260, categories: ['FERTILIZER'] }],
            }),
        );
        expect(document.body).not.toHaveTextContent('2,520');
        expectFolded(COPY.stockUseNote);
    });
});

// ─────────────────────────────────────────────────────────────────────
// BESIDE THE COST — the two figures that belong to the farm, not a crop.
//
// Both exist because of a decision that could have gone the other way,
// and both fail SILENTLY if the page drops them. A spread cost that
// lands on fallow land makes the rows short by exactly that amount, and
// a page printing only the rows would show a cost that shrank when the
// farmer changed how it spreads — the one thing the allocator promises
// cannot happen. The imputed land charge fails the other way: folded
// into the cost line it would inflate every figure with money nobody
// paid.
// ─────────────────────────────────────────────────────────────────────

describe('grain calculator — beside the cost', () => {
    it('prints what landed on land with no crop', () => {
        setViewport('mobile');
        renderPage(
            data({
                unallocatedToCrop: {
                    amount: 2000,
                    areaHa: 20,
                    parcelIds: ['parcel-a', 'parcel-b'],
                    currencies: ['BGN'],
                },
            }),
        );

        expect(screen.getByText(COPY.unallocatedToCropLabel)).toBeVisible();
        expect(screen.getByText('2,000')).toBeVisible();
    });

    it('names the imputed land charge as its own metric, marked ALLOCATED', () => {
        setViewport('mobile');
        renderPage(
            data({
                imputedLandCharge: {
                    perHa: 50,
                    areaHa: 10,
                    totalAmount: 500,
                    refusalCode: null,
                },
            }),
        );

        expect(screen.getByText(COPY.metricImputedLandCharge)).toBeVisible();
        expect(screen.getByText('500')).toBeVisible();
        // The SAME word a pro-rata payroll share carries. An apportioned
        // figure must never read as a measurement.
        expect(screen.getAllByText(COPY.payrollAllocatedBadge).length).toBeGreaterThan(0);
    });

    it('REFUSES the imputed charge rather than printing a zero', () => {
        setViewport('mobile');
        // A zero would say owned land is free, which is the defect the
        // figure exists to fix.
        renderPage(
            data({
                imputedLandCharge: {
                    perHa: null,
                    areaHa: 10,
                    totalAmount: null,
                    refusalCode: 'NO_OBSERVED_RENT_RATE',
                },
            }),
        );

        expect(screen.getByText(COPY.imputedLandChargeRefused)).toBeVisible();
        expect(screen.getByText(COPY.imputedLandChargeRefusedWhy)).toBeVisible();
    });

    it('is ABSENT for a farm with every parcel cropped and no owned land', () => {
        setViewport('mobile');
        renderPage();
        expect(screen.queryByText(COPY.besideCostTitle)).not.toBeInTheDocument();
    });

    it('does not move the farm net worth', () => {
        setViewport('mobile');
        // Both are disclosures beside the answer, not part of it.
        renderPage(
            data({
                unallocatedToCrop: {
                    amount: 9_999,
                    areaHa: 40,
                    parcelIds: ['parcel-x'],
                    currencies: ['BGN'],
                },
                imputedLandCharge: { perHa: 50, areaHa: 100, totalAmount: 5_000, refusalCode: null },
            }),
        );
        expect(screen.getAllByText('€18,750').length).toBeGreaterThan(0);
    });
});

// ─────────────────────────────────────────────────────────────────────
// The COST rate on screen (#1512). The owner's decision was "two areas,
// surface cost-per-dca", and the second half is this: a figure the server
// computes but no screen shows is not surfaced.
//
// Every expectation here is a SINGLE-row payload. With the default two rows
// the list expands the top one by net worth, so a two-row fixture would be
// asserting against whichever row happened to sort first — and `maizeRow`
// carries a different `cashCostTotal`, so the number would be right for the
// wrong reason or wrong for an invisible one.
//
// The numbers have no trailing zeros because `formatDecimal` trims them:
// 44, not 44.00. Asserted as the exact rendered string rather than a loose
// regex, so a formatting change is a visible failure instead of a silent pass.
// ─────────────────────────────────────────────────────────────────────

describe('cost per decare is rendered, with its own denominator (#1512)', () => {
    it('shows the rate and the area it was divided by', () => {
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow()] }));

        expect(screen.getByText(COPY.costPerDcaLabel)).toBeVisible();
        // 5 500 over 12.5 ha = 125 dca → 44, labelled with the COST currency.
        expect(screen.getByText('44 EUR / dca')).toBeVisible();
        expect(screen.getByText(COPY.costPerDcaArea.replace('{value}', '125'))).toBeVisible();
    });

    it('divides by the OCCUPIED area, not the yield-covered one', () => {
        // The defect in one test. The crop grows on 40 ha; only 12.5 of it has
        // a yield estimate. The cost rate must use 400 dca, not 125 — a factor
        // of 3.2, which is the difference between a figure a farmer can act on
        // and one that says they are spending three times what they are.
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow({ standingCropAreaHa: 12.5, occupiedAreaHa: 40 })] }));

        expect(screen.getByText('13.75 EUR / dca')).toBeVisible();
        expect(screen.queryByText('44 EUR / dca')).toBeNull();
        expect(screen.getByText(COPY.costPerDcaArea.replace('{value}', '400'))).toBeVisible();
    });

    it('shows the cost rate even when every VALUE figure is refused', () => {
        // The scenario #1512 was filed about, and the one on the owner's own
        // farm: no planting carries a yield estimate, so the value figures are
        // withheld — but the farm knows exactly what it spent and the land it
        // spent it on. Before #1606 this screen showed nothing at all here.
        setViewport('mobile');
        renderPage(
            data({
                rows: [
                    wheatRow({
                        standingCropAreaHa: 0,
                        occupiedAreaHa: 40,
                        standingCropExpectedKg: 0,
                        standingCropValue: 0,
                    }),
                ],
            }),
        );

        expect(screen.getByText('13.75 EUR / dca')).toBeVisible();
        // And the margin names WHICH denominator was missing rather than
        // borrowing the cost rate's. `getAllByText` because the sentence
        // appears in BOTH places that quote a margin — the per-crop card and
        // the detail block — and they must agree; `getByText` would fail on the
        // multiplicity and say nothing about the agreement.
        expect(screen.getAllByText(COPY.perAreaNoArea).length).toBeGreaterThanOrEqual(1);
    });

    it('refuses the rate on MIXED currencies instead of blending them', () => {
        setViewport('mobile');
        renderPage(data({ rows: [wheatRow({ costCurrencyCodes: ['BGN', 'EUR'] })] }));

        expect(screen.getByText(COPY.costPerDcaMixedCurrency)).toBeVisible();
        // The blended figure that must NOT appear. 5 500 over 125 dca is 44
        // whichever currency you pretend it is in, so naming the number is a
        // sharper assertion than looking for a "/ dca" suffix — that suffix is
        // also the MARGIN's, which still renders here and legitimately so.
        expect(screen.queryByText('44 EUR / dca')).toBeNull();
        expect(screen.queryByText('44 BGN / dca')).toBeNull();
    });

    it('labels the rate with the COST currency, not the price currency', () => {
        // They need not be the same, and assuming they are is the
        // 24 000 лв-shown-as-€24 000 error arrived at by arithmetic rather
        // than by a missing field. Priced in EUR, spent in BGN.
        setViewport('mobile');
        renderPage(
            data({ rows: [wheatRow({ priceCurrency: 'EUR', costCurrencyCodes: ['BGN'] })] }),
        );

        expect(screen.getByText('44 BGN / dca')).toBeVisible();
    });

    it('says the rent currency is unrecorded when that is the only cause', () => {
        setViewport('mobile');
        renderPage(
            data({ rows: [wheatRow({ costCurrencyCodes: [], rentCurrencyUnknown: true })] }),
        );

        expect(screen.getByText(COPY.costPerDcaCurrencyUnrecorded)).toBeVisible();
    });
});

// ─────────────────────────────────────────────────────────────────────
// #2249 — «Всички» / per-crop parity with the phone.
//
// The owner saw the phone's version and asked that the web match it: a
// dropdown with «Всички» on top, the whole farm's figures above, each crop's
// section below, and crop names in the brand gold.
// ─────────────────────────────────────────────────────────────────────

describe('the crop view (#2249)', () => {
    const VIEW_KEY = 'agri.grain.calculator.view.acme';

    beforeEach(() => {
        setViewport('desktop');
        window.localStorage.clear();
    });
    afterEach(() => window.localStorage.clear());

    it('defaults to «Всички» and renders EVERY crop, not one behind a toggle', () => {
        renderPage();

        // Two crops in the fixture, so two sums. This is the whole point of
        // the change: a three-crop farm used to need three clicks.
        expect(screen.getAllByRole('group', { name: COPY.waterfallAria })).toHaveLength(2);
        expect(
            screen.getByText(COPY.farmCommodityTitle.replace('{commodity}', COPY_COMMODITY.wheat)),
        ).toBeVisible();
        expect(
            screen.getByText(COPY.farmCommodityTitle.replace('{commodity}', COPY_COMMODITY.maize)),
        ).toBeVisible();
    });

    it('offers «Всички» first in the dropdown', async () => {
        renderPage();

        await userEvent.click(screen.getByRole('combobox'));
        const options = screen.getAllByRole('option').map((o) => o.textContent);
        expect(options[0]).toContain(COPY.allCrops);
        expect(options).toHaveLength(3); // «Всички» + two crops
    });

    it('shows ONLY the chosen crop once one is picked', async () => {
        renderPage();

        await userEvent.click(screen.getByRole('combobox'));
        await userEvent.click(screen.getByRole('option', { name: new RegExp(COPY_COMMODITY.maize) }));

        // One section, and it is maize's. A heading is not rendered for a
        // single section — there is nothing to tell apart.
        expect(screen.getAllByRole('group', { name: COPY.waterfallAria })).toHaveLength(1);
        expect(
            screen.queryByText(
                COPY.farmCommodityTitle.replace('{commodity}', COPY_COMMODITY.wheat),
            ),
        ).toBeNull();
    });

    it('renders NO dropdown on a single-crop farm', () => {
        // «Всички» would only repeat the one crop, and a control whose options
        // show the same page is worse than no control.
        renderPage(data({ rows: [wheatRow()] }));
        expect(screen.queryByRole('combobox')).toBeNull();
    });

    it('puts the crop name in the brand gold', () => {
        // `Palette.accent` on the phone; the owner asked for it by name.
        renderPage();
        const heading = screen.getByText(
            COPY.farmCommodityTitle.replace('{commodity}', COPY_COMMODITY.wheat),
        );
        expect(heading).toHaveClass('text-brand-default');
    });

    it('falls back to «Всички» when the remembered crop is no longer grown', () => {
        // A farmer who focused sunflower last season and does not grow it now
        // must not meet an empty page, nor silently get a neighbouring crop.
        window.localStorage.setItem(VIEW_KEY, JSON.stringify('sunflower'));
        renderPage();

        expect(screen.getAllByRole('group', { name: COPY.waterfallAria })).toHaveLength(2);
    });

    it('remembers a crop that IS still grown', () => {
        window.localStorage.setItem(VIEW_KEY, JSON.stringify('maize'));
        renderPage();

        // One section. `useLocalStorage` hydrates in an effect, so this also
        // pins that the effect actually runs rather than the page staying on
        // its SSR-safe «Всички» first paint.
        expect(screen.getAllByRole('group', { name: COPY.waterfallAria })).toHaveLength(1);
    });
});

describe('the farm block carries per-decare figures (#2249)', () => {
    beforeEach(() => setViewport('desktop'));

    it('shows the farm rates beside the farm total', () => {
        renderPage();

        const labels = [COPY.areaLabel, COPY.incomePerDcaLabel, COPY.costPerDcaLabel, COPY.marginPerDcaLabel];
        for (const label of labels) {
            // getAllBy: the per-crop sections name some of these too. What
            // matters is that the FARM block now has its own set.
            expect(screen.getAllByText(label).length).toBeGreaterThan(0);
        }
        expect(screen.getByText(COPY.farmTotalTitle)).toBeVisible();
    });

    it('names the price source with the shared label, never the raw slug', () => {
        // This printed «Източник: mzh». The label is `trends.sources`, the
        // same one «Тенденции» uses, so the two screens name a source alike.
        renderPage(data({ rows: [wheatRow({ priceSource: 'mzh' })] }));
        const expected = COPY.priceSource.replace('{source}', enMessages.trends.sources.mzh);
        expect(screen.getAllByText(expected).length).toBeGreaterThan(0);
        expect(screen.queryByText(COPY.priceSource.replace('{source}', 'mzh'))).toBeNull();
    });

    it('does not show the farm block at all on a single-crop farm', () => {
        // Unchanged rule: a farm answer that only repeats the one crop below
        // is noise. The per-decare figures inherit it rather than reopening it.
        renderPage(data({ rows: [wheatRow()] }));
        expect(screen.queryByText(COPY.farmTotalTitle)).toBeNull();
    });
});

describe('GrainCalculator — the subsidies on a crop’s land', () => {
    const support = farmSupport(
        [
            { commodity: 'wheat', parcelsHa: [60] },
            { commodity: 'maize', parcelsHa: [40] },
        ],
        100,
    );
    const rows = () => [wheatRow({ occupiedAreaHa: 60 }), maizeRow({ occupiedAreaHa: 40 })];

    it('is one folded line with the sum, and opens to each payment', () => {
        setViewport('mobile');
        renderPage(data({ rows: rows(), support }));

        const [wheat] = screen.getAllByRole('button', { name: new RegExp(COPY.supportLabel) });
        expect(wheat).toHaveAttribute('aria-expanded', 'false');
        expect(wheat).toHaveTextContent('8,312.16 EUR');
        expect(screen.queryByText(COPY.supportEstimate)).not.toBeInTheDocument();

        fireEvent.click(wheat);
        expect(wheat).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByText('6,139.2 EUR')).toBeVisible();
        expect(screen.getByText('2,172.96 EUR')).toBeVisible();
        expect(screen.getByText(COPY.supportEstimate)).toBeVisible();
        // 180 of its 600 decares, so the line says why.
        expect(screen.getAllByText(new RegExp(COPY.supportShared))).toHaveLength(1);
        expect(screen.getByText(/180 dca at 12\.07 EUR per dca/)).toBeVisible();
    });

    it('says small parcels were left out, and not that the 300 decares are shared', () => {
        setViewport('mobile');
        const small = farmSupport([{ commodity: 'wheat', parcelsHa: [10, 0.05] }], 10.05);
        renderPage(data({ rows: [wheatRow({ occupiedAreaHa: 10.05 })], support: small }));
        fireEvent.click(screen.getByRole('button', { name: new RegExp(COPY.supportLabel) }));
        expect(screen.getAllByText(/Without 0\.5 dca in parcels under 1 dca\./)).toHaveLength(2);
        expect(screen.queryByText(new RegExp(COPY.supportShared))).not.toBeInTheDocument();
    });

    it('is absent for a crop the server gave none', () => {
        setViewport('mobile');
        renderPage();
        expect(screen.queryByText(COPY.supportLabel)).not.toBeInTheDocument();
    });
});

describe('the expected yield of a crop (#4085)', () => {
    const fetchMock = jest.fn();
    const realFetch = global.fetch;
    beforeEach(() => {
        mockCanWrite = true;
        fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, headers: new Map(), json: async () => ({}), text: async () => '{}' });
        global.fetch = fetchMock as unknown as typeof fetch;
    });
    afterEach(() => { global.fetch = realFetch; });
    const sent = () => fetchMock.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))]);
    const open = async (over: Partial<CalculatorRow> = {}) => {
        const user = userEvent.setup();
        renderPage(data({ rows: [wheatRow(over)] }));
        await user.click(screen.getByRole('button', { name: 'Expected yield: Wheat' }));
        return user;
    };

    it('is entered on the crop, with a comma or a point', async () => {
        const user = await open();
        await user.type(await screen.findByLabelText(/Expected yield \(kg\/dca\)/), '550,5');
        await user.click(screen.getByRole('button', { name: 'Save' }));
        expect(sent()).toEqual([['/api/t/acme/grain/expected-yields', 'PUT', { commodity: 'wheat', kgPerDca: 550.5 }]]);
    });

    it('starts from the saved number, and can be deleted', async () => {
        const user = await open({ farmYieldKgPerDca: 500 });
        expect(screen.getByText('500 kg/dca')).toBeVisible();
        expect(await screen.findByLabelText(/Expected yield \(kg\/dca\)/)).toHaveValue('500');
        await user.click(screen.getByRole('button', { name: 'Delete' }));
        expect(sent()).toEqual([['/api/t/acme/grain/expected-yields', 'PUT', { commodity: 'wheat', kgPerDca: null }]]);
    });

    it('sends nothing that is no yield', async () => {
        const user = await open();
        const field = await screen.findByLabelText(/Expected yield \(kg\/dca\)/);
        for (const text of ['0', '-5', 'много', '20001']) {
            await user.clear(field);
            await user.type(field, text);
            await user.click(screen.getByRole('button', { name: 'Save' }));
            expect(await screen.findByText(COPY.expectedYield.invalid)).toBeVisible();
        }
        expect(sent()).toEqual([]);
    });

    it('somebody who may only look sees the number and no button', () => {
        mockCanWrite = false;
        renderPage(data({ rows: [wheatRow({ farmYieldKgPerDca: 500 })] }));
        expect(screen.getByText('500 kg/dca')).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Expected yield: Wheat' })).toBeNull();
    });
});

describe('expected subsidies are income (#4088)', () => {
    it('with no yield: the income per decare is there, and says it is the subsidies alone', () => {
        const row = wheatRow({
            standingCropAreaHa: 0, standingCropExpectedKg: 0, standingCropValue: 0, grainOnHandTonnes: 0, grainOnHandValue: 0,
            rentCostProduceKg: 0, rentCostProduceValue: 0, cashCostTotal: 0, supportValue: 160, netWorth: 160,
        });
        renderPage(data({ rows: [row] }));
        expect(row.perArea.incomePerDca).toBe(1.28);
        expect(screen.getByText('1.28 EUR / dca')).toBeVisible();
        expect(screen.getByText(COPY.incomeOnlySupport)).toBeVisible();
    });

    it('the farm’s total says how much of it is subsidies, and is no «0.00» when nothing is known', () => {
        const zero = { standingCropAreaHa: 0, standingCropExpectedKg: 0, standingCropValue: 0, grainOnHandTonnes: 0, grainOnHandValue: 0, rentCostProduceKg: 0, rentCostProduceValue: 0, cashCostTotal: 0 };
        const { unmount } = renderPage(data({ rows: [wheatRow({ supportValue: 1_500, netWorth: 20_250 }), maizeRow()] }));
        expect(screen.getByText(COPY.farmSupportNote.replace('{amount}', '1,500 EUR'))).toBeVisible();
        unmount();
        renderPage(data({ rows: [wheatRow({ ...zero, netWorth: 0 }), wheatRow({ ...zero, commodity: 'barley', netWorth: 0 })] }));
        expect(screen.queryByText(/^0(\.00)? EUR$/)).toBeNull();
        expect(screen.queryByText(/farm. Expected subsidies|Expected subsidies included/)).toBeNull();
    });
});
