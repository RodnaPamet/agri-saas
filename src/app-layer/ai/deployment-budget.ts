/**
 * Refuses an AI call once every farm together has reached the deployment's
 * monthly ceiling. See `deployment-usage.ts` for the ceiling and why it exists.
 *
 * A reading that FAILS allows the call and is logged: the farm's own budget has
 * already been checked by then, and a farmer should not lose the assistant
 * because an operator-side total could not be read.
 */
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { codedClientError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';

import { deploymentTokenLimit, deploymentTokensThisMonth } from './deployment-usage';

export async function assertDeploymentAiBudget(): Promise<void> {
    let used: number;
    try {
        used = await runWithoutRls({ reason: 'ai-deployment-usage' }, (db) =>
            deploymentTokensThisMonth(db),
        );
    } catch (err) {
        logger.warn('AI deployment total could not be read; allowing the call', {
            component: 'ai.deployment-budget',
            error: err instanceof Error ? err.message : String(err),
        });
        return;
    }
    const limit = deploymentTokenLimit();
    if (used < limit) return;

    logger.error('AI deployment ceiling reached; refusing farm AI calls', {
        component: 'ai.deployment-budget',
        used,
        limit,
    });
    // 503, not the farm's own 403: nothing about this farm is exhausted and
    // nothing it does changes the answer. No figures in the response.
    throw codedClientError(
        503,
        'AI_DEPLOYMENT_LIMIT_REACHED',
        'AI features are paused for now. This is not about your farm.',
    );
}
