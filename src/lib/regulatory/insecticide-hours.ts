/**
 * When insecticides may be sprayed from the ground (Наредба № 13/2016, чл. 4,
 * ал. 1, т. 1): from sunset to 10:00 the next day. Not where no registered apiary
 * and no public area lies within 3 km (ал. 2), which Agrent cannot know, nor
 * whether a product is an insecticide: so the rule is said, and nothing blocked.
 */
import { Body, Observer, SearchRiseSet } from 'astronomy-engine';

import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { epordInstant } from '@/lib/regulatory/epord-time';

const ENDS_AT_HOUR = 10;

const MINUTE_MS = 60_000;

interface Place {
    lat: number;
    lon: number;
}

/** A field's box, in degrees. */
export interface FieldBox {
    west: number;
    south: number;
    north: number;
}

/** The sun sets latest at a western corner: the southern one in winter, the northern in summer. */
const latestCorners = ({ west, south, north }: FieldBox): Place[] => [
    { lat: south, lon: west },
    { lat: north, lon: west },
];
/** For a field with no outline: nowhere in the country does the sun set later. */
const BULGARIA: FieldBox = { west: 22.35, south: 41.23, north: 44.22 };

export interface InsecticideHours {
    /** The latest sunset among the fields on the day in question, «16:58» on the farm's clock. */
    sunset: string;
    /** A field has no outline, so `sunset` is the latest in the country and its own is not known. */
    unverified: boolean;
}

/** The sunset the time runs into, of any of the places; null when all of it is within the allowed hours everywhere. */
function sunsetRunInto(startAt: Date, endAt: Date, places: readonly Place[]): Date | null {
    // A notice is at most a day long, so it touches two days.
    const days = [...new Set([dayKeyInTz(startAt, FARM_TIME_ZONE), dayKeyInTz(new Date(endAt.getTime() - 1), FARM_TIME_ZONE)])];
    for (const day of days) {
        const morning = new Date(epordInstant(day, ENDS_AT_HOUR));
        const sunsets = places.flatMap(({ lat, lon }) => SearchRiseSet(Body.Sun, new Observer(lat, lon, 0), -1, morning, 1)?.date.getTime() ?? []);
        const latest = new Date(Math.max(...sunsets));
        if (sunsets.length > 0 && startAt < latest && endAt > morning) return latest;
    }
    return null;
}

/**
 * Every field counts: one still in daylight is enough. Null when all of the time is
 * within the hours the ordinance allows, in each of them.
 */
export function outsideInsecticideHours(
    startAt: Date,
    endAt: Date,
    fields: readonly FieldBox[],
    someHaveNoOutline: boolean,
): InsecticideHours | null {
    const known = sunsetRunInto(startAt, endAt, fields.flatMap(latestCorners));
    const sunset = known ?? (someHaveNoOutline ? sunsetRunInto(startAt, endAt, latestCorners(BULGARIA)) : null);
    if (!sunset) return null;
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: FARM_TIME_ZONE, hour: '2-digit', minute: '2-digit' });
    // Up to the next minute: a start at the time shown is after sunset.
    return { sunset: clock.format(new Date(Math.ceil(sunset.getTime() / MINUTE_MS) * MINUTE_MS)), unverified: known === null };
}
