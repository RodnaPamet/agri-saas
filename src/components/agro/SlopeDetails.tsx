'use client';

/**
 * Everything the slope read measured, behind the map label's «i» (owner,
 * 2026-12-18): the median that the label shows, the mean, the steep tenth,
 * the area in each band of BOTH orders, how many points it rests on, and the
 * model's credit — and the two rules the slope sets, beside their bands
 * (owner, 2026-12-19; `land-rule-lines`).
 */
import { useFormatter, useTranslations } from 'next-intl';
import { sharePct, type ParcelSlopeView } from './parcel-slope';
import { RuleLines, useLandRuleLines } from './land-rule-lines';

export function SlopeDetails({ slope }: { slope: ParcelSlopeView }) {
    const t = useTranslations('ag.parcelSlope');
    const rules = useLandRuleLines(slope.parcelId);
    const format = useFormatter();
    const num = (v: number) => format.number(v, { maximumFractionDigits: 1 });
    const b = slope.bands;
    return (
        <div id="parcel-slope-details" className="space-y-tight text-sm">
            {slope.medianPct !== null && slope.medianDeg !== null ? (
                <p>{t('median', { pct: num(slope.medianPct), deg: num(slope.medianDeg) })}</p>
            ) : null}
            {slope.meanPct !== null && slope.meanDeg !== null ? (
                <p>{t('mean', { pct: num(slope.meanPct), deg: num(slope.meanDeg) })}</p>
            ) : null}
            {slope.p90Deg !== null ? <p>{t('p90', { deg: num(slope.p90Deg) })}</p> : null}
            {b ? (
                <>
                    <p className="font-medium">{t('bandsPct')}</p>
                    <RuleLines lines={rules?.tillage ? [rules.tillage] : []} />
                    <ul className="space-y-tight">
                        <li>{t('pctUpTo5', { share: sharePct(b.percent.upTo5) })}</li>
                        <li>{t('pct5to10', { share: sharePct(b.percent.from5to10) })}</li>
                        <li>{t('pctOver10', { share: sharePct(b.percent.over10) })}</li>
                    </ul>
                    <p className="font-medium">{t('bandsDeg')}</p>
                    <RuleLines lines={rules?.nitrateSlope ? [rules.nitrateSlope] : []} />
                    <ul className="space-y-tight">
                        <li>{t('degUnder3', { share: sharePct(b.degrees.under3) })}</li>
                        <li>{t('deg3to6', { share: sharePct(b.degrees.from3to6) })}</li>
                        <li>{t('deg6to12', { share: sharePct(b.degrees.from6to12) })}</li>
                        <li>{t('degOver12', { share: sharePct(b.degrees.over12) })}</li>
                    </ul>
                </>
            ) : null}
            {slope.pixels !== null && slope.pixelM !== null ? (
                <p className="text-content-muted">{t('pixels', { n: slope.pixels, m: Math.round(slope.pixelM) })}</p>
            ) : null}
            {slope.lowConfidence ? <p className="text-content-muted">{t('lowConfidence')}</p> : null}
            <p className="text-content-muted">{t('surfaceModel')}</p>
            <p className="text-xs text-content-subtle">{t('credit', { credit: slope.attribution })}</p>
        </div>
    );
}
