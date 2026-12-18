/**
 * Earth Engine as the FALLBACK imagery source (owner 2026-12-19: "keep Earth
 * Engine as a fallback option just in case" — automatic on failure).
 *
 * Our own Sentinel-2 pipeline (Element 84's Earth Search on AWS) is the
 * source. When a read from it THROWS — the STAC search or a band read
 * failing, timing out, or answering 5xx — and this deployment has Earth
 * Engine credentials, the same reading is asked of Earth Engine instead.
 *
 * Not on an EMPTY answer: "no clear pass in the window" is a real answer from
 * a working source (our pipeline returns nulls for it, never throws), and
 * Earth Engine looks at the same satellite, so it would not see more.
 *
 * The PLATFORM FARM only (owner 2026-12-19): the Earth Engine project is
 * registered non-commercially, so its readings reach no other farm until a
 * commercial plan is chosen (#3523). Every other farm degrades on a failure
 * exactly as before. `fallbackFor(ctx)` is that rule.
 *
 * Every fallback is logged (`imagery.fallback`), so a day of them is
 * visible; when both sources fail, the ORIGINAL error is rethrown and each
 * caller degrades as it did before.
 */
import { isGeeConfigured } from '@/lib/agro/gee-config';
import { isPlatformTenant } from '@/lib/auth/platform-support';
import type { RequestContext } from '../types';
import { logger } from '@/lib/observability/logger';

export type ImagerySource = 'sentinel2' | 'earthengine';

export interface FallbackDeps {
    configured: () => boolean;
}

/** Earth Engine may be asked for THIS request: credentials, and the platform farm. */
export function fallbackFor(ctx: Pick<RequestContext, 'tenantSlug'>): FallbackDeps {
    return { configured: () => isGeeConfigured() && isPlatformTenant(ctx.tenantSlug) };
}

export async function withEarthEngineFallback<T>(
    what: string,
    own: () => Promise<T>,
    earthEngine: () => Promise<T>,
    deps: FallbackDeps,
): Promise<{ value: T; source: ImagerySource }> {
    try {
        return { value: await own(), source: 'sentinel2' };
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (!deps.configured()) throw err;
        logger.warn('imagery.fallback', { component: 'imagery', what, reason });
        try {
            return { value: await earthEngine(), source: 'earthengine' };
        } catch (eeErr) {
            logger.error('imagery.fallback-failed', {
                component: 'imagery',
                what,
                reason,
                earthEngine: eeErr instanceof Error ? eeErr.message : String(eeErr),
            });
            throw err;
        }
    }
}
