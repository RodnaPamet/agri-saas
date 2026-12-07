/**
 * The cadastre boundary OVERLAY response — `GET
 * /api/t/{tenantSlug}/cadastre/parcels?bbox=` (#3325).
 *
 * A GeoJSON `FeatureCollection` carrying one FOREIGN MEMBER, `cadastre`, which
 * says what the empty-looking cases mean. RFC 7946 §6.1 allows members beyond
 * `type` and `features`, and every GeoJSON consumer in this product (MapLibre's
 * GeoJSON source included) ignores what it does not know — so the overlay can
 * stop being silent without the client having to change shape first.
 *
 * That is the whole point of the change. The old response was a bare
 * FeatureCollection, so a refused upstream, an extent the farm has no field in,
 * and an extent with genuinely no cadastral parcels were all `{"features":[]}`
 * — and the АГКК layer had been answering 403 to every query for an unknown
 * period with nobody able to tell.
 *
 * Features are the SAME `CadastreLookupFeature` the lookup by identifier
 * returns: one shape for the two cadastre surfaces, so a client decodes
 * parcels once and `upi` means the same thing on both.
 */
import { z } from '@/lib/openapi/zod';
import { CadastreLookupFeatureSchema } from '@/lib/dto/cadastre-lookup.dto';

export const CadastreOverlayStatusSchema = z
    .object({
        configured: z.boolean().openapi({
            description:
                'False when this deployment has no cadastre source (КАИС OpenData is not configured). ' +
                '`features` is then empty and every other flag is false — hide the overlay rather than ' +
                'report the map as having no parcels.',
        }),
        noCoverage: z.boolean().openapi({
            description:
                'True when the farm has no parcel of its own inside this extent. КАИС publishes per ' +
                'SETTLEMENT and this deployment resolves the extent’s settlements from the farm’s own ' +
                'parcels, so away from its fields there is nothing to draw FROM — which is not the same ' +
                'as the extent having no cadastral parcels. Say so rather than showing an empty map.',
        }),
        pending: z.boolean().openapi({
            description:
                'True when at least one settlement’s archive is being fetched from КАИС or indexed ' +
                'right now, or is waiting its turn. Parcels already indexed are still in `features`. ' +
                'Ask again after `retryAfterSeconds`; a `Retry-After` header carries the same number.',
        }),
        unavailable: z.boolean().openapi({
            description:
                'True when at least one settlement could not be answered (its archive could not be ' +
                'fetched or read — a failure is remembered for about ten minutes), or a parcel is ' +
                'indexed with an outline that is not a usable polygon. The extent is NOT known to be ' +
                'empty: show that the boundaries are incomplete rather than that there are none.',
        }),
        capped: z.boolean().openapi({
            description:
                'True when the per-request feature cap was reached, so the answer may be cut short. ' +
                'Zoom in; it cannot happen at the zoom the overlay is meant for.',
        }),
        settlementsOmitted: z.number().int().nonnegative().openapi({
            description:
                'Settlements inside the extent past the per-request cap that were not considered. ' +
                'Above zero means parcels are missing because of the cap, not because they do not exist.',
            example: 0,
        }),
        retryAfterSeconds: z.number().int().positive().nullable().openapi({
            description:
                'Whole seconds to wait before asking again. Set — together with a `Retry-After` ' +
                'header carrying the same number — exactly when `pending` is true; null otherwise.',
            example: 5,
        }),
    })
    .openapi('CadastreOverlayStatus', {
        description:
            'What an empty or partial answer MEANS. Read it before concluding anything from the length ' +
            'of `features`: all four of “drawn”, “no coverage here”, “still indexing” and “could not ' +
            'be answered” can present as zero features.',
    });

export const CadastreOverlayResponseSchema = z
    .object({
        type: z.literal('FeatureCollection'),
        features: z.array(CadastreLookupFeatureSchema).openapi({
            description:
                'The official КККР parcels whose bounding box touches the requested extent — a bbox ' +
                'intersect, so a few just outside it are included. Draw them as boundaries under the ' +
                'farm’s own fields.',
        }),
        cadastre: CadastreOverlayStatusSchema,
    })
    // KEEPS the name the spec already published for this operation's response,
    // which is why this change is ADDITIVE rather than an acknowledged break:
    // a generated client's `CadastreFeatureCollection` type gains the
    // `cadastre` member and its `features` stop being `unknown`, and nothing
    // has to be regenerated to keep working. Renaming it to match this
    // module's own vocabulary would have removed a schema an installed app
    // decodes — and an App Store binary cannot be rolled back the way a
    // Watchtower-updated image can, which is the whole reason
    // `openapi-breaking-change` watches for a removal.
    .openapi('CadastreFeatureCollection', {
        description:
            'A GeoJSON FeatureCollection of cadastral parcel boundaries for a map extent, plus a ' +
            '`cadastre` foreign member saying what the answer means. A GeoJSON consumer may use it as ' +
            'a FeatureCollection directly and ignore that member.',
    });

export type CadastreOverlayStatus = z.infer<typeof CadastreOverlayStatusSchema>;
export type CadastreOverlayResponse = z.infer<typeof CadastreOverlayResponseSchema>;
