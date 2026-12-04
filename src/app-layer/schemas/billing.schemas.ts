import { z } from 'zod';

/**
 * Billing request bodies.
 *
 * Extracted from the route (#3080) so the shape is declared ONCE.
 * `request-body-declared-once` caps dual declarations at zero, and documenting
 * `POST /billing/checkout` would otherwise put a second hand-written copy in
 * `src/lib/openapi/paths/` with nothing comparing the two.
 *
 * Worth knowing WHY this one needed moving by hand: the route's local was
 * named `CheckoutBody`, and that guard's detector only recognises locals whose
 * name contains `Schema`. So this dual declaration would have been INVISIBLE
 * to it — see #3359, where the same blind spot hides fourteen others. The rule
 * is honoured here because it is the rule, not because a test demanded it.
 */

/**
 * The plans an in-app checkout may target.
 *
 * `FREE` and `TRIAL` are deliberately absent: neither is purchasable, and
 * offering them here would mint a Stripe Checkout session for a plan with no
 * price. Downgrades go through the Stripe-hosted portal, which is why that
 * route takes no body at all.
 */
export const CheckoutBody = z.object({
    plan: z.enum(['PRO', 'ENTERPRISE']),
});

export type CheckoutBodyInput = z.infer<typeof CheckoutBody>;
