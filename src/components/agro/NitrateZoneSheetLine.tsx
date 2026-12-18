'use client';

/**
 * The map sheet's one line about a parcel's nitrate zone (#3529), and the
 * legend for the amber part when the map draws one. Worded by the same
 * `nitrateZoneWords` as the parcel page's card, so the two never disagree.
 * Renders nothing without an answer — a missing line, not a guessed one.
 */
import { useFormatter, useTranslations } from 'next-intl';
import { nitrateZoneOverlay, nitrateZoneWords, type NitrateZoneCoverage } from './nitrate-zone';

export function NitrateZoneSheetLine({ coverage }: { coverage: NitrateZoneCoverage | null }) {
    const t = useTranslations('ag.parcelHistory.nitrateZone');
    const format = useFormatter();
    if (!coverage) return null;
    const words = nitrateZoneWords(t, (v, digits) => format.number(v, { maximumFractionDigits: digits }), coverage);
    return (
        <div id="parcel-sheet-nitrate-zone" className="space-y-tight text-sm">
            <p className={words.inZone ? 'font-medium text-content-warning' : 'text-content-muted'}>{words.headline}</p>
            {nitrateZoneOverlay(coverage) ? <p className="text-content-muted">{t('mapLegend')}</p> : null}
        </div>
    );
}
