import { z } from 'zod';

import { httpsUrl } from '@/lib/schemas/url';

/**
 * The Meteobot station setting — `PUT /t/{slug}/climate/meteobot`.
 *
 * Declared here rather than in the route (#3080) because
 * `request-body-declared-once` caps dual declarations at ZERO: documenting
 * that path put a second hand-written copy in `src/lib/openapi/paths/` with
 * nothing comparing the two. The route's local was named `MeteobotSchema`, so
 * unlike the billing one this WAS visible to that guard.
 *
 * Note the schema is the weaker of the two checks on this value. It bounds the
 * shape; `setMeteobotStationUrl` then requires an https link on a
 * `meteobot.com` domain and refuses anything else with a 400. The allowlist
 * lives there because the server later FETCHES this URL, and a scheme pin is
 * not an SSRF guard.
 */
export const MeteobotSchema = z.object({
    /**
     * An https URL, or the EMPTY STRING to clear.
     *
     * The union is not decoration. `httpsUrl()` is required by
     * `payload-url-scheme` — a bare `z.string()` here accepts `http://`,
     * `file://`, `data:` and `javascript:`, all measured under the installed
     * zod — but it also rejects `''`, and an empty string is how the UI
     * CLEARS this setting: the route maps a falsy value to null. Pinning the
     * scheme without the `z.literal('')` arm would make clearing a 400.
     *
     * Moving this schema out of the route (#3080) is what brought it into that
     * guard's population at all — it scans `src/app-layer/schemas/` from the
     * filesystem, so the field had never been checked while it lived beside
     * its handler. Worth knowing when extracting any other URL-bearing body.
     */
    meteobotStationUrl: z.preprocess(
        // TRIMMED FIRST, because the usecase already did: it does
        // `url.trim()` before its allowlist check, so a URL with a trailing
        // space used to be accepted. Pinning the scheme without this would
        // turn that into a 400 — a regression introduced by tightening, which
        // is the direction worth guarding against when adding validation to a
        // path that had none.
        (v) => (typeof v === 'string' ? v.trim() : v),
        z.union([httpsUrl(), z.literal('')]).nullable().optional(),
    ),
});

export type MeteobotSchemaInput = z.infer<typeof MeteobotSchema>;

/** Whether the farm's sprayer reduces drift — `PUT /t/{slug}/climate/sprayer` (#4120). */
export const SprayerSchema = z.object({ reducesDrift: z.boolean() }).strip();
