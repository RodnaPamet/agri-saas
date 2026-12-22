/**
 * Request bodies for the SharePoint integration (#3080).
 *
 * Moved here from the four routes that declared them inline, which
 * `request-body-declared-once` requires. Two of the four were both named
 * `Body` in different files, which is also why they are worth naming properly.
 *
 * The EXTENDED zod per `schema-openapi-zod-import`.
 */
import { z } from '@/lib/openapi/zod';

/** `POST /integrations/sharepoint/import` — pull chosen items in as evidence. */
export const SharePointImportSchema = z
    .object({
        connectionId: z.string().min(1).openapi({
            description: 'From `GET /integrations/sharepoint/connections`.',
        }),
        items: z
            .array(
                z.object({
                    driveId: z.string().min(1),
                    itemId: z.string().min(1),
                    name: z.string().optional().openapi({
                        description:
                            'Optional label. The importer reads the real name from '
                            + 'Graph, so this is a hint rather than the stored filename.',
                    }),
                }),
            )
            .min(1)
            .openapi({
                description:
                    'At least one item, each a `(driveId, itemId)` pair from the '
                    + 'browse read. **At most 20**; more is refused with '
                    + '`SHAREPOINT_TOO_MANY_ITEMS`, because the import is synchronous '
                    + 'and holds the request open while each file is fetched and scanned.',
            }),
        category: z.string().optional().openapi({
            description:
                'Evidence category applied to everything in this batch. Free-form '
                + 'string, not validated against a vocabulary.',
        }),
    })
    .openapi('SharePointImportRequest');

/** `POST /integrations/sharepoint/sync` — queue a delta sweep. */
export const SharePointSyncSchema = z
    .object({
        connectionId: z.string().min(1),
    })
    .openapi('SharePointSyncRequest');

/** `POST /admin/integrations/sharepoint/test` — probe a connection. */
export const SharePointTestSchema = z
    .object({
        connectionId: z.string().min(1),
    })
    .openapi('SharePointTestRequest');

/**
 * `PATCH /admin/integrations/sharepoint/sites` — set the site allowlist.
 *
 * The allowlist is the whole access control: an empty list reaches NOTHING,
 * because every read iterates it. See the operation.
 */
export const SharePointAllowedSitesSchema = z
    .object({
        siteIds: z.array(z.string().min(1)).max(200).openapi({
            description:
                'The COMPLETE allowlist — this replaces the stored one. Capped at '
                + '200. An EMPTY array is accepted and revokes all access, which is '
                + 'the state a freshly consented connection starts in.',
        }),
    })
    .openapi('SharePointAllowedSitesRequest');
