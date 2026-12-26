/**
 * GAP-18 — Plan-entitlement evaluation and enforcement.
 *
 * The full operator + developer runbook is in `docs/billing.md`.
 * This docblock is the inline summary; deviations from it should
 * be reflected in both places.
 *
 * Two responsibilities:
 *
 *   1. Decide what plan a tenant is currently entitled to. The
 *      decision branches on billing mode:
 *
 *        • SAAS mode      — STRIPE_SECRET_KEY is configured, so
 *                            the deployment is the hosted product.
 *                            The effective plan is read from
 *                            `BillingAccount.plan` (FREE/TRIAL/PRO/
 *                            ENTERPRISE). A tenant with no
 *                            BillingAccount row is treated as FREE
 *                            — that's the safe default for a SaaS
 *                            tenant that hasn't started a subscription.
 *
 *        • SELFHOSTED mode — STRIPE_SECRET_KEY is NOT configured,
 *                            so the deployment is on-prem / OSS.
 *                            Every tenant resolves to ENTERPRISE
 *                            (unlimited, except the two resources
 *                            `getLimit` caps in this mode: AI tokens
 *                            and ACTIVE exchange listings). Self-hosted customers
 *                            paid for the right to run the software;
 *                            they did not buy a SaaS subscription.
 *
 *      The mode decision is deterministic per process — read once
 *      at module load, no per-request env scan. There is no
 *      runtime flip; restart the process to change modes.
 *
 *   2. Enforce per-plan resource limits at the mutation boundary.
 *      `assertWithinLimit(ctx, resource)` throws a typed
 *      `forbidden(...)` error when the tenant has reached the
 *      cap for `resource` under its effective plan. Reusable —
 *      adding a new gated resource is one entry in `PLAN_LIMITS`,
 *      one `switch` arm in `getCurrentCount`, and one
 *      `assertWithinLimit` call at the create site.
 *
 * NON-GOALS in this module:
 *   • UI gating — the UI is welcome to render upgrade CTAs derived
 *     from the same evaluation, but enforcement must live behind
 *     the API. The UI is advisory; this layer is authoritative.
 *   • Stripe checkout / portal logic — that lives in `src/lib/stripe.ts`.
 *   • Subscription lifecycle hooks — those live in the webhook
 *     handler and write `BillingAccount.plan`. This module READS
 *     that value; it does not write it. Status (CANCELED, PAST_DUE,
 *     …) is also intentionally NOT factored in here — second-
 *     guessing the webhook would race with it and produce confusing
 *     user-facing failures.
 */
import { env } from '@/env';
import type { RequestContext } from '@/app-layer/types';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { codedForbidden, forbidden } from '@/lib/errors/types';
import type { BillingStatus } from '@prisma/client';
import {
    isCapabilityRestricted,
    resolvePastDueState,
    PAST_DUE_GRACE_DAYS,
    type PastDueState,
    type RestrictedCapability,
} from '@/lib/billing/past-due';

/**
 * Run `cb` inside the caller's OPEN transaction when it supplied one, else
 * open a fresh tenant-bound transaction.
 *
 * The `tx` path exists so a create-site can put the quota COUNT and the
 * INSERT in a single transaction. Without it the count committed and released
 * before the insert began, so two concurrent creates on a tenant sitting at
 * limit-1 both read `current = limit - 1`, both passed, and both wrote — the
 * cap was advisory under exactly the concurrency it is meant to stop. Passing
 * the caller's `tx` also avoids the second, nested pool checkout that calling
 * `runInTenantContext` from inside a transaction would cause.
 */
function runIn<T>(
    ctx: Pick<RequestContext, 'tenantId'>,
    tx: PrismaTx | undefined,
    cb: (db: PrismaTx) => Promise<T>,
): Promise<T> {
    if (tx) return cb(tx);
    // A bare `{ tenantId }` is accepted only alongside an open transaction —
    // the overloads on the exported functions say so at compile time; this is
    // the runtime half. Provisioning paths (invite redemption, SCIM, SSO JIT,
    // #3183) have no request principal to bind a fresh tenant context to.
    if (!isFullContext(ctx)) {
        throw new Error('entitlements: a tenant-only scope needs an open transaction');
    }
    return runInTenantContext(ctx, cb);
}

function requireTx(tx: PrismaTx | undefined): PrismaTx {
    if (!tx) throw new Error('entitlements: a tenant-only scope needs an open transaction');
    return tx;
}

function isFullContext(ctx: Pick<RequestContext, 'tenantId'>): ctx is RequestContext {
    return 'userId' in ctx && 'role' in ctx;
}

// ─── Types ───────────────────────────────────────────────────────

/**
 * The four plans recognised by the codebase. Mirrors the Prisma
 * `BillingPlan` enum but expressed as a TypeScript string union so
 * the entitlement code does not need a runtime dependency on the
 * generated Prisma client (lets unit tests run without Prisma init).
 */
export type Plan = 'FREE' | 'TRIAL' | 'PRO' | 'ENTERPRISE';

/**
 * Operating modes — derived from environment, not stored.
 */
export type BillingMode = 'SAAS' | 'SELFHOSTED';

/**
 * Resources that have a per-plan numeric cap. Adding a new entry
 * here implies (a) updating PLAN_LIMITS and (b) calling
 * `assertWithinLimit(ctx, '<resource>')` at the resource's create
 * site.
 */
export type GatedResource =
    | 'user'
    | 'location'
    | 'ai_tokens'
    | 'exchange_listing';

/**
 * Numeric cap by (plan, resource). `null` means unlimited.
 *
 * Re-keyed for the agriculture product: the two resources that
 * meaningfully separate a startup farmer (FREE / "simple mode") from a
 * large grain producer (ENTERPRISE) are TEAM SIZE (`user`) and the
 * number of FARMS/FIELDS (`location`). FREE gets a single-operator,
 * few-fields budget; the working tiers lift it; ENTERPRISE is
 * unlimited.
 *
 * TRIAL inherits PRO — a paying-customer-on-trial gets the full
 * working surface, not an artificially constrained one.
 */
//
// `ai_tokens` is a MONTHLY (current-UTC-month) cap on total AI tokens
// consumed across all completions — the abuse/cost guardrail. Unlike the
// other resources (pure row counts), it is a SUM over a time window. The
// caps are sized for a working farm: FREE is a "try it out" budget
// (~50k tokens ≈ a few dozen copilot turns), TRIAL/PRO get a generous
// working budget, ENTERPRISE is unlimited. Per-request size is separately
// capped by the route's `maxTokens`; this is the cumulative monthly cap.
// `exchange_listing` caps the number of ACTIVE marketplace listings a tenant
// may hold open at once. It is the real spam control for the Exchange, since
// the EXCHANGE module itself is available on the FREE plan (MODULE_MIN_PLAN):
// a small FREE budget keeps a single tenant from flooding the shared feed,
// while working tiers lift it and ENTERPRISE is unlimited in SaaS mode. The
// self-hosted ceiling is in `getLimit`, because there the plan never varies.
const PLAN_LIMITS: Record<Plan, Record<GatedResource, number | null>> = {
    FREE: { user: 3, location: 5, ai_tokens: 50_000, exchange_listing: 5 },
    TRIAL: { user: 25, location: 50, ai_tokens: 1_000_000, exchange_listing: 50 },
    PRO: { user: 25, location: 50, ai_tokens: 5_000_000, exchange_listing: 50 },
    ENTERPRISE: { user: null, location: null, ai_tokens: null, exchange_listing: null },
};

// ─── Mode decision ───────────────────────────────────────────────

/**
 * Read once at module load — billing mode does not change at
 * runtime (you'd have to restart the process to flip it).
 */
const BILLING_MODE: BillingMode = process.env.STRIPE_SECRET_KEY
    ? 'SAAS'
    : 'SELFHOSTED';

export function getBillingMode(): BillingMode {
    return BILLING_MODE;
}

// ─── Plan resolution ─────────────────────────────────────────────

/**
 * The effective plan for a tenant. Always one of the Plan values
 * — never null, never undefined.
 *
 *   • SELFHOSTED → ENTERPRISE (`getLimit` still bounds two resources).
 *   • SAAS without a BillingAccount row → FREE (the tenant exists
 *     but has not started a paid subscription).
 *   • SAAS with a BillingAccount row → row's `plan`.
 *
 * Status (CANCELED, PAST_DUE, …) is STILL NOT ENFORCED HERE, and the
 * reasoning is unchanged: a CANCELED PRO tenant resolves to PRO until the
 * subscription end date, the webhook downgrades the row to FREE when the
 * period ends, and second-guessing that here would race the webhook and
 * produce confusing user-facing failures.
 *
 * PAST_DUE is now enforced, but NOT as a plan — see `assertNotPastDueRestricted`
 * and `src/lib/billing/past-due.ts` (#1325). It withholds a named list of
 * CAPABILITIES after a 14-day grace and leaves `plan` alone, precisely so this
 * function keeps answering the question it is for. Pushing a failing tenant
 * onto FREE here was the first design and is wrong: FREE is a set of COUNT
 * limits, so a tenant would be told it has too many users while still browsing
 * the exchange, and somebody would have to decide what happens to the 4th user
 * who already exists.
 */
export async function getEffectivePlan(ctx: RequestContext, tx?: PrismaTx): Promise<Plan>;
export async function getEffectivePlan(ctx: Pick<RequestContext, 'tenantId'>, tx: PrismaTx): Promise<Plan>;
export async function getEffectivePlan(
    ctx: Pick<RequestContext, 'tenantId'>,
    /** Reuse an OPEN transaction instead of opening a second one — see
     *  {@link assertWithinLimit}. */
    tx?: PrismaTx,
): Promise<Plan> {
    if (BILLING_MODE === 'SELFHOSTED') return 'ENTERPRISE';

    return runIn(ctx, tx, async (db) => {
        // BillingAccount is global (not RLS-scoped) so a runtime
        // tenant context is not strictly required — but using
        // runInTenantContext keeps the function signature uniform
        // with the rest of the data layer.

        const account = await db.billingAccount.findUnique({
            where: { tenantId: ctx.tenantId },
            select: { plan: true },
        });
        return ((account?.plan ?? 'FREE') as Plan);
    });
}

// ─── PAST_DUE grace enforcement (#1325) ──────────────────────────

/**
 * Refuse a capability the owner's 14-day PAST_DUE ruling withholds.
 *
 * Call this at the same places `assertWithinLimit` is called — the mutation
 * boundary — and at the two surfaces that close entirely. It is separate from
 * `assertWithinLimit` on purpose: that one answers "have you got room on your
 * plan", this one answers "is your account in good standing", and collapsing
 * them would make a payment problem report itself as a plan limit and send the
 * user to an upgrade page that cannot fix it.
 *
 * Self-hosted deployments are never restricted — there is no payment to fail.
 *
 * The failure is a 403 carrying the CODE `PAST_DUE_RESTRICTED` in `code`, not
 * in `message` — the #1388 / #1405 convention. A client switches on it and
 * routes to the billing PORTAL, which is a different destination from
 * `plan_limit_exceeded`'s plan picker; a tenant sent to the wrong one cannot
 * get out.
 *
 * **Deliberately NOT a `forbidden()` with an English sentence**, which is what
 * the sibling `plan_limit_exceeded` and `ai_budget_exceeded` throws still are
 * and what the `no-server-authored-user-copy` ratchet is counting down. The
 * user-facing sentences live in `billing.pastDue.*` in BOTH locales, so the
 * reader's language decides which they see; a message authored here would
 * reach a Bulgarian farmer in English. `capability` rides in `params` so the
 * code stays switchable while the detail is still available to a log.
 */
export async function assertNotPastDueRestricted(
    ctx: RequestContext,
    capability: RestrictedCapability,
    tx?: PrismaTx,
): Promise<void> {
    if (BILLING_MODE === 'SELFHOSTED') return;

    const facts = await runIn(ctx, tx, (db) =>
        db.billingAccount.findUnique({
            where: { tenantId: ctx.tenantId },
            select: { status: true, pastDueSince: true },
        }),
    );
    refuseIfRestricted(facts, capability);
}

/**
 * The same gate for a caller that holds a tenant id and no `RequestContext`.
 *
 * `ingestUploadedFile` needs it, and so do four other paths — this had ONE
 * call site until #2030, and the three places that justified that (here,
 * CLAUDE.md, and `ingest.ts`) all asserted a choke point the code did not
 * have. Measured 2026-10-23: two of six byte-writing paths reached
 * `ingestUploadedFile`. It is now called from all five, and §5 of
 * `past-due-capability-coverage` derives its population from who calls
 * `FileRepository.markStored`, so a sixth surface fails the build rather than
 * inheriting a claim.
 *
 * `BillingAccount` is not RLS-scoped, so reading it on the global client is
 * correct rather than a shortcut.
 */
export async function assertTenantNotPastDueRestricted(
    tenantId: string,
    capability: RestrictedCapability,
): Promise<void> {
    if (BILLING_MODE === 'SELFHOSTED') return;

    // LAZY import, not a module-scope one. `entitlements` is imported by
    // usecases all over `src/app-layer`, and pulling `@/lib/prisma` into its
    // module graph makes every suite that partially mocks
    // `@/lib/db/rls-middleware` fail to load — measured: two exchange suites
    // died on `withRlsTripwireExtension is not a function` the moment the
    // top-level import landed. Same reasoning as `src/auth.ts`'s lazy
    // `resolveBearerSession`.
    const { prisma } = await import('@/lib/prisma');
    const facts = await prisma.billingAccount.findUnique({
        where: { tenantId },
        select: { status: true, pastDueSince: true },
    });
    refuseIfRestricted(facts, capability);
}

/** One refusal, so the two entry points cannot word it differently. */
function refuseIfRestricted(
    facts: { status: BillingStatus; pastDueSince: Date | null } | null,
    capability: RestrictedCapability,
): void {
    if (!isCapabilityRestricted(facts, capability)) return;

    throw codedForbidden('PAST_DUE_RESTRICTED', 'Account payment is outstanding.', {
        capability,
        graceDays: String(PAST_DUE_GRACE_DAYS),
    });
}

/**
 * The state a page needs to render the restriction banner.
 *
 * Returns the not-past-due state for self-hosted deployments and for tenants
 * with no billing row, so a caller never has to special-case either.
 */
export async function getPastDueState(
    ctx: RequestContext,
    tx?: PrismaTx,
): Promise<PastDueState> {
    if (BILLING_MODE === 'SELFHOSTED') return resolvePastDueState(null);

    const facts = await runIn(ctx, tx, (db) =>
        db.billingAccount.findUnique({
            where: { tenantId: ctx.tenantId },
            select: { status: true, pastDueSince: true },
        }),
    );
    return resolvePastDueState(facts);
}

// ─── AI model-tier gating ────────────────────────────────────────

/**
 * Ordered AI capability tiers, cheapest → most capable. The routing
 * policy (`src/app-layer/ai/routing.ts`) maps a TASK to one of these,
 * and `assertAiTierAllowed` gates the tier against the tenant's plan
 * so a FREE tenant cannot route a task to an Opus-class model.
 *
 * The order is load-bearing: `AI_TIER_ORDER.indexOf(tier)` is the
 * comparison key for the plan ceiling below.
 */
export type AiTier = 'cheap' | 'standard' | 'premium';

export const AI_TIER_ORDER: readonly AiTier[] = ['cheap', 'standard', 'premium'];

/**
 * The most capable AI tier each plan may use. FREE is capped at the
 * cheap/fast tier (Haiku / Groq); paid tiers unlock the premium
 * reasoning tier (Sonnet / Opus). TRIAL inherits PRO, mirroring the
 * resource-limit table.
 */
const PLAN_AI_TIER_CEILING: Record<Plan, AiTier> = {
    FREE: 'cheap',
    TRIAL: 'premium',
    PRO: 'premium',
    ENTERPRISE: 'premium',
};

export function getAiTierCeiling(plan: Plan): AiTier {
    return PLAN_AI_TIER_CEILING[plan];
}

/**
 * Throws `forbidden(...)` if the tenant's plan does not permit the
 * requested AI `tier`. Higher tiers require higher plans. The thrown
 * error embeds `ai_tier_not_allowed` + plan + tier so the surface can
 * render an upgrade CTA, consistent with `assertWithinLimit`.
 */
export async function assertAiTierAllowed(
    ctx: RequestContext,
    tier: AiTier,
): Promise<void> {
    const plan = await getEffectivePlan(ctx);
    const ceiling = PLAN_AI_TIER_CEILING[plan];
    if (AI_TIER_ORDER.indexOf(tier) > AI_TIER_ORDER.indexOf(ceiling)) {
        throw codedForbidden(
            'AI_TIER_NOT_ALLOWED',
            `${plan} plan allows the "${ceiling}" AI tier at most; ` +
                `the "${tier}" tier requires a higher plan.`,
            { plan, tier, ceiling },
        );
    }
}

// ─── Limit lookup ────────────────────────────────────────────────

/**
 * The SELF-HOSTED monthly AI token ceiling, when `AI_MONTHLY_TOKEN_CAP` is
 * unset — #2666, owner decision 2026-11-01.
 *
 * One million, derived rather than rounded: measured in production, one
 * answered assistant question is ~2,300 tokens (~1.5 US cents on
 * `claude-sonnet-4-6`), so this is ~435 questions or ~$6.50 per tenant per
 * month. A farm asking ten questions a day uses ~690k, so the default sits
 * above ordinary use with headroom and still bounds a runaway.
 */
const DEFAULT_SELFHOSTED_AI_TOKEN_CAP = 1_000_000;

/**
 * The SELF-HOSTED ceiling on ACTIVE exchange listings per farm, when
 * `EXCHANGE_MAX_ACTIVE_LISTINGS` is unset.
 *
 * The marketplace feed is shared by every farm on the deployment, and in
 * self-hosted mode every farm resolves to ENTERPRISE, so the per-plan quota
 * bounded nobody and the per-minute create limit was the only bound. One
 * hundred is twice what a paying PRO farm may hold open, and far above what a
 * working farm offers at once.
 */
const DEFAULT_SELFHOSTED_ACTIVE_LISTING_CAP = 100;

/**
 * The limit for a (plan, resource) pair.
 *
 * ## Two pairs depend on the MODE, and the reason is a ladder inversion
 *
 * `ENTERPRISE.ai_tokens` is `null` in the table because in SaaS mode
 * ENTERPRISE is the TOP paid tier: TRIAL already allows 1,000,000 and PRO
 * 5,000,000, so a flat ENTERPRISE cap of a million would make the most
 * expensive plan stingier than a cheaper one. That is not a tuning question — it
 * is the ladder upside down, and it would bill somebody for less.
 *
 * In SELF-HOSTED mode there is no ladder to invert: `getEffectivePlan`
 * returns ENTERPRISE unconditionally, so FREE/TRIAL/PRO are unreachable and
 * "ENTERPRISE" means "every tenant" rather than "the top tier". A ceiling
 * there is the only ceiling there is — #2666 is exactly that the declared
 * caps bind nobody.
 *
 * So the cap applies in SELF-HOSTED only, and `AI_MONTHLY_TOKEN_CAP` is the
 * operator's lever. That lever is the other half of the decision: without it
 * a deployment that hit the ceiling mid-month could only recover by editing
 * this file and rebuilding the image — the same bricking shape
 * `assertAiBudget`'s own docblock warns about for the verification gate, just
 * delayed by a month. Read per call rather than captured at module load, so a
 * restart is enough.
 *
 * It is a BOUND either way: an unset variable means the default above, never
 * unlimited. That is the point of #2666.
 *
 * `ENTERPRISE.exchange_listing` follows the same shape for the same two
 * reasons, with `EXCHANGE_MAX_ACTIVE_LISTINGS` as its lever.
 */
export function getLimit(plan: Plan, resource: GatedResource): number | null {
    if (plan === 'ENTERPRISE' && resource === 'ai_tokens' && BILLING_MODE === 'SELFHOSTED') {
        return env.AI_MONTHLY_TOKEN_CAP ?? DEFAULT_SELFHOSTED_AI_TOKEN_CAP;
    }
    if (plan === 'ENTERPRISE' && resource === 'exchange_listing' && BILLING_MODE === 'SELFHOSTED') {
        return env.EXCHANGE_MAX_ACTIVE_LISTINGS ?? DEFAULT_SELFHOSTED_ACTIVE_LISTING_CAP;
    }
    return PLAN_LIMITS[plan][resource];
}

/**
 * SUM of AI tokens this tenant has consumed in the current UTC month —
 * the windowed quantity behind the `ai_tokens` budget. Exported so the
 * AI budget helper (`src/app-layer/ai/budget.ts`) can report
 * used/remaining without duplicating the month-window aggregate.
 */
export async function getAiTokensUsedThisMonth(ctx: RequestContext): Promise<number> {
    return getCurrentCount(ctx, 'ai_tokens');
}

/**
 * The current count of `resource` for the tenant — used by the
 * limit assertion. Soft-deleted rows are excluded so a tenant that
 * deleted some locations can immediately create new ones again.
 */
async function getCurrentCount(
    ctx: Pick<RequestContext, 'tenantId'>,
    resource: GatedResource,
    tx?: PrismaTx,
): Promise<number> {
    return runIn(ctx, tx, async (db) => {
        switch (resource) {
            case 'user':
                // Active team members (the seats the plan pays for).
                // An erased sole owner's row stays ACTIVE (last-OWNER trigger)
                // but is nobody: it holds no seat.
                return db.tenantMembership.count({
                    where: { tenantId: ctx.tenantId, status: 'ACTIVE', user: { pseudonymisedAt: null } },
                });
            case 'location':
                // ANY non-deleted Location row — farms/fields AND grain
                // bins/stores, which are the same table distinguished by
                // `kind`. Both creation paths (`createLocation`,
                // `createBin`) gate on this one cap, so the count and the
                // gate agree.
                return db.location.count({
                    where: { tenantId: ctx.tenantId, deletedAt: null },
                });
            case 'exchange_listing':
                // ACTIVE marketplace listings owned by this tenant.
                // ExchangeListing is a GLOBAL table (no tenantId / no RLS —
                // see prisma/schema/exchange.prisma), so scope explicitly by
                // sellerTenantId; only ACTIVE rows count against the quota
                // (WITHDRAWN / FULFILLED / EXPIRED free up the budget).
                return db.exchangeListing.count({
                    where: { sellerTenantId: ctx.tenantId, status: 'ACTIVE' },
                });
            case 'ai_tokens': {
                // SUM of total tokens consumed this calendar month (UTC).
                // Unlike the other resources this is a windowed aggregate,
                // not a row count — the AI budget resets monthly.
                const now = new Date();
                const monthStart = new Date(
                    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
                );
                const agg = await db.aiUsageEvent.aggregate({
                    _sum: { totalTokens: true },
                    where: {
                        tenantId: ctx.tenantId,
                        createdAt: { gte: monthStart },
                    },
                });
                return agg._sum.totalTokens ?? 0;
            }
            default: {
                // Exhaustive — TypeScript flags any new GatedResource
                // value that isn't handled above.
                const _exhaustive: never = resource;
                return _exhaustive;
            }
        }
    });
}

// ─── Enforcement ─────────────────────────────────────────────────

/**
 * Throws `forbidden(...)` if the tenant cannot create one more
 * `resource` under its effective plan. Call BEFORE the
 * `db.<resource>.create({...})` line.
 *
 * The thrown error is the same `ForbiddenError` shape used by the
 * rest of the codebase, so `withApiErrorHandling` surfaces it as a
 * 403 without any new error-type plumbing. It carries the CODE
 * `PLAN_LIMIT_EXCEEDED` with plan + resource + limit + current in
 * `params`, and the message no longer begins with a
 * `plan_limit_exceeded:` prefix (#1677/#1679) — switch on the code.
 *
 * This docblock described the prefix as the identifier until
 * 2026-10-14, two releases after it was removed, and that sentence
 * is why a reader grepping for the code concluded the refusal was
 * still prose-only. A client holding a string match on the old
 * prefix can delete it.
 *
 * Pass `tx` — the transaction the create itself runs in. That makes the cap
 * exact: the check takes a transaction-scoped advisory lock per
 * (tenant, resource) before it counts, so a second create waits for the first
 * to commit and then counts its row. Sharing the transaction alone was not
 * enough, because under READ COMMITTED (Postgres' default) two open
 * transactions do not see each other's uncommitted rows. Call it before any
 * `logEvent` in the same transaction, so every path takes this lock ahead of
 * the audit chain's. Without `tx` the check is advisory: there is no
 * transaction for the lock to outlive the count in.
 */
export async function assertWithinLimit(
    ctx: RequestContext,
    resource: GatedResource,
    tx?: PrismaTx,
): Promise<void>;
/** A tenant-only scope, for provisioning paths with no request principal
 *  (#3183). Requires the caller's open transaction. */
export async function assertWithinLimit(
    ctx: Pick<RequestContext, 'tenantId'>,
    resource: GatedResource,
    tx: PrismaTx,
): Promise<void>;
export async function assertWithinLimit(
    ctx: Pick<RequestContext, 'tenantId'>,
    resource: GatedResource,
    tx?: PrismaTx,
): Promise<void> {
    const plan = isFullContext(ctx)
        ? await getEffectivePlan(ctx, tx)
        : await getEffectivePlan(ctx, requireTx(tx));
    const limit = getLimit(plan, resource);
    if (limit === null) return; // unlimited — nothing to serialise either

    if (tx) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${ctx.tenantId}:plan-limit:${resource}`}))`;
    }

    const current = await getCurrentCount(ctx, resource, tx);
    if (current >= limit) {
        // Surface as `forbidden` so `withApiErrorHandling` returns
        // 403. The message embeds plan + resource + limit so the
        // billing UI can parse it into an "Upgrade" CTA without
        // adding a new error type / shape to the API contract.
        throw codedForbidden(
            'PLAN_LIMIT_EXCEEDED',
            `${plan} plan allows ${limit} ${resource}(s); ` +
                `tenant currently has ${current}.`,
            // Counts and names only — no personal data ever goes in `params`.
            { plan, resource, limit: String(limit), current: String(current) },
        );
    }
}
