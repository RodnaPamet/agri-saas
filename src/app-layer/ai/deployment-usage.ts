/**
 * How many AI tokens every farm on this deployment has used together this
 * month, and the ceiling that total is held to.
 *
 * Each farm has its own monthly budget (`ai/budget.ts`). Nothing bounded the
 * SUM: every new farm brings a fresh budget, so the bill grew with the number
 * of farms and the only lever was removing the provider key.
 *
 * This module holds the reading and imports no Prisma client: `/api/readyz`
 * passes its own raw one in, for the reason `storage-capability.ts` records.
 * The refusal lives in `deployment-budget.ts`.
 */
import { env } from '@/env';
import { logger } from '@/lib/observability/logger';

/**
 * 50 million tokens a month, about $325 at the measured blend (~2,300 tokens
 * and ~1.5 US cents per assistant answer, `entitlements.ts`). That is fifty
 * farms each spending their whole self-hosted budget, far above real use, so
 * it is a stop for a runaway and never a limit a farm meets.
 */
export const DEFAULT_DEPLOYMENT_TOKENS_MONTHLY = 50_000_000;

/** Share of the ceiling at which readyz starts reporting `near_limit`. */
const NEAR_LIMIT_RATIO = 0.8;

/**
 * The reading is reused for this long. It is one indexed SUM, but it would
 * otherwise run before every model call and on every probe from six regions.
 * A minute of lag against a monthly ceiling is nothing.
 */
const CACHE_MS = 60_000;

/** The narrow surface this needs, so a double needs no cast. */
export interface DeploymentUsageReader {
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/**
 * The configured ceiling. An unusable value falls back to the DEFAULT and is
 * logged: reading a typo as zero would refuse every farm, and reading it as
 * "none" would silently remove the control.
 */
export function deploymentTokenLimit(): number {
    const raw = env.AI_DEPLOYMENT_TOKENS_MONTHLY;
    if (raw == null || raw.trim() === '') return DEFAULT_DEPLOYMENT_TOKENS_MONTHLY;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) {
        logger.warn('AI deployment ceiling is set but unusable; using the default', {
            component: 'ai.deployment-usage',
            default: DEFAULT_DEPLOYMENT_TOKENS_MONTHLY,
        });
        return DEFAULT_DEPLOYMENT_TOKENS_MONTHLY;
    }
    return Math.floor(n);
}

let cached: { used: number; at: number } | null = null;

/** Tests only: forget the cached reading. */
export function resetDeploymentUsageCache(): void {
    cached = null;
}

/** Tokens used by all farms this UTC month. Throws when it cannot be read. */
export async function deploymentTokensThisMonth(db: DeploymentUsageReader): Promise<number> {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.used;
    // The month boundary is computed by the database, in UTC, because
    // `createdAt` is a timestamp WITHOUT a zone and holds UTC.
    const rows = await db.$queryRawUnsafe<Array<{ total: bigint | number | null }>>(
        `SELECT COALESCE(SUM("totalTokens"), 0)::bigint AS total
           FROM "AiUsageEvent"
          WHERE "createdAt" >= date_trunc('month', now() AT TIME ZONE 'UTC')`,
    );
    const used = Number(rows?.[0]?.total ?? 0);
    cached = { used, at: Date.now() };
    return used;
}

export type AiDeploymentBudgetState = 'ok' | 'near_limit' | 'reached' | 'unknown';

/**
 * `capabilities.aiDeploymentBudget` on `/api/readyz`. WATCHED, not gated, and
 * outside `checks`/`failed`: AI being paused is not an outage. A state and no
 * figures, because the endpoint is anonymous. `unknown` is a read that could
 * not run, so a database incident does not also report a spend problem.
 */
export async function aiDeploymentBudgetCapability(
    db: DeploymentUsageReader | null,
): Promise<{ state: AiDeploymentBudgetState }> {
    if (!db) return { state: 'unknown' };
    try {
        const used = await deploymentTokensThisMonth(db);
        const limit = deploymentTokenLimit();
        if (used >= limit) return { state: 'reached' };
        return { state: used >= NEAR_LIMIT_RATIO * limit ? 'near_limit' : 'ok' };
    } catch {
        return { state: 'unknown' };
    }
}
