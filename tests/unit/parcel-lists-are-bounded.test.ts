/**
 * Every record body that names parcels has a ceiling, at the size of the
 * largest import, so no real farm's whole-farm record is refused. (Correcting a
 * treatment has a tighter one of its own, 500.)
 */
import {
    CorrectFarmActivitySchema,
    MAX_PARCELS_PER_RECORD,
    RecordDiaryTreatmentSchema,
    RecordFarmActivitySchema,
} from '@/lib/schemas';
import { MAX_PARCEL_COUNT } from '@/lib/spatial/limits';

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
const areas = (n: number) => ids(n).map((parcelId) => ({ parcelId, treatedAreaHa: 1 }));

/** Whether the refusal is about THIS list; the rest of the body is left invalid. */
function tooBig(schema: { safeParse(v: unknown): { success: boolean; error?: { issues: { code: string; path: PropertyKey[] }[] } } }, field: string, value: unknown) {
    return (schema.safeParse({ [field]: value }).error?.issues ?? []).some((i) => i.code === 'too_big' && i.path[0] === field);
}

describe.each([
    ['RecordDiaryTreatmentSchema', RecordDiaryTreatmentSchema],
    ['RecordFarmActivitySchema', RecordFarmActivitySchema],
    ['CorrectFarmActivitySchema', CorrectFarmActivitySchema],
])('%s', (_name, schema) => {
    it.each([['parcelIds', ids], ['parcels', areas]] as const)('bounds %s', (field, make) => {
        expect(tooBig(schema, field, make(MAX_PARCELS_PER_RECORD + 1))).toBe(true);
        expect(tooBig(schema, field, make(MAX_PARCELS_PER_RECORD))).toBe(false);
    });
});

it('the ceiling is not below what one import may bring in', () => {
    expect(MAX_PARCELS_PER_RECORD).toBeGreaterThanOrEqual(MAX_PARCEL_COUNT);
});
