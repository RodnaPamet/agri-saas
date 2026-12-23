/** The «Рента за година» roll as the API answers it, and how its figures read. */

export interface OwnerRentRow {
    ownerId: string;
    fullName: string;
    deceased: boolean;
    lines: Array<{
        leaseId: string;
        cadastralId: string;
        numerator: number;
        denominator: number;
        areaDca: number;
        unit: string;
        rent: number;
    }>;
    areaDca: number;
    rentEur: number;
    rentKg: number;
    rentKgInEur: number | null;
    paidEur: number;
    paidKg: number;
    dueEur: number;
    dueKg: number;
    /** The part of what was paid that went to somebody they inherit from. */
    paidToDeceased: Array<{ ownerId: string; fullName: string; eur: number; kg: number }>;
}

export interface RentUnresolvedRow {
    reason: 'NO_RATE' | 'UNIT_NOT_PER_DCA' | 'NO_AREA' | 'SHARES_INCOMPLETE' | 'NO_HEIRS' | 'PAYMENT_NOT_SHARED';
    leaseId: string | null;
    lessorName: string | null;
    cadastralId: string | null;
    ownerId: string | null;
    fullName: string | null;
    /** What the contract already paid for the part not counted. */
    paidEur: number | null;
    paidKg: number | null;
    /** `PAYMENT_NOT_SHARED` only: how much, and in what unit. */
    amount?: number | null;
    unit?: string | null;
}

export interface OwnerRentRollData {
    seasonYear: number;
    producePricePerTonneEur: number | null;
    owners: OwnerRentRow[];
    totals: Omit<OwnerRentRow, 'ownerId' | 'fullName' | 'deceased' | 'lines' | 'paidToDeceased'>;
    unresolved: RentUnresolvedRow[];
    options: { leases: Array<{ id: string; lessorName: string }>; localities: string[]; landCategories: string[] };
    truncated: boolean;
    leaseCap: number;
}

export const num = (n: number) => new Intl.NumberFormat('bg-BG', { maximumFractionDigits: 2 }).format(n);

/** EUR and kg side by side, never blended: «1 200 EUR · 450 кг». An empty side is left out. */
export function moneyAndKg(eur: number, kg: number): string {
    const parts: string[] = [];
    if (eur !== 0 || kg === 0) parts.push(`${num(eur)} EUR`);
    if (kg !== 0) parts.push(`${num(kg)} кг`);
    return parts.join(' · ');
}
