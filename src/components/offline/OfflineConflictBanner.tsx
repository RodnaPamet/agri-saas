'use client';

/**
 * Resolution moment for offline writes that came back 409 STALE_DATA — the job
 * changed on the server while the operator's mark sat queued. Rather than
 * silently clobbering (or silently dropping) the queued edit, each conflict
 * surfaces here with two explicit choices:
 *   • Keep mine  → re-send the edit at the server's current version (it wins).
 *   • Use server → discard the queued edit and take the server's state.
 *
 * Two conflicts are not about a newer version. The edit put a harvest in stock
 * that already has its lot: it says so, and «keep» sends the rest of the edit.
 * Or the edit says there was no harvest while its lot is in stock: it says to
 * withdraw that harvest first, and «keep» sends the same edit again.
 *
 * An ordinary conflict on an edit that also puts a harvest in stock says so: the
 * label names only the edit, and «use server» would discard the harvest unseen.
 *
 * Renders nothing when there are no conflicts, so the happy path is invisible.
 */
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { isPhotoItem, type OutboxItem } from '@/lib/offline/outbox';
import { HarvestLotExistsError, harvestLotRefusal } from '@/lib/offline/harvest-lot-exists';
import type { ConflictResolution } from '@/lib/offline/use-offline-sync';

export interface OfflineConflictBannerProps {
    conflicts: OutboxItem[];
    onResolve: (id: string, resolution: ConflictResolution) => void;
    busyId?: string | null;
}

const carriesHarvest = (item: OutboxItem) =>
    !isPhotoItem(item) && !!(item.body as { harvest?: unknown } | null | undefined)?.harvest;

export function OfflineConflictBanner({ conflicts, onResolve, busyId }: OfflineConflictBannerProps) {
    const t = useTranslations('offline.conflict');
    if (!conflicts?.length) return null;

    return (
        <div className="space-y-tight" id="offline-conflicts">
            {conflicts.map((c) => {
                const lot = harvestLotRefusal(c.conflict?.server);
                const exists = lot instanceof HarvestLotExistsError;
                return (
                    <div
                        key={c.id}
                        role="alert"
                        className="space-y-default rounded-lg border border-border-warning bg-bg-warning px-3 py-3"
                    >
                        <div>
                            <p className="text-sm font-medium text-content-warning">
                                {!lot ? t('title') : exists ? t('harvestTitle') : t('harvestStandsTitle')}
                            </p>
                            <p className="text-sm text-content-muted">
                                {!lot
                                    ? t('description', { label: c.label })
                                    : exists
                                      ? t('harvestDescription', { label: c.label, code: lot.lotCode })
                                      : t('harvestStandsDescription', { label: c.label, code: lot.lotCode })}
                            </p>
                            {!lot && carriesHarvest(c) && (
                                <p className="mt-1 text-sm text-content-muted">{t('harvestInside')}</p>
                            )}
                        </div>
                        <div className="flex flex-wrap gap-tight">
                            <Button
                                size="sm"
                                variant="primary"
                                loading={busyId === c.id}
                                disabled={busyId === c.id}
                                onClick={() => onResolve(c.id, 'keep-mine')}
                            >
                                {!lot ? t('keepMine') : exists ? t('harvestKeepRest') : t('harvestSendAgain')}
                            </Button>
                            <Button
                                size="sm"
                                variant="secondary"
                                loading={busyId === c.id}
                                disabled={busyId === c.id}
                                onClick={() => onResolve(c.id, 'take-server')}
                            >
                                {lot ? t('harvestDropEdit') : t('takeServer')}
                            </Button>
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

export default OfflineConflictBanner;
