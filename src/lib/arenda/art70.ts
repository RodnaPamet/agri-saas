/**
 * «Заявление по чл. 70, ал. 1 от ППЗСПЗЗ» (#3636): the days and the choices,
 * shared by the page, the read and the paper. The form and the rules it
 * follows are quoted in `docs/implementation-notes/2026-12-28-art70.md`.
 */

import { isPasture } from '@/lib/cadastre/land-use';

/**
 * The two days that matter each year, as `MM-DD` (ППЗСПЗЗ, чл. 70, ал. 1 and
 * 2): contracts registered with the общинска служба, then the application.
 */
export const ART70_DEADLINES = { registration: '06-30', application: '07-31' } as const;

/**
 * The last day a change still counts for the farming year that is coming
 * (ППЗСПЗЗ, чл. 72, ал. 5). One handed in later counts for the year after
 * (чл. 71, ал. 1); one never handed in counts as no change (ал. 2).
 */
export const ART71_LAST_DAY = '08-15';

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
    | 'SEVERAL_CONTRACTS'
    | 'NOT_REGISTERED'
    | 'NO_ENTRY'
    | 'NO_LAND_USE'
    | 'PASTURE';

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
    /** The farmer's own mark: registered with the общинска служба. */
    registered: boolean;
    /** № and day of вписване in the property register, column 6. */
    entryNumber: string | null;
    entryDate: string | null;
}

export interface Art70Property {
    propertyId: string;
    cadastralId: string;
    areaDca: number | null;
    /** Column 4, начин на трайно ползване, as КАИС names it; null when it is not known. */
    landUse: string | null;
    contracts: Art70Contract[];
    gaps: Art70Gap[];
}

/** One contract as the paper carried it. */
export type Art70FiledContract = Pick<Art70Contract, 'leaseId' | 'kind' | 'number' | 'startsOn' | 'endsOn'>;

/** One имот as it was handed in: what the form carries, and nothing else. */
export interface Art70FiledProperty {
    cadastralId: string;
    areaDca: number | null;
    landUse: string | null;
    choice: Art70Choice;
    contracts: Art70FiledContract[];
}

export const ART70_CHANGE_KINDS = [
    'ADDED', 'REMOVED', 'AREA', 'LAND_USE', 'CONTRACT_NEW', 'CONTRACT_GONE', 'CONTRACT_CHANGED',
] as const;

export interface Art70Change {
    cadastralId: string;
    kind: (typeof ART70_CHANGE_KINDS)[number];
    /** Handed in, and now: the area in decares, the land use, or the contract's number. */
    was: string | null;
    now: string | null;
}

export interface Art70Filed {
    filingId: string;
    /** `YYYY-MM-DD` */
    filedOn: string;
    /** What was said then of the имоти that are still here. */
    choices: Array<{ propertyId: string; choice: Art70Choice }>;
    /** What differs now; null when not every contract was read, so it cannot be told. */
    changes: Art70Change[] | null;
}

export interface Art70Settlement {
    ekatte: string;
    /** As КАИС writes it, «с. Бояново»; null when it is not known. */
    name: string | null;
    /** КАИС's file for it is being fetched, so its `landUse` is still to come. */
    landUsePending: boolean;
    /** Empty for one that was applied for and has no имоти left that year. */
    properties: Art70Property[];
    /** The last application marked as handed in, if any. */
    filed: Art70Filed | null;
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
 * field, so an имот that lies in two fields has the same one twice, and what
 * was said on either of the two is said of the contract.
 */
export function distinctContracts(contracts: Art70Contract[]): Art70Contract[] {
    const distinct = new Map<string, Art70Contract>();
    for (const c of contracts) {
        // With no number there is nothing to say two are one.
        const key = c.number ? JSON.stringify([c.lessorName, c.kind, c.number, c.startsOn, c.endsOn]) : c.leaseId;
        const first = distinct.get(key);
        distinct.set(key, first ? {
            ...first,
            registered: first.registered || c.registered,
            ...(first.entryNumber ? {} : { entryNumber: c.entryNumber, entryDate: c.entryDate }),
        } : c);
    }
    return [...distinct.values()];
}

/** Аренда is always entered in the property register; наем only when longer than a year (ЗСПЗЗ, чл. 4б, ал. 3). */
function needsEntry({ kind, startsOn, endsOn }: Art70Contract): boolean {
    if (kind === 'ARENDA' || !startsOn || !endsOn) return true;
    return endsOn > `${Number(startsOn.slice(0, 4)) + 1}${startsOn.slice(4)}`;
}


/** What the paper leaves empty for one имот, and what to check on it. */
export function art70Gaps(property: Pick<Art70Property, 'areaDca' | 'landUse' | 'contracts'>, farmingYear: number): Art70Gap[] {
    const gaps: Art70Gap[] = [];
    if (property.areaDca == null || !(property.areaDca > 0)) gaps.push({ reason: 'NO_AREA', lessorName: null });
    if (!property.landUse) gaps.push({ reason: 'NO_LAND_USE', lessorName: null });
    if (isPasture(property.landUse)) gaps.push({ reason: 'PASTURE', lessorName: null });
    if (property.contracts.length > 1) gaps.push({ reason: 'SEVERAL_CONTRACTS', lessorName: null });
    for (const contract of property.contracts) {
        const { lessorName, number, startsOn, endsOn, registered } = contract;
        if (!registered) gaps.push({ reason: 'NOT_REGISTERED', lessorName });
        if (!number) gaps.push({ reason: 'NO_CONTRACT_NUMBER', lessorName });
        if (!contract.entryNumber && needsEntry(contract)) gaps.push({ reason: 'NO_ENTRY', lessorName });
        if (!startsOn) gaps.push({ reason: 'NO_START', lessorName });
        if (!endsOn) gaps.push({ reason: 'NO_END', lessorName });
        if ((startsOn && startsOn > `${farmingYear}-10-01`) || (endsOn && endsOn < `${farmingYear + 1}-09-30`)) {
            gaps.push({ reason: 'PART_OF_YEAR', lessorName });
        }
    }
    return gaps;
}

/** What of an имот is kept when its application is marked as handed in. */
export function filedProperty(property: Art70Property, choice: Art70Choice): Art70FiledProperty {
    const { cadastralId, areaDca, landUse, contracts } = property;
    return {
        cadastralId, areaDca, landUse, choice,
        contracts: contracts.map(({ leaseId, kind, number, startsOn, endsOn }) => ({ leaseId, kind, number, startsOn, endsOn })),
    };
}

/** Both known and different. An empty field was filled in by hand, so what it said is not known here. */
const differs = <T>(was: T | null, now: T | null) => was != null && now != null && was !== now;

function contractChanges(cadastralId: string, filed: Art70FiledContract[], current: Art70Contract[]): Art70Change[] {
    const changes: Art70Change[] = [];
    const left = [...current];
    for (const was of filed) {
        // The same record, or the same contract entered again.
        const at = [
            left.findIndex((c) => c.leaseId === was.leaseId),
            left.findIndex((c) => was.number != null && c.number === was.number && c.kind === was.kind),
        ].find((i) => i >= 0);
        if (at === undefined) {
            changes.push({ cadastralId, kind: 'CONTRACT_GONE', was: was.number, now: null });
            continue;
        }
        const [now] = left.splice(at, 1);
        if (was.kind !== now.kind || differs(was.number, now.number) || differs(was.startsOn, now.startsOn) || differs(was.endsOn, now.endsOn)) {
            changes.push({ cadastralId, kind: 'CONTRACT_CHANGED', was: was.number, now: now.number });
        }
    }
    return [...changes, ...left.map((c): Art70Change => ({ cadastralId, kind: 'CONTRACT_NEW', was: null, now: c.number }))];
}

/**
 * What the application would say differently today (чл. 71). An имот the farmer
 * left out was on no paper, so nothing about it is a change; the lessor is not
 * on the form, and a new owner files a declaration of their own.
 */
export function art70Changes(filed: Art70FiledProperty[], current: Art70Property[]): Art70Change[] {
    const now = new Map(current.map((p) => [p.cadastralId, p]));
    const known = new Set(filed.map((p) => p.cadastralId));
    const changes = filed.filter((p) => p.choice !== 'LEAVE_OUT').flatMap((was): Art70Change[] => {
        const { cadastralId } = was;
        const is = now.get(cadastralId);
        if (!is) return [{ cadastralId, kind: 'REMOVED', was: null, now: null }];
        return [
            ...(differs(was.areaDca, is.areaDca) ? [{ cadastralId, kind: 'AREA' as const, was: String(was.areaDca), now: String(is.areaDca) }] : []),
            ...(differs(was.landUse, is.landUse) ? [{ cadastralId, kind: 'LAND_USE' as const, was: was.landUse, now: is.landUse }] : []),
            ...contractChanges(cadastralId, was.contracts, is.contracts),
        ];
    });
    const added = current.filter((p) => !known.has(p.cadastralId)).map((p): Art70Change => ({ cadastralId: p.cadastralId, kind: 'ADDED', was: null, now: null }));
    return [...changes, ...added];
}
