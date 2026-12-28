/**
 * Contract Delivery-Window Sweep (grain fulfilment)
 *
 * Daily cross-tenant sweep: for every ACTIVE grain contract whose
 * delivery window is closing or has already closed, fire a
 * CONTRACT_DELIVERY_DUE notification to the tenant's active OWNER/ADMIN
 * members so the grain moves — or the contract is renegotiated — before
 * it becomes a default.
 *
 * Before this job, `deliveryStart` / `deliveryEnd` were write-only
 * decoration: the form captured them, the list printed the start date,
 * and nothing ever asked whether a window had run out. The
 * `[tenantId, deliveryStart]` index backed no query at all.
 *
 * ## Scope: ACTIVE only
 *
 * Mirrors `deriveContractWindowState`, which the list badge uses — the
 * badge on screen and the notification in the bell come from the SAME
 * predicate, so they cannot disagree. DRAFT is unsigned, CANCELLED is
 * void, and DELIVERED / SETTLED are already fulfilled; flagging any of
 * them would train operators to ignore the signal.
 *
 * ## Dedupe: one alert per phase, not per day
 *
 * The key buckets on (contract, recipient, deliveryEnd, phase) where
 * phase is `closing` or `overdue`. A contract therefore alerts at most
 * twice — once as the window approaches, once when it lapses — instead
 * of every morning for a month. Moving the delivery date mints a fresh
 * bucket, which is correct: a renegotiated window is a new deadline.
 *
 * ## The phone hears about `closing`, not `overdue`
 *
 * The rows a run writes for a period about to END also become ONE push per
 * person per farm (`sweep-push`; owner, #2929, 2026-12-28). A period already
 * over stays in «Известия» only: it was not among the three the owner named.
 *
 * The message carries the OUTSTANDING tonnage (from the GrainDelivery
 * ledger), because "your window closes in 3 days" is far less useful
 * than "300 t of 500 t still to deliver by Friday".
 *
 * Reads/writes use the privileged worker prisma connection
 * (cross-tenant, same pattern as `lease-expiry-sweep`). The
 * `[tenantId, status, deliveryEnd]` index on Contract backs the window
 * scan.
 *
 * Schedule: daily at 07:30 UTC (see schedules.ts)
 *
 * @module app-layer/jobs/contract-delivery-window-sweep
 */
import { Prisma } from '@prisma/client';
import prisma from '@/lib/prisma';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import { publishFreshNotifications } from '@/app-layer/notifications/publish-fresh';
import { queueSweepPushes, type SweptRow } from '@/app-layer/notifications/sweep-push';
import { newRowId, rowsWrittenBy } from '@/app-layer/notifications/rows-written';
import { CLOSING_SOON_DAYS, daysUntil } from '@/lib/grain/contract-window';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import type { Locale } from '@/lib/i18n/locales';
import type { JobRunResult } from './types';
import { RELATED_READ_CAP, scanPerFarm, warnIfReadCapped } from './per-farm-scan';

export interface ContractDeliveryWindowSweepOptions {
    /** Restrict the sweep to a single tenant (default: all tenants). */
    tenantId?: string;
    /** Reminder window in days before deliveryEnd (default 14). */
    withinDays?: number;
    /** Injectable clock for deterministic tests. */
    now?: Date;
}

export interface ContractDeliveryWindowSweepResult {
    result: JobRunResult;
    /** Contracts inside the alerting window (approaching or overdue). */
    flagged: number;
    notified: number;
}

const DEFAULT_WITHIN_DAYS = CLOSING_SOON_DAYS;

/** How far back to keep nagging about a lapsed window. Past this the
 *  contract needs a human decision, not another notification. */
const OVERDUE_LOOKBACK_DAYS = 90;

/** Contracts scanned per FARM per run, so one farm cannot use up the others'. */
const FARM_SCAN_CAP = 500;

type Phase = 'closing' | 'overdue';

/** One alert per (contract, recipient, deliveryEnd, phase). */
function deliveryWindowDedupeKey(
    tenantId: string,
    contractId: string,
    userId: string,
    endYmd: string,
    phase: Phase,
): string {
    return `contract-delivery:${tenantId}:${contractId}:${userId}:${endYmd}:${phase}`;
}

export async function runContractDeliveryWindowSweep(
    options: ContractDeliveryWindowSweepOptions = {},
): Promise<ContractDeliveryWindowSweepResult> {
    const jobRunId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const startMs = performance.now();

    return runJob(
        'contract-delivery-window-sweep',
        async () => {
            const now = options.now ?? new Date();
            const withinDays = options.withinDays ?? DEFAULT_WITHIN_DAYS;
            const windowEnd = new Date(now.getTime() + withinDays * 24 * 60 * 60 * 1000);
            const lookbackStart = new Date(
                now.getTime() - OVERDUE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
            );

            // 1 — ACTIVE contracts whose window is closing or lapsed
            // (bounded). One range covers both phases; the phase is
            // decided per row below.
            const where: Prisma.ContractWhereInput = {
                deletedAt: null,
                status: 'ACTIVE',
                deliveryEnd: { gte: lookbackStart, lte: windowEnd },
                ...(options.tenantId ? { tenantId: options.tenantId } : {}),
            };
            const contracts = await scanPerFarm({
                job: 'contract-delivery-window-sweep',
                tenantId: options.tenantId,
                cap: FARM_SCAN_CAP,
                listFarms: async () => {
                    const farms = await prisma.contract.groupBy({ by: ['tenantId'], where });
                    return farms;
                },
                readFarm: (farmId, take) =>
                    prisma.contract.findMany({
                        where: { ...where, tenantId: farmId },
                        select: {
                            id: true,
                            tenantId: true,
                            counterparty: true,
                            commodity: true,
                            volumeTonnes: true,
                            deliveryEnd: true,
                        },
                        orderBy: { deliveryEnd: 'asc' },
                        take,
                    }),
            });

            let notified = 0;

            if (contracts.length > 0) {
                // 2 — outstanding tonnage per contract, in ONE groupBy
                // across every tenant in the batch (the privileged
                // connection makes this safe; the rows are keyed by
                // contractId, which is already tenant-bound).
                const deliveredByContract = new Map<string, Prisma.Decimal>();
                const groups = await prisma.grainDelivery.groupBy({
                    by: ['contractId'],
                    where: {
                        deletedAt: null,
                        contractId: { in: contracts.map((c) => c.id) },
                    },
                    _sum: { tonnes: true },
                });
                for (const g of groups) {
                    deliveredByContract.set(
                        g.contractId,
                        g._sum.tonnes ?? new Prisma.Decimal(0),
                    );
                }

                // 3 — recipients: active OWNER/ADMIN per tenant (one
                // batched query).
                const tenantIds = [...new Set(contracts.map((c) => c.tenantId))];
                const memberships = await prisma.tenantMembership.findMany({
                    where: {
                        tenantId: { in: tenantIds },
                        status: 'ACTIVE',
                        role: { in: ['OWNER', 'ADMIN'] },
                        // Never an erased account (its sole-owner row stays ACTIVE).
                        user: { pseudonymisedAt: null },
                        // Nor a deleted farm, whose pages answer 404.
                        tenant: { deletedAt: null },
                    },
                    select: {
                        tenantId: true,
                        userId: true,
                        tenant: { select: { slug: true } },
                        // The locale comes off a relation this query ALREADY
                        // walks, so it costs no extra read — the same reason
                        // `lease-expiry-sweep` resolves it here.
                        user: { select: { uiLanguage: true } },
                    },
                    take: RELATED_READ_CAP,
                });
                warnIfReadCapped('contract-delivery-window-sweep', 'recipients', memberships.length);
                const recipientsByTenant = new Map<
                    string,
                    { userId: string; slug: string; locale: Locale }[]
                >();
                for (const m of memberships) {
                    const list = recipientsByTenant.get(m.tenantId) ?? [];
                    list.push({
                        userId: m.userId,
                        slug: m.tenant.slug,
                        // `bg` on a failed lookup, NOT `DEFAULT_LOCALE` — a
                        // notification recipient is a known user whose column
                        // defaults to `bg`; `en` is for unauthenticated surfaces.
                        locale: resolveRecipientLocale(m.user?.uiLanguage ?? null),
                    });
                    recipientsByTenant.set(m.tenantId, list);
                }

                // 4 — candidate rows, dropping ones already sent for
                // this contract + phase.
                // A `for` loop rather than `flatMap`, because `translateFor`
                // is async and one row's copy is resolved per RECIPIENT — two
                // OWNERs of one farm with different `uiLanguage` must get two
                // languages, which a synchronous map over contracts cannot do.
                /** The `closing` rows' recipients, by dedupeKey. */
                const pushFor = new Map<string, SweptRow>();
                const candidates: {
                    id: string;
                    tenantId: string;
                    userId: string;
                    type: 'CONTRACT_DELIVERY_DUE';
                    title: string;
                    message: string;
                    linkUrl: string;
                    dedupeKey: string;
                }[] = [];

                for (const contract of contracts) {
                    const end = contract.deliveryEnd!;
                    const endYmd = end.toISOString().slice(0, 10);
                    const days = daysUntil(end, now);
                    const phase: Phase = days < 0 ? 'overdue' : 'closing';

                    const delivered =
                        deliveredByContract.get(contract.id) ?? new Prisma.Decimal(0);
                    const outstanding =
                        contract.volumeTonnes != null
                            ? Prisma.Decimal.max(
                                  contract.volumeTonnes.minus(delivered),
                                  new Prisma.Decimal(0),
                              )
                            : null;

                    // Fully delivered but still flagged ACTIVE: the
                    // grain moved, so there is nothing to chase. The
                    // operator still needs to advance the status, but
                    // that is a nudge this alert should not impersonate.
                    if (outstanding != null && outstanding.isZero()) continue;

                    const what = contract.commodity
                        ? `${contract.commodity} (${contract.counterparty})`
                        : contract.counterparty;

                    for (const r of recipientsByTenant.get(contract.tenantId) ?? []) {
                        /**
                         * The outstanding tonnage is its OWN key, resolved
                         * first and passed in as a parameter.
                         *
                         * `translateFor` is a plain interpolate with no ICU, so
                         * there is no plural form to reach for — and every
                         * figure here is written as «label: number» for that
                         * reason: it is grammatical at any count in both
                         * languages, which «преди {n} дни» is not at n = 1.
                         */
                        const outstandingText =
                            outstanding != null
                                ? await translateFor(
                                      r.locale,
                                      'notifications.contractDeliveryWindow.outstanding',
                                      { tonnes: outstanding.toFixed() },
                                  )
                                : '';

                        const dedupeKey = deliveryWindowDedupeKey(
                            contract.tenantId,
                            contract.id,
                            r.userId,
                            endYmd,
                            phase,
                        );
                        if (phase === 'closing') pushFor.set(dedupeKey, { tenantId: contract.tenantId, ...r });
                        candidates.push({
                            id: newRowId(),
                            tenantId: contract.tenantId,
                            userId: r.userId,
                            type: 'CONTRACT_DELIVERY_DUE' as const,
                            title: await translateFor(
                                r.locale,
                                phase === 'overdue'
                                    ? 'notifications.contractDeliveryWindow.overdueTitle'
                                    : 'notifications.contractDeliveryWindow.closingTitle',
                            ),
                            message: await translateFor(
                                r.locale,
                                phase === 'overdue'
                                    ? 'notifications.contractDeliveryWindow.overdueBody'
                                    : 'notifications.contractDeliveryWindow.closingBody',
                                {
                                    what,
                                    date: endYmd,
                                    days: String(Math.abs(days)),
                                    outstanding: outstandingText,
                                },
                            ),
                            linkUrl: `/t/${r.slug}/grain/contracts`,
                            dedupeKey,
                        });
                    }
                }

                if (candidates.length > 0) {
                    const keys = candidates.map((c) => c.dedupeKey);
                    const existing = await prisma.notification.findMany({
                        where: { dedupeKey: { in: keys } },
                        select: { dedupeKey: true },
                        take: keys.length,
                    });
                    const seen = new Set(existing.map((e) => e.dedupeKey));
                    const fresh = candidates.filter((c) => !seen.has(c.dedupeKey));

                    if (fresh.length > 0) {
                        const res = await prisma.notification.createMany({
                            data: fresh,
                            skipDuplicates: true,
                        });
                        notified = res.count;
                        // One read for the whole batch, then one frame per row
                        // carrying its ROW id. The dedupeKey this used to send
                        // becomes the client's `Last-Event-ID` and resolves to
                        // nothing, so a reconnect right after a sweep replayed
                        // nothing at all (#2142) — and a sweep is exactly when
                        // a client has most to catch up on.
                        await publishFreshNotifications(
                            prisma,
                            'notify.contract-delivery-window',
                            fresh.map((row) => ({
                                tenantId: row.tenantId,
                                userId: row.userId,
                                dedupeKey: row.dedupeKey,
                            })),
                        );
                        const written = await rowsWrittenBy(prisma, fresh, res.count);
                        await queueSweepPushes(
                            'contract-delivery',
                            written.flatMap((row) => pushFor.get(row.dedupeKey) ?? []),
                        );
                    }
                }
            }

            logger.info('contract delivery window sweep completed', {
                component: 'job',
                jobName: 'contract-delivery-window-sweep',
                scope: options.tenantId ? 'tenant-scoped' : 'system-wide',
                ...(options.tenantId ? { tenantId: options.tenantId } : {}),
                flagged: contracts.length,
                notified,
            });

            const durationMs = Math.round(performance.now() - startMs);
            const result: JobRunResult = {
                jobName: 'contract-delivery-window-sweep',
                jobRunId,
                success: true,
                startedAt,
                completedAt: new Date().toISOString(),
                durationMs,
                itemsScanned: contracts.length,
                itemsActioned: notified,
                itemsSkipped: contracts.length - notified,
                details: { flagged: contracts.length, notified },
            };

            return { result, flagged: contracts.length, notified };
        },
        { tenantId: options.tenantId },
    );
}
