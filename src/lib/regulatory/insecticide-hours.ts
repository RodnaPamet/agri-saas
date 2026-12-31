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

export interface InsecticideHours {
    /** Sunset on the day in question, «16:58» on the farm's clock. */
    sunset: string;
}

/** Null when all of the time is within the hours the ordinance allows. */
export function outsideInsecticideHours(startAt: Date, endAt: Date, place: { lat: number; lon: number }): InsecticideHours | null {
    const observer = new Observer(place.lat, place.lon, 0);
    // A notice is at most a day long, so it touches two days.
    const days = [...new Set([dayKeyInTz(startAt, FARM_TIME_ZONE), dayKeyInTz(new Date(endAt.getTime() - 1), FARM_TIME_ZONE)])];
    for (const day of days) {
        const morning = new Date(epordInstant(day, ENDS_AT_HOUR));
        const sunset = SearchRiseSet(Body.Sun, observer, -1, morning, 1)?.date;
        if (sunset && startAt < sunset && endAt > morning) {
            const clock = new Intl.DateTimeFormat('en-GB', { timeZone: FARM_TIME_ZONE, hour: '2-digit', minute: '2-digit' });
            return { sunset: clock.format(sunset) };
        }
    }
    return null;
}
