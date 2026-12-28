/**
 * Billing, and the tamper-evident record (#3080).
 *
 * Seven paths, seven operations: the two Stripe-hosted handoffs, the billing
 * event log, both doors onto the tenant audit trail, its chain verification,
 * and the stock-ledger reconciliation.
 *
 * They sit together because of one shared property worth leading with.
 *
 * ── A FAILED INTEGRITY CHECK IS A 200, TWICE ──
 *
 * `GET /audit-log/verify` and `POST /admin/ledger-reconciliation` both answer
 * **200 with `valid: false`** when they find a break. That is deliberate: the
 * caller needs the payload to triage, and a 4xx or 5xx would give them a
 * status and no findings. The drift signal goes out of band — an audit entry
 * and the SLO metric whose `failure` outcome drives the
 * `AgLedgerReconciliationDrift` alert.
 *
 * So **a client that treats non-200 as "integrity problem" will never see
 * one.** Read `valid`, not the status. This is the inverse of the usual rule
 * on this API and the single most likely thing to get wrong here.
 *
 * ── `valid: true` DOES NOT MEAN EVERY ENTRY IS PROTECTED ──
 *
 * Two caveats on the chain verification, both load-bearing and neither
 * visible from the field name:
 *
 *  1. **`valid` is `breaks.length === 0`**, and `unhashedEntries` counts rows
 *     carrying no hash at all. An unhashed entry cannot break a chain because
 *     it is not in one — so `valid: true` with `unhashedEntries > 0` means
 *     "no break among the hashed entries", not "the trail is intact". Read
 *     both numbers.
 *  2. **`breaks` is CAPPED at ten and verification STOPS there.** It is a
 *     sample, not an inventory, so `breaks.length` is not the number of
 *     breaks — and `totalEntries` may be larger than what was actually
 *     walked. A client must not report "10 breaks" as a total.
 *
 * ── TWO DOORS ONTO THE SAME TENANT AUDIT LOG ──
 *
 * `/api/t/{tenantSlug}/audit-log` and the slug-less `/api/audit-log` call the
 * same usecase. The second is the legacy door and resolves its context
 * differently, and the difference is a security property rather than a
 * detail: **a slug-less route deliberately supports NO API-key
 * authentication**, because there is no `tenantSlug` in its params to compare
 * a key's tenant against — and an unchecked key context would silently
 * REPLACE the session's tenant and role.
 *
 * So a caller holding an `iflk_` key can read the tenant-scoped door and not
 * the legacy one. Prefer the tenant-scoped path; the legacy one is described
 * because it exists and answers, not because it should be used.
 *
 * ── THE AUDIT GATES SIT IN DIFFERENT PLACES, WITH DIFFERENT SHAPES ──
 *
 *   | operation | gate | where | refusal shape |
 *   |---|---|---|---|
 *   | `GET /audit-log` | `assertCanAudit` — AUDITOR or ADMIN | the USECASE | coded envelope |
 *   | `GET /audit-log/verify` | ADMIN only | the ROUTE | raw `{ error: "Forbidden: ADMIN role required" }` |
 *   | `POST /admin/ledger-reconciliation` | `admin.manage` | `requirePermission` | coded envelope |
 *
 * The middle one is the odd one out twice over: a stricter role than reading
 * the log, and a raw prose body rather than a code — so a client cannot switch
 * on it, and the sentence is English on a product whose users are
 * predominantly Bulgarian. Documented as it is.
 *
 * ── SELF-HOSTED MODE REFUSES BILLING WITH A CODE, NOT A CRASH ──
 *
 * With no `STRIPE_SECRET_KEY` the deployment resolves every tenant to
 * ENTERPRISE and there is no Stripe customer to create. Both handoffs
 * therefore answer **403 `BILLING_UNAVAILABLE`** carrying
 * `{ mode: "SELFHOSTED" }`, instead of the bare 500 the underlying
 * `getStripe()` would have thrown. A structured refusal is what lets the UI
 * say why rather than showing a generic failure.
 *
 * **Both handoffs return a URL to redirect a browser to, not a result.** The
 * work happens on Stripe's pages; nothing about the plan has changed when the
 * response arrives, and the change lands later through the webhook. A client
 * must not treat a 200 here as a completed purchase.
 *
 * And note where this surface CANNOT be used: App Store guideline 3.1.1 keeps
 * the native client from pointing anyone at external payment, so on iOS a
 * plan-limit refusal is a statement with no route out. These two operations
 * are web-only in practice.
 *
 * ── RECONCILIATION CHECKS TWO THINGS, AND THE SECOND IS NEWER ──
 *
 * `valid` is the hash chain. `balanceHealthy`, `driftCount` and
 * `negativeCount` are the BALANCE half — cached on-hand figures that have
 * drifted from the ledger, and lots whose on-hand went negative. A caller
 * reading only `valid` sees an intact chain over wrong numbers.
 *
 * It is rate-limited tighter than the default mutation tier, because a
 * reconciliation walks the whole chain and should not be hammered.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { CheckoutBody } from '@/app-layer/schemas/billing.schemas';

import { op, rawErrorResponses } from './helpers';

const TAGS = ['Billing'];
const AUDIT_TAGS = ['Audit'];

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm.' }),
});

const BILLING_UNAVAILABLE = {
    403: {
        description:
            'Either `admin.manage` is missing, or — code **`BILLING_UNAVAILABLE`**, with '
            + '`details.mode: "SELFHOSTED"` — this deployment has no `STRIPE_SECRET_KEY` '
            + 'and does not expose plan changes in-app. The second is a configuration '
            + 'fact, not a permission problem, and is reported as a code rather than the '
            + 'bare 500 the Stripe client would otherwise throw.',
    },
} as const;

const ChainBreak = z
    .object({
        entryId: z.string().optional(),
        occurredAt: z.string().datetime().optional().openapi({
            description: 'The entry\'s own timestamp, formatted UTC to milliseconds.',
        }),
        reason: z.string().optional(),
    })
    .passthrough()
    .openapi('AuditChainBreak');

export function registerBillingAuditPaths(registry: OpenAPIRegistry): void {
    // ── Stripe handoffs ──────────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/billing/checkout',
        operationId: 'createBillingCheckoutSession',
        summary: 'Start a plan purchase on Stripe',
        description:
            '**Returns a URL, not a result.** The purchase happens on Stripe\'s hosted '
            + 'page, so nothing about the plan has changed when this responds — the change '
            + 'arrives later through the webhook. Do not treat a 200 as a completed '
            + 'purchase, and do not read the plan back immediately.\n\n'
            + 'Only `PRO` and `ENTERPRISE` are accepted. `FREE` and `TRIAL` are not '
            + 'purchasable, and offering them would mint a session for a plan with no '
            + 'price.\n\n'
            + 'Creates the Stripe customer and the `BillingAccount` if they do not exist, '
            + 'so a first purchase needs no setup call.\n\n'
            + 'In self-hosted mode this is a coded 403 rather than a crash — see the '
            + 'response. And note App Store guideline 3.1.1: the native client may not '
            + 'point anyone at external payment, so this operation is web-only in '
            + 'practice.',
        tags: TAGS,
        params: TenantParams,
        body: CheckoutBody,
        success: {
            status: 200,
            description: 'A Stripe Checkout URL to send the browser to.',
            schema: z.object({
                url: z.string().openapi({
                    description:
                        "Stripe-hosted. Redirect the browser here; do not fetch it.",
                }),
            }),
        },
        extraResponses: { ...BILLING_UNAVAILABLE },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/billing/portal',
        operationId: 'createBillingPortalSession',
        summary: 'Open the Stripe billing portal',
        description:
            '**Takes no body**, deliberately: the portal is where a customer changes or '
            + 'cancels a plan, updates a card and reads invoices, so there is nothing for '
            + 'the caller to choose. Downgrades go through here rather than through '
            + 'checkout.\n\n'
            + 'Returns a URL on Stripe, with the same caveat as checkout — the response '
            + 'says a session was created, not that anything changed.\n\n'
            + 'This is also the destination a `PAST_DUE_RESTRICTED` refusal points a WEB '
            + 'client at, which is what makes that code distinguishable from a plan-limit '
            + 'refusal: different code, different destination. On the native client there '
            + 'is no destination, so there the distinction lives in the wording alone.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'A Stripe billing-portal URL.',
            schema: z.object({ url: z.string() }),
        },
        extraResponses: { ...BILLING_UNAVAILABLE },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/billing/events',
        operationId: 'listBillingEvents',
        summary: "The farm's billing event history",
        description:
            'What Stripe has told us about this farm, newest first — the record that '
            + 'explains why a plan or a status changed, including the '
            + '`invoice.payment_failed` events behind a `PAST_DUE` account.\n\n'
            + 'Note this is a read of RECEIVED events and not a live query against Stripe, '
            + 'so an event that never arrived is simply absent.\n\n'
            + 'Gated on `admin.manage`, like the two handoffs. Available in self-hosted '
            + 'mode — there are simply no events.',
        tags: TAGS,
        params: TenantParams,
        query: z.object({
            limit: z.coerce.number().int().optional().openapi({
                description: 'Defaults to 20, capped at 100.',
            }),
        }),
        success: {
            status: 200,
            description: 'Billing events.',
            schema: z.object({ events: z.array(z.unknown()) }),
        },
    });

    // ── The audit trail ──────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/audit-log',
        operationId: 'listTenantAuditLog',
        summary: "The farm's audit trail",
        description:
            'Returns the entries **BARE — a top-level array**, not wrapped in a key. '
            + 'Unusual on this API, and a client expecting `{ entries: … }` gets nothing.\n\n'
            + '**The gate is in the USECASE, not the route**: `assertCanAudit` admits '
            + 'AUDITOR or ADMIN, so the 403 arrives from a layer below the handler. There '
            + 'is no `requirePermission` on this path and that is not an omission — but it '
            + 'does mean the route reads as ungated.\n\n'
            + 'An entry carries `id`, `createdAt`, `userId`, `actorType`, `entity`, '
            + '`entityId`, `action`, `details`, `requestId` and `user` — not the row\'s '
            + 'structured payload columns.\n\n'
            + 'Entries are hash-chained and immutable. Use the `verify` sibling to check '
            + 'the chain rather than inferring integrity from a successful read.\n\n'
            + '`details` is resolved when read. On a member entry, `user <id>` is replaced '
            + 'by that member\'s current address, or by `(erased account)`. On any entry, '
            + '`contract <id>`, `file <id>` and `evidence <id>` are replaced by the '
            + 'counterparty, the file\'s name and the evidence\'s title, as they are now; '
            + 'a record that has been purged stays an id. Entries from before 2026-12-28 '
            + 'hold those names in their text. Nothing else in an entry is rewritten.',
        tags: AUDIT_TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The entries, as a bare array.',
            schema: z.array(z.unknown()),
        },
        extraResponses: {
            403: {
                description:
                    '`assertCanAudit` refused — AUDITOR or ADMIN is required. Raised by the '
                    + 'usecase, so it carries the coded envelope.',
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/audit-log/verify',
        operationId: 'verifyTenantAuditChain',
        summary: 'Verify the audit chain, and report breaks',
        description:
            '**A detected break is a 200 with `valid: false`, never an error status.** The '
            + 'caller needs the findings to triage, and a 4xx would give them a status and '
            + 'nothing to act on. Read `valid`, not the HTTP code.\n\n'
            + 'Two things `valid: true` does NOT mean:\n\n'
            + '  · **Every entry is protected.** `valid` is `breaks.length === 0`, and '
            + '`unhashedEntries` counts rows carrying no hash — which cannot break a chain '
            + 'because they are not in one. `valid: true` with `unhashedEntries > 0` means '
            + '"no break among the hashed entries". Read both.\n'
            + '  · **`breaks` is complete.** Verification STOPS after ten, so `breaks` is a '
            + 'sample and `breaks.length` is not a count of breaks. Do not report it as a '
            + 'total.\n\n'
            + '**Requires ADMIN — stricter than reading the log**, which AUDITOR can do. '
            + 'And the refusal is a RAW `{ "error": "Forbidden: ADMIN role required" }` '
            + 'rather than the coded envelope, so a client cannot switch on it. Both are '
            + 'documented as they are rather than as they should be.\n\n'
            + '`from` and `to` narrow the window; omitting them verifies everything the '
            + 'cap allows. Limited to 6 calls a minute per farm, since each one reads the '
            + 'whole window.',
        tags: AUDIT_TAGS,
        params: TenantParams,
        query: z.object({
            from: z.string().optional().openapi({ description: 'Start of the window.' }),
            to: z.string().optional().openapi({ description: 'End of the window.' }),
        }),
        success: {
            status: 200,
            description:
                'The verification result — **including when it FAILED**. Check `valid`.',
            schema: z
                .object({
                    tenantId: z.string(),
                    tenantName: z.string().optional(),
                    totalEntries: z.number().int().openapi({
                        description:
                            'Entries in the window. May exceed what was walked, because '
                            + 'verification stops at the tenth break.',
                    }),
                    hashedEntries: z.number().int(),
                    unhashedEntries: z.number().int().openapi({
                        description:
                            '**Entries with NO hash — not verifiable at all.** They cannot '
                            + 'break the chain and are not protected by it, so a non-zero value '
                            + 'qualifies `valid`.',
                    }),
                    valid: z.boolean().openapi({
                        description:
                            '`breaks.length === 0` over the HASHED entries. Not a statement '
                            + 'about `unhashedEntries`.',
                    }),
                    breaks: z.array(ChainBreak).openapi({
                        description:
                            'CAPPED AT TEN, and verification stops there — a sample, not an '
                            + 'inventory.',
                    }),
                    verifiedAt: z.string().datetime(),
                    durationMs: z.number().int(),
                })
                .openapi('AuditChainVerification'),
        },
        extraResponses: {
            // RAW, not the envelope — and declared through `rawErrorResponses`
            // so the document says so rather than promising a `code` this
            // route does not send. `tenant-routes-use-coded-errors` caught the
            // first draft claiming an envelope here, which is exactly its job:
            // a bare body must never contradict the spec.
            ...rawErrorResponses({
                403:
                    'ADMIN is required — STRICTER than reading the log, which AUDITOR can '
                    + 'do. The body is a bare `{ "error": "Forbidden: ADMIN role required" }`: '
                    + 'no `code` to switch on, and the sentence is English prose on a '
                    + 'product whose operators are predominantly Bulgarian. Documented as it '
                    + 'is, not as it should be.',
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/audit-log',
        operationId: 'listAuditLogLegacy',
        summary: 'The audit trail, without a farm in the path (legacy)',
        description:
            '**The legacy twin of `/api/t/{tenantSlug}/audit-log`**, calling the same '
            + 'usecase with a context resolved from the session instead of the path.\n\n'
            + '**It deliberately supports NO API-key authentication**, and that is a '
            + 'security property rather than a gap: a slug-less route has no `tenantSlug` '
            + 'to compare a key\'s tenant against, so an unchecked key context would '
            + 'silently REPLACE the session\'s tenant and role. A caller holding an '
            + '`iflk_` key can read the tenant-scoped door and not this one.\n\n'
            + 'Prefer the tenant-scoped path. This is described because it exists and '
            + 'answers — the inventory is an append-only ledger and a path cannot leave '
            + 'this API silently — not because it should be used.\n\n'
            + 'Same gate as its twin (`assertCanAudit`, in the usecase) and the same bare '
            + 'array response.',
        tags: AUDIT_TAGS,
        success: {
            status: 200,
            description: 'The entries, as a bare array.',
            schema: z.array(z.unknown()),
        },
        extraResponses: {
            403: { description: '`assertCanAudit` refused — AUDITOR or ADMIN required.' },
        },
    });

    // ── Ledger reconciliation ────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/ledger-reconciliation',
        operationId: 'reconcileStockLedger',
        summary: 'Walk the stock ledger and report drift',
        description:
            '**A detected break is a 200 report, not an error** — the caller needs the '
            + 'payload to triage. The signal goes out of band: the run writes '
            + '`LEDGER_RECONCILIATION_RUN` to the audit log and emits the `ag.operation` '
            + 'SLO metric whose `failure` outcome drives the `AgLedgerReconciliationDrift` '
            + 'alert. So a client polling this will not be told by the status code, and an '
            + 'operator is told by the alert rather than by a caller noticing.\n\n'
            + '**It checks TWO things and the balance half is easy to miss.** `valid` is '
            + 'the hash chain. `balanceHealthy`, `driftCount` and `negativeCount` are '
            + 'cached on-hand figures that have drifted from the ledger, and lots whose '
            + 'on-hand went negative. A caller reading only `valid` sees an intact chain '
            + 'over wrong numbers.\n\n'
            + 'A negative lot does NOT fail the metric or raise the alert: the farm used a '
            + 'product before entering its delivery. A broken chain or a drifted figure does.\n\n'
            + 'Rate-limited tighter than the default mutation tier, because a '
            + 'reconciliation walks the whole chain and should not be hammered. '
            + '`admin.manage` — the same tier as key rotation, because it is an '
            + 'operator-driven fleet-integrity operation rather than a farm task.',
        tags: AUDIT_TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description:
                'The reconciliation report — **including when it found a break**. Check '
                + '`valid` AND `balanceHealthy`.',
            schema: z
                .object({
                    tenantId: z.string(),
                    valid: z.boolean().openapi({
                        description: 'The hash chain only. Says nothing about the balances.',
                    }),
                    totalEntries: z.number().int(),
                    firstBreakAt: z.number().int().nullable().openapi({
                        description:
                            '**A chain INDEX, not a timestamp** — despite the `At` suffix, '
                            + 'which conventionally means a time everywhere else on this API. '
                            + 'It is the position of the first mismatching entry in the walk, '
                            + 'and the message the run logs reads "drift at entry <n>". Null '
                            + 'when `valid`, and only the FIRST break is reported — there is no '
                            + 'field carrying the rest.\n\n'
                            + 'I typed this as a string in the first draft of this document, '
                            + 'which is what a reader would assume from the name. The '
                            + 'timestamp-format guard flagged it as a missing `format` — a '
                            + 'FALSE finding, since it is not a timestamp — and chasing that '
                            + 'false finding is what surfaced the wrong type.',
                    }),
                    firstBreakId: z.string().nullable(),
                    balanceHealthy: z.boolean().openapi({
                        description:
                            'The other half. False means cached on-hand figures disagree with '
                            + 'the ledger, or a lot went negative — with an intact chain.',
                    }),
                    lotsChecked: z.number().int(),
                    driftCount: z.number().int().openapi({
                        description: 'Lots whose cached on-hand disagrees with the ledger.',
                    }),
                    negativeCount: z.number().int().openapi({
                        description: 'Lots whose on-hand went negative: more was used than was received, usually '
                            + 'a delivery that has not been entered. Reported, never paged.',
                    }),
                })
                .openapi('LedgerReconciliationReport'),
        },
        extraResponses: {
            429: {
                description:
                    'Rate limited tighter than the default mutation tier — this walks the '
                    + 'whole chain.',
            },
        },
    });
}
