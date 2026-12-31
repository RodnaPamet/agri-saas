'use client';

import { useTranslations } from 'next-intl';
import { SprayerSetting } from '@/components/agro/SprayerSetting';
import { Card } from '@/components/ui/card';
import type { SprayWindowStatus } from '@/lib/agro/rules';
import { cn } from '@/lib/cn';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { useWarningExplanation } from './useWarningExplanation';
import type { LocationSmartDefaults } from '@/app-layer/usecases/smart-defaults';

/**
 * SmartDefaultsBanner — surfaces today's spray-window suitability, a high
 * disease risk and the next crop-plan milestone for THIS field, so the
 * operator sees "is it a good day to spray, and what's coming up" without
 * leaving the location.
 *
 * All are read from the recall payload (derived from existing weather +
 * planting rows — no ML); a warning can be explained by AI on request. The
 * banner renders nothing when no signal is
 * available, so an unconfigured tenant never sees empty chrome.
 */

const SPRAY_TONE: Record<SprayWindowStatus, string> = {
    GOOD: 'text-content-success',
    CAUTION: 'text-content-warning',
    UNSUITABLE: 'text-content-error',
    UNKNOWN: 'text-content-muted',
};

const SPRAY_LABEL_KEY: Record<SprayWindowStatus, string> = {
    GOOD: 'sprayGood',
    CAUTION: 'sprayCaution',
    UNSUITABLE: 'sprayUnsuitable',
    UNKNOWN: 'sprayUnknown',
};

const STAGE_LABEL_KEY: Record<'sow' | 'transplant' | 'harvest', string> = {
    sow: 'stageSow',
    transplant: 'stageTransplant',
    harvest: 'stageHarvest',
};

/** Hour-of-day (0–24) → `HH:00` for the spray-window range. */
function formatHour(hour: number): string {
    return `${String(hour).padStart(2, '0')}:00`;
}

export function SmartDefaultsBanner({ data, locationId, canWrite = false, onSprayerSaved }: {
    data?: LocationSmartDefaults | null;
    locationId: string;
    /** May answer what the farm's sprayer does; `onSprayerSaved` reads the hours again. */
    canWrite?: boolean;
    onSprayerSaved?: () => void;
}) {
    const { formatDate } = useDateFormat();
    const { formatDecimal } = useNumberFormat();
    const t = useTranslations('locations.smart');
    const explanation = useWarningExplanation(locationId);
    const sprayWindow = data?.sprayWindow ?? null;
    const nextPlanting = data?.nextPlanting ?? null;
    // Only HIGH is a warning, as in the notification.
    const diseaseRisk = data?.diseaseRisk?.level === 'HIGH' ? data.diseaseRisk : null;
    if (!sprayWindow && !diseaseRisk && !nextPlanting) return null;

    const warnings = {
        ...(sprayWindow?.status === 'UNSUITABLE' ? { SPRAY_WINDOW: t('sprayWindowToday') } : {}),
        ...(diseaseRisk ? { DISEASE_RISK: t('diseaseRiskToday') } : {}),
    };

    const items = (
        <Card density="compact" className="flex flex-wrap items-start gap-x-section gap-y-tight">
            {sprayWindow && (
                <div className="min-w-0">
                    <p className="text-xs text-content-muted">{t('sprayWindowToday')}</p>
                    <p className={cn('text-sm font-medium', SPRAY_TONE[sprayWindow.status])}>
                        {t(SPRAY_LABEL_KEY[sprayWindow.status])}
                    </p>
                    {(sprayWindow.windows ?? []).length > 0 ? (
                        <p className="text-xs text-content-muted">
                            {t('bestSprayWindow')}:{' '}
                            {(sprayWindow.windows ?? [])
                                .map((w) => t('sprayWindowRange', { from: formatHour(w.startHour), to: formatHour(w.endHour) }))
                                .join(', ')}
                        </p>
                    ) : sprayWindow.status !== 'UNKNOWN' ? (
                        <p className="text-xs text-content-muted">{t('sprayNoWindowToday')}</p>
                    ) : null}
                    {sprayWindow.reasonCodes.length > 0 && (
                        <p className="text-xs text-content-muted">
                            {sprayWindow.reasonCodes
                                .map((r) => t(`sprayReason.${r.code}`, Object.fromEntries(Object.entries(r.params).map(([name, value]) => [name, formatDecimal(value, 1)]))))
                                .join(' · ')}
                        </p>
                    )}
                    <SprayerSetting reducesDrift={sprayWindow.sprayerReducesDrift ?? null} canWrite={canWrite && onSprayerSaved !== undefined} onSaved={() => onSprayerSaved?.()} />
                    {warnings.SPRAY_WINDOW && explanation.button('SPRAY_WINDOW', warnings.SPRAY_WINDOW)}
                </div>
            )}
            {diseaseRisk && warnings.DISEASE_RISK && (
                <div className="min-w-0">
                    <p className="text-xs text-content-muted">{warnings.DISEASE_RISK}</p>
                    <p className="text-sm font-medium text-content-error">{t('diseaseHigh')}</p>
                    <p className="text-xs text-content-muted">
                        {diseaseRisk.reasonCodes.map((r) => t(`diseaseReason.${r.code}`, r.params)).join(' · ')}
                    </p>
                    {explanation.button('DISEASE_RISK', warnings.DISEASE_RISK)}
                </div>
            )}
            {nextPlanting && (
                <div className="min-w-0">
                    <p className="text-xs text-content-muted">{t('nextCropPlanTask')}</p>
                    <p className="text-sm font-medium">
                        {t(STAGE_LABEL_KEY[nextPlanting.stage])} {nextPlanting.label}
                    </p>
                    <p className="text-xs text-content-muted">{formatDate(new Date(nextPlanting.date))}</p>
                </div>
            )}
        </Card>
    );
    if (Object.keys(warnings).length === 0) return items;
    return (
        <div className="space-y-tight">
            {items}
            {explanation.result(warnings)}
        </div>
    );
}

export default SmartDefaultsBanner;
