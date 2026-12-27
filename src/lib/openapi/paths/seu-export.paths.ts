/**
 * The СЕУ upload pack (#3540, roadmap step 7; web only).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { codedErrorResponses, op, EXPORT_SWITCH_NOTE } from './helpers';
import { SeuBlocksBodySchema, SeuExportQuerySchema } from '@/app-layer/schemas/seu-export.schemas';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

export const SeuPreviewSchema = z
    .object({
        parcels: z.number().int(),
        records: z.number().int().openapi({ description: 'Polygons written: a multipolygon parcel is one per part.' }),
        rejected: z.array(
            z.object({
                parcelId: z.string(),
                name: z.string(),
                reason: z.enum(['invalid-geometry', 'too-many-points']),
                detail: z.string().nullable().openapi({ description: 'PostGIS\'s reason, or the point count.' }),
            }),
        ).openapi({ description: 'Parcels ДФЗ\'s rules would refuse. Left out of the zip and named in its README; never repaired.' }),
    })
    .openapi('SeuExportPreview');

export function registerSeuExportPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/exports/seu',
        operationId: 'downloadSeuExport',
        summary: 'The СЕУ upload pack: parcels as a shapefile zip',
        description:
            'In the format ДФЗ\'s СЕУ itself exports (read from a real export): Polygon, WGS84 lon/lat, '
            + 'dBASE III with UTF-8 text and СЕУ\'s 20 fields; name, label, ЕКАТТЕ, масив and area (decares) '
            + 'filled. Checked against ДФЗ\'s rules first (valid geometry, at most 5,000 points); a parcel that '
            + 'fails is left out and named in README.txt. `X-Agrent-Seu-Rejected` carries how many.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Exports'],
        params: TenantParams,
        query: SeuExportQuerySchema,
        extraResponses: codedErrorResponses({ 400: 'INVALID_BODY: locationId is not a block id.' }),
        success: { status: 200, description: 'The zip.', content: { 'application/zip': z.string().openapi({ format: 'binary' }) } },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/exports/terminal',
        operationId: 'downloadTerminalExport',
        summary: 'The GPS-terminal pack: boundaries and AB lines as a shapefile zip',
        description:
            'For a tractor\'s guidance terminal, imported from USB (#3540, target 2): `boundaries` (Polygon; '
            + '`name`, `area_ha`) and `ab_lines` (PolyLine; `name`, `kind`, `label`, `length_m`, `heading` in degrees '
            + 'from north, A → B): `EDGE` «AB по ръба» along each parcel\'s longest straight edge, and on a parcel whose '
            + 'median slope is over 10 % (ДЗЕС 5) also `CONTOUR` «AB по хоризонтала», across the slope (#3615). Both WGS84 lon/lat with a UTF-8 '
            + '`.cpg`, and a Bulgarian README. A parcel with an invalid outline is left out and named in the '
            + 'README. The parcels are the ones the СЕУ preview counts, so that preview tells what will be left out. '
            + 'Also `shutoff_zones` (Polygon; `name`, `zone` BOTH | NO_FERTILISER | NO_SPRAY, `width_m`, `label`, `area_ha`): '
            + 'the part of each parcel within the water strip the «Какво важи» card sets, as an OUTLINE for reference: the '
            + 'file does not switch a spreader or a boom off, and a client must say so. None for a parcel whose width is not yet known (named in the README). And '
            + '`TASKDATA/TASKDATA.XML`, ISO 11783-10 v4: per parcel a partfield with its boundary (PLN 1), its zones '
            + '(PLN 11, BufferZone) and its AB line (GGP › GPN type 1). At most 1,000 parcels a pack, and 30 packs '
            + 'per person per hour across this route and the per-block one.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Exports'],
        params: TenantParams,
        query: SeuExportQuerySchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_BODY: locationId is not a block id. TERMINAL_EXPORT_TOO_MANY_PARCELS: more than `max` parcels (`count`); ask for one block.',
        }),
        success: { status: 200, description: 'The zip.', content: { 'application/zip': z.string().openapi({ format: 'binary' }) } },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/exports/seu/preview',
        operationId: 'previewSeuExport',
        summary: 'What the СЕУ pack would hold, and which parcels would be refused',
        description: 'Counts and names only; the pack itself is `/agro/exports/seu`.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Exports'],
        params: TenantParams,
        query: SeuExportQuerySchema,
        extraResponses: codedErrorResponses({ 400: 'INVALID_BODY: locationId is not a block id.' }),
        success: { status: 200, description: 'The preview.', schema: SeuPreviewSchema },
    });
    // One block's, with the block in the PATH (agrent-ios #782): iOS logs
    // full URLs, so the phone never puts an id in a query.
    const BlockParams = TenantParams.extend({
        locationId: z.string().openapi({ param: { name: 'locationId', in: 'path' } }),
    });
    for (const [suffix, operationId, summary, refusals] of [
        ['seu', 'downloadBlockSeuExport', 'One block\'s СЕУ upload pack', {}],
        ['terminal', 'downloadBlockTerminalExport', 'One block\'s GPS-terminal pack', {
            400: 'TERMINAL_EXPORT_TOO_MANY_PARCELS: the block has more than `max` parcels (`count`).',
        }],
    ] as const) {
        op(registry, {
            method: 'get',
            path: `/api/t/{tenantSlug}/agro/locations/{locationId}/exports/${suffix}`,
            operationId,
            summary,
            description: `As \`/agro/exports/${suffix}?locationId=\`, with the block in the path for clients that must not put an id in a query (the phone).${EXPORT_SWITCH_NOTE}`,
            tags: ['Exports'],
            params: BlockParams,
            extraResponses: codedErrorResponses(refusals),
            success: { status: 200, description: 'The zip.', content: { 'application/zip': z.string().openapi({ format: 'binary' }) } },
        });
    }
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/locations/{locationId}/exports/seu/preview',
        operationId: 'previewBlockSeuExport',
        summary: 'What one block\'s СЕУ pack would hold',
        description: 'As `/agro/exports/seu/preview?locationId=`, with the block in the path (the phone).'
            + EXPORT_SWITCH_NOTE,
        tags: ['Exports'],
        params: BlockParams,
        success: { status: 200, description: 'The preview.', schema: SeuPreviewSchema },
    });
    // Any set of МЗХ physical blocks from the orthophoto map (#3629).
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/exports/seu/blocks/preview',
        operationId: 'previewSeuBlocks',
        summary: 'What the СЕУ pack for selected ФБ would hold',
        description: 'The ФБ as `/ortho/blocks` or `/ortho/blocks/search` returned them, 1–200, in the body. Checked as a parcel is; refused outlines listed.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Exports'],
        params: TenantParams,
        body: SeuBlocksBodySchema,
        success: { status: 200, description: 'The preview.', schema: SeuPreviewSchema },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/exports/seu/blocks',
        operationId: 'downloadSeuBlocks',
        summary: 'The СЕУ pack for selected ФБ',
        description: 'A shapefile zip of the selected МЗХ physical blocks, in the shape ДФЗ\'s СЕУ imports (`block` = PHBIDENT). Behind `agro.orthophoto`.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Exports'],
        params: TenantParams,
        body: SeuBlocksBodySchema,
        success: { status: 200, description: 'The zip.', content: { 'application/zip': z.string().openapi({ format: 'binary' }) } },
    });
}
