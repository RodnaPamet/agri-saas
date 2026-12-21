/**
 * «Полета по землища» (agrent-ios #807) — the response of
 * `GET /reports/fields-by-district`. See `usecases/fields-by-district.ts`.
 */
import { z } from '@/lib/openapi/zod';

const DistrictFieldSchema = z.object({
    id: z.string(),
    locationId: z.string().openapi({ description: 'The блок the field is in.' }),
    name: z.string(),
    displayName: z.string().nullable(),
    areaHa: z.number().nullable().openapi({ description: 'TODAY’s area, in hectares.' }),
    locality: z.string().nullable().openapi({ description: 'The местност, as the import or the farm named it.' }),
    crops: z.array(z.string()).openapi({
        description: 'The crops for the year, in record order (a catch crop is a second one); empty when none is known.',
    }),
    cropSource: z.enum(['season', 'current']).nullable().openapi({
        description: '`season` — the field’s «История» record for the year; `current` — the current harvest year has no record, so today’s crop; null — no crop known.',
    }),
});

export const FieldsByDistrictSchema = z
    .object({
        year: z.number().int().openapi({ description: 'The harvest year the districts are for.', example: 2026 }),
        currentYear: z.number().int().openapi({
            description: 'The current harvest year in Sofia: October on already counts toward the next harvest.',
        }),
        years: z.array(z.number().int()).openapi({
            description: 'Every year the farm has a crop record for, and the current one, newest first.',
        }),
        districts: z.array(
            z.object({
                ekatte: z.string().nullable(),
                name: z.string().nullable().openapi({ description: 'The землище as imported («Дерманци (20688)»), or null.' }),
                areaHa: z.number().openapi({ description: 'The fields’ total area today, in hectares.' }),
                fields: z.array(DistrictFieldSchema),
            }),
        ).openapi({ description: 'Named землища first, alphabetically; the fields naming none last (both `ekatte` and `name` null).' }),
        areasByYear: z.array(
            z.object({
                year: z.number().int(),
                areaHa: z.number().openapi({ description: 'Each field with a crop that year once.' }),
                crops: z.array(z.object({ crop: z.string(), areaHa: z.number() })),
            }),
        ),
        areaIsToday: z.literal(true).openapi({ description: 'Past years are reckoned at today’s areas — say so.' }),
        truncated: z.boolean().openapi({ description: 'The farm has more fields than one report reads.' }),
    })
    .openapi('FieldsByDistrict');
