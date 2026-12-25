/**
 * The filters a list page reads from its own address, for the first page the
 * server draws.
 *
 * A facet with several values arrives as one text, `?type=HARVEST,SEEDING`.
 * Three pages gave that text to a query that takes a LIST, so opening or
 * reloading them with a filter on failed. `schema` reads each value the way the
 * page's API does.
 *
 * A value that cannot be read is left out of BOTH results, so a mistyped
 * address still opens. The browser then sees that the server drew something
 * else, asks the API, and shows its refusal.
 */
import type { z } from 'zod';

export function readPageFilters<Shape extends z.ZodRawShape>(
    searchParams: Record<string, string | string[] | undefined>,
    schema: z.ZodObject<Shape>,
) {
    /** As written in the address, for the client to compare with its own. */
    const raw: Record<string, string> = {};
    for (const key of Object.keys(schema.shape)) {
        const value = searchParams[key];
        if (typeof value !== 'string' || value === '') continue;
        if (schema.safeParse({ [key]: value }).success) raw[key] = value;
    }
    return { raw, query: schema.parse(raw) };
}
