/**
 * What the published support rates come to on this farm's crops (owner,
 * 2026-12-26: «calculate the value automatically based on the shp file»).
 *
 * The land is the parcels' own area, measured from their boundaries at import.
 * An estimate beside the net worth, never inside it: whether an area is
 * eligible is ДФЗ's decision, and nobody has paid it yet.
 *
 * ## The first 30 ha belong to the FARM
 *
 * The redistributive payment covers the first 30 ha of a holding, whatever
 * grows there. Counting 30 ha for each crop would promise it several times
 * over, so the crops share those hectares by their area and their sums add up
 * to what the farm gets.
 */
import { BENCHMARKS, served } from './load';
import type { SupportRate } from './schema';

export interface SupportLine {
    scheme: string;
    label: SupportRate['label'];
    campaign: number;
    /** Euro, two decimals. */
    amount: number;
    /** The decares this sum is for: the crop's own, or its share of the first 300. */
    areaDca: number;
    /** Euro cents per decare, as `/api/agro-benchmarks` serves it. */
    perDaEurCents: number;
    /** The published figure was in leva. */
    converted: boolean;
    note: NonNullable<SupportRate['note']> | null;
}

export interface CropSupport {
    commodity: string;
    amount: number;
    lines: SupportLine[];
}

export interface FarmSupport {
    currency: 'EUR';
    amount: number;
    crops: CropSupport[];
}

const M2_PER_HA = 10_000;
const m2 = (ha: number): number => Math.max(0, Math.round(ha * M2_PER_HA));

/** Integer cents, half up once. */
function cents(rate: SupportRate, perDaEurCents: number, areaM2: number): number {
    // An order in euro is exact per hectare; a converted one is only served per decare.
    const [minor, per] = rate.currency === 'EUR' ? [rate.perHaStotinki, M2_PER_HA] : [perDaEurCents, M2_PER_HA / 10];
    if (rate.currency !== 'EUR' || rate.perHaOver30Stotinki === undefined) {
        return Math.floor((2 * minor * areaM2 + per) / (2 * per));
    }
    const first = Math.min(areaM2, 30 * M2_PER_HA);
    return Math.floor((2 * (minor * first + rate.perHaOver30Stotinki * (areaM2 - first)) + per) / (2 * per));
}

/**
 * @param crops the land each crop occupies.
 * @param holdingHa all the farm's land, cropped or not: the size limit is on the holding.
 */
export function farmSupport(
    crops: ReadonlyArray<{ commodity: string; areaHa: number }>,
    holdingHa: number,
    rates: readonly SupportRate[] = BENCHMARKS.supportRates,
): FarmSupport {
    const land = crops.map((c) => ({ commodity: c.commodity, area: m2(c.areaHa) })).filter((c) => c.area > 0);
    const cropped = land.reduce((sum, c) => sum + c.area, 0);
    const holding = Math.max(m2(holdingHa), cropped);

    let farmCents = 0;
    const out = land.map(({ commodity, area }): CropSupport => {
        let cropCents = 0;
        const lines: SupportLine[] = [];
        const own = [
            ...rates.filter((r) => r.kind === 'area'),
            ...rates.filter((r) => r.kind !== 'area' && r.commodities?.includes(commodity)),
        ];
        for (const rate of own) {
            const { perDaEurCents } = served(rate);
            if (perDaEurCents === null) continue;
            if (rate.holdingMaxHa !== undefined && holding > m2(rate.holdingMaxHa)) continue;
            const counted =
                rate.firstHa === undefined ? area : Math.round((area * Math.min(m2(rate.firstHa), cropped)) / cropped);
            const sum = cents(rate, perDaEurCents, counted);
            cropCents += sum;
            lines.push({
                scheme: rate.scheme,
                label: rate.label,
                campaign: rate.campaign,
                amount: sum / 100,
                areaDca: Math.round(counted / 10) / 100,
                perDaEurCents,
                converted: rate.currency !== 'EUR',
                note: rate.note ?? null,
            });
        }
        farmCents += cropCents;
        return { commodity, amount: cropCents / 100, lines };
    });
    return { currency: 'EUR', amount: farmCents / 100, crops: out.filter((c) => c.lines.length > 0) };
}
