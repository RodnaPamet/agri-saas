/**
 * The карантинен срок as a rule (#4036): a parcel sprayed on a day may be
 * harvested from that day plus the product's waiting period, and not before.
 *
 * What is said of a spray is one of two things, and never silence: it is still
 * WAITING, with the first allowed day, or it is UNKNOWN because no period was
 * recorded. A missing period is not a period of nothing.
 */

/** How long a spray with no recorded period is still named. Longer than nearly any label's. */
export const UNKNOWN_FOR_DAYS = 120;
/** The longest period the form takes. */
export const LONGEST_PERIOD_DAYS = 365;

export interface SprayedParcel {
    parcelId: string;
    /** As the person knows it. */
    parcel: string;
    product: string;
    /** `YYYY-MM-DD` on the farm. */
    sprayedOn: string;
    periodDays: number | null;
}

export interface WaitingSpray {
    product: string;
    sprayedOn: string;
    /** Null: not recorded, so `harvestFrom` is not known either. */
    periodDays: number | null;
    harvestFrom: string | null;
    parcels: { id: string; name: string }[];
}

export interface WaitingPeriods {
    /** The day asked about. */
    day: string;
    /** The first day every parcel asked about may be harvested, as far as is recorded. Null when nothing is waiting. */
    harvestFrom: string | null;
    waiting: WaitingSpray[];
    unknown: WaitingSpray[];
}

export function addDays(day: string, days: number): string {
    return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Which of these sprays stand in the way of a harvest on `day`, the one that lasts longest first. */
export function waitingOn(day: string, sprays: readonly SprayedParcel[]): WaitingPeriods {
    const groups = new Map<string, WaitingSpray>();
    for (const spray of sprays) {
        // Sprayed after the harvest: it was not on the crop that day.
        if (spray.sprayedOn > day) continue;
        const harvestFrom = spray.periodDays === null ? null : addDays(spray.sprayedOn, spray.periodDays);
        const stands = harvestFrom === null ? addDays(spray.sprayedOn, UNKNOWN_FOR_DAYS) > day : harvestFrom > day;
        if (!stands) continue;
        const key = JSON.stringify([spray.product, spray.sprayedOn, spray.periodDays]);
        const group = groups.get(key) ?? {
            product: spray.product, sprayedOn: spray.sprayedOn, periodDays: spray.periodDays, harvestFrom, parcels: [],
        };
        if (!group.parcels.some((parcel) => parcel.id === spray.parcelId)) group.parcels.push({ id: spray.parcelId, name: spray.parcel });
        groups.set(key, group);
    }
    const latest = (spray: WaitingSpray) => spray.harvestFrom ?? spray.sprayedOn;
    const all = [...groups.values()].sort((a, b) => latest(b).localeCompare(latest(a)) || a.product.localeCompare(b.product, 'bg'));
    const waiting = all.filter((spray) => spray.harvestFrom !== null);
    return { day, harvestFrom: waiting[0]?.harvestFrom ?? null, waiting, unknown: all.filter((spray) => spray.harvestFrom === null) };
}
