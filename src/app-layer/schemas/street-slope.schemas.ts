/**
 * «Наклон на улица» (#3597): what a street search and a slope read take.
 */
import { z } from '@/lib/openapi/zod';

export const StreetSearchQuerySchema = z.object({
    q: z.string().trim().min(3).max(200).openapi({ description: 'A street and place, e.g. «Шипка, София» or «Lombard Street, San Francisco».' }),
    lang: z.enum(['bg', 'en']).default('bg').openapi({ description: 'Language of the names returned.' }),
});

export const StreetSlopeParamsSchema = z.object({
    osmId: z.string().regex(/^[WR]\d{1,12}$/).openapi({ description: 'The OSM way (W…) or relation (R…) from a street search.' }),
});

export const StreetSlopeQuerySchema = z.object({
    lang: z.enum(['bg', 'en']).default('bg'),
});
