/**
 * The shape of a prepared correction, and nothing that reads the farm: the
 * registry of drafts (`propose.ts`), the header an app sends
 * (`openable-proposals.ts`) and the finder (`changes.ts`) all need it.
 */
import { z } from 'zod';

/** The kinds of record the assistant can prepare a correction to. */
export const CHANGE_SUBJECTS = ['task', 'diary_record', 'expense', 'product', 'stock_count', 'listing'] as const;
export type ChangeSubject = (typeof CHANGE_SUBJECTS)[number];

/** Every field a correction may name, by the assistant's own names. */
export const CHANGE_FIELDS = [
    'newName',
    'description',
    'dueOn',
    'assignee',
    'date',
    'productName',
    'dose',
    'doseUnitLabel',
    'waterRate',
    'targetNote',
    'quarantineDays',
    'harvestKg',
    'addParcels',
    'removeParcels',
    'amount',
    'category',
    'supplier',
    'minimumStock',
    'quantity',
    // A listing on the exchange (#3891). `pricePerTonne: null` is «по договаряне».
    'quantityTonnes',
    'pricePerTonne',
] as const;
export type ChangeField = (typeof CHANGE_FIELDS)[number];

const Value = z.union([z.string().max(10_000), z.number().finite()]).nullable();

export const FieldChangeSchema = z
    .object({
        field: z.enum(CHANGE_FIELDS),
        /**
         * What the record held when it was read. The form compares it with the
         * record it loads: another value there means somebody changed it since,
         * and the form says so instead of overwriting. Absent for a colleague,
         * a description and parcels: the assistant has no need to be told.
         */
        from: Value.optional(),
        /** What it should hold; `null` empties the field. */
        to: Value.optional(),
        /** A person's name as it was said. `to` is then the member's id. */
        said: z.string().min(1).max(120).optional(),
        /** For `addParcels` and `removeParcels`, which carry no single value. */
        parcels: z
            .array(z.object({ id: z.string().min(1), label: z.string().min(1) }).strict())
            .min(1)
            .max(100)
            .optional(),
    })
    .strict()
    .refine((c) => (c.to === undefined) !== (c.parcels === undefined), 'a change is one value or a list of parcels');
export type FieldChange = z.infer<typeof FieldChangeSchema>;

export const ChangeDraftSchema = z
    .object({
        subject: z.enum(CHANGE_SUBJECTS),
        /** The id its edit route takes: a diary record's is its GROUP id. */
        recordId: z.string().min(1).max(64),
        /** Which of the two diary forms opens; only on a `diary_record`. */
        recordKind: z.enum(['treatment', 'activity']).optional(),
        /** The record in words, for the card: «Пръскане, Север, 12.11.2026». */
        label: z.string().min(1).max(300),
        /** A diary record's version, sent back as `If-Match`. */
        version: z.number().int().nonnegative().optional(),
        /** What a quantity is counted in, for a `stock_count`. */
        unitSymbol: z.string().min(1).max(20).optional(),
        changes: z.array(FieldChangeSchema).min(1).max(CHANGE_FIELDS.length),
    })
    .strict();
export type ChangeDraft = z.infer<typeof ChangeDraftSchema>;
