import Stripe from 'stripe';
import prisma from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';

// ─── Types (matching Prisma enums, duplicated so we don't depend on generated client at import time) ───

type BillingPlan = 'FREE' | 'TRIAL' | 'PRO' | 'ENTERPRISE';
type BillingStatus = 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | 'INCOMPLETE' | 'TRIALING';

import { pastDueStatusPatch } from '@/lib/billing/past-due';

// ─── Lazy Stripe client ───

let _stripe: Stripe | null = null;

/**
 * The Stripe API version this code was written and tested against.
 *
 * Pinned DELIBERATELY, and hard-coded rather than taken from the SDK's own
 * `ApiVersion` export. `new Stripe(key)` with no `apiVersion` adopts whatever
 * the installed SDK defaults to, so an SDK major silently changes which API
 * production talks to — a behavioural change to payments that appears in a
 * diff as a version number and that no typecheck or test can see. stripe@23
 * moved this pin from the v22 default; the bump landed in #1309 while billing
 * was dormant, which is the only reason it cost nothing.
 *
 * The SDK types `apiVersion` as `typeof ApiVersion` — a single literal — so
 * this constant stops compiling the moment a future SDK ships a different
 * version. That is the point: the upgrade becomes a compile error and a
 * deliberate decision, instead of a silent one.
 *
 * WHAT THIS PIN DOES NOT GOVERN: inbound webhooks. This module only verifies
 * signatures (`stripe.webhooks.constructEvent`) and never creates an endpoint,
 * and Stripe sends an event in the version set at ENDPOINT CREATION or, absent
 * that, the ACCOUNT's default version from Workbench. So this constant decides
 * the shape of what we SEND and of the objects we read back from our own
 * calls; it has no effect on the shape of what arrives. Moving it therefore
 * carries far less risk than it looks, and conversely: tightening it is not a
 * way to control webhook payloads.
 *
 * 2026-10-28.endive was adopted deliberately (#2758). Stripe's release process
 * puts breaking changes only in the FIRST version of a named generation —
 * `2026-09-30.endive` here — and every later version in that generation is
 * additive, which the per-release table confirms row by row. The breaking
 * Treasury rows dated 2026-10-28 belong to `2026-10-28.preview`, a different
 * version string on the preview channel that this pin does not select.
 *
 * 2026-11-18.endive replaced it on 2026-11-27, with stripe@23.2.0, by owner
 * ruling. Three things made it the cheap moment, in descending order of how
 * much they actually carry:
 *
 *   1. SAME GENERATION. `.endive` is the generation whose first version is
 *      `2026-09-30.endive`, so by the release rule recorded in the paragraph
 *      above this is an additive step from the previous pin. The generation is
 *      not inferred from the suffix: the SDK declares it separately as
 *      `ApiMajorVersion = 'endive'` beside `ApiVersion`, so "same generation"
 *      is machine-checkable — `node_modules/stripe/cjs/apiVersion.d.ts` holds
 *      both. **The RULE, though, is #2758's research and inherited rather than
 *      re-derived.** If a future bump moves `ApiMajorVersion`, that
 *      paragraph's argument does not carry and the per-release table has to be
 *      read again.
 *   2. The paragraph above: this pin does not govern inbound webhook shapes,
 *      only what we send and read back from our own calls.
 *   3. Billing was DORMANT. Measured on the production container the same day,
 *      names only and with a positive control: `DATABASE_URL`,
 *      `DATA_ENCRYPTION_KEY` and `PLATFORM_TENANT_SLUG` all reported PRESENT
 *      while `STRIPE_SECRET_KEY` did not — so `getStripe()` throws before any
 *      call is made and no live traffic used either version. That is the same
 *      condition #1309's bump relied on, and it is the weakest of the three
 *      reasons: it will stop being true the moment billing is switched on, and
 *      the gap to close will be wider every time this is deferred.
 *
 * 2026-12-16.endive replaced it on 2026-12-28, with stripe@23.4.0, on the same
 * three grounds, each checked again that day: `ApiMajorVersion` is still
 * `'endive'`; the SDK's changelog lists additions, plus one response field
 * (`pix.bank_transaction_id`) that became required and is read nowhere here;
 * and `STRIPE_SECRET_KEY` is still absent on the production container.
 */
const STRIPE_API_VERSION = '2026-12-16.endive';

export function getStripe(): Stripe {
    if (_stripe) return _stripe;
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) throw new Error('STRIPE_SECRET_KEY is not configured');
    _stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });
    return _stripe;
}

// ─── Price mapping ───

const PLAN_PRICE_MAP: Record<string, string | undefined> = {
    PRO: process.env.STRIPE_PRICE_ID_PRO,
    ENTERPRISE: process.env.STRIPE_PRICE_ID_ENTERPRISE,
};

export function getPriceId(plan: 'PRO' | 'ENTERPRISE'): string {
    const priceId = PLAN_PRICE_MAP[plan];
    if (!priceId) throw new Error(`No Stripe price configured for plan: ${plan}`);
    return priceId;
}

// ─── Customer helpers ───

export async function findOrCreateCustomer(
    tenantId: string,
    tenantName: string,
    adminEmail: string,
): Promise<{ billingAccountId: string; stripeCustomerId: string }> {
    const stripe = getStripe();

    // Check for existing billing account
    const existing = await prisma.billingAccount.findUnique({
        where: { tenantId },
    });

    if (existing) {
        return {
            billingAccountId: existing.id,
            stripeCustomerId: existing.stripeCustomerId,
        };
    }

    // Create Stripe customer
    const customer = await stripe.customers.create({
        name: tenantName,
        email: adminEmail,
        metadata: { tenantId },
    });

    // Create billing account
    const billingAccount = await prisma.billingAccount.create({
        data: {
            tenantId,
            stripeCustomerId: customer.id,
            plan: 'FREE',
            status: 'ACTIVE',
        },
    });

    return {
        billingAccountId: billingAccount.id,
        stripeCustomerId: customer.id,
    };
}

// ─── Checkout Session ───

export async function createCheckoutSession(
    stripeCustomerId: string,
    plan: 'PRO' | 'ENTERPRISE',
    successUrl: string,
    cancelUrl: string,
): Promise<string> {
    const stripe = getStripe();
    const priceId = getPriceId(plan);

    const session = await stripe.checkout.sessions.create({
        customer: stripeCustomerId,
        mode: 'subscription',
        line_items: [{ price: priceId, quantity: 1 }],
        success_url: successUrl,
        cancel_url: cancelUrl,
        subscription_data: {
            metadata: { plan },
        },
    });

    if (!session.url) throw new Error('Stripe did not return a checkout URL');
    return session.url;
}

// ─── Customer Portal ───

export async function createPortalSession(
    stripeCustomerId: string,
    returnUrl: string,
): Promise<string> {
    const stripe = getStripe();

    const session = await stripe.billingPortal.sessions.create({
        customer: stripeCustomerId,
        return_url: returnUrl,
    });

    return session.url;
}

// ─── Webhook signature verification ───

export function constructWebhookEvent(
    payload: string | Buffer,
    signature: string,
): Stripe.Event {
    const stripe = getStripe();
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is not configured');
    return stripe.webhooks.constructEvent(payload, signature, secret);
}

// ─── Stripe subscription status → BillingStatus mapping ───

function mapStripeStatus(status: string): BillingStatus {
    switch (status) {
        case 'active': return 'ACTIVE';
        case 'past_due': return 'PAST_DUE';
        case 'canceled': return 'CANCELED';
        case 'incomplete': return 'INCOMPLETE';
        case 'trialing': return 'TRIALING';
        case 'incomplete_expired': return 'CANCELED';
        case 'unpaid': return 'PAST_DUE';
        default: return 'ACTIVE';
    }
}

// ─── Stripe subscription → BillingPlan ───

/**
 * Which plan a subscription is for, or `null` when it cannot be determined.
 *
 * This used to `return 'PRO'` for anything it did not recognise, including a
 * subscription with no metadata at all. `getEffectivePlan()` reads this column
 * to decide entitlements, so that default silently granted the PRO plan to any
 * subscription created outside our own checkout — from the Stripe dashboard, a
 * migration, or the API. Guessing in the customer's favour is the expensive
 * direction to guess in.
 *
 * Two sources, in order of trustworthiness:
 *   1. the subscription's PRICE id: what is being paid for right now.
 *   2. `metadata.plan`, stamped by `createCheckoutSession`. It records what was
 *      bought at checkout and nothing updates it afterwards, so a plan switched
 *      in Stripe (portal or dashboard) leaves it stale. It answers only when
 *      the price is one we have not configured.
 *
 * `null` means "do not know", and the caller leaves the stored plan alone
 * rather than inventing one.
 */
function resolvePlan(sub: Record<string, unknown>): BillingPlan | null {
    const items = sub.items as
        | { data?: Array<{ price?: { id?: string } }> }
        | undefined;
    const priceId = items?.data?.[0]?.price?.id;
    if (priceId) {
        if (priceId === process.env.STRIPE_PRICE_ID_PRO) return 'PRO';
        if (priceId === process.env.STRIPE_PRICE_ID_ENTERPRISE) return 'ENTERPRISE';
    }

    const metadata = sub.metadata as Record<string, string> | null | undefined;
    const declared = metadata?.plan;
    if (declared === 'PRO' || declared === 'ENTERPRISE') return declared;
    return null;
}

/**
 * The plan a subscription in this STATUS entitles its tenant to (#3182).
 *
 * `resolvePlan` answers which plan a subscription is FOR; it said nothing
 * about whether the subscription is in force, and `getEffectivePlan()` reads
 * the `plan` column alone. So a subscription Stripe reported as `incomplete`
 * (the first payment never went through) or `canceled` was still written as
 * PRO. Now:
 *
 *   * ACTIVE, TRIALING, PAST_DUE — the resolved plan. PAST_DUE keeps it on
 *     purpose: a failed payment is the separate 14-day grace gate
 *     (`pastDueStatusPatch` / `assertNotPastDueRestricted`), never a plan.
 *   * CANCELED — FREE, the same answer `customer.subscription.deleted` gives.
 *   * INCOMPLETE — `null`, leave the stored plan alone: a NEW subscription's
 *     tenant is on FREE already, and an incomplete one must not upgrade it.
 */
function planInForce(plan: BillingPlan | null, status: BillingStatus): BillingPlan | null {
    switch (status) {
        case 'ACTIVE':
        case 'TRIALING':
        case 'PAST_DUE':
            return plan;
        case 'CANCELED':
            return 'FREE';
        default:
            return null;
    }
}

/**
 * The subscription as Stripe holds it NOW, not as the event described it
 * (#3182). Stripe does not deliver events in order, so an older
 * `customer.subscription.updated` arriving after `deleted` re-granted the paid
 * plan from its stale payload. Re-reading the object makes every subscription
 * event apply the current state, whatever order they arrive in. A failed read
 * throws, and the webhook route answers 500 so Stripe retries.
 */
async function currentSubscription(subscriptionId: string): Promise<Record<string, unknown>> {
    const fresh = await getStripe().subscriptions.retrieve(subscriptionId);
    return fresh as unknown as Record<string, unknown>;
}

// ─── Subscription period helpers ───
// Stripe v20 moved current_period_end to subscription items.
// We extract it from items or fall back to a safe default.

function getSubscriptionPeriodEnd(sub: Record<string, unknown>): Date | null {
    // Try top-level (older API versions)
    if (typeof sub.current_period_end === 'number') {
        return new Date(sub.current_period_end * 1000);
    }
    // Try items array (Stripe v20+)
    const items = sub.items as { data?: Array<{ current_period_end?: number }> } | undefined;
    if (items?.data?.[0]?.current_period_end) {
        return new Date(items.data[0].current_period_end * 1000);
    }
    return null;
}

function getSubscriptionTrialEnd(sub: Record<string, unknown>): Date | null {
    if (typeof sub.trial_end === 'number') {
        return new Date(sub.trial_end * 1000);
    }
    return null;
}

// ─── Event processor (source of truth for billing state) ───

const db = prisma;

export async function handleWebhookEvent(event: Stripe.Event): Promise<void> {
    // Idempotency: skip if already processed
    const existingEvent = await db.billingEvent.findUnique({
        where: { stripeEventId: event.id },
    });
    if (existingEvent) {
        logger.debug('Skipping duplicate event', { component: 'billing', eventId: event.id, eventType: event.type });
        return;
    }

    switch (event.type) {
        case 'checkout.session.completed': {
            const session = event.data.object as Stripe.Checkout.Session;
            const customerId = session.customer as string;
            const subscriptionId = session.subscription as string;
            if (!customerId || !subscriptionId) break;

            const billingAccount = await db.billingAccount.findUnique({
                where: { stripeCustomerId: customerId },
            });
            if (!billingAccount) break;

            // Fetch full subscription for status + metadata
            const stripe = getStripe();
            const subResponse = await stripe.subscriptions.retrieve(subscriptionId);
            const sub = subResponse as unknown as Record<string, unknown>;

            const checkoutResolved = resolvePlan(sub);
            const checkoutPlan = planInForce(checkoutResolved, mapStripeStatus(sub.status as string));
            if (!checkoutResolved) {
                logger.warn('Could not determine plan from subscription; leaving the stored plan unchanged', {
                    component: 'billing', subscriptionId, stripeCustomerId: customerId,
                });
            }

            await db.billingAccount.update({
                where: { stripeCustomerId: customerId },
                data: {
                    stripeSubscriptionId: subscriptionId,
                    ...(checkoutPlan ? { plan: checkoutPlan } : {}),
                    // `status` is never written alone — see
                    // `pastDueStatusPatch`. A retry must not restart the clock.
                    ...pastDueStatusPatch(
                        billingAccount.status,
                        mapStripeStatus(sub.status as string),
                        billingAccount.pastDueSince,
                    ),
                    currentPeriodEnd: getSubscriptionPeriodEnd(sub),
                    trialEndsAt: getSubscriptionTrialEnd(sub),
                },
            });

            await db.billingEvent.create({
                data: {
                    tenantId: billingAccount.tenantId,
                    type: event.type,
                    stripeEventId: event.id,
                    payloadJson: JSON.parse(JSON.stringify(event.data.object)),
                },
            });
            break;
        }

        case 'customer.subscription.created':
        case 'customer.subscription.updated': {
            const described = event.data.object as unknown as Record<string, unknown>;
            const customerId = described.customer as string;

            const billingAccount = await db.billingAccount.findUnique({
                where: { stripeCustomerId: customerId },
            });
            if (!billingAccount) break;

            // The CURRENT subscription, not the event's snapshot — events are
            // not ordered (#3182). See `currentSubscription`.
            const sub = await currentSubscription(described.id as string);
            const resolvedPlan = resolvePlan(sub);
            const subPlan = planInForce(resolvedPlan, mapStripeStatus(sub.status as string));
            if (!resolvedPlan) {
                logger.warn('Could not determine plan from subscription; leaving the stored plan unchanged', {
                    component: 'billing', subscriptionId: sub.id as string, stripeCustomerId: customerId,
                });
            }

            await db.billingAccount.update({
                where: { stripeCustomerId: customerId },
                data: {
                    stripeSubscriptionId: sub.id as string,
                    ...(subPlan ? { plan: subPlan } : {}),
                    ...pastDueStatusPatch(
                        billingAccount.status,
                        mapStripeStatus(sub.status as string),
                        billingAccount.pastDueSince,
                    ),
                    currentPeriodEnd: getSubscriptionPeriodEnd(sub),
                    trialEndsAt: getSubscriptionTrialEnd(sub),
                },
            });

            await db.billingEvent.create({
                data: {
                    tenantId: billingAccount.tenantId,
                    type: event.type,
                    stripeEventId: event.id,
                    payloadJson: JSON.parse(JSON.stringify(event.data.object)),
                },
            });
            break;
        }

        case 'customer.subscription.deleted': {
            const sub = event.data.object as unknown as Record<string, unknown>;
            const customerId = sub.customer as string;

            const billingAccount = await db.billingAccount.findUnique({
                where: { stripeCustomerId: customerId },
            });
            if (!billingAccount) break;

            // `plan: 'FREE'` is the fix for the defect this branch used to
            // carry: it set the STATUS to CANCELED and left `plan` alone, but
            // `getEffectivePlan()` reads `plan`, not status — and deliberately
            // so, per its own docblock: "Status is INTENTIONALLY NOT YET
            // ENFORCED here ... The webhook handler is responsible for
            // downgrading the row to FREE when the period ends."
            //
            // That handler is this one, and it never did. `plan: 'FREE'` was
            // written in exactly one place in this module — at account
            // creation — so once a tenant reached PRO no code path returned
            // them to FREE. Cancelling kept the paid entitlements forever.
            //
            // This fires at the right moment by construction: with
            // `cancel_at_period_end`, Stripe sends `customer.subscription.
            // updated` immediately and `customer.subscription.deleted` only
            // when the period actually ends — which is exactly the boundary
            // the entitlements docblock describes.
            await db.billingAccount.update({
                where: { stripeCustomerId: customerId },
                data: {
                    plan: 'FREE',
                    ...pastDueStatusPatch(
                        billingAccount.status,
                        'CANCELED',
                        billingAccount.pastDueSince,
                    ),
                    stripeSubscriptionId: null,
                    currentPeriodEnd: null,
                },
            });

            await db.billingEvent.create({
                data: {
                    tenantId: billingAccount.tenantId,
                    type: event.type,
                    stripeEventId: event.id,
                    payloadJson: JSON.parse(JSON.stringify(event.data.object)),
                },
            });
            break;
        }

        case 'invoice.payment_failed': {
            const invoice = event.data.object as unknown as Record<string, unknown>;
            const customerId = (invoice.customer ?? invoice.customer_id) as string;
            if (!customerId) break;

            const billingAccount = await db.billingAccount.findUnique({
                where: { stripeCustomerId: customerId },
            });
            if (!billingAccount) break;

            // Mark account as PAST_DUE on payment failure.
            //
            // This is the site the clock helper exists for: Stripe fires this
            // on EVERY smart retry, so stamping `now()` here would push the
            // 14-day deadline out roughly four times across the retry window
            // and the restriction would never fire.
            await db.billingAccount.update({
                where: { stripeCustomerId: customerId },
                data: pastDueStatusPatch(
                    billingAccount.status,
                    'PAST_DUE',
                    billingAccount.pastDueSince,
                ),
            });

            await db.billingEvent.create({
                data: {
                    tenantId: billingAccount.tenantId,
                    type: event.type,
                    stripeEventId: event.id,
                    payloadJson: JSON.parse(JSON.stringify(event.data.object)),
                },
            });
            logger.warn('Payment failed', { component: 'billing', stripeCustomerId: customerId, tenantId: billingAccount.tenantId });
            break;
        }

        case 'invoice.payment_succeeded': {
            const invoice = event.data.object as unknown as Record<string, unknown>;
            const customerId = (invoice.customer ?? invoice.customer_id) as string;
            if (!customerId) break;

            const billingAccount = await db.billingAccount.findUnique({
                where: { stripeCustomerId: customerId },
            });
            if (!billingAccount) break;

            // Re-activate if was PAST_DUE
            if (billingAccount.status === 'PAST_DUE') {
                // Clearing `pastDueSince` here is what makes #1325 need no
                // scheduled sweep: the restriction is COMPUTED from this
                // column, so a customer who pays on day 6 is unrestricted on
                // their very next request with nothing to race.
                await db.billingAccount.update({
                    where: { stripeCustomerId: customerId },
                    data: pastDueStatusPatch(
                        billingAccount.status,
                        'ACTIVE',
                        billingAccount.pastDueSince,
                    ),
                });
            }

            await db.billingEvent.create({
                data: {
                    tenantId: billingAccount.tenantId,
                    type: event.type,
                    stripeEventId: event.id,
                    payloadJson: JSON.parse(JSON.stringify(event.data.object)),
                },
            });
            break;
        }

        default:
            // Unhandled event type — log but don't process
            logger.debug('Unhandled event type', { component: 'billing', eventType: event.type });
            break;
    }
}
