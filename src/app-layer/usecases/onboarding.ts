/* eslint-disable @typescript-eslint/no-explicit-any */
import { RequestContext } from '../types';
import { OnboardingRepository } from '../repositories/OnboardingRepository';
import { assertCanManageOnboarding } from '../policies/onboarding.policies';
import { runInTenantContext } from '@/lib/db-context';
import { badRequest, internal } from '@/lib/errors/types';
import {
    emitOnboardingStarted,
    emitOnboardingStepCompleted,
    emitOnboardingFinished,
    emitOnboardingRestarted,
} from '../events/onboarding.events';
import { runStepAction, storeActionResult } from './onboarding-automation';
import { logger } from '@/lib/observability/logger';

// ─── Step keys & ordering ───

/**
 * ONE list, imported — #3332.
 *
 * This module declared its own seven names (`COMPANY_PROFILE`,
 * `FRAMEWORK_SELECTION`, `ASSETS`, `CONTROLS`, `RISKS`, `TEAM`, `REVIEW`),
 * sharing exactly two with the enum the route validates against. Since
 * `getNextStep`'s answer is what `completeStep` PERSISTS, this list was the
 * authority on a column the client reads and the schema governs, while
 * agreeing with neither.
 *
 * Importing it is what lets `tsc` hold the agreement: the step route passed
 * `body.step as any` three times, and those casts existed only because the
 * two vocabularies could not be assigned to one another.
 */
import { ONBOARDING_STEPS, type OnboardingStep } from '@/lib/schemas/onboarding';

/**
 * The next step after `currentStep`, or `null` at the end of the wizard.
 *
 * It used to `return currentStep` on a lookup miss, and that line is what
 * turned a vocabulary mismatch into a SILENT STALL: five of the six steps a
 * client could send advanced to themselves, which reads from the outside
 * exactly like a wizard that will not progress. It THROWS now — the step is
 * validated by `OnboardingStepEnum` before any caller reaches here, so a miss
 * is a programming error inside this module rather than anything a request can
 * cause.
 *
 * `null` for the LAST step is deliberately not the same answer. Finishing is
 * `finishOnboarding`, not a step that follows the last one, and returning the
 * last step to itself is how "done" and "stuck" became indistinguishable.
 */
function getNextStep(currentStep: OnboardingStep): OnboardingStep | null {
    const idx = ONBOARDING_STEPS.indexOf(currentStep);
    if (idx < 0) {
        throw internal(
            `getNextStep: ${currentStep} is not an onboarding step. The route validates `
                + 'the step against ONBOARDING_STEPS, so this cannot be reached from a '
                + 'request (#3332).',
        );
    }
    return idx >= ONBOARDING_STEPS.length - 1 ? null : ONBOARDING_STEPS[idx + 1];
}

// ─── Get State ───

/**
 * Returns the current onboarding state for the tenant.
 * If no record exists, auto-creates one with NOT_STARTED status.
 */
export async function getOnboardingState(ctx: RequestContext) {
    return runInTenantContext(ctx, async (db) => {
        const existing = await OnboardingRepository.getByTenantId(db, ctx);
        if (existing) return existing;

        const initial = await OnboardingRepository.upsertInitial(db, ctx);
        return initial;
    });
}

// ─── Start Onboarding ───

/**
 * Starts the onboarding wizard. Idempotent — calling multiple times is safe.
 * Admin-only.
 */
export async function startOnboarding(ctx: RequestContext) {
    assertCanManageOnboarding(ctx);
    logger.info('onboarding started', { component: 'onboarding' });
    return runInTenantContext(ctx, async (db) => {
        const existing = await OnboardingRepository.getByTenantId(db, ctx);
        if (existing && existing.status === 'IN_PROGRESS') {
            return existing;
        }

        const record = await OnboardingRepository.start(db, ctx);
        await emitOnboardingStarted(db, ctx);
        return record;
    });
}

// ─── Save Step Data ───

/**
 * Persists step-specific payload data without marking the step as complete.
 * Useful for saving partial form data (resume support).
 * Admin-only.
 */

export async function saveOnboardingStep(ctx: RequestContext, step: OnboardingStep, data: Record<string, any>) {
    assertCanManageOnboarding(ctx);
    return runInTenantContext(ctx, async (db) => {
        const existing = await OnboardingRepository.getByTenantId(db, ctx);
        if (!existing || existing.status !== 'IN_PROGRESS') {
            throw badRequest('Onboarding must be started before saving step data.');
        }
        return OnboardingRepository.saveStepData(db, ctx, step, data);
    });
}

// ─── Complete Step ───

/**
 * Marks a step as completed, advances currentStep, and runs the automation action.
 * Idempotent — completing an already-completed step is a no-op.
 * Admin-only.
 *
 * Architecture note: The step completion (lightweight DB updates) runs inside
 * a Prisma transaction for RLS enforcement. The automation action (e.g. installing
 * framework packs with dozens of practices/tasks) runs AFTER the transaction commits
 * to avoid exceeding Prisma's interactive transaction timeout (5s default).
 * The automation is fire-and-forget — failures are logged but don't block the wizard.
 */
export async function completeOnboardingStep(ctx: RequestContext, step: OnboardingStep) {
    assertCanManageOnboarding(ctx);

    // Phase 1: Complete the step inside a transaction (lightweight, fast)
    const record = await runInTenantContext(ctx, async (db) => {
        const existing = await OnboardingRepository.getByTenantId(db, ctx);
        if (!existing || existing.status !== 'IN_PROGRESS') {
            throw badRequest('Onboarding must be started before completing steps.');
        }

        // Idempotent: already completed
        if (existing.completedSteps.includes(step)) {
            return existing;
        }

        const nextStep = getNextStep(step);
        const stepRecord = await OnboardingRepository.completeStep(db, ctx, step, nextStep);
        await emitOnboardingStepCompleted(db, ctx, step);

        // If step was previously skipped, remove from skipped list

        const stepData = (stepRecord.stepData as Record<string, any>) || {};
        const skippedSteps: string[] = stepData._skippedSteps || [];
        if (skippedSteps.includes(step)) {
            const updated = skippedSteps.filter(s => s !== step);
            await OnboardingRepository.saveStepData(db, ctx, '_skippedSteps', updated);
        }

        return stepRecord;
    });

    // Phase 2: Run automation AFTER the transaction commits (heavy, may be slow)
    // This runs outside the transaction so it won't cause timeout issues.
    // Errors are logged but don't block the wizard response.
    try {

        const allData = (record.stepData as Record<string, any>) || {};
        const sd = allData[step] || {};
        const result = await runStepAction(ctx, step, sd, allData);
        if (result) {
            logger.info('onboarding automation completed', {
                component: 'onboarding', step, action: result.action,
                created: result.created, skipped: result.skipped,
            });
            await storeActionResult(ctx, step, result);
        }
    } catch (e) {
        logger.warn('onboarding automation failed', {
            component: 'onboarding', step,
            error: e instanceof Error ? { name: e.name, message: e.message } : { name: 'UnknownError', message: String(e) },
        });
    }

    logger.info('onboarding step completed', { component: 'onboarding', step });
    return record;
}

// ─── Skip Step ───

/**
 * Marks a step as skipped (recorded in stepData._skippedSteps).
 * Advances the currentStep to the next step.
 * Admin-only.
 */
export async function skipOnboardingStep(ctx: RequestContext, step: OnboardingStep) {
    assertCanManageOnboarding(ctx);
    return runInTenantContext(ctx, async (db) => {
        const existing = await OnboardingRepository.getByTenantId(db, ctx);
        if (!existing || existing.status !== 'IN_PROGRESS') {
            throw badRequest('Onboarding must be started before skipping steps.');
        }


        const stepData = (existing.stepData as Record<string, any>) || {};
        const skippedSteps: string[] = stepData._skippedSteps || [];
        if (!skippedSteps.includes(step)) {
            skippedSteps.push(step);
        }

        await OnboardingRepository.saveStepData(db, ctx, '_skippedSteps', skippedSteps);

        const nextStep = getNextStep(step);
        return OnboardingRepository.completeStep(db, ctx, step, nextStep);
    });
}

// ─── Finish Onboarding ───

/**
 * Marks the entire onboarding as COMPLETED.
 * Admin-only.
 */
export async function finishOnboarding(ctx: RequestContext) {
    assertCanManageOnboarding(ctx);
    return runInTenantContext(ctx, async (db) => {
        const existing = await OnboardingRepository.getByTenantId(db, ctx);
        if (!existing || existing.status !== 'IN_PROGRESS') {
            throw badRequest('Onboarding must be in progress to finish.');
        }

        const record = await OnboardingRepository.finish(db, ctx);
        await emitOnboardingFinished(db, ctx);
        logger.info('onboarding finished', { component: 'onboarding' });
        return record;
    });
}

// ─── Restart Onboarding ───

/**
 * Resets the onboarding to NOT_STARTED state.
 * Admin-only.
 */
export async function restartOnboarding(ctx: RequestContext) {
    assertCanManageOnboarding(ctx);
    return runInTenantContext(ctx, async (db) => {
        const record = await OnboardingRepository.reset(db, ctx);
        await emitOnboardingRestarted(db, ctx);
        return record;
    });
}

// ─── Metrics ───

/**
 * Returns summary metrics for the onboarding wizard.
 */
export async function getOnboardingMetrics(ctx: RequestContext) {
    assertCanManageOnboarding(ctx);
    return runInTenantContext(ctx, async (db) => {
        const existing = await OnboardingRepository.getByTenantId(db, ctx);
        if (!existing) {
            return {
                status: 'NOT_STARTED',
                completedSteps: 0,
                totalSteps: ONBOARDING_STEPS.length,
                progress: 0,
            };
        }

        // Counted against the CANONICAL list, not against the stored array's
        // length — #3332. A row written under the old vocabulary can hold step
        // names this wizard does not have (a farm that completed
        // `REVIEW_AND_FINISH`), and dividing by two would then report 150%.
        // The intersection is correct for an old row and a new one, and it is
        // why the migration does not prune `completedSteps`: that array is the
        // record of what was completed, including under names since retired.
        const done = existing.completedSteps.filter(
            (s): s is OnboardingStep => (ONBOARDING_STEPS as readonly string[]).includes(s),
        );

        return {
            status: existing.status,
            currentStep: existing.currentStep,
            completedSteps: done.length,
            totalSteps: ONBOARDING_STEPS.length,
            progress: Math.round((done.length / ONBOARDING_STEPS.length) * 100),
            startedAt: existing.startedAt,
            completedAt: existing.completedAt,
        };
    });
}

