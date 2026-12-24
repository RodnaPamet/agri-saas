/**
 * How much of a product a treatment actually applied (#2284).
 *
 * ## Why this is its own module
 *
 * The number is written in two places that must agree: the `CONSUMPTION` stock
 * transaction, and the `quantities` on the `INPUT_APPLICATION` journal entry
 * that the Дневник shows. It lived inline in
 * `recordInputApplication` while there was one caller. There are now two — the
 * #2172 correction route has to recompute it when a dose is corrected, or the
 * journal keeps showing the quantity of the dose that was replaced — and a
 * second copy of this arithmetic is a second answer to a regulated question.
 *
 * ## The area is the TREATED area, not the parcel's
 *
 * `treatedAreaHa ?? parcelAreaHa`, and that coalesce is the whole of #2284. A
 * `NULL` treated area means THE WHOLE PARCEL, which is why the fallback is the
 * parcel and not zero.
 *
 * This was the last area consumer in the product not to coalesce. Both of the
 * others already did:
 *
 *   - `JournalRepository.ts`: `COALESCE(SUM(COALESCE(op."treatedAreaHa", p."areaHa")), 0)`
 *   - `farm-record-diary.ts`:  `toDka(l.treatedAreaHa ?? l.areaHa)`
 *
 * so a 2 ha treatment of a 10 ha block PRINTED 2 ha in the register and
 * recorded ten hectares' worth of product on the journal entry.
 *
 * It is reachable in PRODUCTION and has been since 20 October: the iPhone app
 * sends `parcels[].treatedAreaHa` for every parcel a farmer marks as partly
 * treated (agrent-ios #375, on every TestFlight build since). #2284 first
 * claimed no client sent it — that was grepped in this repository only, and the
 * client that sends it lives in the other one. Any treatment recorded from the
 * phone with a partial area since that date has a whole-parcel quantity on its
 * journal entry.
 *
 * ## The three branches, and the legacy fallback
 *
 * A RATE dose (L/ha) over an area yields the rate's NUMERATOR unit, then
 * converts into the product's stock unit (L/ha × ha = L; deducting into an mL
 * lot scales ×1000). A flat dose converts dose-unit → product-unit when both
 * are known. Anything else falls back to the legacy "assume the units match"
 * multiply — a unit outside the conversion catalogue, or dimensions that cannot
 * reconcile (a volume rate into a weight lot: no density) — so unregistered
 * units keep working exactly as they did. The `isRateUnit` / `canConvert`
 * guards are what stop the conversion helpers throwing from in here.
 *
 * ## The fallback is for the RECORD, never for stock
 *
 * That fallback is a number with no unit of its own, and both callers used to
 * label it with the product's: 20 litres of a product kept in kilograms were
 * written on the journal entry as «20 kg» AND taken off the store as 20
 * kilograms. Neither is what happened. So:
 *
 *   - `recordedAppliedQuantity` is what the journal entry carries. When the
 *     product's unit cannot hold the dose it names the unit the farmer used.
 *   - `appliedQuantityInUnit` is what stock moves by. It answers in the LOT's
 *     unit or not at all: a store that says nothing about a spray can be
 *     corrected by a count, a store that quietly lost the wrong amount is
 *     believed.
 */

import { applyRate, convert, canConvert, isKnownUnit, isRateUnit } from '@/lib/units/unit-conversion';

/** Only the two fields of a `Unit` row this needs. */
export interface AppliedQuantityUnit {
    measure?: string | null;
    key?: string | null;
}

export interface AppliedQuantityInput {
    /** The dose as recorded on the line. */
    doseValue: number;
    /** The dose's unit, `undefined` when the row was not found. */
    doseUnit?: AppliedQuantityUnit | undefined;
    /** The product's stock unit, `undefined` when the row was not found. */
    productUnit?: AppliedQuantityUnit | undefined;
    /**
     * Per-line treated area in hectares, or `null` for the whole parcel.
     * See the note above — passing the parcel area here instead would hide the
     * distinction this argument exists to carry.
     */
    treatedAreaHa: number | null;
    /** The parcel's own area in hectares, or `null` when it has none recorded. */
    parcelAreaHa: number | null;
}

/**
 * The area a dose was applied over, in hectares.
 *
 * `0` for a parcel with no recorded area and no treated area — which makes the
 * applied quantity `0` and, downstream, suppresses the deduction entirely. That
 * is deliberate and load-bearing: a fixture without `areaHa` deducted nothing,
 * and a test asserting "the diary does not deduct" passed for the wrong reason
 * until the area was set. See the note in
 * `tests/integration/mark-parcel-records-in-diary.test.ts`.
 */
export function appliedAreaHa(treatedAreaHa: number | null, parcelAreaHa: number | null): number {
    return treatedAreaHa ?? parcelAreaHa ?? 0;
}

/**
 * The quantity a treatment applied, in the PRODUCT's stock unit, rounded to
 * four decimal places.
 */
export function computeAppliedQuantity(input: AppliedQuantityInput): number {
    const areaHa = appliedAreaHa(input.treatedAreaHa, input.parcelAreaHa);
    const dose = input.doseValue;
    const { doseUnit, productUnit } = input;

    let raw: number;
    if (doseUnit?.measure === 'RATE' && doseUnit.key && isRateUnit(doseUnit.key)) {
        const applied = applyRate(dose, doseUnit.key, areaHa, 'ha');
        raw =
            productUnit?.key && canConvert(applied.unitKey, productUnit.key)
                ? convert(applied.value, applied.unitKey, productUnit.key)
                : applied.value;
    } else if (doseUnit?.key && productUnit?.key && canConvert(doseUnit.key, productUnit.key)) {
        raw = convert(dose, doseUnit.key, productUnit.key);
    } else {
        raw = doseUnit?.measure === 'RATE' ? dose * areaHa : dose;
    }
    return round4(raw);
}

/** Four decimal places, which is what the quantity columns hold. */
function round4(value: number): number {
    return Math.round(value * 1e4) / 1e4;
}

/**
 * The amount applied in the unit the DOSE itself speaks: a rate's numerator
 * (L/ha → L), or a flat dose's own unit. `null` when the dose has no unit key,
 * or is a rate the catalogue does not know, so its numerator is unknown too.
 */
function amountInDoseUnit(input: AppliedQuantityInput): { value: number; unitKey: string } | null {
    const { doseUnit } = input;
    if (!doseUnit?.key) return null;
    if (isRateUnit(doseUnit.key)) {
        return applyRate(input.doseValue, doseUnit.key, appliedAreaHa(input.treatedAreaHa, input.parcelAreaHa), 'ha');
    }
    if (doseUnit.measure === 'RATE') return null;
    return { value: input.doseValue, unitKey: doseUnit.key };
}

/**
 * The quantity a treatment applied, expressed in `targetUnitKey`, or `null`
 * when it cannot be: litres into kilograms (no density), or a unit outside the
 * conversion catalogue. For anything that MOVES STOCK; it has no fallback on
 * purpose, see the module note.
 *
 * Two equal keys need no catalogue: `Unit.key` is unique, so they are the same
 * unit, and "3 of them" is 3 of them.
 */
export function appliedQuantityInUnit(
    input: Omit<AppliedQuantityInput, 'productUnit'>,
    targetUnitKey: string | null | undefined,
): number | null {
    const amount = amountInDoseUnit(input);
    if (!amount || !targetUnitKey) return null;
    if (amount.unitKey === targetUnitKey) return round4(amount.value);
    if (!canConvert(amount.unitKey, targetUnitKey)) return null;
    return round4(convert(amount.value, amount.unitKey, targetUnitKey));
}

/** A `Unit` row, as the quantity written on a journal entry needs it. */
export interface QuantityUnitRow<M extends string = string> {
    id: string;
    measure: M;
    key: string;
}

/**
 * The quantity to write on the `INPUT_APPLICATION` journal entry, with the unit
 * it is really in, or `null` when there is nothing to record (a zero amount, or
 * no unit row for the product).
 *
 * In the product's unit whenever that unit can hold the dose. When it cannot,
 * the number is the one the farmer typed over the area they treated, so it is
 * written in the farmer's unit: `units` must therefore hold the rate numerators
 * as well as the dose's and the product's own rows (`RATE_NUMERATOR_KEYS`).
 */
export function recordedAppliedQuantity<M extends string>(
    input: Omit<AppliedQuantityInput, 'doseUnit' | 'productUnit'> & {
        doseUnitId: string;
        productUnitId: string;
        units: ReadonlyArray<QuantityUnitRow<M>>;
    },
): { measure: M; value: number; unitId: string } | null {
    const { doseUnitId, productUnitId, units, ...areaAndDose } = input;
    const doseUnit = units.find((u) => u.id === doseUnitId);
    const productUnit = units.find((u) => u.id === productUnitId);
    if (!productUnit) return null;

    const value = computeAppliedQuantity({ ...areaAndDose, doseUnit, productUnit });
    if (value <= 0) return null;

    // Only when BOTH units are known to the catalogue is "cannot convert" a
    // statement about them; for an unregistered one it says nothing, and the
    // record keeps the product's unit as it always has.
    const own = amountInDoseUnit({ ...areaAndDose, doseUnit });
    if (
        own &&
        isKnownUnit(own.unitKey) &&
        isKnownUnit(productUnit.key) &&
        !canConvert(own.unitKey, productUnit.key)
    ) {
        const ownUnit = units.find((u) => u.key === own.unitKey);
        if (ownUnit) return { measure: ownUnit.measure, value, unitId: ownUnit.id };
    }
    return { measure: productUnit.measure, value, unitId: productUnit.id };
}
