import { logger } from '@/lib/observability/logger';
import {
    USAGE_WINDOW_DAYS,
    parseUsageField,
    usageBucketKeys,
} from '@/lib/observability/usage-counter';
import { getRedis } from '@/lib/redis';

/**
 * Which app versions and which parts of the API are in use (#3865).
 *
 * The usage counter has written one Redis hash a day since P0.5 and nothing
 * read it, so "how many people still run an old iPhone build" could only be
 * answered by hand on the server. This is the read side, for the platform
 * «Използване» page.
 *
 * REQUESTS, never people: the counter holds no person, farm or address, so
 * "how many people" is not a question it can answer. A share of requests is
 * what it can say before a minimum version is raised.
 *
 * The caller is the gate, as for `getUsageInsights`: the page is open to the
 * platform tenant's administrators only.
 */
export interface ClientUsageRow {
    /** `ios/1.0`, `other` (a header we do not recognise) or `unknown` (none). */
    client: string;
    /** `mobile`, `desktop` or `unknown`. */
    device: string;
    requests: number;
}

export interface RouteUsageRow {
    method: string;
    /** The first part of the path, as the counter stores it: `journal`. */
    route: string;
    requests: number;
}

export interface ClientUsage {
    /** False when the counters could not be read. Not the same as "no requests". */
    available: boolean;
    days: number;
    totalRequests: number;
    byClient: ClientUsageRow[];
    topRoutes: RouteUsageRow[];
}

/** A long tail of routes says nothing; the page shows the busiest. */
export const TOP_ROUTES = 20;

const unavailable = (): ClientUsage => ({
    available: false,
    days: USAGE_WINDOW_DAYS,
    totalRequests: 0,
    byClient: [],
    topRoutes: [],
});

export async function getClientUsage(now: Date = new Date()): Promise<ClientUsage> {
    const redis = getRedis();
    if (!redis) return unavailable();

    const clients = new Map<string, ClientUsageRow>();
    const routes = new Map<string, RouteUsageRow>();
    let totalRequests = 0;

    try {
        const days = await Promise.all(
            usageBucketKeys(USAGE_WINDOW_DAYS, now).map((key) => redis.hgetall(key)),
        );
        for (const day of days) {
            for (const [field, count] of Object.entries(day)) {
                const parts = parseUsageField(field);
                const requests = Number(count);
                if (!parts || !Number.isFinite(requests)) continue;
                const { client, device, method, route } = parts;
                totalRequests += requests;

                const clientKey = `${client}|${device}`;
                const c = clients.get(clientKey) ?? { client, device, requests: 0 };
                c.requests += requests;
                clients.set(clientKey, c);

                const routeKey = `${method} ${route}`;
                const r = routes.get(routeKey) ?? { method, route, requests: 0 };
                r.requests += requests;
                routes.set(routeKey, r);
            }
        }
    } catch (err) {
        logger.warn('client-usage.read_failed', {
            component: 'client-usage',
            error: err instanceof Error ? err.message : String(err),
        });
        return unavailable();
    }

    const busiest = (a: { requests: number }, b: { requests: number }) => b.requests - a.requests;
    return {
        available: true,
        days: USAGE_WINDOW_DAYS,
        totalRequests,
        byClient: [...clients.values()].sort(busiest),
        topRoutes: [...routes.values()].sort(busiest).slice(0, TOP_ROUTES),
    };
}
