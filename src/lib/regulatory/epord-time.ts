/**
 * A day and a whole hour on the farm's clock (Europe/Sofia) as the instant
 * ЕПОРД's notice means (#3620). ЕПОРД takes whole hours, so the form offers
 * a day and two hours, and the server refuses anything that is not on the
 * hour — which an instant built in the BROWSER's zone would not be for a
 * farmer abroad, or for a browser whose zone is wrong.
 */
const SOFIA = 'Europe/Sofia';

/** Sofia's offset from UTC at `instant`, in minutes (120 or 180). */
function sofiaOffsetMinutes(instant: Date): number {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: SOFIA,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    }).formatToParts(instant);
    const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const wall = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'));
    return Math.round((wall - instant.getTime()) / 60_000);
}

/**
 * `dayKey` is `YYYY-MM-DD`; `hour` is 0–24, where 24 is the next day's
 * midnight (a spraying until the end of the day). Returns an ISO instant.
 */
export function epordInstant(dayKey: string, hour: number): string {
    const [y, m, d] = dayKey.split('-').map(Number);
    const asUtc = Date.UTC(y, m - 1, d, hour);
    // Twice, so a day on which the clocks change settles on the right offset.
    let instant = asUtc - sofiaOffsetMinutes(new Date(asUtc)) * 60_000;
    instant = asUtc - sofiaOffsetMinutes(new Date(instant)) * 60_000;
    return new Date(instant).toISOString();
}

/** `YYYY-MM-DD` of a date picker's value (UTC midnight of the chosen day). */
export function dayKeyOf(value: Date): string {
    return value.toISOString().slice(0, 10);
}
