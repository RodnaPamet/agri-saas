'use client';

/**
 * The map sheet's slope line (owner, 2026-12-18): the number the map shows
 * inside the field, and an «i» that opens the rest. `open` is held by the page
 * so the label on the map can open the same details.
 */
import { useFormatter, useTranslations } from 'next-intl';
import { IconAction } from '@/components/ui/icon-action';
import { CircleInfo } from '@/components/ui/icons/nucleo';
import { SlopeDetails } from './SlopeDetails';
import type { ParcelSlopeView } from './parcel-slope';

export function SlopeSheetLine({
    slope,
    open,
    onOpenChange,
}: {
    slope: ParcelSlopeView | null;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const t = useTranslations('ag.parcelSlope');
    const format = useFormatter();
    // No outline: nothing to say about terrain, and the sheet says why elsewhere.
    if (!slope || slope.unknownReason === 'no-outline') return null;
    if (slope.status !== 'measured' || slope.medianPct === null || slope.medianDeg === null) {
        return (
            <p id="parcel-sheet-slope" className="text-sm text-content-muted">
                {slope.unknownReason === 'elevation-pending' ? t('pending') : t('unknown')}
            </p>
        );
    }
    const num = (v: number) => format.number(v, { maximumFractionDigits: 1 });
    return (
        <div id="parcel-sheet-slope" className="space-y-tight text-sm">
            <div className="flex items-center gap-tight">
                <p className="font-medium">{t('line', { pct: num(slope.medianPct), deg: num(slope.medianDeg) })}</p>
                <IconAction
                    icon={<CircleInfo />}
                    label={t('info')}
                    variant="ghost"
                    aria-expanded={open}
                    aria-controls="parcel-slope-details"
                    onClick={() => onOpenChange(!open)}
                />
            </div>
            {open ? <SlopeDetails slope={slope} /> : null}
        </div>
    );
}
