/**
 * The page waits for «Обясни» longer than the server can take (#3787
 * screening): two answers × every target × (retries + 1) × the per-attempt
 * timeout, derived from the route table rather than restated.
 */
jest.mock('@/env', () => ({ env: {} }));
import { routeTask } from '@/app-layer/ai/routing';
import { EXPLAIN_ATTEMPTS } from '@/app-layer/ai/warning-explainer';
import { API_CLIENT_TIMEOUT_MS } from '@/lib/api-client';
import { WARNING_EXPLANATION_CLIENT_TIMEOUT_MS } from '@/lib/ai/warning-explanation-timing';

it('the server chain fits inside the page\'s wait', () => {
    const route = routeTask('warning-explanation');
    const targets = 1 + route.failover.length;
    const worst = EXPLAIN_ATTEMPTS * targets * (route.retries + 1) * route.timeoutMs;
    console.log(`[warning-explanation-timing] worst=${worst}ms client=${WARNING_EXPLANATION_CLIENT_TIMEOUT_MS}ms`);
    expect(worst).toBeLessThan(WARNING_EXPLANATION_CLIENT_TIMEOUT_MS);
    // And the page's wait is longer than the default it replaces.
    expect(WARNING_EXPLANATION_CLIENT_TIMEOUT_MS).toBeGreaterThan(API_CLIENT_TIMEOUT_MS);
});
