'use client';

/**
 * OfflineFieldPanel — the phones-with-gloves operator view of a spray
 * job. Big touch targets; marking a line works OFFLINE: the mutation is
 * optimistically applied and queued in the outbox, then flushed on
 * reconnect (see src/lib/offline). A status bar shows online/offline +
 * the pending-sync count with a manual "Sync now".
 *
 * Distinct from the in-app `FieldOperationPanel` (which marks online-only
 * via apiPatch) — this is the installable-PWA field client.
 */
import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { Geometry } from 'geojson';
import { Button } from '@/components/ui/button';
import { OfflineSyncBar } from '@/components/offline/OfflineSyncBar';
import { PushOptIn } from '@/components/pwa/PushOptIn';
import { FadeIn } from '@/components/ui/motion/FadeIn';
import { haptic } from '@/lib/haptics';
import { playSound } from '@/lib/sound';
import { AgStatusBadge } from '@/components/ag/ag-status';
import { Heading } from '@/components/ui/typography';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { useMediaQuery } from '@/components/ui/hooks';
import { cn } from '@/lib/cn';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { useOfflineSync, type ConflictResolution } from '@/lib/offline/use-offline-sync';
import { OfflineConflictBanner } from '@/components/offline/OfflineConflictBanner';
import { saveFieldSnapshot, readFieldSnapshot } from '@/lib/offline/field-snapshot';
import type { MapParcel } from '@/components/ui/map/MapCanvas';

const MapCanvas = dynamic(() => import('@/components/ui/map/MapCanvas').then((m) => m.MapCanvas), { ssr: false });

type LineStatus = 'PENDING' | 'DONE' | 'SKIPPED';
interface Line {
    id: string;
    status: LineStatus;
    doseValue: string | number;
    /** Optimistic-lock version — captured at enqueue, sent as If-Match on replay. */
    version: number;
    parcel?: { id: string; name: string; areaHa?: number | null } | null;
    product?: { id: string; name: string } | null;
    doseUnit?: { id: string; symbol: string } | null;
}
interface FieldOpView {
    task: { id: string; key?: string | null; title: string; status: string };
    lines: Line[];
    parcels: Array<{ id: string; name: string; areaHa?: number | null; geometry: unknown }>;
    location: { id: string; name: string; boundsJson: unknown } | null;
    progress: { total: number; done: number };
}

/**
 * Set one line's status in the view, recompute progress, and persist the
 * snapshot — the ONE transform used by both the optimistic write and its
 * revert (#933).
 *
 * Shared deliberately. The revert used to be `await mutate()`, which is not the
 * inverse of anything: the optimistic write also persisted the snapshot, so an
 * undo that touches only SWR leaves the phantom on disk. Two hand-written
 * halves of one operation is how they drift; expressing the undo as the same
 * transform with the ORIGINAL status makes that structural.
 *
 * `saveFieldSnapshot` inside the updater mirrors what the optimistic write has
 * always done here — keeping both in the updater is what guarantees the
 * persisted snapshot and the rendered view can never disagree.
 */
function applyLineStatus(
    prev: FieldOpView | null,
    lineId: string,
    status: LineStatus,
    taskId: string,
): FieldOpView | null {
    if (!prev) return prev;
    const next: FieldOpView = {
        ...prev,
        lines: prev.lines.map((l) => (l.id === lineId ? { ...l, status } : l)),
        progress: {
            total: prev.progress.total,
            done: prev.lines.filter((l) =>
                l.id === lineId ? status !== 'PENDING' : l.status !== 'PENDING',
            ).length,
        },
    };
    saveFieldSnapshot(taskId, next);
    return next;
}

export function OfflineFieldPanel({
    taskId,
    vapidPublicKey,
}: {
    taskId: string;
    /**
     * Forwarded straight to `PushOptIn`. Read from `env` by the server page
     * at REQUEST time (P7.4, #1993) rather than inlined at build — see that
     * component for what the build-time version cost.
     */
    vapidPublicKey: string | null;
}) {
    const t = useTranslations('offline');
    const { formatDecimal } = useNumberFormat();
    const buildUrl = useTenantApiUrl();
    const { isMobile } = useMediaQuery();
    const { data, mutate, isLoading } = useTenantSWR<FieldOpView>(`/field-operations/${taskId}`);
    const { online, pending, readable, pendingPhotos, queueGrowing, foreign, durability, submit, flush, conflicts, resolveConflict } = useOfflineSync();
    const [resolvingId, setResolvingId] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    // Tapping a parcel on the map selects it and scrolls its prescription
    // line into view, so an operator can jump straight to the line they're
    // standing on instead of scrolling the list.
    const [selectedParcelId, setSelectedParcelId] = useState<string | null>(null);
    // Per-line in-flight marker → inline spinner (never a blocking modal).
    const [markingId, setMarkingId] = useState<string | null>(null);

    const selectParcel = useCallback((ids: string[]) => {
        const id = ids[ids.length - 1] ?? null;
        setSelectedParcelId(id);
        if (id) {
            document
                .getElementById(`offline-line-${id}`)
                ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }, []);

    // Single render source. Seeded from the offline snapshot so the page
    // opens with no signal (cold reload), synced from the server whenever
    // SWR delivers fresh data, and optimistically updated on every mark.
    const [view, setView] = useState<FieldOpView | null>(() =>
        readFieldSnapshot<FieldOpView>(taskId),
    );
    useEffect(() => {
        // Mirror fresh server data (SWR) into the offline-capable view +
        // snapshot when it arrives. Not a render-time derivation: the view is
        // ALSO seeded from the offline snapshot (cold open) and mutated
        // optimistically on marks, so server data is one of three writers.
        if (data) {
            // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional server→view sync (see above)
            setView(data);
            saveFieldSnapshot(taskId, data);
        }
    }, [data, taskId]);

    const doneIds = useMemo(
        () => (view?.lines ?? [])
            .filter((l) => l.status !== 'PENDING')
            .map((l) => l.parcel?.id)
            .filter((id): id is string => Boolean(id)),
        [view],
    );
    const mapParcels = useMemo<MapParcel[]>(
        () => (view?.parcels ?? []).map((p) => ({
            id: p.id,
            name: p.name,
            areaHa: p.areaHa ?? null,
            geometry: (p.geometry ?? null) as Geometry | null,
        })),
        [view],
    );
    const bounds = (view?.location?.boundsJson as [number, number, number, number] | null) ?? null;

    const mark = useCallback(
        async (line: Line, status: LineStatus) => {
            setError(null);
            setMarkingId(line.id);
            // 1 — optimistic update of the local view (responds instantly,
            //     online OR offline) + persist the snapshot so a cold offline
            //     reload reflects work already queued.
            setView((prev) => applyLineStatus(prev, line.id, status, taskId));
            // 2 — send-or-queue. A terminal failure (server rejected the
            //     mark) throws — revalidate to server truth and surface the
            //     error rather than leaving a phantom "Done" on screen.
            const label = t('markLabel', { parcel: line.parcel?.name ?? t('parcelFallback'), status: status.toLowerCase() });
            try {
                const result = await submit({
                    url: buildUrl(`/field-operations/${taskId}/parcels/${line.id}`),
                    method: 'PATCH',
                    // The mark may leave this phone hours later: the work keeps
                    // the time it was done, which dates the diary and decides
                    // which harvest the applied lot is linked to.
                    body: status === 'DONE' ? { status, occurredAt: new Date().toISOString() } : { status },
                    label,
                    // Optimistic lock — send the version we saw; a stale replay
                    // 409s instead of clobbering a supervisor's later edit.
                    ifMatch: line.version,
                    // This write is the LATEST state of this line, so it
                    // replaces any earlier unsent one (#934). Before this, a
                    // correction carried the same If-Match as the mark it
                    // corrected — the local `version` never advances offline —
                    // so the drain parked the operator's CORRECTION as a
                    // conflict against their own superseded write, and "use
                    // server" then discarded the newer value.
                    //
                    // `version` is still deliberately NOT bumped locally: at
                    // most one unsent write now exists per line, and it must
                    // assert the version the SERVER is known to hold. Bumping
                    // would guarantee the 409 this removes.
                    supersedes: `field-op-line:${line.id}` as const,
                });
                // 3 — when it actually went out, revalidate against the server
                //     (picks up the job auto-resolve + any stock deduction);
                //     the SWR effect resyncs `view` + the snapshot.
                // Sensory confirmation fires whether the write went out now
                // ('sent') or was saved offline ('queued') — marking a parcel
                // done is the satisfying moment a field operator wants
                // confirmed, signal or not. A DONE feels weightier than a
                // skip/reopen.
                const kind = status === 'DONE' ? 'success' : 'tap';
                haptic(kind);
                playSound(kind);
                if (result === 'sent') {
                    await mutate();
                }
            } catch {
                // REVERT EXPLICITLY (#933). `mutate()` alone does not undo the
                // optimistic write, and the case where it matters is exactly
                // the case where it cannot: the mark never reached the server,
                // so a refetch returns data deep-equal to what SWR already
                // holds, SWR keeps the SAME object reference, and the
                // `[data, taskId]` effect that mirrors server→view never
                // re-runs. Offline the refetch cannot even resolve.
                //
                // So the row stayed DONE while the message said it was
                // reverted, the snapshot on disk was already the optimistic
                // one (persisted before the send), and the outbox was EMPTY —
                // nothing queued, no pending pill, no loss record. A fourth
                // state that reads exactly like "on the server", produced on
                // the one path where the queue cannot be the safety net.
                setView((prev) => applyLineStatus(prev, line.id, line.status, taskId));
                setError(t('saveError'));
                haptic('error');
                // Still revalidate when there IS a network — server truth
                // supersedes the local revert. A no-op offline, which is fine
                // now that the revert no longer depends on it.
                await mutate();
            } finally {
                setMarkingId(null);
            }
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `t` is a stable next-intl binding
        [submit, buildUrl, taskId, mutate],
    );

    const onResolveConflict = useCallback(
        async (id: string, resolution: ConflictResolution) => {
            setResolvingId(id);
            try {
                await resolveConflict(id, resolution);
                // Reflect server truth: take-server discards the queued edit,
                // keep-mine has now applied it — either way revalidate the view.
                await mutate();
            } finally {
                setResolvingId(null);
            }
        },
        [resolveConflict, mutate],
    );

    if (isLoading && !view) return <div className="p-6 text-base text-content-muted">{t('loadingFieldOp')}</div>;
    if (!view) {
        // "Not found" and "never cached" are DIFFERENT answers, and this panel
        // exists for the case that produces the second one (#885/#862). A
        // supervisor assigns a job to an operator already in the field; the
        // operator opens it having never loaded it online; `DATA_CACHE` has
        // nothing. Telling them the job does not EXIST is a confident wrong
        // answer — the same defect class as "no records" for a queue that has
        // work.
        //
        // The copy already existed in both locales and had no caller.
        return online ? (
            <div className="p-6 text-base text-content-muted">{t('fieldOpNotFound')}</div>
        ) : (
            <div className="p-6">
                <p className="text-base font-medium text-content-emphasis">{t('needsConnectionTitle')}</p>
                <p className="mt-1 text-base text-content-muted">{t('needsConnectionBody')}</p>
            </div>
        );
    }

    return (
        // Content cross-fades in once the field op loads (skeleton/loader →
        // content), on the sanctioned animate-fade-in token.
        <FadeIn className="mx-auto max-w-xl space-y-default p-4">
            {/* sync status bar (shared across offline-capable surfaces) */}
            <OfflineSyncBar online={online} pending={pending} readable={readable} pendingPhotos={pendingPhotos} queueGrowing={queueGrowing} foreign={foreign} storagePersisted={durability?.persisted ?? null} onSyncNow={() => void flush()} />

            {/* 409 conflicts — a queued mark the server rejected because the job
                changed meanwhile. Surface a keep-mine / take-server choice. */}
            <OfflineConflictBanner conflicts={conflicts} onResolve={onResolveConflict} busyId={resolvingId} />

            {error && (
                <div role="alert" className="rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error">
                    {error}
                </div>
            )}

            <div className="flex items-start justify-between gap-default">
                <div className="min-w-0">
                    <Heading level={2}>{view.task.key ? `${view.task.key} · ` : ''}{view.task.title}</Heading>
                    <p className="text-sm text-content-muted">{t('progress', { done: view.progress.done, total: view.progress.total, status: view.task.status })}</p>
                </div>
                <PushOptIn className="shrink-0" vapidPublicKey={vapidPublicKey} />
            </div>

            {/* The map is the operator's primary view: full-bleed and tall
                on phones (was a fixed 300px box), edge-to-edge so the field
                fills the screen. Tapping a parcel selects + scrolls to its
                line. Locate-me helps confirm which parcel they're standing in. */}
            <MapCanvas
                parcels={mapParcels}
                bounds={bounds}
                interactive
                selectedIds={selectedParcelId ? [selectedParcelId] : []}
                onSelectionChange={selectParcel}
                doneIds={doneIds}
                showPractices
                flyToOnSelect
                practicesBottomInset={isMobile ? 76 : 12}
                className={isMobile
                    ? '-mx-4 h-[60vh] min-h-[20rem] overflow-hidden border-y border-border-subtle'
                    : 'h-[360px] w-full overflow-hidden rounded-lg border border-border-subtle'}
            />

            <ul className="space-y-tight">
                {view.lines.map((l) => (
                    <li
                        key={l.id}
                        id={l.parcel?.id ? `offline-line-${l.parcel.id}` : undefined}
                        className={cn(
                            // list-add: each line fades in on mount (one-shot)
                            'animate-fade-in rounded-lg border p-4 transition-colors',
                            l.parcel?.id && l.parcel.id === selectedParcelId
                                ? 'border-border-emphasis ring-2 ring-ring'
                                : 'border-border-subtle',
                        )}
                    >
                        <div className="mb-3">
                            <div className="text-base font-semibold">{l.parcel?.name ?? t('parcelDefault')}</div>
                            <div className="text-sm text-content-muted">
                                {l.product?.name} · {formatDecimal(l.doseValue, 4)} {l.doseUnit?.symbol} · {formatDecimal(l.parcel?.areaHa, 2, '–')} ha
                            </div>
                        </div>
                        {l.status === 'PENDING' ? (
                            <div className="grid grid-cols-2 gap-compact">
                                <Button variant="primary" size="lg" loading={markingId === l.id} disabled={markingId === l.id} onClick={() => void mark(l, 'DONE')}>{t('done')}</Button>
                                <Button variant="secondary" size="lg" loading={markingId === l.id} disabled={markingId === l.id} onClick={() => void mark(l, 'SKIPPED')}>{t('skip')}</Button>
                            </div>
                        ) : (
                            <div className="flex items-center justify-between">
                                <AgStatusBadge entity="operationParcel" status={l.status} size="md" />
                                <Button variant="secondary" size="sm" loading={markingId === l.id} disabled={markingId === l.id} onClick={() => void mark(l, 'PENDING')}>{t('reopen')}</Button>
                            </div>
                        )}
                    </li>
                ))}
            </ul>
        </FadeIn>
    );
}

export default OfflineFieldPanel;
