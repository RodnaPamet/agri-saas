/**
 * AI field briefing — the read-model behind the dashboard's "Field
 * briefing" card (which replaced the static season-recap card).
 *
 * It assembles a snapshot of the farm's fields — crop + area from the
 * parcel graph, plus TODAY's field-area mean NDVI/NDMI from Google Earth
 * Engine when creds are configured — together with the season figures,
 * open-task count, and recent-journal signal, and asks Claude Haiku for a
 * short "what's important to do today" briefing.
 *
 * FAIL-SAFE + DEGRADING by construction:
 *   - No Claude key  → `aiConfigured: false`, `briefing: null` (card hides).
 *   - No GEE creds / no field geometry / an EE hiccup → the field simply
 *     carries no satellite reading; the AI still briefs from crop + season +
 *     activity context. `satelliteAvailable` reflects whether any real
 *     reading was obtained this run, so the card can label the data basis.
 *
 * Cost practice: a successful briefing is cached per tenant, day and language
 * (6h TTL) in Redis, so the dashboard's frequent SWR polls cost at most one EE +
 * Haiku pass each. A FAILED generation is remembered for 15
 * minutes, because the failure is paid for too, and one lock per tenant and
 * day keeps requests that arrive together from each paying.
 */
import { RequestContext } from '../types';
import { assertCanRead, assertNotWithheld } from '../policies/common';
import { listLocations, listLocationParcels } from './location';
import { listMyFarmTasks } from './farm-task';
import { listLogEntries } from './journal';
import { getSeasonRecap } from './season-recap';
import {
    generateFieldBriefing,
    isFieldBriefingConfigured,
    type FieldBriefing,
    type BriefingFieldInput,
    type BriefingKnowledgeSnippet,
} from '../ai/field-briefing';
import { retrieve } from '../ai/rag/retrieve';
import { readBlockIndexMeans } from './block-imagery';
import { awaitFlight, takeFlight } from '../ai/single-flight';
import { CROP_VALUES } from '@/lib/agriculture/crop-options';
import { cropPickerValueFor } from '@/lib/grain/crop-picker';
import { translateFor } from '@/lib/i18n/server-messages';
import type { Locale } from '@/lib/i18n/locales';
import { normalizeCommodity } from '@/lib/market/commodity-vocabulary';
import { getCacheRedis } from '@/lib/redis';
import { cropSeasonLine } from '@/lib/agro/crop-season';
import { resolveRequestLocale } from '@/lib/i18n/request-locale';
import { logger } from '@/lib/observability/logger';

/** The dashboard card payload. */
export interface FieldBriefingPayload {
    /** Whether a Claude key is configured on this deployment. */
    aiConfigured: boolean;
    /** Whether GEE satellite creds are configured on this deployment. */
    satelliteConfigured: boolean;
    /** Whether at least one field carried a real satellite reading this run. */
    satelliteAvailable: boolean;
    /** ISO timestamp the briefing was produced (or attempted). */
    generatedAt: string;
    /** The date the briefing is for, `YYYY-MM-DD`. */
    date: string;
    /** Number of mapped fields considered. */
    fieldCount: number;
    /** The AI briefing, or null when unavailable (card hides). */
    briefing: FieldBriefing | null;
    /**
     * Knowledge-base sources the briefing was grounded in (W1/#89 +
     * W2/#90) — deduplicated by `source` label. Only passages ABOUT the
     * farm's crop count: empty when the knowledge base has none for it
     * (nothing is written about canola or peas), or no crop is mapped yet.
     * `FieldBriefingCard` renders this so a grounded answer is visibly
     * traceable, per the same "don't let a grounded answer look identical
     * to an ungrounded one" principle as the `/knowledge` ask box.
     */
    sources: Array<{ source: string; sourceType: string }>;
}

/** How many fields to include in the briefing context. */
const MAX_FIELDS = 8;
/** Cap the per-run Earth Engine reduces (each is one round-trip). */
const MAX_SATELLITE_FIELDS = 6;
/** Composite window: the 30 days ending today (matches the tile routes). */
const WINDOW_DAYS = 30;
const CACHE_TTL_SECONDS = 21_600; // 6h
/** How long a failed generation is not repeated. */
const FAILURE_TTL_SECONDS = 15 * 60;
/** Longer than a cold pass (satellite reads + up to two model calls). */
const LOCK_TTL_SECONDS = 90;

/**
 * Retrieval bound for the briefing's knowledge-base grounding (W1/#89).
 * Kept deliberately small: this runs on a dashboard card, once per
 * tenant per `CACHE_TTL_SECONDS` window (the 6h cache above already
 * amortises the cost — this bound is about keeping THAT one call cheap,
 * not about calling it often). 3 short chunks add a few hundred tokens
 * to a Haiku call that already has a MAX_TOKENS budget of 800; more than
 * that would start crowding out the actual satellite/season data the
 * briefing exists to summarise.
 */
const FIELD_BRIEFING_RAG_TOP_K = 3;

/**
 * A parcel's crop, by every name a knowledge passage may carry: as the farm
 * stored it, the catalogue's value (which the shared passages are tagged with)
 * and the Bulgarian label (which a farm's own articles use).
 */
async function cropNames(crop: string): Promise<string[]> {
    const value = cropPickerValueFor(normalizeCommodity(crop))
        || [...CROP_VALUES].find((v) => v.toLowerCase() === crop.toLowerCase())
        || crop;
    const label = CROP_VALUES.has(value) ? await translateFor('bg', `crops.${value}`) : value;
    const seen = new Map([crop, value, label].map((n) => [n.toLowerCase(), n]));
    return [...seen.values()];
}

function ymd(d: Date): string {
    return d.toISOString().slice(0, 10);
}

export async function getFieldBriefing(ctx: RequestContext): Promise<FieldBriefingPayload> {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'reports.view');

    const now = new Date();
    const date = ymd(now);
    const aiConfigured = isFieldBriefingConfigured();
    // Our own Sentinel-2 pipeline over the public archive (#3594): no
    // credentials, so always available; kept because clients branch on it.
    const satelliteConfigured = true;

    // Not configured for AI → nothing to generate; the card hides.
    if (!aiConfigured) {
        return {
            aiConfigured: false,
            satelliteConfigured,
            satelliteAvailable: false,
            generatedAt: now.toISOString(),
            date,
            fieldCount: 0,
            briefing: null,
            sources: [],
        };
    }

    // The reader's own language. `getLocale()` stood here and reads the
    // website's cookie, which the phone never sends, so a Bulgarian farmer read
    // English (owner, 2026-12-26).
    const locale = resolveRequestLocale();

    // Cache hit — one satellite + Haiku pass per tenant, day and language: the
    // entry is prose, and without the language in the key the first reader
    // chose it for the whole farm.
    // v3 (2026-12-26): a v2 entry may be in the wrong language.
    const cacheKey = `field-briefing:v3:${ctx.tenantId}:${date}:${locale}`;
    const cached = await readCached(cacheKey);
    if (cached) return cached;

    const flight = await takeFlight(cacheKey, LOCK_TTL_SECONDS);
    if (!flight.acquired) {
        // Somebody at this farm opened the dashboard a moment earlier. Their
        // answer is ours too, so wait for it instead of paying for a second.
        return (await awaitFlight(() => readCached(cacheKey))) ?? {
            aiConfigured: true,
            satelliteConfigured,
            satelliteAvailable: false,
            generatedAt: now.toISOString(),
            date,
            fieldCount: 0,
            briefing: null,
            sources: [],
        };
    }
    try {
        // Again, now that we hold the lock: the previous holder may have
        // finished between our miss and our turn.
        return (await readCached(cacheKey)) ?? (await generateAndCache(ctx, now, cacheKey, locale));
    } finally {
        await flight.release();
    }
}

async function readCached(cacheKey: string): Promise<FieldBriefingPayload | null> {
    try {
        const cached = await getCacheRedis()?.get(cacheKey);
        return cached ? (JSON.parse(cached) as FieldBriefingPayload) : null;
    } catch {
        return null; // redis hiccup — regenerate
    }
}

async function generateAndCache(
    ctx: RequestContext,
    now: Date,
    cacheKey: string,
    locale: Locale,
): Promise<FieldBriefingPayload> {
    const date = ymd(now);
    const redis = getCacheRedis();

    // ── Gather field context (crop + area + optional satellite means) ──
    const end = ymd(now);
    const start = ymd(new Date(now.getTime() - WINDOW_DAYS * 86_400_000));

    const locations = await listLocations(ctx);
    const fieldLocations = locations
        .filter((l) => l.kind === 'FIELD' && l.status === 'ACTIVE')
        .slice(0, MAX_FIELDS);

    let satelliteReads = 0;
    let satelliteAvailable = false;

    const fields: BriefingFieldInput[] = await Promise.all(
        fieldLocations.map(async (loc): Promise<BriefingFieldInput> => {
            const { parcels } = await listLocationParcels(ctx, loc.id);
            const crops = [
                ...new Set(
                    parcels
                        .map((p) => (p.cropType ?? '').trim())
                        .filter((c) => c.length > 0),
                ),
            ];
            const areaHa = parcels.reduce<number | null>((sum, p) => {
                if (p.areaHa == null) return sum;
                return (sum ?? 0) + p.areaHa;
            }, null);

            let ndvi: number | null = null;
            let ndmi: number | null = null;
            // Over the block's own parcel outlines (#3594), not its bounding
            // box: a block with no outline has nothing to read.
            const hasOutline = parcels.some((p) => p.geometry != null);
            if (hasOutline && satelliteReads < MAX_SATELLITE_FIELDS) {
                satelliteReads += 1;
                try {
                    const means = await readBlockIndexMeans(ctx, loc.id, start, end);
                    ndvi = means.ndvi;
                    ndmi = means.ndmi;
                    if (ndvi != null || ndmi != null) satelliteAvailable = true;
                } catch (error) {
                    // A failed read for one field must not sink the briefing.
                    logger.warn('field-briefing satellite read failed', {
                        component: 'ag',
                        locationId: loc.id,
                        error: error instanceof Error ? error.message : String(error),
                    });
                }
            }

            return {
                name: loc.name,
                crops,
                areaHa: areaHa != null ? Math.round(areaHa * 100) / 100 : null,
                ndvi,
                ndmi,
            };
        }),
    );

    // Season figures + activity signals (each fail-safe / bounded).
    const season = await getSeasonRecap(ctx).catch(() => null);
    const [tasks, journal] = await Promise.all([
        listMyFarmTasks(ctx).catch(() => []),
        // `includeTaskWritten` — the briefing is the ONE journal reader that
        // keeps seeing task-written entries. Its job is to summarise what
        // happened on the farm, and a briefing blind to spraying is less
        // useful rather than tidier (owner ruling 2026-10-10, the same one
        // that made the journal itself manual-only).
        listLogEntries(ctx, { includeTaskWritten: true }).catch(() => []),
    ]);

    const cropSeasons = [...new Set(fields.flatMap((f) => f.crops).map((c) => normalizeCommodity(c)))]
        .map((c) => (c ? cropSeasonLine(c, date) : null))
        .filter((line): line is string => line !== null);

    // ── W1/#89 — ground the briefing in the tenant's own SOPs + the
    // GLOBAL agronomy catalogue. Bounded to ONE `retrieve()` call keyed
    // off the farm's own primary crop (the first non-empty crop tag
    // across its mapped fields, deterministic) — see
    // FIELD_BRIEFING_RAG_TOP_K above for why the call itself stays
    // small. Asked for passages about THAT crop only: the vector branch has
    // no similarity floor, so without the filter a canola farm was shown
    // wheat notes and told the briefing rested on them. A failure here must
    // never sink the briefing, so it degrades the same way the satellite
    // reads above do — to "no additional grounding", not to an error.
    const primaryCrop = fields.find((f) => f.crops.length > 0)?.crops[0] ?? null;
    let knowledgeChunks: Awaited<ReturnType<typeof retrieve>> = [];
    if (primaryCrop) {
        const names = await cropNames(primaryCrop);
        knowledgeChunks = await retrieve(ctx, {
            query: names.join(' '),
            cropNames: names,
            topK: FIELD_BRIEFING_RAG_TOP_K,
            includeGlobal: true,
        }).catch((err) => {
            logger.warn('field-briefing: KB retrieval failed', {
                component: 'ag',
                tenantId: ctx.tenantId,
                error: err instanceof Error ? err.message : String(err),
            });
            return [];
        });
    }
    const knowledgeContext: BriefingKnowledgeSnippet[] = knowledgeChunks.map((c) => ({
        source: c.source,
        text: c.text,
    }));

    const briefing = await generateFieldBriefing({
        today: date,
        locale,
        satelliteAvailable,
        fields,
        season: season
            ? {
                  name: season.seasonName,
                  year: season.year,
                  totalAreaHa: season.totalAreaHa,
                  totalYieldTonnes: season.totalYieldTonnes,
                  avgYieldTPerHa: season.avgYieldTPerHa,
                  activityCount: season.activityCount,
              }
            : null,
        openTaskCount: tasks.length,
        recentJournalCount: journal.length,
        knowledgeContext,
        cropSeasons,
    });

    // Dedup by source label — several chunks commonly share one label
    // (e.g. every wheat corpus passage carries the same provenance).
    const sources: FieldBriefingPayload['sources'] = [
        ...new Map(knowledgeChunks.map((c) => [c.source, { source: c.source, sourceType: c.sourceType }])).values(),
    ];

    const payload: FieldBriefingPayload = {
        aiConfigured: true,
        satelliteConfigured: true,
        satelliteAvailable,
        generatedAt: now.toISOString(),
        date,
        fieldCount: fields.length,
        briefing,
        sources,
    };

    // A failure is cached too, briefly: it cost the same as a success, and an
    // uncached one is paid for again on every load.
    if (redis) {
        try {
            await redis.set(
                cacheKey,
                JSON.stringify(payload),
                'EX',
                briefing ? CACHE_TTL_SECONDS : FAILURE_TTL_SECONDS,
            );
        } catch {
            /* redis hiccup — the payload is still returned, just uncached */
        }
    }

    return payload;
}
