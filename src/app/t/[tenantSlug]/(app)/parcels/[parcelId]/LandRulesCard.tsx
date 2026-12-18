'use client';

/**
 * «Какво важи за парцела» (roadmap step 4, #3521): the land rules that apply
 * to this parcel, worded from `GET …/land-rules`. It never decides anything
 * itself; it says what the server worked out, and why where that matters:
 *   - an unknown input reads as "not known yet", never as "does not apply";
 *   - a width that assumed the zone says so;
 *   - over 12° is a condition (a specialist's scheme), never a ban;
 *   - the farmer's own zone statement is worded as theirs;
 *   - what depends on the farmer's practice — the liquid fraction of manure,
 *     what is on the field in winter — is an "if you…" line, never a guess.
 */
import { useFormatter, useTranslations } from 'next-intl';
import { Heading } from '@/components/ui/typography';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';

type Applies = 'yes' | 'no' | 'unknown';

export interface ParcelLandRules {
    inZone: Applies;
    zoneBasis: 'map' | 'map-partial' | 'statement' | 'unknown';
    waterStrip: {
        applies: Applies;
        metres: number | null;
        areaHa: number | null;
        noSprayMetres: number | null;
        assumedInZone: boolean;
        pending: Array<'water' | 'slope'>;
        lowConfidenceSlope: boolean;
        liquidFraction: { metres: number; areaHa: number | null } | null;
    };
    slopeTillage: { applies: Applies; lowConfidenceSlope: boolean };
    nitrogenSlope: { applies: Applies; rule: 'standard' | 'anti-erosion' | 'anti-erosion-subsurface' | 'specialist-scheme' | null };
    nitrogenCeiling: { applies: Applies; kgPerDecare: number };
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

export function LandRulesCard({ parcelId }: { parcelId: string }) {
    const t = useTranslations('ag.parcelHistory.landRules');
    const format = useFormatter();
    const { data, error } = useTenantSWR<ParcelLandRules>(`/agro/parcels/${parcelId}/land-rules`);
    const num = (v: number, digits = 1) => format.number(v, { maximumFractionDigits: digits });
    const { formatDayMonth: dayMonth, formatDateLong } = useDateFormat();

    const lines: Array<{ key: string; text: string; strong?: boolean; muted?: boolean }> = [];
    if (data) {
        const s = data.inputs.slope;
        if (s.status === 'measured' && s.medianPct !== null && s.medianDeg !== null) {
            lines.push({ key: 'slope', text: t('slope', { pct: num(s.medianPct), deg: num(s.medianDeg) }) });
            if (s.lowConfidence) lines.push({ key: 'slopeLow', text: t('slopeLowConfidence'), muted: true });
        }

        const w = data.waterStrip;
        if (w.applies === 'yes' && w.metres !== null) {
            lines.push({ key: 'strip', strong: true, text: t('stripYes', { metres: w.metres, ha: num(w.areaHa ?? 0, 2) }) });
            if (w.noSprayMetres) lines.push({ key: 'spray', text: t('stripNoSpray', { metres: w.noSprayMetres }) });
            if (w.liquidFraction) {
                lines.push({
                    key: 'liquid',
                    text: t('stripLiquid', { metres: w.liquidFraction.metres, ha: num(w.liquidFraction.areaHa ?? 0, 2) }),
                });
            }
            if (w.assumedInZone) lines.push({ key: 'assumed', text: t('stripAssumedZone'), muted: true });
        } else if (w.applies === 'no') {
            lines.push({ key: 'strip', text: t('stripNo') });
        } else {
            lines.push({ key: 'strip', muted: true, text: w.pending.includes('water') ? t('stripPendingWater') : t('stripPendingSlope') });
        }

        const tl = data.slopeTillage.applies;
        lines.push({
            key: 'tillage',
            strong: tl === 'yes',
            muted: tl === 'unknown',
            text: tl === 'yes' ? t('tillageYes')
                : tl === 'no' ? t('tillageNo')
                : data.inputs.slope.unknownReason === 'elevation-pending' ? t('tillagePending')
                : t('tillageUnknown'),
        });

        const stated = data.zoneBasis === 'statement';
        const zoneText =
            data.inZone === 'yes' ? (stated ? t('zoneYesStatement') : t('zoneYes'))
            : data.inZone === 'no' ? (stated ? t('zoneNoStatement') : t('zoneNo'))
            : t('zoneUnknown');
        lines.push({ key: 'zone', text: zoneText, strong: data.inZone === 'yes', muted: data.inZone === 'unknown' });
        if (data.inZone === 'yes') {
            const rule = data.nitrogenSlope.rule;
            if (rule && rule !== 'standard') lines.push({ key: 'nslope', strong: true, text: t(N_RULE_KEY[rule]) });
            lines.push({ key: 'ceiling', text: t('nCeiling', { kg: data.nitrogenCeiling.kgPerDecare }) });
            const ban = data.nitrogenWinterBan;
            if (ban.applies === 'yes') {
                const half = ban.half === 'south' ? ban.south : ban.half === 'north' ? ban.north : null;
                lines.push({
                    key: 'winter',
                    strong: true,
                    text: half
                        ? t(ban.half === 'south' ? 'winterBanSouth' : 'winterBanNorth', { from: dayMonth(half.from), to: dayMonth(half.to) })
                        : t('winterBanEither', { from: dayMonth(ban.south.from), southTo: dayMonth(ban.south.to), northTo: dayMonth(ban.north.to) }),
                });
                for (const x of ban.exceptions) {
                    lines.push({ key: `winter-${x.id}`, text: t(EXCEPTION_KEY[x.id], { from: dayMonth(x.from), to: dayMonth(x.to) }) });
                }
            }
        }
    }

    return (
        <section id="land-rules" className="space-y-default" aria-live="polite">
            <Heading level={2}>{t('title')}</Heading>
            <div className="space-y-tight rounded-md border border-border-default px-3 py-2 text-sm">
                {error && !data ? (
                    <p className="text-content-muted">{t('loadFailed')}</p>
                ) : !data ? (
                    <p className="text-content-subtle">{t('loading')}</p>
                ) : (
                    <>
                        {lines.map((l) => (
                            <p key={l.key} className={l.strong ? 'font-semibold' : l.muted ? 'text-content-muted' : undefined}>
                                {l.text}
                            </p>
                        ))}
                        <p className="text-xs text-content-subtle">{t('asOf', { date: formatDateLong(data.rulesAsOf) })}</p>
                        {data.attribution.copernicus ? (
                            <p className="text-xs text-content-subtle">{t('copernicus', { credit: data.attribution.copernicus })}</p>
                        ) : null}
                        {data.attribution.osm ? <p className="text-xs text-content-subtle">{t('osm')}</p> : null}
                    </>
                )}
            </div>
        </section>
    );
}
