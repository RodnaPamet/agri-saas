import { PrismaTx } from '@/lib/db-context';
import { RequestContext } from '../types';
import { ONBOARDING_STEPS, type OnboardingStep } from '@/lib/schemas/onboarding';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonValue = Record<string, any>;

export const OnboardingRepository = {
    async getByTenantId(db: PrismaTx, ctx: RequestContext) {
        return db.tenantOnboarding.findUnique({
            where: { tenantId: ctx.tenantId },
        });
    },

    async upsertInitial(db: PrismaTx, ctx: RequestContext) {
        return db.tenantOnboarding.upsert({
            where: { tenantId: ctx.tenantId },
            create: { tenantId: ctx.tenantId },
            update: {},
        });
    },

    async start(db: PrismaTx, ctx: RequestContext) {
        return db.tenantOnboarding.upsert({
            where: { tenantId: ctx.tenantId },
            create: {
                tenantId: ctx.tenantId,
                status: 'IN_PROGRESS',
                startedAt: new Date(),
            },
            update: {
                status: 'IN_PROGRESS',
                startedAt: new Date(),
            },
        });
    },

    async saveStepData(db: PrismaTx, ctx: RequestContext, step: string, data: JsonValue) {
        const existing = await db.tenantOnboarding.findUnique({
            where: { tenantId: ctx.tenantId },
        });
        const currentData = (existing?.stepData as JsonValue) || {};
        const merged = { ...currentData, [step]: data };

        return db.tenantOnboarding.update({
            where: { tenantId: ctx.tenantId },
            data: { stepData: merged },
        });
    },

    /**
     * `nextStep: null` means the wizard has no step after this one, and then
     * `currentStep` is LEFT ALONE rather than written — the column is NOT
     * NULL, and the honest value for "completed the last step" is the last
     * step: finishing is `finishOnboarding`, which moves `status`, so "on the
     * final step" and "done" stay distinguishable (#3332).
     */
    async completeStep(
        db: PrismaTx,
        ctx: RequestContext,
        step: OnboardingStep,
        nextStep: OnboardingStep | null,
    ) {
        const existing = await db.tenantOnboarding.findUnique({
            where: { tenantId: ctx.tenantId },
        });
        const completedSteps = existing?.completedSteps || [];
        const updated = completedSteps.includes(step) ? completedSteps : [...completedSteps, step];

        return db.tenantOnboarding.update({
            where: { tenantId: ctx.tenantId },
            data: {
                completedSteps: { set: updated },
                ...(nextStep === null ? {} : { currentStep: nextStep }),
            },
        });
    },

    async finish(db: PrismaTx, ctx: RequestContext) {
        return db.tenantOnboarding.update({
            where: { tenantId: ctx.tenantId },
            data: {
                status: 'COMPLETED',
                completedAt: new Date(),
            },
        });
    },

    async reset(db: PrismaTx, ctx: RequestContext) {
        return db.tenantOnboarding.upsert({
            where: { tenantId: ctx.tenantId },
            create: { tenantId: ctx.tenantId },
            update: {
                status: 'NOT_STARTED',
                // The FIRST canonical step, derived — a restart that hardcoded a
                // name would survive a reordering of the wizard and send the
                // farm to a step that is no longer first (#3332).
                currentStep: ONBOARDING_STEPS[0],
                completedSteps: { set: [] },
                stepData: {},
                startedAt: null,
                completedAt: null,
            },
        });
    },
};
