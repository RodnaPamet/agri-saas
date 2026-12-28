/**
 * «Заявление по чл. 70, ал. 1 от ППЗСПЗЗ» (#3636): the days and the choices,
 * shared by the page, the read and the paper. The form and the rules it
 * follows are quoted in `docs/implementation-notes/2026-12-28-art70.md`.
 */

/** Which приложение an имот goes in: 1 («желая»), 2 («не желая»), or neither. */
export const ART70_CHOICES = ['WISH', 'NOT_WISH', 'LEAVE_OUT'] as const;
export type Art70Choice = (typeof ART70_CHOICES)[number];

/** What stays an empty line for an имот, or is worth a second look before signing. */
export type Art70GapReason =
    | 'NO_AREA'
    | 'NO_CONTRACT_NUMBER'
    | 'NO_START'
    | 'NO_END'
    | 'PART_OF_YEAR'
    | 'SEVERAL_CONTRACTS';

export interface Art70Gap {
    reason: Art70GapReason;
    /** Whose contract; null when it is about the имот. */
    lessorName: string | null;
}

export interface Art70Contract {
    leaseId: string;
    lessorName: string;
    kind: 'ARENDA' | 'NAEM';
    number: string | null;
    /** `YYYY-MM-DD` */
    startsOn: string | null;
    endsOn: string | null;
}

export interface Art70Property {
    propertyId: string;
    cadastralId: string;
    areaDca: number | null;
    contracts: Art70Contract[];
    gaps: Art70Gap[];
}

export interface Art70Settlement {
    ekatte: string;
    /** As КАИС writes it, «с. Бояново»; null when it is not known. */
    name: string | null;
    properties: Art70Property[];
}

export interface Art70Applicant {
    name: string | null;
    eik: string | null;
    street: string | null;
    settlement: string | null;
    municipality: string | null;
    oblast: string | null;
    /** The name or the address had an ЕГН typed into it, so it is left empty. */
    egnWithheld: boolean;
}

export interface Art70Data {
    /** The farming year begins on 1 October of this year. */
    farmingYear: number;
    applicant: Art70Applicant;
    settlements: Art70Settlement[];
    /** In force that year with no имот from the register: on no application. */
    contractsWithoutProperties: Array<{ leaseId: string; lessorName: string; parcelName: string }>;
    /** On the register, on no contract in force that year: on no application either. */
    propertiesWithoutContract: string[];
    truncated: boolean;
    leaseCap: number;
}

/**
 * The farming year somebody would be applying for today. An application is for
 * the year that begins on the coming 1 October, and changes are still taken in
 * August, so the year turns over on 1 October and not on the July deadline.
 */
export function upcomingFarmingYear(today: string): number {
    const year = Number(today.slice(0, 4));
    return today.slice(5) >= '10-01' ? year + 1 : year;
}

export const farmingYearLabel = (year: number) => `${year}/${year + 1}`;

const DAY_MS = 86_400_000;
const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);

/**
 * A contract's term in whole years, or null when it is not whole years. Both
 * ways of writing the last day count: to 30.09.2030 and to 01.10.2030.
 */
export function wholeYears(startsOn: string, endsOn: string): number | null {
    const start = new Date(utc(startsOn));
    for (const end of [utc(endsOn), utc(endsOn) + DAY_MS]) {
        const years = new Date(end).getUTCFullYear() - start.getUTCFullYear();
        if (years > 0 && Date.UTC(start.getUTCFullYear() + years, start.getUTCMonth(), start.getUTCDate()) === end) return years;
    }
    return null;
}

/** «Договор №123/2024», as the lease form suggests writing it, and «№ 123/2024» are both 123/2024. */
export const contractNumber = (documentRef: string | null) =>
    documentRef?.trim().replace(/^(договор(\s+за\s+(аренда|наем))?\s*)?(№\s*)?/i, '') || null;

/**
 * One имот's contracts as the paper lists them. A contract is entered once per
 * field, so an имот that lies in two fields has the same one twice.
 */
export function distinctContracts(contracts: Art70Contract[]): Art70Contract[] {
    const seen = new Set<string>();
    return contracts.filter((c) => {
        // With no number there is nothing to say two are one.
        if (!c.number) return true;
        const key = JSON.stringify([c.lessorName, c.kind, c.number, c.startsOn, c.endsOn]);
        return !seen.has(key) && seen.add(key);
    });
}

/** What the paper leaves empty for one имот, and what to check on it. */
export function art70Gaps(property: Pick<Art70Property, 'areaDca' | 'contracts'>, farmingYear: number): Art70Gap[] {
    const gaps: Art70Gap[] = [];
    if (property.areaDca == null || !(property.areaDca > 0)) gaps.push({ reason: 'NO_AREA', lessorName: null });
    if (property.contracts.length > 1) gaps.push({ reason: 'SEVERAL_CONTRACTS', lessorName: null });
    for (const { lessorName, number, startsOn, endsOn } of property.contracts) {
        if (!number) gaps.push({ reason: 'NO_CONTRACT_NUMBER', lessorName });
        if (!startsOn) gaps.push({ reason: 'NO_START', lessorName });
        if (!endsOn) gaps.push({ reason: 'NO_END', lessorName });
        if ((startsOn && startsOn > `${farmingYear}-10-01`) || (endsOn && endsOn < `${farmingYear + 1}-09-30`)) {
            gaps.push({ reason: 'PART_OF_YEAR', lessorName });
        }
    }
    return gaps;
}
