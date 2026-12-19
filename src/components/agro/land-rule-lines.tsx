'use client';

/**
 * The parcel's rules (#3521), split up where each belongs — owner,
 * 2026-12-19, on «Какво важи за парцела»: «break it down and keep only
 * what's important as part of other sections». There is no card of its own:
 *   - the strip without fertiliser by the water → «Водни обекти»;
 *   - ДЗЕС 5 (over 10%) → the slope's details, beside the % bands;
 *   - the zone's slope rule → the slope's details, beside the ° bands;
 *   - the nitrogen ceiling and the winter ban → «Нитратно уязвима зона».
 * Only what binds is said: a rule that does not apply, an unknown the section
 * beside already explains, the zone's own headline, and a winter-ban exception
 * with the ban's own dates are left out. The phone does the same
 * (agrent-ios `LandRuleLines`).
 */
import { useFormatter, useTranslations } from 'next-intl';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export type Applies = 'yes' | 'no' | 'unknown';

export interface ParcelLandRules {
    inZone: Applies;
    zoneBasis: 'map' | 'map-partial' | 'statement' | 'unknown';
    waterStrip: {
        applies: Applies;
        metres: number | null;
        areaHa: number | null;
        noSprayMetres: number | null;
        /** Of a 50 m strip, the grassed part (5 m); РД 09-792/2025. */
        grassedMetres?: number | null;
        assumedInZone: boolean;
        pending: Array<'water' | 'slope'>;
        lowConfidenceSlope: boolean;
        liquidFraction: { metres: number; areaHa: number | null } | null;
    };
    slopeTillage: { applies: Applies; lowConfidenceSlope: boolean };
    nitrogenSlope: { applies: Applies; rule: 'standard' | 'anti-erosion' | 'anti-erosion-subsurface' | 'specialist-scheme' | null };
    nitrogenCeiling: { applies: Applies; kgPerDecare: number };
    nitrogenSplit?: { applies: Applies; maxKgPerDecare: number; preSowingShare: number };
    nitrogenWinterBan: {
        applies: Applies;
        half: 'south' | 'north' | null;
        south: DayMonthSpan;
        north: DayMonthSpan;
        exceptions: Array<DayMonthSpan & { id: 'autumn-crops' | 'bare-for-sowing' | 'new-orchards' }>;
    };
    rulesAsOf: string;
    inputs: {
        slope: {
            status: 'measured' | 'unknown';
            unknownReason: 'no-outline' | 'elevation-pending' | 'no-elevation' | null;
            medianDeg: number | null;
            medianPct: number | null;
            lowConfidence: boolean;
        };
    };
    attribution: { osm: boolean; copernicus: string | null };
}

interface DayMonthSpan {
    /** MM-DD */
    from: string;
    to: string;
}

const EXCEPTION_KEY = {
    'autumn-crops': 'winterAutumnCrops',
    'bare-for-sowing': 'winterBareForSowing',
    'new-orchards': 'winterNewOrchards',
} as const;

const N_RULE_KEY = {
    'anti-erosion': 'nAntiErosion',
    'anti-erosion-subsurface': 'nSubsurface',
    'specialist-scheme': 'nSpecialist',
} as const;

export interface RuleLine {
    key: string;
    text: string;
    strong?: boolean;
    muted?: boolean;
}

export interface LandRuleParts {
    water: RuleLine[];
    tillage: RuleLine | null;
    nitrateSlope: RuleLine | null;
    nitrate: RuleLine[];
    asOf: string | null;
}

/** The parcel's rules, split up; null while they load or when they failed. */
export function useLandRuleLines(parcelId: string | null | undefined): LandRuleParts | null {
    const t = useTranslations('ag.parcelHistory.landRules');
    const format = useFormatter();
    const { formatDayMonth: dayMonth, formatDateLong } = useDateFormat();
    const { data } = useTenantSWR<ParcelLandRules>(parcelId ? `/agro/parcels/${parcelId}/land-rules` : null);
    if (!data) return null;
    const num = (v: number, digits = 1) => format.number(v, { maximumFractionDigits: digits });

    const water: RuleLine[] = [];
    const w = data.waterStrip;
    if (w.applies === 'yes' && w.metres !== null) {
        water.push({ key: 'strip', strong: true, text: t('stripYes', { metres: w.metres, ha: num(w.areaHa ?? 0, 2) }) });
        if (w.noSprayMetres) water.push({ key: 'spray', text: t('stripNoSpray', { metres: w.noSprayMetres }) });
        // Of 50 m, only the first 5 are grass (РД 09-792/2025).
        if (w.grassedMetres) {
            water.push({ key: 'grassed', text: t('stripGrassed', { grassed: w.grassedMetres, rest: w.metres - w.grassedMetres }) });
        }
        if (w.liquidFraction) {
            water.push({
                key: 'liquid',
                text: t('stripLiquid', { metres: w.liquidFraction.metres, ha: num(w.liquidFraction.areaHa ?? 0, 2) }),
            });
        }
        if (w.assumedInZone) water.push({ key: 'assumed', text: t('stripAssumedZone'), muted: true });
    }

    const tillage = data.slopeTillage.applies === 'yes' ? { key: 'tillage', strong: true, text: t('tillageYes') } : null;

    const inZone = data.inZone === 'yes';
    const rule = data.nitrogenSlope.rule;
    const nitrateSlope = inZone && rule && rule !== 'standard' ? { key: 'nslope', strong: true, text: t(N_RULE_KEY[rule]) } : null;

    const nitrate: RuleLine[] = [];
    if (inZone) {
        nitrate.push({ key: 'ceiling', strong: true, text: t('nCeiling', { kg: data.nitrogenCeiling.kgPerDecare }) });
        // ЗИУ 2.12: over 10%, mineral nitrogen in two goes (РД 09-792/2025).
        if (data.nitrogenSplit?.applies === 'yes') {
            nitrate.push({ key: 'split', strong: true, text: t('nSplit', { kg: data.nitrogenSplit.maxKgPerDecare }) });
        }
        const ban = data.nitrogenWinterBan;
        if (ban?.applies === 'yes') {
            const half = ban.half === 'south' ? ban.south : ban.half === 'north' ? ban.north : null;
            nitrate.push({
                key: 'winter',
                strong: true,
                text: half
                    ? t(ban.half === 'south' ? 'winterBanSouth' : 'winterBanNorth', { from: dayMonth(half.from), to: dayMonth(half.to) })
                    : t('winterBanEither', { from: dayMonth(ban.south.from), southTo: dayMonth(ban.south.to), northTo: dayMonth(ban.north.to) }),
            });
            // One with the ban's own dates says nothing new.
            const main = half ? [half] : [ban.south, ban.north];
            for (const x of ban.exceptions) {
                if (!(x.id in EXCEPTION_KEY)) continue;
                if (main.some((m) => m.from === x.from && m.to === x.to)) continue;
                nitrate.push({ key: `winter-${x.id}`, text: t(EXCEPTION_KEY[x.id], { from: dayMonth(x.from), to: dayMonth(x.to) }) });
            }
        }
    }

    return { water, tillage, nitrateSlope, nitrate, asOf: inZone ? t('asOf', { date: formatDateLong(data.rulesAsOf) }) : null };
}

/** A section's rule lines, under its own. */
export function RuleLines({ lines, footnote }: { lines: RuleLine[]; footnote?: string | null }) {
    if (lines.length === 0) return null;
    return (
        <div className="space-y-tight" data-testid="rule-lines">
            {lines.map((l) => (
                <p key={l.key} className={l.strong ? 'font-semibold' : l.muted ? 'text-content-muted' : undefined}>
                    {l.text}
                </p>
            ))}
            {footnote ? <p className="text-xs text-content-subtle">{footnote}</p> : null}
        </div>
    );
}
