/**
 * Which harvest a day belongs to.
 *
 * One definition for the crop archive, the field report and the money: autumn
 * fertilising feeds next year's harvest, so a cost filed by the calendar year
 * would land on the crop that was already cut.
 */

/** The harvest year a date falls in, in Sofia: October on is next year's. */
export function currentHarvestYear(now: Date = new Date()): number {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Sofia', year: 'numeric', month: 'numeric' })
        .formatToParts(now);
    const year = Number(parts.find((p) => p.type === 'year')?.value);
    const month = Number(parts.find((p) => p.type === 'month')?.value);
    return month >= 10 ? year + 1 : year;
}

/** The harvest year a season is for: its own, else the year of its middle. */
export function seasonHarvestYear(season: { year?: number | null; startDate: Date; endDate: Date }): number {
    // Neither end will do. A calendar-year season ends in December, which is
    // already the next harvest, and an autumn-to-autumn one starts there.
    return (
        season.year ??
        currentHarvestYear(new Date((season.startDate.getTime() + season.endDate.getTime()) / 2))
    );
}
