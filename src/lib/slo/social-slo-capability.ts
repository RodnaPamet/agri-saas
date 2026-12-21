/**
 * `capabilities.socialSlo` on `/api/readyz` (P11.2, #1202).
 *
 * ## The #781 treatment, again
 *
 * WATCHED, never gated. Outside `checks`/`failed` like every sibling, because
 * `/api/readyz` is the GCP uptime check's target: a slow push or an old notice
 * is a degraded social surface, not an outage of this service, and a 503 here
 * would page the readiness alert for the wrong thing. The social alerts are
 * separate uptime checks that read THIS object by JSON path
 * (`infra/alerts/social-slo.yml`), so each fires on its own signal.
 *
 * ## What an anonymous probe may see
 *
 * This endpoint is probed unauthenticated from six regions, so the capability
 * carries verdicts and aggregate figures only — a p95, a count, a rate, a
 * ratio, how long the oldest notice has waited. Never a notice id, a reason,
 * a user, a route list or a Redis byte count.
 *
 * ## Not memoized
 *
 * The whole point is a reading that moves. One sorted-set range, one pipelined
 * HMGET, one `INFO memory` and one indexed `findFirst` (`[status, createdAt]`)
 * per probe, once a minute.
 */
import type Redis from 'ioredis';
import { evaluateSocialSlo, readSocialSlo, SOCIAL_SLO, type SocialSloVerdict } from './social-slo';

export type SocialSloCapability = SocialSloVerdict & {
    windowMinutes: number;
    thresholds: {
        deliveryP95MaxMs: number;
        noticeMaxAgeMinutes: number;
        apiErrorRateMax: number;
        redisMemoryHighRatio: number;
    };
};

export async function socialSloCapability(
    redis: Redis | null,
    db: Parameters<typeof readSocialSlo>[1],
    now: Date = new Date(),
): Promise<SocialSloCapability> {
    const verdict = evaluateSocialSlo(await readSocialSlo(redis, db, now));
    return {
        ...verdict,
        windowMinutes: SOCIAL_SLO.windowMinutes,
        thresholds: {
            deliveryP95MaxMs: SOCIAL_SLO.deliveryP95MaxMs,
            noticeMaxAgeMinutes: SOCIAL_SLO.noticeMaxAgeMinutes,
            apiErrorRateMax: SOCIAL_SLO.apiErrorRateMax,
            redisMemoryHighRatio: SOCIAL_SLO.redisMemoryHighRatio,
        },
    };
}
