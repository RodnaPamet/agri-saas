/**
 * What the published support rates come to on this farm's crops (owner,
 * 2026-12-26: «calculate the value automatically based on the shp file»).
 *
 * The land is the parcels' own area, measured from their boundaries at import.
 * An estimate: whether an area is eligible is ДФЗ's decision, and nobody has
 * paid it yet. The calculator counts it as income and says so (owner,
 * 2026-12-29).
 *
 * ## The first 30 ha belong to the FARM
 *
 * The redistributive payment covers the first 30 ha of a holding, whatever
 * grows there. Counting 30 ha for each crop would promise it several times
 * over, so the crops share those hectares by their area and their sums add up
 * to what the farm gets.
 *
 * ## Small parcels are not land the rules pay for
 *
 * A parcel under a rate's `minParcelHa` is left out, and so is a rate whose
 * `minHa` the rest does not reach (Наредба № 3/2023). The line says how much
 * was left out, so a smaller area is never explained by the wrong rule.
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
    /** The crop has only a share of the farm's first hectares. */
    shared: boolean;
    /** The crop's land left out: parcels too small for this payment. */
    smallParcelsDca: number;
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
const total = (areas: readonly number[]): number => areas.reduce((sum, a) => sum + a, 0);
/** Square metres as decares, two decimals. */
const dca = (area: number): number => Math.round(area / 10) / 100;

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
 * @param crops the land each crop occupies, parcel by parcel.
 * @param holdingHa all the farm's land, cropped or not: the size limit is on the holding.
 */
export function farmSupport(
    crops: ReadonlyArray<{ commodity: string; parcelsHa: readonly number[] }>,
    holdingHa: number,
    rates: readonly SupportRate[] = BENCHMARKS.supportRates,
): FarmSupport {
    const land = crops
        .map((c) => ({ commodity: c.commodity, parcels: c.parcelsHa.map(m2).filter((a) => a > 0) }))
        .filter((c) => c.parcels.length > 0);
    /** What `rate` counts of these parcels. */
    const eligible = (rate: SupportRate, parcels: readonly number[]) =>
        total(parcels.filter((a) => a >= m2(rate.minParcelHa ?? 0)));
    const holding = Math.max(m2(holdingHa), total(land.flatMap((c) => c.parcels)));

    let farmCents = 0;
    const out = land.map(({ commodity, parcels }): CropSupport => {
        const planted = total(parcels);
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
            const area = eligible(rate, parcels);
            const paidFor = rate.kind === 'area' ? land : land.filter((c) => rate.commodities?.includes(c.commodity));
            const farmArea = total(paidFor.map((c) => eligible(rate, c.parcels)));
            // Fallow land counts towards the farm's own minimum.
            const reached = rate.kind === 'area' ? Math.max(farmArea, holding) : farmArea;
            if (area === 0 || reached < m2(rate.minHa ?? 0)) continue;
            const first = rate.firstHa === undefined ? farmArea : Math.min(m2(rate.firstHa), farmArea);
            const counted = Math.round((area * first) / farmArea);
            const sum = cents(rate, perDaEurCents, counted);
            cropCents += sum;
            lines.push({
                scheme: rate.scheme,
                label: rate.label,
                campaign: rate.campaign,
                amount: sum / 100,
                areaDca: dca(counted),
                shared: first < farmArea,
                smallParcelsDca: dca(planted - area),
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
