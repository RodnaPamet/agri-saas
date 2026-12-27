/**
 * Insurance quote leads ("Ask for offer" on the per-parcel Risk page, #13).
 *
 * Mirrors the #12 promotions-lead flow: the lead commits first, then a
 * best-effort confirmation notification fires (fail-open). Lead-gen only — no
 * insurer API. `InsuranceLead` is not tenant-scoped (`inquirerTenantId` is a
 * plain FK), like `PromotionLead` / `ExchangeInquiry`.
 *
 * @module app-layer/usecases/insurance
 */
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { enqueueEmail } from '../notifications/enqueue';
import { RECIPIENT_FALLBACK_LOCALE } from '@/lib/email/recipient-locale';
import { env } from '@/env';
import { logEvent } from '../events/audit';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { isUniqueViolation } from '@/lib/errors/prisma';
import { codedBadRequest } from '@/lib/errors/types';
import {
    coversFor,
    DEDUCTIBLES,
    getProduct,
    INSURANCE_COVER_KEYS,
    INSURANCE_ENGINE_VERSION,
    INSURANCE_FACTS,
    INSURANCE_GROUPS,
    INSURANCE_PRODUCTS,
    INSURER_DOCUMENTS,
    lastDayFor,
    quotePremium,
    STATE_AID,
    STATE_AID_FACTS,
    withIncluded,
    type DeductiblePct,
    type InsuranceCoverKey,
    type InsuranceProduct,
    type InsuranceSeason,
    type StateAidGroup,
} from '@/lib/insurance';
import { farmToday } from '@/lib/calendar-day-key';
import { translateFor } from '@/lib/i18n/server-messages';
import type { Locale } from '@/lib/i18n/locales';
import { logger } from '@/lib/observability/logger';
import { Prisma } from '@prisma/client';
import type { CreateInsuranceLeadBody } from '@/app-layer/schemas/insurance.schemas';
import { recipientLocaleForUser } from '@/lib/email/recipient-locale';

/**
 * Parcel ids this tenant has already requested a quote for.
 *
 * The read half that never existed. `InsuranceLead` had NO reader anywhere in
 * `src/app-layer` — the only queries against it were the retention job's
 * cross-tenant sweep — so the UI had no way to know a request had been sent
 * and fell back to component-local `useState`, which dies on unmount.
 *
 * Returns ids rather than rows: the caller only needs to know WHETHER, the
 * `message` column is free text a farmer wrote, and shipping it to render a
 * disabled button would be handing out more than the question asked for.
 *
 * `@@unique([parcelId, inquirerTenantId])` is the index this rides, so the
 * lookup is covered. Bounded by `take` — a tenant with thousands of open
 * quote requests is not a case worth paging for here; the UI only asks about
 * parcels currently on screen.
 */
export async function listInquiredParcelIds(
    ctx: RequestContext,
    opts: { parcelIds?: readonly string[] } = {},
): Promise<string[]> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rows = await db.insuranceLead.findMany({
            where: {
                inquirerTenantId: ctx.tenantId,
                ...(opts.parcelIds && opts.parcelIds.length > 0
                    ? { parcelId: { in: [...opts.parcelIds] } }
                    : {}),
            },
            select: { parcelId: true },
            take: 500,
        });
        return rows.map((r) => r.parcelId);
    });
}

/**
 * DERIVED from the request schema, not a second spelling of it.
 *
 * This was a hand-written interface duplicating `CreateInsuranceLeadSchema`,
 * and it had already fallen behind: adding `areaScope` to the schema left the
 * usecase unable to see it. The same drift the OpenAPI path had in #1119, for
 * the same reason — two declarations of one contract.
 *
 * Deriving also tightens it: `productKey` becomes the product-key union rather
 * than `string`. `evidence.ts` takes the same approach.
 *
 * The shape (parcelId, optional message, locationId, risk snapshot, and a
 * `quote` that deliberately carries NO price so a client cannot name its own
 * premium) is documented on the schema itself.
 */
export type CreateInsuranceLeadInput = CreateInsuranceLeadBody;

/**
 * Capture an insurance quote request for a parcel.
 *
 * SEVERAL asks per parcel are allowed. The unique on
 * (parcelId, inquirerTenantId) was dropped on 2026-09-24 because the form now
 * collects the farmer's own land size — a figure they may get wrong the first
 * time, and previously could not correct: there is no withdraw and no edit, so
 * a second POST simply 409'd.
 *
 * The operator pays for that in duplicates they must reconcile. It was the
 * owner's call, taken over editing a lead in place, on the grounds that
 * revising a record already actioned is worse than filing a second one.
 *
 * Commits the lead first, then writes two best-effort notifications: a
 * confirmation to the requester and a copy to the platform operator.
 */
/**
 * The stored quote, exactly as the server computed it.
 *
 * A SNAPSHOT: nothing recomputes it on read. A later tariff change must never
 * rewrite what the farmer was shown, which is why `engineVersion` travels with
 * the figures.
 */
export interface InsuranceQuoteSnapshot {
    engineVersion: number;
    productKey: string;
    productKind: 'crop' | 'peril';
    tariffBp: number;
    areaDca: number;
    sumInsuredCents: number;
    premiumCents: number;
    instalmentsCents: number[];
    premiumPerDcaCents: number;
    sumInsuredPerDcaCents: number;
    currencySymbol: string;
    /**
     * What the area covers. Defaulted to 'parcel' rather than left undefined,
     * so every stored snapshot answers the question — including the leads
     * written before #1121, which were all per-parcel.
     */
    areaScope: 'parcel' | 'crop-at-location' | 'custom';
    /** Only set for 'crop-at-location'; the operator email reads it. */
    coveredParcelCount?: number;
    /** The next three are absent on a request that did not say them. */
    season?: InsuranceSeason;
    /** Besides hail, with everything they bring along. */
    covers?: InsuranceCoverKey[];
    deductiblePct?: DeductiblePct;
    computedAt: string;
}

async function currencySymbolFor(db: PrismaTx, tenantId: string): Promise<string> {
    const row = await db.tenant.findUnique({
        where: { id: tenantId },
        select: { currencySymbol: true },
    });
    return row?.currencySymbol ?? '\u20ac';
}

/** One product as an out-of-process client needs it. */
export interface InsuranceProductView {
    key: string;
    kind: 'crop' | 'peril';
    /** Present for crops only; perils insure against weather, not a commodity. */
    commodity?: string;
    /** Integer basis points. 1000 = 10 %. */
    tariffBp: number;
    name: string;
    blurb: string;
    /** Absent on a peril, which no form should offer any more. */
    group?: string;
    /** The usual one first. */
    seasons?: InsuranceSeasonView[];
    /** Its group in the ordinance on state aid. Absent where that leaves it open. */
    aid?: StateAidGroup;
}

export interface InsuranceSeasonView {
    key: InsuranceSeason;
    name: string;
    /** Besides hail. */
    covers: {
        key: InsuranceCoverKey;
        /** Taken together with these, always. */
        includes: InsuranceCoverKey[];
        /** The last day to ask, for the next harvest. Null: a month before the harvest. */
        lastDay: string | null;
    }[];
}

interface Named {
    key: string;
    name: string;
    text: string;
}

export interface InsuranceCatalogue {
    /**
     * The rounding rules the tariffs below belong to. A client previewing a
     * premium should send it nowhere — it is here so a preview built against
     * version N can notice the server has moved to N+1, which is the moment its
     * local arithmetic stops matching what gets stored.
     */
    engineVersion: number;
    /** The tenant's display symbol, so a client need not fetch it separately. */
    currencySymbol: string;
    products: InsuranceProductView[];
    /** The crops' groups, in the order to show them. */
    groups: { key: string; name: string }[];
    /** Hail: in every policy, and not a choice. */
    always: Named;
    covers: Named[];
    deductibles: { pct: DeductiblePct; name: string; text: string }[];
    /** «За застраховката»: what to know before asking. */
    /** What the state gives back of the premium, at most. */
    stateAid: {
        rateBp: number;
        capCentsPerHa: number;
        firstDca: number;
        title: string;
        unclear: string;
        withFire: string;
        overFirst: string;
        facts: { key: string; title: string; text: string }[];
        document: { key: string; title: string; url: string };
    };
    about: {
        title: string;
        source: string;
        facts: { key: string; title: string; text: string }[];
        documents: { key: string; title: string; url: string }[];
    };
}

/**
 * The product catalogue and its tariffs, for clients that cannot import
 * `src/lib/insurance`.
 *
 * The web app does not need this — it imports the same constant the engine
 * uses, so there is nothing to drift. A SEPARATE codebase is the whole reason it
 * exists: a compiled-in `1000` bp in a native client is a second description of
 * one thing, and the asymmetry makes that worse than an ordinary duplication.
 * The server's recompute is what gets stored and emailed, so a stale local
 * tariff shows the farmer one figure and the operator another, with nothing on
 * either side saying so. Requested by the iOS client for exactly that reason.
 *
 * Names and blurbs are resolved HERE rather than shipped per client, for the
 * same argument one level up: copy duplicated into another codebase drifts the
 * same way a number does.
 *
 * ── These labels are the SOURCE for native clients, deliberately ──
 *
 * Five of the eight products are commodities (wheat, barley, maize, sunflower,
 * rapeseed), and the iOS client already resolves commodity names through its own
 * `CommodityName`. It takes the labels below as the source for all eight and
 * asserts that its five crop labels equal `CommodityName`'s, so a divergence
 * reddens its suite instead of showing a farmer two different Bulgarian names
 * for the same crop on two screens.
 *
 * That equality is INTENTIONAL, not an accident waiting to be tidied up. Do not
 * "fix" a duplicate-looking label by hardcoding one side; change
 * `insurance.products.<key>.name` in `messages/` and both follow. Written down
 * here at that client's request, because the next person to notice the overlap
 * will otherwise assume it is a mistake.
 */
export async function listInsuranceProducts(
    ctx: RequestContext,
    locale: Locale,
): Promise<InsuranceCatalogue> {
    assertCanRead(ctx);
    const currencySymbol = await runInTenantContext(ctx, (db) =>
        currencySymbolFor(db, ctx.tenantId),
    );

    const t = (key: string) => translateFor(locale, `insurance.${key}`);
    const cover = async (key: string): Promise<Named> => ({
        key,
        name: await t(`covers.${key}.name`),
        text: await t(`covers.${key}.blurb`),
    });
    const today = farmToday();
    const seasonNames = { autumn: await t('seasons.autumn'), spring: await t('seasons.spring') };
    const seasonOf = (product: InsuranceProduct, season: InsuranceSeason): InsuranceSeasonView => ({
        key: season,
        name: seasonNames[season],
        covers: coversFor(product, season).map((rule, _, rules) => ({
            key: rule.key,
            includes: [...rule.includes],
            lastDay: lastDayFor(rules, rule.key, season, today),
        })),
    });

    const products = await Promise.all(
        INSURANCE_PRODUCTS.map(async (product): Promise<InsuranceProductView> => ({
            key: product.key,
            kind: product.kind,
            ...(product.commodity ? { commodity: product.commodity } : {}),
            tariffBp: product.tariffBp,
            name: await translateFor(locale, `insurance.products.${product.key}.name`),
            blurb: await translateFor(locale, `insurance.products.${product.key}.blurb`),
            ...(product.group ? { group: product.group } : {}),
            ...(product.seasons ? { seasons: product.seasons.map((season) => seasonOf(product, season)) } : {}),
            ...(product.aid ? { aid: product.aid } : {}),
        })),
    );

    return {
        engineVersion: INSURANCE_ENGINE_VERSION,
        currencySymbol,
        products,
        groups: await Promise.all(
            INSURANCE_GROUPS.map(async (key) => ({ key, name: await t(`groups.${key}`) })),
        ),
        always: await cover('hail'),
        covers: await Promise.all(INSURANCE_COVER_KEYS.map(cover)),
        deductibles: await Promise.all(
            DEDUCTIBLES.map(async (pct) => ({
                pct,
                name: await t(`deductibles.p${pct}.name`),
                text: await t(`deductibles.p${pct}.text`),
            })),
        ),
        stateAid: {
            rateBp: STATE_AID.rateBp,
            capCentsPerHa: STATE_AID.capCentsPerHa,
            firstDca: STATE_AID.firstDca,
            title: await t('stateAid.title'),
            unclear: await t('stateAid.unclear'),
            withFire: await t('stateAid.withFire'),
            overFirst: await t('stateAid.overFirst'),
            facts: await Promise.all(
                STATE_AID_FACTS.map(async (key) => ({
                    key,
                    title: await t(`stateAid.facts.${key}.title`),
                    text: await t(`stateAid.facts.${key}.text`),
                })),
            ),
            document: { key: 'ordinance', title: await t('stateAid.document'), url: STATE_AID.source },
        },
        about: {
            title: await t('title'),
            source: await t('source'),
            facts: await Promise.all(
                INSURANCE_FACTS.map(async (key) => ({
                    key,
                    title: await t(`facts.${key}.title`),
                    text: await t(`facts.${key}.text`),
                })),
            ),
            documents: await Promise.all(
                INSURER_DOCUMENTS.map(async ({ key, url }) => ({ key, title: await t(`documents.${key}`), url })),
            ),
        },
    };
}

type ChosenCover = Pick<InsuranceQuoteSnapshot, 'season' | 'covers' | 'deductiblePct'>;

/**
 * The risks as they will be insured: with what goes only together filled in,
 * and refused when the insurer does not offer one for this crop and sowing.
 */
function chosenCover(
    product: InsuranceProduct,
    quote: NonNullable<CreateInsuranceLeadInput['quote']>,
): ChosenCover {
    const { season: said, covers, deductiblePct } = quote;
    if (said === undefined && covers === undefined && deductiblePct === undefined) return {};
    const season = said ?? product.seasons?.[0];
    const rules = season && product.seasons?.includes(season) ? coversFor(product, season) : null;
    if (!season || !rules || covers?.some((key) => !rules.some((rule) => rule.key === key))) {
        throw codedBadRequest('INSURANCE_COVER_NOT_OFFERED', 'This risk cannot be insured for this crop.', {
            productKey: product.key,
            season: season ?? '',
        });
    }
    return {
        season,
        covers: withIncluded(rules, covers ?? []),
        ...(deductiblePct === undefined ? {} : { deductiblePct }),
    };
}

/**
 * Recompute the premium from the four inputs the client sent.
 *
 * The client's own premium, if it sent one, never reaches here: the schema
 * `.strip()`s it. A refusal is a 400 naming the reason, never a 500 — bad
 * input is the caller's, not ours.
 */
function buildQuoteSnapshot(
    quote: CreateInsuranceLeadInput['quote'],
    currencySymbol: string,
): InsuranceQuoteSnapshot | null {
    if (!quote) return null;
    const product = getProduct(quote.productKey);
    // Coded, not prose: the native clients render the raw error envelope, so
    // an English sentence here reaches a Bulgarian farmer untranslated. The
    // code is what a client can map to its own copy.
    if (!product) {
        throw codedBadRequest('INSURANCE_PRODUCT_UNKNOWN', 'Unknown insurance product.', {
            productKey: quote.productKey,
        });
    }

    const q = quotePremium({
        areaDca: quote.areaDca,
        sumInsuredCents: quote.sumInsuredCents,
        tariffBp: product.tariffBp,
        instalments: quote.instalments,
    });
    if (!q.ok) {
        throw codedBadRequest('INSURANCE_QUOTE_INVALID', 'That quote cannot be calculated.', {
            reason: q.reason,
        });
    }

    return {
        engineVersion: q.engineVersion,
        productKey: product.key,
        productKind: product.kind,
        tariffBp: q.tariffBp,
        areaDca: q.areaDca,
        sumInsuredCents: q.sumInsuredCents,
        premiumCents: q.premiumCents,
        instalmentsCents: q.instalmentsCents,
        premiumPerDcaCents: q.premiumPerDcaCents,
        sumInsuredPerDcaCents: q.sumInsuredPerDcaCents,
        areaScope: quote.areaScope ?? 'parcel',
        ...(quote.coveredParcelCount !== undefined
            ? { coveredParcelCount: quote.coveredParcelCount }
            : {}),
        ...chosenCover(product, quote),
        currencySymbol,
        computedAt: new Date().toISOString(),
    };
}

export async function createInsuranceLead(
    ctx: RequestContext,
    input: CreateInsuranceLeadInput,
    idempotencyKey?: string | null,
) {
    try {
        return await createInsuranceLeadImpl(ctx, input, idempotencyKey);
    } catch (err) {
        // Race backstop: two retries of the same ask both clear the replay
        // check, then one loses the unique index. The loser re-reads the
        // winner rather than surfacing a 500 for a lead that WAS recorded.
        if (idempotencyKey && isUniqueViolation(err)) {
            const prior = await runInTenantContext(ctx, (db) =>
                db.insuranceLead.findFirst({
                    where: { inquirerTenantId: ctx.tenantId, clientMutationId: idempotencyKey },
                }),
            );
            if (prior) return prior;
        }
        throw err;
    }
}

async function createInsuranceLeadImpl(
    ctx: RequestContext,
    input: CreateInsuranceLeadInput,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);
    // Stored as '' when the body carries only a quote: the column is NOT NULL
    // and has always held farmer-written text, so a generated summary would put
    // prose the farmer never wrote in front of the operator.
    const sanitizedMessage = sanitizePlainText(input.message ?? '');
    const key = idempotencyKey ?? null;

    const lead = await runInTenantContext(ctx, async (db) => {
        // Replay check, scoped by `inquirerTenantId`.
        //
        // This comment used to read "InsuranceLead is not tenant-scoped and
        // carries no RLS — so one farm's key can never return another farm's
        // lead", which had the causality backwards: the safety came from the
        // `where` below, and offering the ABSENCE of a policy as the reason
        // gave the next reader no cause to add one.
        //
        // As of P1.7 the table DOES carry RLS
        // (`insurance_lead_inquirer_isolation`, migration 20261002190000), so
        // there are now two independent reasons this cannot cross farms: the
        // predicate here, and the policy underneath it. The predicate is still
        // required — RLS is a floor, not a substitute for asking the right
        // question.
        if (key) {
            const existing = await db.insuranceLead.findFirst({
                where: { inquirerTenantId: ctx.tenantId, clientMutationId: key },
            });
            // Return it AS IT IS: no second row, no second audit entry, no
            // second notification, and above all no second operator email.
            // The `replayed` flag has to travel OUT of the transaction,
            // because the notification calls sit outside it — returning the
            // row alone would commit nothing and still send a second email.
            if (existing) return { row: existing, replayed: true };
        }

        // After the replay check, so a retry returns the original even if the
        // parcel has gone since. Both ids are plain strings with no foreign
        // key, and an ask about somebody else's field is not an ask.
        const [parcel, location] = await Promise.all([
            db.parcel.findFirst({
                where: { id: input.parcelId, tenantId: ctx.tenantId },
                select: { id: true },
            }),
            input.locationId
                ? db.location.findFirst({
                      where: { id: input.locationId, tenantId: ctx.tenantId },
                      select: { id: true },
                  })
                : null,
        ]);
        if (!parcel) throw codedBadRequest('INVALID_PARCEL', 'That parcel was not found.');
        if (input.locationId && !location) {
            throw codedBadRequest('INVALID_LOCATION', 'That location was not found.', { id: input.locationId });
        }

        const quote = buildQuoteSnapshot(input.quote, await currencySymbolFor(db, ctx.tenantId));

        // The P2002 catch is back, for a DIFFERENT reason than the one removed
        // on 2026-09-24. That unique was (parcelId, inquirerTenantId) and
        // capped a farmer to one ask per parcel. This one is
        // (inquirerTenantId, clientMutationId) and exists to make a retry
        // idempotent — so a violation here means two requests raced past the
        // pre-check above, and the right answer is the original row.
        // The unique violation is deliberately NOT caught here. A failed write
        // ABORTS this transaction, so a re-read inside it cannot run — the
        // backstop lives at the top level, in a fresh transaction, exactly as
        // sendExchangeMessage does it.
        const row = await db.insuranceLead.create({
            data: {
                inquirerTenantId: ctx.tenantId,
                inquirerUserId: ctx.userId,
                parcelId: input.parcelId,
                locationId: input.locationId ?? null,
                message: sanitizedMessage,
                riskJson: (input.risk ?? undefined) as Prisma.InputJsonValue | undefined,
                quoteJson: (quote ?? undefined) as Prisma.InputJsonValue | undefined,
                clientMutationId: key,
            },
        });

        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'InsuranceLead',
            entityId: row.id,
            details: `Insurance quote request for parcel ${input.parcelId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'InsuranceLead',
                operation: 'created',
                after: {
                    parcelId: input.parcelId,
                    // No free text: the product key and the engine version are
                    // what make a stored quote traceable to its rounding rules.
                    ...(quote
                        ? { productKey: quote.productKey, engineVersion: quote.engineVersion }
                        : {}),
                },
                summary: 'Insurance quote request',
            },
        });
        return { row, replayed: false };
    });

    // A replay is finished here: the original lead is returned unchanged and
    // NOTHING else happens — no second notification, no second operator email.
    if (lead.replayed) return lead.row;

    // Best-effort, fail-open — the lead is already committed.
    await notifyRequester(ctx);
    await notifyOperator(
        ctx,
        input,
        sanitizedMessage,
        lead.row.id,
        lead.row.quoteJson as InsuranceQuoteSnapshot | null,
    );
    return lead.row;
}


/**
 * Mail the platform operator that a farmer wants a quote.
 *
 * Fail-open like `notifyRequester`, and for the same reason: the lead row is
 * already committed and cannot be un-asked, so a mail failure must not turn a
 * successful request into an error the farmer sees. It is logged instead.
 *
 * ── Why this is enqueued as `audience: 'platform'` ──
 *
 * The tenant is the SUBJECT of this mail, not its reader. Routing it through
 * the tenant's own notification switch would let a farm silence the operator's
 * copy of their own enquiry — silently, which is the worst property a
 * notification can have.
 *
 * ── Why the locale is written out ──
 *
 * The recipient is an address from configuration with no `User` row behind it,
 * so there is no `uiLanguage` to resolve. The convention is that a producer
 * holding only an email states the locale EXPLICITLY, so the choice appears in
 * the diff rather than hiding in a default.
 *
 * ── Why an unset address is not an error ──
 *
 * `INSURANCE_LEAD_NOTIFY_EMAIL` is optional. With it unset the lead is still
 * recorded and the farmer still gets their confirmation; only the operator's
 * copy is skipped, and the skip is logged. A missing piece of configuration
 * must not cost a farmer their quote request.
 */
async function notifyOperator(
    ctx: RequestContext,
    input: CreateInsuranceLeadInput,
    message: string,
    /**
     * The LEAD id, and not the parcel id, is what this mail is deduped on.
     *
     * `buildDedupeKey` composes `tenant:type:email:entityId:DAY`, so keying on
     * the parcel meant a second ask for the same parcel on the same day
     * produced a row in `InsuranceLead` and NO email — silently, because
     * `enqueueEmail` skips a duplicate dedupeKey without erroring. That was
     * harmless while an ask was once-only per parcel. The moment repeat asks
     * were allowed it became the defect that eats exactly the message the
     * operator needs: the corrected land size, sent the same afternoon as the
     * first one.
     */
    leadId: string,
    /** The STORED snapshot. Never recomputed here — see the payload comment. */
    quoteSnapshot: InsuranceQuoteSnapshot | null,
): Promise<void> {
    const toEmail = env.INSURANCE_LEAD_NOTIFY_EMAIL;
    if (!toEmail) {
        logger.info('insurance.lead_operator_email_unset', {
            component: 'insurance',
            detail: 'INSURANCE_LEAD_NOTIFY_EMAIL is not configured; lead recorded without an operator copy',
        });
        return;
    }

    try {
        await runInTenantContext(ctx, async (db) => {
            const [tenant, parcel] = await Promise.all([
                db.tenant.findUnique({ where: { id: ctx.tenantId }, select: { name: true, slug: true } }),
                db.parcel.findFirst({
                    where: { id: input.parcelId, tenantId: ctx.tenantId },
                    select: { name: true, cropType: true, areaHa: true, location: { select: { name: true } } },
                }),
            ]);

            await enqueueEmail(db, {
                tenantId: ctx.tenantId,
                type: 'INSURANCE_LEAD',
                toEmail,
                audience: 'platform',
                locale: RECIPIENT_FALLBACK_LOCALE,
                entityId: leadId,
                requestId: ctx.requestId,
                payload: {
                    tenantName: tenant?.name ?? ctx.tenantSlug ?? ctx.tenantId,
                    tenantSlug: tenant?.slug ?? ctx.tenantSlug ?? '',
                    parcelName: parcel?.name ?? input.parcelId,
                    locationName: parcel?.location?.name ?? null,
                    cropType: parcel?.cropType ?? null,
                    areaHa: parcel?.areaHa != null ? Number(parcel.areaHa) : null,
                    message,
                    riskOverall: input.risk?.overall ?? null,
                    ndvi: input.risk?.ndvi ?? null,
                    ndmi: input.risk?.ndmi ?? null,
                    // Read from the STORED snapshot, never recomputed here.
                    // The operator has to see what the farmer was shown.
                    quote: quoteSnapshot,
                },
            });
        });
    } catch (err) {
        logger.warn('insurance.lead_operator_notify_failed', {
            component: 'insurance',
            detail: err instanceof Error ? err.message : String(err),
        });
    }
}

async function notifyRequester(ctx: RequestContext) {
    try {
        // The recipient is the person who just asked for the quote, so their
        // own stored preference is the right language — not the request's
        // cookie, which is the same thing today and would stop being so the
        // moment anything else enqueues this (#2511).
        const locale = await recipientLocaleForUser(ctx.userId);
        await runInTenantContext(ctx, async (db) => {
            await db.notification.create({
                data: {
                    tenantId: ctx.tenantId,
                    userId: ctx.userId,
                    type: 'GENERAL',
                    title: await translateFor(locale, 'notifications.insuranceQuote.title'),
                    message: await translateFor(locale, 'notifications.insuranceQuote.body'),
                    linkUrl: ctx.tenantSlug ? `/t/${ctx.tenantSlug}/farm-risk` : null,
                },
            });
        });
    } catch (err) {
        logger.warn('insurance.lead_notify_failed', {
            component: 'insurance',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
