'use client';

/**
 * The map sheet's ДЗЕС 8 landscape features (#3576): what was detected on and
 * within 5 m of the parcel, each confirmable, deletable and — on the web —
 * redrawable, with the rules that come with them (keep them; no cutting
 * 1 March – 31 July). Every detection is a suggestion and says so, with the
 * year of the imagery it came from.
 *
 * The page owns redrawing, because the MAP does the editing: this section
 * asks for it (`onRedraw`) and offers save/cancel while it is on.
 */
import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { useToastWithUndo } from '@/components/ui/hooks';
import { apiPatch } from '@/lib/api-client';
import { Combobox } from '@/components/ui/combobox';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { editablePolygon, landscapeFeaturePath, type ParcelLandscapeFeatures } from './landscape-features';

const KIND_KEY = {
    SINGLE_TREE: 'kindSingleTree',
    TREE_ROW: 'kindTreeRow',
    TREE_GROUP: 'kindTreeGroup',
    HEDGEROW: 'kindHedgerow',
    LOW_SCRUB: 'kindLowScrub',
    GREEN_PART: 'kindGreenPart',
} as const;

/** The ДЗЕС 8б kinds a farmer may draw or switch to (#3619); never the NDVI sweep's. */
export const FARMER_KINDS = ['SINGLE_TREE', 'TREE_ROW', 'TREE_GROUP', 'HEDGEROW'] as const;
export type FarmerKind = (typeof FARMER_KINDS)[number];

/** Drawing a new feature (#3619): the kind chosen and whether a shape is drawn yet. */
export interface LandscapeAdding {
    kind: FarmerKind;
    hasShape: boolean;
    saving: boolean;
    failed: 'off-parcel' | 'other' | null;
}

export function LandscapeFeaturesSection({
    data,
    hidden,
    onHide,
    onChanged,
    redrawingId,
    onRedraw,
    onRedrawSave,
    onRedrawCancel,
    redrawSaving,
    redrawFailed,
    adding = null,
    onAddStart,
    onAddKind,
    onAddSave,
    onAddCancel,
}: {
    data: ParcelLandscapeFeatures | null;
    hidden: ReadonlySet<string>;
    onHide: (id: string, hide: boolean) => void;
    onChanged: () => Promise<unknown> | void;
    redrawingId: string | null;
    onRedraw: (featureId: string) => void;
    onRedrawSave: () => void;
    onRedrawCancel: () => void;
    redrawSaving: boolean;
    redrawFailed: boolean;
    /** Drawing a new feature on the map (#3619); null when not. */
    adding?: LandscapeAdding | null;
    onAddStart?: () => void;
    onAddKind?: (kind: FarmerKind) => void;
    onAddSave?: () => void;
    onAddCancel?: () => void;
}) {
    const t = useTranslations('ag.landscape');
    const format = useFormatter();
    const { formatDayMonth } = useDateFormat();
    const buildUrl = useTenantApiUrl();
    const triggerUndo = useToastWithUndo();
    const [busy, setBusy] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);

    if (!data) return null;
    const num = (v: number) => format.number(v, { maximumFractionDigits: 0 });
    const shown = data.features.filter((f) => !hidden.has(f.id));

    const confirmFeature = async (id: string) => {
        setBusy(id);
        setFailed(false);
        try {
            await apiPatch(buildUrl(landscapeFeaturePath(id)), { status: 'CONFIRMED' });
            await onChanged();
        } catch {
            setFailed(true);
        } finally {
            setBusy(null);
        }
    };

    const kindOptions = FARMER_KINDS.map((k) => ({ value: k, label: t(KIND_KEY[k]) }));
    const setKind = async (id: string, kind: FarmerKind) => {
        setBusy(id);
        setFailed(false);
        try {
            await apiPatch(buildUrl(landscapeFeaturePath(id)), { kind });
            await onChanged();
        } catch {
            setFailed(true);
        } finally {
            setBusy(null);
        }
    };

    const remove = (id: string) => {
        onHide(id, true);
        triggerUndo({
            message: t('deleted'),
            undoMessage: t('undo'),
            action: () => apiPatch(buildUrl(landscapeFeaturePath(id)), { status: 'DELETED' }),
            undoAction: () => onHide(id, false),
            onCommit: () => void onChanged(),
            onError: () => {
                onHide(id, false);
                setFailed(true);
            },
        });
    };

    return (
        <section id="parcel-sheet-landscape" className="space-y-tight text-sm" aria-labelledby="parcel-sheet-landscape-title">
            <p id="parcel-sheet-landscape-title" className="font-medium text-content-emphasis">{t('title')}</p>

            {data.scannedAt === null ? (
                <p className="text-content-muted">{data.scanPending ? t('scanning') : t('notScanned')}</p>
            ) : shown.length === 0 ? (
                <p className="text-content-muted">{t('none')}</p>
            ) : (
                <>
                    <p className="text-content-muted">{t('checkOnSite')}</p>
                    <ul className="max-h-72 space-y-tight overflow-y-auto">
                        {shown.map((f) => {
                            const year = f.imageryDate ? f.imageryDate.slice(0, 4) : null;
                            const canRedraw = editablePolygon(f) !== null;
                            const redrawing = redrawingId === f.id;
                            return (
                                <li key={f.id} className="space-y-tight rounded-md border border-border-subtle px-2 py-1.5">
                                    <div className="flex flex-wrap items-baseline justify-between gap-tight">
                                        <span className="font-medium">{t(KIND_KEY[f.kind])}</span>
                                        <span className={f.status === 'CONFIRMED' ? 'text-content-success' : 'text-content-muted'}>
                                            {f.status === 'CONFIRMED' ? t('confirmed') : t('suggested')}
                                        </span>
                                    </div>
                                    {f.kind === 'LOW_SCRUB' ? (
                                        // Low scrub (#3584): no height (under 2 m is all that is
                                        // known), and said plainly not to be a feature to keep.
                                        <>
                                            <p className="text-content-muted">{t('scrubMeasures', { length: num(f.lengthM), width: num(f.widthM) })}</p>
                                            <p className="text-content-muted">{t('scrubNote')}</p>
                                        </>
                                    ) : f.kind === 'GREEN_PART' ? (
                                        // A part of the field over 1 ha (owner 2026-12-19): its area,
                                        // not its sides, and what it may be.
                                        <>
                                            <p className="text-content-muted">{t('greenPartMeasures', { ha: format.number(Math.round(f.areaM2 / 1_000) / 10, { maximumFractionDigits: 1 }) })}</p>
                                            <p className="text-content-muted">{t('greenPartNote')}</p>
                                        </>
                                    ) : (
                                        <p className="text-content-muted">
                                            {/* A drawn feature (#3619) has no measured height: its size only. */}
                                            {f.source === 'farmer' && f.maxHeightM === 0
                                                ? t('measuresNoHeight', { length: num(f.lengthM), width: num(f.widthM) })
                                                : t('measures', { length: num(f.lengthM), width: num(f.widthM), height: num(f.maxHeightM) })}
                                            {year ? ` · ${t('imagery', { year })}` : ''}
                                        </p>
                                    )}
                                    {/* The 12-month Sentinel-2 check (#3583): a prompt to look, never a finding. */}
                                    {f.satelliteCheck === 'CLEARED_SUSPECT' ? (
                                        <p className="font-medium text-content-warning">{t('clearedSuspect')}</p>
                                    ) : f.satelliteCheck === 'PRESENT' ? (
                                        <p className="text-content-muted">{t('satellitePresent')}</p>
                                    ) : f.satelliteCheck === 'TOO_SMALL' ? (
                                        <p className="text-content-muted">{t('satelliteTooSmall')}</p>
                                    ) : f.satelliteCheck === 'NO_DATA' ? (
                                        <p className="text-content-muted">{t('satelliteNoData')}</p>
                                    ) : null}
                                    {redrawing ? (
                                        <div className="space-y-tight">
                                            <p className="text-content-muted">{t('redrawHint')}</p>
                                            <div className="flex flex-wrap gap-tight">
                                                <Button size="sm" variant="primary" loading={redrawSaving} onClick={onRedrawSave}>{t('save')}</Button>
                                                <Button size="sm" variant="secondary" onClick={onRedrawCancel}>{t('cancel')}</Button>
                                            </div>
                                            {redrawFailed ? <p className="text-content-error">{t('saveFailed')}</p> : null}
                                        </div>
                                    ) : (
                                        <div className="flex flex-wrap gap-tight">
                                            {f.status === 'SUGGESTED' ? (
                                                <Button size="sm" variant="secondary" loading={busy === f.id} onClick={() => void confirmFeature(f.id)}>
                                                    {t('confirm')}
                                                </Button>
                                            ) : null}
                                            {canRedraw ? (
                                                <Button size="sm" variant="secondary" disabled={redrawingId !== null} onClick={() => onRedraw(f.id)}>
                                                    {t('redraw')}
                                                </Button>
                                            ) : null}
                                            {(FARMER_KINDS as readonly string[]).includes(f.kind) ? (
                                                <div className="min-w-[12rem]">
                                                    <Combobox
                                                        id={`landscape-kind-${f.id}`}
                                                        options={kindOptions}
                                                        selected={kindOptions.find((o) => o.value === f.kind) ?? null}
                                                        setSelected={(opt) => { if (opt && opt.value !== f.kind) void setKind(f.id, opt.value as FarmerKind); }}
                                                        placeholder={t('kindLabel')}
                                                        searchPlaceholder={t('kindLabel')}
                                                    />
                                                </div>
                                            ) : null}
                                            <Button size="sm" variant="ghost" disabled={redrawingId !== null} onClick={() => remove(f.id)}>
                                                {t('delete')}
                                            </Button>
                                        </div>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                </>
            )}

            {/* Mark a feature on the parcel (#3619; owner 2026-12-19). */}
            {adding ? (
                <div id="landscape-add" className="space-y-tight rounded-md border border-border-subtle px-2 py-1.5">
                    <p className="text-content-muted">{t('addHint')}</p>
                    <div className="min-w-[12rem]">
                        <Combobox
                            id="landscape-add-kind"
                            options={kindOptions}
                            selected={kindOptions.find((o) => o.value === adding.kind) ?? null}
                            setSelected={(opt) => { if (opt) onAddKind?.(opt.value as FarmerKind); }}
                            placeholder={t('kindLabel')}
                            searchPlaceholder={t('kindLabel')}
                        />
                    </div>
                    <div className="flex flex-wrap gap-tight">
                        <Button size="sm" variant="primary" disabled={!adding.hasShape} loading={adding.saving} onClick={onAddSave}>{t('save')}</Button>
                        <Button size="sm" variant="secondary" onClick={onAddCancel}>{t('cancel')}</Button>
                    </div>
                    {adding.failed ? (
                        <p className="text-content-error">{adding.failed === 'off-parcel' ? t('addOffParcel') : t('saveFailed')}</p>
                    ) : null}
                </div>
            ) : onAddStart && redrawingId === null ? (
                <Button id="landscape-add-open" size="sm" variant="secondary" onClick={onAddStart}>{t('add')}</Button>
            ) : null}
            {failed ? <p className="text-content-error">{t('saveFailed')}</p> : null}
            {data.woodlandM2 > 0 ? (
                <p className="text-content-muted">{t('woodland', { ha: format.number(data.woodlandM2 / 10_000, { maximumFractionDigits: 1 }) })}</p>
            ) : null}
            <p>{t('keep')}</p>
            <p>{t('cuttingBan', { from: formatDayMonth(data.noCutting.from), to: formatDayMonth(data.noCutting.to) })}</p>
            <p className="text-xs text-content-subtle">{t('credit')}</p>
        </section>
    );
}
