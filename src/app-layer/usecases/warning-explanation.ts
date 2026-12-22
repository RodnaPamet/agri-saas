/**
 * «Обясни» beside a block's warning (#3773; owner, 2026-12-22): the
 * explanation is written when a farmer asks, and only then.
 *
 * The client names the KIND of warning, never its content: the server works
 * out today's warning again from the stored weather, so nobody can have a
 * warning explained that the block does not have. Nothing is written to the
 * farm's records; an accepted answer is kept in the router's response cache for
 * up to an hour, so asking again within it is answered from there.
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { AppError, codedClientError, codedConflict, codedForbidden, codedNotFound } from '@/lib/errors/types';
import { DISEASE_LOOKBACK_DAYS } from '@/lib/agro/rules';
import { resolveRequestLocale } from '@/lib/i18n/request-locale';
import { logger } from '@/lib/observability/logger';
import type { WarningKind } from '../schemas/warning-explanation.schemas';
import { explainWarning, type WarningExplanationText, type WarningToExplain } from '../ai/warning-explainer';
import { loadTodaysWarnings, type TodaysWarnings } from './smart-defaults';

const MAX_CROPS = 5;

export interface WarningExplanation extends WarningExplanationText {
    kind: WarningKind;
}

/** The two verdicts that also send a notification. Anything milder is not a warning. */
function warningReasons(kind: WarningKind, today: TodaysWarnings): string[] | null {
    if (kind === 'SPRAY_WINDOW') {
        return today.sprayWindow.status === 'UNSUITABLE' ? today.sprayWindow.reasons : null;
    }
    return today.diseaseRisk?.level === 'HIGH' ? today.diseaseRisk.reasons : null;
}

export async function requestWarningExplanation(
    ctx: RequestContext,
    locationId: string,
    kind: WarningKind,
): Promise<WarningExplanation> {
    assertCanRead(ctx);
    // A key that may read blocks must not be able to spend the farm's AI
    // budget with no person asking, as with `photo-hint`.
    if (ctx.apiKeyId) {
        throw codedForbidden(
            'API_KEY_FAMILY_NOT_ENABLED',
            'API keys cannot be used for "warning-explanation". That surface has not been enabled for key access.',
            { resource: 'warning-explanation' },
        );
    }
    // Read first and close the transaction: the model call takes seconds.
    const warning = await runInTenantContext(ctx, async (db): Promise<WarningToExplain> => {
        const location = await db.location.findFirst({
            where: { id: locationId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!location) throw codedNotFound('LOCATION_NOT_FOUND', 'Location not found.');

        const today = await loadTodaysWarnings(db, ctx.tenantId, locationId, new Date());
        const reasons = today && warningReasons(kind, today);
        if (!today || !reasons) {
            throw codedConflict('WARNING_NOT_ACTIVE', 'This block no longer has that warning.');
        }
        const parcels = await db.parcel.findMany({
            where: { tenantId: ctx.tenantId, locationId, deletedAt: null, cropType: { not: null } },
            select: { cropType: true },
            distinct: ['cropType'],
            orderBy: { cropType: 'asc' },
            take: MAX_CROPS,
        });
        const date = today.sprayWindow.obsDate.slice(0, 10);
        return {
            kind,
            reasons,
            date,
            // The days each verdict was judged on: the disease verdict counts
            // tomorrow's forecast when it is stored, so it is sent, labelled.
            days: kind === 'DISEASE_RISK'
                ? today.diseaseDays
                : today.days.filter((d) => d.date <= date).slice(-DISEASE_LOOKBACK_DAYS),
            ...(kind === 'SPRAY_WINDOW' ? { sprayHours: today.sprayWindow.windows } : {}),
            crops: parcels.map((p) => p.cropType?.trim().slice(0, 60) ?? '').filter(Boolean),
        };
    });

    const locale = resolveRequestLocale();
    let answer: WarningExplanationText | null;
    try {
        answer = await explainWarning(ctx, warning, locale);
    } catch (err) {
        // A budget, plan or rate refusal already says what it is.
        if (err instanceof AppError) throw err;
        logger.warn('warning explanation failed', {
            component: 'ai',
            kind,
            error: err instanceof Error ? err.message : String(err),
        });
        answer = null;
    }
    if (!answer) {
        throw codedClientError(503, 'WARNING_EXPLANATION_UNAVAILABLE', 'The explanation could not be written. Try again later.');
    }
    return { kind, ...answer };
}
