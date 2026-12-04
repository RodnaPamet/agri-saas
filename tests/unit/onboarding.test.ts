/**
 * Onboarding Wizard Unit Tests
 *
 * Tests the step model, the request schemas, policy enforcement, and the
 * route-shape guardrails.
 *
 * ## What left this file with #3332, and why
 *
 * `REQUIRED_STEPS` / `SKIPPABLE_STEPS` and `checkCompletionCriteria` are gone
 * from the product, so their tests are gone from here. All three were read by
 * nothing but tests: `REQUIRED_STEPS`'s own comment claimed its members "MUST
 * be completed to finish onboarding" while `finishOnboarding` checked only
 * that the status was `IN_PROGRESS`, and one of its members
 * (`REVIEW_AND_FINISH`) was not in the wizard at all — so had the rule ever
 * been enforced, onboarding could not have been finished from the UI. Testing
 * a declaration that governs nothing is how it reads as a control.
 *
 * Two further blocks left for a different reason: they asserted JavaScript.
 * "Onboarding Idempotency" re-implemented `completedSteps.includes(step) ?
 * … : [...]` inside the test and asserted the result, and "Restart Contract"
 * declared a literal object and asserted its own fields. Neither executed a
 * line of `src/`, so neither could fail when the product changed. The real
 * versions live in `tests/unit/repositories/onboarding-repository.test.ts`,
 * which calls `completeStep` and `restart` against a mocked client and
 * asserts what they write.
 */
import {
    ONBOARDING_STEPS,
    OnboardingStepEnum,
    SaveStepSchema,
    CompleteStepSchema,
    SkipStepSchema,
} from '@/lib/schemas/onboarding';

// ─── Step Model ───

describe('Onboarding Step Model', () => {
    test('ONBOARDING_STEPS is the TWO farm steps, in order', () => {
        // Was six here, two in the client and seven in the usecase, and the
        // usecase's was the list whose answer got persisted (#3332). The four
        // that went are compliance-era: frameworks, assets and the control
        // baseline point at models the GRC teardown removed (#547), and
        // `REVIEW_AND_FINISH` was a summary of them.
        expect(ONBOARDING_STEPS).toEqual(['COMPANY_PROFILE', 'TEAM_SETUP']);
    });

    test('first is COMPANY_PROFILE, last is TEAM_SETUP', () => {
        // The order is load-bearing: `getNextStep` walks this array, and the
        // client resumes by finding `currentStep` in it.
        expect(ONBOARDING_STEPS[0]).toBe('COMPANY_PROFILE');
        expect(ONBOARDING_STEPS[ONBOARDING_STEPS.length - 1]).toBe('TEAM_SETUP');
    });

    test('OnboardingStepEnum validates the two steps', () => {
        expect(OnboardingStepEnum.safeParse('COMPANY_PROFILE').success).toBe(true);
        expect(OnboardingStepEnum.safeParse('TEAM_SETUP').success).toBe(true);
    });

    test('and REFUSES the four retired compliance steps — the behaviour change', () => {
        // This is the acknowledged breaking change, pinned so it is a decision
        // rather than a side effect. A client sending one of these used to get
        // a 200 whose only effect was to write a `currentStep` nothing could
        // resume from; it now gets a 400 naming the valid steps.
        for (const retired of [
            'FRAMEWORK_SELECTION',
            'ASSET_SETUP',
            'CONTROL_BASELINE_INSTALL',
            'REVIEW_AND_FINISH',
        ]) {
            expect(OnboardingStepEnum.safeParse(retired).success).toBe(false);
        }
    });

    test('OnboardingStepEnum rejects unknown steps', () => {
        expect(OnboardingStepEnum.safeParse('INVALID_STEP').success).toBe(false);
        expect(OnboardingStepEnum.safeParse('').success).toBe(false);
        expect(OnboardingStepEnum.safeParse(null).success).toBe(false);
    });
});

// ─── Zod Schemas ───

describe('Onboarding Zod Schemas', () => {
    describe('SaveStepSchema', () => {
        test('accepts valid save payload', () => {
            const result = SaveStepSchema.safeParse({
                step: 'COMPANY_PROFILE',
                data: { name: 'Acme Corp', industry: 'Technology' },
            });
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.data.step).toBe('COMPANY_PROFILE');
                expect(result.data.data).toEqual({ name: 'Acme Corp', industry: 'Technology' });
            }
        });

        test('defaults data to empty object', () => {
            const result = SaveStepSchema.safeParse({ step: 'TEAM_SETUP' });
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.data.data).toEqual({});
            }
        });

        test('rejects invalid step', () => {
            const result = SaveStepSchema.safeParse({ step: 'BOGUS', data: {} });
            expect(result.success).toBe(false);
        });

        test('strips unknown fields', () => {
            const result = SaveStepSchema.safeParse({
                step: 'TEAM_SETUP',
                data: { emails: ['a@b.com'] },
                extraField: 'should be stripped',
            });
            expect(result.success).toBe(true);
            if (result.success) {
                expect('extraField' in result.data).toBe(false);
            }
        });
    });

    describe('CompleteStepSchema', () => {
        test('accepts valid complete payload', () => {
            const result = CompleteStepSchema.safeParse({ step: 'COMPANY_PROFILE' });
            expect(result.success).toBe(true);
        });

        test('rejects missing step', () => {
            const result = CompleteStepSchema.safeParse({});
            expect(result.success).toBe(false);
        });

        test('strips unknown fields', () => {
            const result = CompleteStepSchema.safeParse({
                step: 'TEAM_SETUP',
                extra: true,
            });
            expect(result.success).toBe(true);
            if (result.success) {
                expect('extra' in result.data).toBe(false);
            }
        });
    });

    describe('SkipStepSchema', () => {
        test('accepts valid skip payload', () => {
            const result = SkipStepSchema.safeParse({ step: 'COMPANY_PROFILE' });
            expect(result.success).toBe(true);
        });

        test('rejects invalid step', () => {
            const result = SkipStepSchema.safeParse({ step: 'BOGUS' });
            expect(result.success).toBe(false);
        });

        test('strips unknown fields', () => {
            const result = SkipStepSchema.safeParse({ step: 'TEAM_SETUP', extra: 'nope' });
            expect(result.success).toBe(true);
            if (result.success) {
                expect('extra' in result.data).toBe(false);
            }
        });
    });
});

// ─── Policy Guard ───

describe('Onboarding Policy', () => {

    const { assertCanManageOnboarding } = require('@/app-layer/policies/onboarding.policies');

    const makeCtx = (canAdmin: boolean) => ({
        requestId: 'test-req',
        userId: 'user-1',
        tenantId: 'tenant-1',
        role: canAdmin ? 'ADMIN' : 'READER',
        permissions: {
            canRead: true,
            canWrite: canAdmin,
            canAdmin,
            canAudit: false,
            canExport: canAdmin,
        },
    });

    test('admin context passes', () => {
        expect(() => assertCanManageOnboarding(makeCtx(true))).not.toThrow();
    });

    test('non-admin context throws forbidden', () => {
        expect(() => assertCanManageOnboarding(makeCtx(false))).toThrow();
    });

    test('error message mentions administrators', () => {
        try {
            assertCanManageOnboarding(makeCtx(false));
        } catch (e: unknown) {
            expect((e as Error).message).toContain('administrator');
        }
    });
});

// ─── Route Guardrail: no-prisma-in-routes ───

describe('Onboarding Route Guardrails', () => {
    const fs = require('fs');
    const path = require('path');

    const routeDir = path.join(process.cwd(), 'src/app/api/t/[tenantSlug]/onboarding');

    test('no direct Prisma imports in route handlers', () => {
        if (!fs.existsSync(routeDir)) return;

        const walkSync = (dir: string): string[] => {
            const files: string[] = [];
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) files.push(...walkSync(full));
                else if (entry.name.endsWith('.ts')) files.push(full);
            }
            return files;
        };

        const routeFiles = walkSync(routeDir);
        expect(routeFiles.length).toBeGreaterThan(0);

        for (const file of routeFiles) {
            const content = fs.readFileSync(file, 'utf8');
            expect(content).not.toContain("from '@prisma/client'");
            expect(content).not.toContain("from '@/lib/prisma'");
            expect(content).not.toContain('prisma.');
        }
    });

    test('all route handlers use withApiErrorHandling', () => {
        if (!fs.existsSync(routeDir)) return;

        const walkSync = (dir: string): string[] => {
            const files: string[] = [];
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) files.push(...walkSync(full));
                else if (entry.name === 'route.ts') files.push(full);
            }
            return files;
        };

        const routeFiles = walkSync(routeDir);
        for (const file of routeFiles) {
            const content = fs.readFileSync(file, 'utf8');
            expect(content).toContain('withApiErrorHandling');
        }
    });
});
