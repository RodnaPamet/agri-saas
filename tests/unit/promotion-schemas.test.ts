/**
 * Zero-coverage zod contracts, wave 2 (part 2): promotion-admin.
 *
 * It carries the branch shapes the simpler schemas don't — **cross-field**
 * `.refine()` rules and **array caps** — and was imported by no test.
 *
 * The cross-field rules are the interesting part: they encode invariants that a
 * per-field schema cannot express (exactly one company reference; a validity
 * window that doesn't run backwards), and they are precisely the rules a
 * refactor can drop without any type error.
 *
 * It covered `schemas/process-map.ts` too, under the file name
 * `process-promotion-schemas.test.ts`; those schemas went with «Процеси».
 */
import {
    PROMOTION_CATEGORIES,
    PromotionCategorySchema,
    CreatePromotionSchema,
    UpdatePromotionSchema,
    SetPublishedSchema,
    UpdateCompanySchema,
} from '@/app-layer/schemas/promotion-admin.schemas';

// ─── promotion-admin ─────────────────────────────────────────────────

describe('promotion-admin schemas', () => {
    const base = { title: 'Spring seed offer', category: PROMOTION_CATEGORIES[0] };

    it('accepts every published category', () => {
        for (const c of PROMOTION_CATEGORIES) {
            expect(PromotionCategorySchema.safeParse(c).success).toBe(true);
        }
        expect(PromotionCategorySchema.safeParse('MISC').success).toBe(false);
    });

    describe('exactly-one-company rule (cross-field)', () => {
        // A promotion attaches to an existing company OR names a new one.
        // Both, or neither, is ambiguous — and a per-field schema cannot say so.
        it('accepts an existing company id', () => {
            expect(CreatePromotionSchema.safeParse({ ...base, companyId: 'co-1' }).success).toBe(true);
        });

        it('accepts a new company name', () => {
            expect(CreatePromotionSchema.safeParse({ ...base, companyName: 'New Agro' }).success).toBe(true);
        });

        it('rejects both at once', () => {
            expect(
                CreatePromotionSchema.safeParse({ ...base, companyId: 'co-1', companyName: 'New Agro' })
                    .success,
            ).toBe(false);
        });

        it('rejects neither', () => {
            expect(CreatePromotionSchema.safeParse(base).success).toBe(false);
        });

        it('still rejects both on update', () => {
            expect(
                UpdatePromotionSchema.safeParse({ companyId: 'co-1', companyName: 'X' }).success,
            ).toBe(false);
        });
    });

    describe('validity window (cross-field)', () => {
        it('accepts a window that runs forwards', () => {
            const r = CreatePromotionSchema.safeParse({
                ...base,
                companyId: 'co-1',
                validFrom: '2026-07-01',
                validTo: '2026-08-01',
            });
            expect(r.success).toBe(true);
        });

        it('accepts equal dates (a single-day promotion)', () => {
            expect(
                CreatePromotionSchema.safeParse({
                    ...base,
                    companyId: 'co-1',
                    validFrom: '2026-07-01',
                    validTo: '2026-07-01',
                }).success,
            ).toBe(true);
        });

        it('rejects a window that runs backwards', () => {
            expect(
                CreatePromotionSchema.safeParse({
                    ...base,
                    companyId: 'co-1',
                    validFrom: '2026-08-01',
                    validTo: '2026-07-01',
                }).success,
            ).toBe(false);
        });

        it('accepts an open-ended window (only one bound set)', () => {
            expect(
                CreatePromotionSchema.safeParse({ ...base, companyId: 'co-1', validFrom: '2026-07-01' })
                    .success,
            ).toBe(true);
            expect(
                CreatePromotionSchema.safeParse({ ...base, companyId: 'co-1', validTo: '2026-07-01' })
                    .success,
            ).toBe(true);
        });
    });

    it('requires a valid CTA URL when present', () => {
        expect(
            CreatePromotionSchema.safeParse({ ...base, companyId: 'co-1', ctaUrl: 'not a url' }).success,
        ).toBe(false);
        expect(
            CreatePromotionSchema.safeParse({ ...base, companyId: 'co-1', ctaUrl: null }).success,
        ).toBe(true);
    });

    it('bounds title and body', () => {
        expect(
            CreatePromotionSchema.safeParse({ ...base, companyId: 'co-1', title: 'x'.repeat(301) }).success,
        ).toBe(false);
        expect(
            CreatePromotionSchema.safeParse({ ...base, companyId: 'co-1', body: 'x'.repeat(4001) }).success,
        ).toBe(false);
    });

    it('validates the publish toggle', () => {
        expect(SetPublishedSchema.safeParse({ published: true }).success).toBe(true);
        expect(SetPublishedSchema.safeParse({ published: 'yes' }).success).toBe(false);
        expect(SetPublishedSchema.safeParse({}).success).toBe(false);
    });

    describe('UpdateCompanySchema', () => {
        it('rejects an empty patch', () => {
            // `.refine(keys.length > 0)` — a PATCH with no fields is almost
            // always a client bug, and it would otherwise touch updatedAt for
            // no reason.
            expect(UpdateCompanySchema.safeParse({}).success).toBe(false);
        });

        it('accepts a single-field patch', () => {
            expect(UpdateCompanySchema.safeParse({ contactName: 'Maria' }).success).toBe(true);
        });

        it('accepts null to clear an optional field', () => {
            expect(UpdateCompanySchema.safeParse({ notes: null }).success).toBe(true);
        });

        it('validates URL and email shapes', () => {
            expect(UpdateCompanySchema.safeParse({ websiteUrl: 'nope' }).success).toBe(false);
            expect(UpdateCompanySchema.safeParse({ contactEmail: 'not-an-email' }).success).toBe(false);
            expect(
                UpdateCompanySchema.safeParse({
                    websiteUrl: 'https://agro.example',
                    contactEmail: 'maria@agro.example',
                }).success,
            ).toBe(true);
        });

        it('strips unknown keys — but a patch of ONLY unknown keys is empty', () => {
            // `.strip()` runs before `.refine()`, so `{ sneaky: 1 }` becomes `{}`
            // and is correctly rejected as "no fields to update".
            expect(UpdateCompanySchema.safeParse({ sneaky: 1 }).success).toBe(false);
        });
    });
});
