/**
 * What every draft schema is built from: a production body's own fields, read
 * as a person says them. Apart from `propose.ts` because the page forms
 * (`page-form-draft.ts`) are built from the same parts, and that file is one of
 * `propose.ts`' own imports.
 */
import { z } from 'zod';

/**
 * Lift named fields off a production schema's shape, refusing an unknown one.
 *
 * `.pick()` is what this would obviously be, and it does not work here:
 * `RecordDiaryTreatmentSchema` carries `.superRefine(refineParcelAreaList)`,
 * and zod throws `.pick() cannot be used on object schemas containing
 * refinements`. Worth recording how that was nearly missed — a probe asking
 * `typeof schema.pick === 'function'` answers TRUE, because the method exists;
 * only CALLING it fails. A probe that checks for a method rather than
 * performing the operation has no discriminating power.
 *
 * Reading the shape is better than `.pick()` would have been anyway: a field
 * that no longer exists on the real body throws AT MODULE LOAD naming itself,
 * rather than yielding a draft whose extra key the form silently ignores. That
 * loud failure is the whole reason to derive from production instead of
 * retyping the fields.
 */
export function fieldsFrom(
    shape: Record<string, z.ZodTypeAny>,
    keys: readonly string[],
    schemaName: string,
): Record<string, z.ZodTypeAny> {
    const out: Record<string, z.ZodTypeAny> = {};
    for (const key of keys) {
        const field = shape[key];
        if (!field) {
            throw new Error(
                `"${key}" is not a field of ${schemaName}. The production body `
                    + `changed; update the draft field list in the same change rather than `
                    + `dropping the field, which would silently stop prefilling it.`,
            );
        }
        out[key] = field;
    }
    return out;
}

/**
 * A production field as a draft may carry it: present, or left out. The body
 * also takes `null` for «none», and a draft holding one would tell the form
 * the person said there is no price when they only did not mention it.
 */
export function saidField(field: z.ZodTypeAny): z.ZodTypeAny {
    let inner = field;
    while (inner instanceof z.ZodOptional || inner instanceof z.ZodNullable) {
        inner = inner.unwrap() as z.ZodTypeAny;
    }
    return inner;
}

/** A day that exists: `new Date('2026-02-31')` parses, and means 3 March. */
export function isCalendarDay(value: unknown): boolean {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const day = new Date(value);
    return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/** A body's fields as a draft holds them: sent when said, never null. */
export function saidFieldsFrom(
    schema: { readonly shape: unknown },
    keys: readonly string[],
    schemaName: string,
): Record<string, z.ZodTypeAny> {
    const fields = fieldsFrom(schema.shape as Record<string, z.ZodTypeAny>, keys, schemaName);
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, saidField(field)]));
}

export const CalendarDay = z.string().refine(isCalendarDay, 'Use a calendar day, YYYY-MM-DD');

/** The one parcel a field record is about, as the server resolved it. */
export const ChosenParcel = z.object({ id: z.string().min(1), label: z.string().min(1) }).strict();

/**
 * A record found by the person's own words, and those words. What it is called
 * is somebody else's text (an advertiser's title, another person's name), so
 * the model gets only the words back and the form shows the rest by the id.
 */
export const FoundBySaying = z.object({ id: z.string().min(1), said: z.string().min(1).max(200) }).strict();

/**
 * The units a stock quantity can be said in: the KEYS of the global unit
 * catalogue (`scripts/import-units.ts`), which is the same on every farm. A
 * bag or a pack is not among them, because the catalogue has no such unit.
 */
export const STOCK_UNIT_KEYS = ['kg', 'g', 't', 'l', 'ml', 'each'] as const;
