/**
 * The EXTENDED zod, per `schema-openapi-zod-import`, because this file names
 * its component below. Safe here and not everywhere: this module is imported
 * only by the route and the paths file (measured), so annotating it does not
 * pull `zod-to-openapi` into any browser bundle — the trade that kept
 * `portfolio.ts` and `climate.schemas.ts` on bare zod.
 */
import { z } from '@/lib/openapi/zod';

/**
 * The tenant notification settings write — `PUT /t/{slug}/notification-settings`.
 *
 * ## Why this exists at all (#3364)
 *
 * That route parsed NOTHING. Four fields were read off the raw body and
 * spread straight into a Prisma upsert, which had three consequences:
 *
 *   · `defaultFromEmail` accepted ANY string and became the From address on
 *     every notification the farm sends. A typo was stored with a 200 and
 *     surfaced later as mail that did not arrive — the #1760 shape, where
 *     three DSA Art 16 alerts were stamped as alerted and bounced because the
 *     domain's MX answered 550 for every address.
 *   · a wrong TYPE reached the database and raised there, so a caller who
 *     sent the wrong shape got a 500 and was told the server broke.
 *   · `enabled: "false"` is truthy, so a farm trying to switch notifications
 *     OFF switched them on and got a 200.
 *
 * ## `.strict()`, deliberately, and it is a behaviour change
 *
 * The route used to IGNORE unknown keys, so `complianceMailBox` with a
 * capital B was a 200 and no change — the setting silently unchanged while
 * the caller believed otherwise. Refusing tells them. That is the louder
 * option and the right one for a write whose failure is otherwise invisible
 * for as long as nobody checks whether mail arrived.
 *
 * ## Every field is optional, and that is NOT laxity
 *
 * The usecase spreads what it is given over the existing row, so an absent
 * field means "leave it alone" and this is a PATCH in PUT's clothing. Making
 * them required would turn every partial update into an error for callers
 * that have worked for as long as the route has existed.
 */
export const UpdateNotificationSettingsSchema = z
    .object({
        enabled: z.boolean(),
        defaultFromName: z.string().min(1).max(200),
        /**
         * Checked as an address, which is the whole point of the issue: this
         * value becomes the From header, and nothing downstream validates it.
         */
        defaultFromEmail: z.string().email().max(320),
        /**
         * Nullable because clearing it is a real operation — the route maps a
         * falsy value to null today, and callers rely on that.
         */
        complianceMailbox: z.string().email().max(320).nullable(),
    })
    .partial()
    .strict()
    /*
     * NAMED, and the name is not cosmetic: `UpdateNotificationSettingsRequest`
     * was published by #3365's documentation of this route, so dropping it
     * REMOVES a component a generated client already has — which
     * `openapi-breaking-change` correctly caught as `schema-removed` when the
     * first draft of this fix left the imported schema anonymous.
     *
     * Keeping it identical is the rule `request-body-declared-once` states for
     * exactly this conversion: "Keep the published component NAME identical or
     * the spec gains a renamed component, which is a contract change."
     */
    .openapi('UpdateNotificationSettingsRequest');

export type UpdateNotificationSettingsInput = z.infer<
    typeof UpdateNotificationSettingsSchema
>;
