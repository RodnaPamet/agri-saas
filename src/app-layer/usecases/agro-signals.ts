/**
 * Agro-signals — turn a location's recent weather into actionable
 * signals (spray-window warnings + disease-risk escalations).
 *
 * Consumes the PURE evaluators in `src/lib/agro/rules.ts`
 * (`evaluateSprayWindow` / `evaluateDiseaseRisk`) over the
 * WeatherObservation rows the daily `weather-pull` job persisted, and:
 *
 *   • SPRAY_WINDOW — when today's window is UNSUITABLE, claim an
 *     AgroSignal(kind=SPRAY_WINDOW, signalDate=today). If the claim
 *     CREATED a new row, fire a spray-warning notification to the
 *     location owner (fallback: the job's admin ctx user).
 *
 *   • DISEASE_RISK — when the recent run reaches HIGH, claim an
 *     AgroSignal(kind=DISEASE_RISK, signalDate=today), and if the claim
 *     CREATED a new row,
 *     and notify.
 *
 * Idempotency: the AgroSignal `@@unique([tenantId, locationId, kind,
 * signalDate])` is the key. We claim via
 * `createMany({ skipDuplicates: true })` and read `count` — count===1
 * means the row is NEW (fire side effects), count===0 means a prior run
 * today already handled it (no-op). This is a claim-then-act pattern,
 * NOT an upsert-that-overwrites, precisely because we must KNOW whether
 * the row is new before firing the notification.
 *
 */
import type { RequestContext } from '../types';
import { assertCanWrite } from '../policies/common';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { logEvent } from '../events/audit';
import { createAgroSignalNotification } from '../notifications/agro';
import { renderDiseaseReason, renderFrostReason, renderSprayReason } from '@/lib/agro/reason-label';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import {
    evaluateSprayWindow,
    evaluateDiseaseRisk,
    type SprayWeather,
    type DiseaseDay,
    evaluateFrostRisk,
    DEFAULT_FROST_THRESHOLDS,
} from '@/lib/agro/rules';
import { logger } from '@/lib/observability/logger';
import { enqueue } from '../jobs/queue';
import { isLlmConfigured } from '../ai/llm-client';

/** Disease level → (likelihood, impact) on the 1–5 GRC matrix. */

/** Lookback window (days) for the disease-pressure streak. */
const DISEASE_LOOKBACK_DAYS = 10;

/**
 * The frost notification's detail line, which carries a DATE.
 *
 * Its two siblings need none: a spray or disease signal is about today, so the
 * reason alone is the whole story. A frost warning is about a day that has not
 * happened, and «очаква се слана» with no date tells a farmer nothing they can
 * act on — so the date is interpolated here rather than left to the reader.
 */
export const FROST_DETAIL_KEY = 'notifications.agro.frostRisk.detailOn';

export interface EvaluateLocationSignalsResult {
    created: number;
    spray: { fired: boolean; status: string | null };
    disease: { fired: boolean; level: string | null };
    /**
     * Frost is reported as DAYS, not a boolean, because one run claims one row
     * per warned forecast day rather than a single row for today (#3077).
     * `retracted` counts future rows a changed forecast no longer supports.
     */
    frost: { fired: boolean; days: string[]; retracted: number };
    /**
     * When a NEW spray-window warning fired, the Web Push payload for the
     * caller (weather-pull job) to deliver AFTER the tx commits — so the
     * push network send never holds a DB transaction open.
     */
    sprayPush?: { recipientUserId: string; title: string; message: string; pushBody: string; linkUrl: string };
}

/** Decimal | number | null → number | null. Prisma Decimals stringify. */
function num(v: unknown): number | null {
    if (v == null) return null;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : null;
}

/** UTC calendar-day Date (midnight) — matches `@db.Date` storage. */
function todayUtcDate(now: Date): Date {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

interface ObsRow {
    obsDate: Date;
    tempMaxC: unknown;
    tempMinC: unknown;
    tempMeanC: unknown;
    precipMm: unknown;
    windMaxKmh: unknown;
    humidityMean: unknown;
}

/**
 * Evaluate spray-window, disease-risk and frost signals for one location.
 *
 * Frost differs from the other two: it reads the FORECAST, so it claims one
 * row per warned day ahead and retracts future un-notified rows a later pull
 * no longer supports (#3077).
 *
 * Callable standalone (opens its own `runInTenantContext`) — the daily
 * job calls it once per location after persisting that location's
 * weather. Returns the count of NEW signals created this run.
 */
export async function evaluateLocationSignals(
    ctx: RequestContext,
    locationId: string,
    now: Date = new Date(),
): Promise<EvaluateLocationSignalsResult> {
    assertCanWrite(ctx);

    const signalDate = todayUtcDate(now);
    const result: EvaluateLocationSignalsResult = {
        created: 0,
        spray: { fired: false, status: null },
        disease: { fired: false, level: null },
        frost: { fired: false, days: [], retracted: 0 },
    };

    // ── Phase 1 — load weather, evaluate, claim signals (one tx). ──
    const phase1 = await runInTenantContext(ctx, async (db) => {
        const location = await db.location.findFirst({
            where: { id: locationId, tenantId: ctx.tenantId, deletedAt: null },
            select: {
                id: true,
                name: true,
                ownerUserId: true,
                // The recipient's language, for the notification copy
                // (#2490). Taken off the existing relation rather than a
                // second query: this runs inside the claim transaction, and
                // a read that needs its own connection is #1191's P0.8
                // deadlock at `PG_POOL_MAX`.
                owner: { select: { uiLanguage: true, pseudonymisedAt: true } },
            },
        });
        if (!location) return null;

        // Both notifications go to the location's owner, falling back to the
        // acting user. `resolveRecipientLocale` answers `bg` for an absent
        // preference — which is the column default, so the fallback branch
        // (an unowned location, notified to `ctx.userId`) lands on the same
        // language the row would have carried anyway.
        const recipientLocale = resolveRecipientLocale(location.owner?.uiLanguage);

        const since = new Date(now.getTime() - DISEASE_LOOKBACK_DAYS * 86_400_000);
        const obs = (await db.weatherObservation.findMany({
            where: { tenantId: ctx.tenantId, locationId, obsDate: { gte: since } },
            orderBy: { obsDate: 'asc' },
            take: 64,
            select: {
                obsDate: true,
                tempMaxC: true,
                tempMinC: true,
                tempMeanC: true,
                precipMm: true,
                windMaxKmh: true,
                humidityMean: true,
            },
        })) as ObsRow[];

        if (obs.length === 0) {
            return {
                location, sprayNew: false, diseaseNew: false, sprayStatus: null,
                diseaseLevel: null, diseaseDetail: null, recipientLocale,
                // No observations at all is NOT "no frost" — it is nothing
                // known, and nothing is claimed or retracted on that basis.
                frostDays: [], frostRetracted: 0, frostDetail: null,
            };
        }

        // Today's observation (or the most recent we have) for the spray window.
        const todayKey = signalDate.toISOString().slice(0, 10);
        const todays =
            obs.find((o) => o.obsDate.toISOString().slice(0, 10) === todayKey) ??
            obs[obs.length - 1];

        const sprayInput: SprayWeather = {
            windMaxKmh: num(todays.windMaxKmh),
            precipMm: num(todays.precipMm),
            tempMeanC: num(todays.tempMeanC),
        };
        const spray = evaluateSprayWindow(sprayInput);

        const diseaseDays: DiseaseDay[] = obs.map((o) => ({
            date: o.obsDate.toISOString().slice(0, 10),
            precipMm: num(o.precipMm),
            humidityMean: num(o.humidityMean),
            tempMeanC: num(o.tempMeanC),
        }));
        const disease = evaluateDiseaseRisk(diseaseDays);

        // ── Claim SPRAY_WINDOW signal when UNSUITABLE ──
        let sprayNew = false;
        if (spray.status === 'UNSUITABLE') {
            const claim = await db.agroSignal.createMany({
                data: [
                    {
                        tenantId: ctx.tenantId,
                        locationId,
                        kind: 'SPRAY_WINDOW',
                        level: spray.status,
                        signalDate,
                        notified: false,
                        detailsJson: { reasons: spray.reasons },
                    },
                ],
                skipDuplicates: true,
            });
            sprayNew = claim.count > 0;
        }

        // ── Claim DISEASE_RISK signal when HIGH ──
        let diseaseNew = false;
        if (disease.level === 'HIGH') {
            const claim = await db.agroSignal.createMany({
                data: [
                    {
                        tenantId: ctx.tenantId,
                        locationId,
                        kind: 'DISEASE_RISK',
                        level: disease.level,
                        signalDate,
                        notified: false,
                        detailsJson: {
                            reasons: disease.reasons,
                            maxConsecutive: disease.maxConsecutive,
                            conduciveDays: disease.conduciveDays,
                        },
                    },
                ],
                skipDuplicates: true,
            });
            diseaseNew = claim.count > 0;
        }

        // ── Claim FROST_RISK per FORECAST day, and retract what expired ──
        //
        // Unlike its two siblings this is not one row for today. The rule is
        // «no "sow" on a frost day» (owner, 2026-11-15) and the farmer is
        // looking at a calendar, so the question is asked of every day the
        // forecast reaches — `obs` is already unbounded above and
        // `weather-pull` upserts forecast rows, so those days are in hand
        // without a second query.
        const frostDays: string[] = [];
        const frostWarranted = new Set<string>();
        let frostDetail: string | null = null;
        for (const o of obs) {
            // Today and forward only. A frost that already happened is not a
            // reason to refuse to sow NEXT week, and back-filling warnings
            // for history would suppress advice on days already past.
            if (o.obsDate.getTime() < signalDate.getTime()) continue;
            const dayKey = o.obsDate.toISOString().slice(0, 10);
            const frost = evaluateFrostRisk({ date: dayKey, tempMinC: num(o.tempMinC) });
            if (!frost.atRisk) continue;
            frostWarranted.add(dayKey);
            const claim = await db.agroSignal.createMany({
                data: [
                    {
                        tenantId: ctx.tenantId,
                        locationId,
                        kind: 'FROST_RISK',
                        // One level by ruling — 2 degrees C catches ground
                        // frost, chosen over a WARN/SEVERE split — so there is
                        // no second value to name here.
                        level: 'FROST',
                        signalDate: o.obsDate,
                        notified: false,
                        detailsJson: {
                            reasons: frost.reasons,
                            tempMinC: frost.tempMinC,
                            thresholdC: DEFAULT_FROST_THRESHOLDS.tempMinC,
                        },
                    },
                ],
                skipDuplicates: true,
            });
            if (claim.count > 0) {
                frostDays.push(dayKey);
                // The NEAREST new day decides the notification's sentence, so
                // render from the first one claimed — `obs` is ascending.
                frostDetail ??= await translateFor(recipientLocale, FROST_DETAIL_KEY, {
                    date: dayKey,
                    reason: (await renderFrostReason(recipientLocale, frost.reasonCodes[0])) ?? '',
                });
            }
        }

        // Retract a FUTURE, UN-NOTIFIED row the forecast no longer supports.
        //
        // The asymmetry is the design. A forecast changes, so a row claimed
        // for Thursday can stop being warranted, and leaving it would suppress
        // sowing advice on a day that turned out fine. But a row somebody has
        // already been TOLD about stands whatever the forecast now says —
        // withdrawing a warning a farmer may have acted on is worse than
        // leaving it, and because a notified row is never deleted it can never
        // be re-created, which makes "never notify twice about the same day" a
        // property of the data rather than of a flag somebody has to check.
        // Past rows are a record and are never touched.
        //
        // It also leans the way the threshold ruling leans: an extra warning
        // costs a day, a missed frost costs a sowing.
        const horizon = obs[obs.length - 1].obsDate;
        const retraction = await db.agroSignal.deleteMany({
            where: {
                tenantId: ctx.tenantId,
                locationId,
                kind: 'FROST_RISK',
                notified: false,
                // Strictly after today, and no further than the forecast we
                // actually hold: a row beyond the horizon is unverifiable
                // rather than unwarranted, and deleting it would be a claim
                // about a day we know nothing about.
                signalDate: { gt: signalDate, lte: horizon },
                NOT: { signalDate: { in: [...frostWarranted].map((d) => new Date(`${d}T00:00:00.000Z`)) } },
            },
        });

        // ── Spray notification + audit, inside this tx (no own-tx call). ──
        // Web Push is fanned out by the CALLER after this tx commits (so the
        // network send never holds the tx) — capture its payload here.
        let sprayNotification: { title: string; message: string; pushBody: string; linkUrl: string } | null = null;
        let sprayRecipientUserId: string | null = null;
        if (sprayNew) {
            // An erased owner is no owner: the field record stays, they are not told.
            const recipient = (location.owner?.pseudonymisedAt ? null : location.ownerUserId) ?? ctx.userId;
            sprayRecipientUserId = recipient;
            const sprayOut = await createAgroSignalNotification(db, 'SPRAY_WINDOW_WARNING', {
                tenantId: ctx.tenantId,
                recipientUserId: recipient,
                locationId,
                locationLabel: location.name,
                tenantSlug: ctx.tenantSlug ?? '',
                // The REASON the window is unsuitable, in the recipient's
                // language. `reasons[0]` is the English sentence and is
                // what used to go here; `reasonCodes[0]` is the same
                // reason as a code+params, rendered through the catalogue
                // the Smart Defaults banner already uses.
                detail: await renderSprayReason(recipientLocale, spray.reasonCodes[0]),
                locale: recipientLocale,
            }, now);
            sprayNotification = sprayOut.notification ?? null;
            await db.agroSignal.updateMany({
                where: { tenantId: ctx.tenantId, locationId, kind: 'SPRAY_WINDOW', signalDate },
                data: { notified: true },
            });
            await logEvent(db, ctx, {
                action: 'AGRO_SPRAY_WINDOW_WARNING',
                entityType: 'AgroSignal',
                entityId: locationId,
                details: `Spray window UNSUITABLE at ${location.name}`,
                detailsJson: {
                    // A transition that was missing `entityName` and spelled
                    // its destination `status` (#2109).
                    category: 'status_change',
                    entityName: 'AgroSignal',
                    toStatus: spray.status,
                    summary: 'Spray window unsuitable',
                    locationId,
                },
            });
        }

        return {
            location,
            sprayNew,
            diseaseNew,
            sprayStatus: spray.status,
            diseaseLevel: disease.level,
            recipientLocale,
            // Rendered here rather than in phase 2 so the locale is
            // resolved once, from the row this transaction already read.
            diseaseDetail: await renderDiseaseReason(recipientLocale, disease.reasonCodes[0]),
            sprayNotification,
            sprayRecipientUserId,
            frostDays,
            frostRetracted: retraction.count,
            frostDetail,
        };
    });

    if (!phase1) return result;
    result.spray.status = phase1.sprayStatus;
    result.disease.level = phase1.diseaseLevel;
    if (phase1.sprayNew && phase1.sprayNotification && phase1.sprayRecipientUserId) {
        result.sprayPush = { recipientUserId: phase1.sprayRecipientUserId, ...phase1.sprayNotification };
    }
    if (phase1.sprayNew) {
        result.created += 1;
        result.spray.fired = true;
    }

    // ── Phase 2 — disease signal side effects. ──
    //
    // This used to also raise a GRC Risk row and back-link it; the risk
    // register was removed and the AgroSignal row IS the record now. The
    // notification, the `notified` mark and the counters are unchanged —
    // they were never about the Risk.
    //
    // Runs in its own short tx after the claim tx commits, so a
    // notification failure can never roll the (idempotent) claim back.
    if (phase1.diseaseNew) {
        result.created += 1;
        result.disease.fired = true;
        try {
            await runInTenantContext(ctx, async (db: PrismaTx) => {
                await db.agroSignal.updateMany({
                    where: { tenantId: ctx.tenantId, locationId, kind: 'DISEASE_RISK', signalDate },
                    data: { notified: true },
                });
                // An erased owner is no owner: the field record stays, they are not told.
                const recipient = (phase1.location.owner?.pseudonymisedAt ? null : phase1.location.ownerUserId) ?? ctx.userId;
                await createAgroSignalNotification(db, 'DISEASE_RISK_RAISED', {
                    tenantId: ctx.tenantId,
                    recipientUserId: recipient,
                    locationId,
                    locationLabel: phase1.location.name,
                    tenantSlug: ctx.tenantSlug ?? '',
                    detail: phase1.diseaseDetail,
                    locale: phase1.recipientLocale,
                }, now);
            });
        } catch (err) {
            // The signal row is already committed (idempotency holds); a
            // notification failure is logged, not fatal — the next run
            // won't re-fire because the signal already exists.
            logger.warn('agro-signals: disease signal notification failed', {
                component: 'agro-signals',
                tenantId: ctx.tenantId,
                locationId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    // ── Phase 3 — frost signal side effects. ──
    //
    // One notification per run, naming the NEAREST newly-claimed day, rather
    // than one per warned day: a three-day cold snap is one thing a farmer
    // needs to know, and three pushes about it is how somebody turns
    // notifications off. The per-day rows still exist for the calendar to
    // suppress each day individually — the bell row is a summary of them, not
    // a substitute.
    //
    // Re-notification is impossible by construction rather than by a check
    // here: only a NEW claim lands in `frostDays`, a claim is new once per
    // (location, day), and the retraction above never deletes a notified row.
    result.frost.retracted = phase1.frostRetracted;
    if (phase1.frostDays.length > 0) {
        result.created += phase1.frostDays.length;
        result.frost.fired = true;
        result.frost.days = phase1.frostDays;
        try {
            await runInTenantContext(ctx, async (db: PrismaTx) => {
                await db.agroSignal.updateMany({
                    where: {
                        tenantId: ctx.tenantId,
                        locationId,
                        kind: 'FROST_RISK',
                        signalDate: {
                            in: phase1.frostDays.map((d) => new Date(`${d}T00:00:00.000Z`)),
                        },
                    },
                    data: { notified: true },
                });
                // An erased owner is no owner: the field record stays, they are not told.
                const recipient = (phase1.location.owner?.pseudonymisedAt ? null : phase1.location.ownerUserId) ?? ctx.userId;
                await createAgroSignalNotification(db, 'FROST_RISK_WARNING', {
                    tenantId: ctx.tenantId,
                    recipientUserId: recipient,
                    locationId,
                    locationLabel: phase1.location.name,
                    tenantSlug: ctx.tenantSlug ?? '',
                    detail: phase1.frostDetail,
                    locale: phase1.recipientLocale,
                }, now);
            });
        } catch (err) {
            // Same posture as the disease branch: the rows are committed and
            // idempotent, so a failed notification is logged rather than
            // fatal. It does mean a farmer can miss a frost alert while the
            // calendar still suppresses the day, which is the safe direction.
            logger.warn('agro-signals: frost signal notification failed', {
                component: 'agro-signals',
                tenantId: ctx.tenantId,
                locationId,
                days: phase1.frostDays.length,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    // ── Agronomy copilot — enrich a NEW signal with a plain-language
    //    explanation (async, fail-safe). Gated on LLM config so the
    //    signal path stays free when AI is off. A queue failure must
    //    never fail signal evaluation, so it's swallowed + logged.
    if (isLlmConfigured()) {
        const signalDateIso = signalDate.toISOString();
        const newSignals: Array<'SPRAY_WINDOW' | 'DISEASE_RISK'> = [
            ...(phase1.sprayNew ? (['SPRAY_WINDOW'] as const) : []),
            ...(phase1.diseaseNew ? (['DISEASE_RISK'] as const) : []),
        ];
        for (const kind of newSignals) {
            try {
                await enqueue('agronomy-copilot', { tenantId: ctx.tenantId, locationId, kind, signalDateIso });
            } catch (err) {
                logger.warn('agro-signals: copilot enqueue failed', {
                    component: 'agro-signals',
                    tenantId: ctx.tenantId,
                    locationId,
                    kind,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }
    }

    return result;
}
