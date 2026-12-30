/**
 * What the land laws say about a contract's dates (#4110, part 2). Each note is
 * about what was typed, never a verdict on the paper: the farmer sees it before
 * saving and can save anyway.
 *
 * - `SHORT_ARENDA`: аренда is for at least five farming years (ЗАЗ чл. 4,
 *   ал. 1). A farming year the contract only touches is counted, so one that
 *   may well be five is left alone.
 * - `ENDS_BEFORE_31_MAY`: land in a subsidy application has to be at the
 *   farmer's disposal on 31 May of that year (ЗПЗП чл. 41, ал. 3).
 * - `NEEDS_ENTRY`: аренда, and наем for more than a year, is entered in the
 *   property register (ЗАЗ чл. 3, ал. 2; ЗСПЗЗ чл. 4б, ал. 3).
 *
 * Nothing is said of a contract that is already over. Days are `YYYY-MM-DD`.
 */
export type ContractNote = 'SHORT_ARENDA' | 'ENDS_BEFORE_31_MAY' | 'NEEDS_ENTRY';

export interface ContractDates {
    kind: 'ARENDA' | 'NAEM';
    startsOn: string | null;
    endsOn: string | null;
    /** A № or a day of вписване was typed. */
    entered: boolean;
}

const MIN_ARENDA_YEARS = 5;

/** The calendar year the farming year holding this day began in: 1 October to 1 October. */
const farmingYearOf = (day: string) => Number(day.slice(0, 4)) - (day.slice(5) < '10-01' ? 1 : 0);

/** A last day of 1 October closes the year before it: both ways of writing it are in use. */
const lastFarmingYear = (endsOn: string) => farmingYearOf(endsOn) - (endsOn.slice(5) === '10-01' ? 1 : 0);

const yearLater = (day: string) => `${Number(day.slice(0, 4)) + 1}${day.slice(4)}`;

export function contractNotes({ kind, startsOn, endsOn, entered }: ContractDates, today: string): ContractNote[] {
    // Over: nothing left to put right.
    if (endsOn && endsOn < today) return [];
    const notes: ContractNote[] = [];
    // Dates the wrong way round say nothing about the term.
    const term = startsOn && endsOn && startsOn < endsOn ? { startsOn, endsOn } : null;
    if (kind === 'ARENDA' && term && lastFarmingYear(term.endsOn) - farmingYearOf(term.startsOn) + 1 < MIN_ARENDA_YEARS) notes.push('SHORT_ARENDA');
    if (endsOn && endsOn.slice(5) < '05-31') notes.push('ENDS_BEFORE_31_MAY');
    if (!entered && (kind === 'ARENDA' ? startsOn || endsOn : term && term.endsOn > yearLater(term.startsOn))) notes.push('NEEDS_ENTRY');
    return notes;
}
