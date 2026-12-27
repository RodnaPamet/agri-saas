/**
 * Item and Unit catalogue — the request schemas both the routes and the
 * OpenAPI document read.
 *
 * These lived INLINE in `items/route.ts`, `items/[itemId]/route.ts` and
 * `units/route.ts`. Inline was fine while the handler was the only reader; it
 * is not once the spec has to describe the same body, because a paths module
 * cannot import a route file without dragging the handler's whole import graph
 * into the generator. The alternative — retyping the body in the paths module —
 * is the second spelling this repo keeps paying for.
 *
 * So they move here, and both sides import them. One definition.
 *
 * ── the category enum is DERIVED from Prisma ──
 *
 * `ItemCategory` was hand-spelled in THREE places: both item routes and
 * `parcel-history.paths.ts`. It is a Prisma enum, so `z.nativeEnum(ItemCategory)`
 * is the only spelling that cannot drift — add a category to the schema and
 * every reader gains it without an edit anyone has to remember.
 */
// `@/lib/openapi/zod`, not bare `zod`: this file calls `.openapi()`, and that
// method only exists after `extendZodWithOpenApi` has run (#1580). The spec
// generator applies it, so generation always worked — and this module happened
// to work on a direct import too, because something upstream in its import
// graph pulled the extended `z` in first. That is the hazard rather than the
// reassurance: it held for a reason nobody chose and nothing asserted, so an
// unrelated import change in a dependency would turn a green suite into one
// that cannot run, with an error naming zod instead of the import.
import { z } from '@/lib/openapi/zod';
import { ItemCategory } from '@prisma/client';

import { normalizeQ } from '@/lib/filters/query-helpers';

/** The catalogue's category vocabulary, derived from the Prisma enum. */
export const ItemCategorySchema = z.nativeEnum(ItemCategory);

/**
 * `GET /items` query. `q` is normalised (trimmed / collapsed) rather than
 * passed through, so a search for `"  wheat "` behaves as `"wheat"`.
 */
export const ItemQuerySchema = z
    .object({
        category: z.string().optional(),
        q: z.string().optional().transform(normalizeQ),
    })
    .strip();

/**
 * The regulatory fields shared by create and update — БАБХ farm-record data.
 *
 * Exported so `CreateFieldOperationSchema` (`src/lib/schemas/index.ts`) takes
 * the same declarations for a typed product name that has to CREATE the
 * product. Shared rather than restated, so the bounds cannot drift between the
 * product form and the operation sheet: a `max(120)` on one side and a
 * `max(200)` on the other would reject from the field a registration number the
 * inventory form stores happily.
 *
 * The two files import DIFFERENT `z` — plain `zod` here, the `.openapi()`-
 * extended instance there — and spreading these into an object built by the
 * other instance typechecks fine. I asserted the opposite while diagnosing an
 * unrelated CI failure and was wrong; the actual error was a use-before-declare
 * in `PrescriptionPanel.tsx`. Recorded because the wrong explanation is the
 * kind that gets copied: it sounds like a real constraint.
 *
 * `src/lib` importing from `src/app-layer` is conventional here — 41 other lib
 * modules already do, and no guard forbids it.
 */
export const REGULATORY = {
    /** Days produce may not be harvested after application. */
    quarantinePeriodDays: z.number().int().nonnegative().nullable().optional(),
    activeIngredient: z.string().max(200).nullable().optional(),
    /** Plant-protection-product registration number. */
    pppRegistrationNo: z.string().max(120).nullable().optional(),
};

export const CreateItemSchema = z
    .object({
        name: z.string().min(1).max(200),
        category: ItemCategorySchema,
        defaultUnitId: z.string().min(1),
        sku: z.string().max(120).nullable().optional(),
        reorderLevel: z.number().nonnegative().nullable().optional(),
        ...REGULATORY,
    })
    .strip();

export const UpdateItemSchema = z
    .object({
        name: z.string().min(1).max(200).optional(),
        category: ItemCategorySchema.optional(),
        defaultUnitId: z.string().min(1).optional(),
        sku: z.string().max(120).nullable().optional(),
        reorderLevel: z.number().nonnegative().nullable().optional(),
        ...REGULATORY,
    })
    .strip();

/** `GET /units` query — `measure` narrows to one dimension. */
export const UnitQuerySchema = z.object({ measure: z.string().optional() }).strip();

/**
 * `GET /items/{itemId}/use-preview`. The unit by its KEY: an address is kept in
 * logs and histories, so no second record's id goes in it.
 */
export const StockUsePreviewQuerySchema = z
    .object({
        dose: z.coerce.number().finite().positive().max(1_000_000),
        unit: z.string().min(1).max(40),
        areaHa: z.coerce.number().finite().positive().max(200_000),
        day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        correcting: z.string().min(1).max(200).optional().openapi({
            description: 'The `treatmentGroupId` being corrected: what it has taken goes back first. Leave it out for a new treatment.',
        }),
    })
    .strict();
