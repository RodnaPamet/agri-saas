'use client';
/**
 * The farm's map markers on the web's location map (#3664; the phone's since
 * agrent-ios #834). A pin each on `MapCanvas`; a click opens the marker in a
 * sheet with its note and photo. A writer adds one with a right-click or a
 * one-finger hold, edits the note, and removes it behind the Epic 67 undo
 * toast. A reader — a MECHANISATOR included (owner, 2026-12-21, agrent-ios
 * #833) — sees them and changes nothing; the server refuses the writes anyway.
 */
import { useCallback, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Sheet } from '@/components/ui/sheet';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Textarea } from '@/components/ui/textarea';
import { useToastWithUndo, useUnsavedChanges } from '@/components/ui/hooks';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl, useTenantContext } from '@/lib/tenant-context-provider';
import { apiDelete, apiPatch, apiPost } from '@/lib/api-client';
import { useWriteKey } from '@/lib/hooks/use-write-key';

export interface FarmMarkerView {
    id: string;
    lat: number;
    lon: number;
    note: string;
    hasPhoto: boolean;
}

/** A note's first line, short, for a pin's name; «Маркер» when there is none. */
export function markerLabel(note: string, fallback: string): string {
    const first = note.trim().split('\n')[0]?.trim() ?? '';
    if (!first) return fallback;
    return first.length > 60 ? `${first.slice(0, 59)}…` : first;
}

/**
 * Everything the location page needs: the pins for `MapCanvas`, the two
 * handlers, and the sheet and the form to render once.
 */
export function useFarmMarkers() {
    const t = useTranslations('farmMarkers');
    const buildUrl = useTenantApiUrl();
    const writeKey = useWriteKey();
    const { permissions } = useTenantContext();
    const canWrite = permissions.canWrite;
    const triggerUndo = useToastWithUndo();
    const q = useTenantSWR<{ markers: FarmMarkerView[] }>('/map-markers');
    const [hidden, setHidden] = useState<Set<string>>(new Set());
    const [openId, setOpenId] = useState<string | null>(null);
    const [newAt, setNewAt] = useState<{ lon: number; lat: number } | null>(null);

    const markers = useMemo(
        () => (q.data?.markers ?? []).filter((m) => !hidden.has(m.id)),
        [q.data, hidden],
    );
    const pins = useMemo(
        () => markers.map((m) => ({ id: m.id, lon: m.lon, lat: m.lat, label: markerLabel(m.note, t('title')) })),
        [markers, t],
    );
    const open = markers.find((m) => m.id === openId) ?? null;

    const remove = useCallback((marker: FarmMarkerView) => {
        setOpenId(null);
        setHidden((h) => new Set(h).add(marker.id));
        triggerUndo({
            message: t('removed'),
            undoMessage: t('undo'),
            action: () => apiDelete(buildUrl(`/map-markers/${marker.id}`)),
            undoAction: () => setHidden((h) => { const n = new Set(h); n.delete(marker.id); return n; }),
            onCommit: () => { void q.mutate(); },
            onError: () => setHidden((h) => { const n = new Set(h); n.delete(marker.id); return n; }),
        });
    }, [buildUrl, q, t, triggerUndo]);

    const dialogs = (
        <>
            {open && (
                <FarmMarkerSheet
                    marker={open}
                    canWrite={canWrite}
                    photoUrl={buildUrl(`/map-markers/${open.id}/photo`)}
                    onClose={() => setOpenId(null)}
                    onSave={async (note) => {
                        await apiPatch(buildUrl(`/map-markers/${open.id}`), { note });
                        await q.mutate();
                    }}
                    onRemove={() => remove(open)}
                />
            )}
            {newAt && (
                <NewFarmMarkerModal
                    point={newAt}
                    onClose={() => setNewAt(null)}
                    onCreate={async (note, photo) => {
                        const url = buildUrl('/map-markers');
                        const body = { ...newAt, note };
                        // Kept until the photo is on as well: a second press after
                        // «photo failed» answers with this marker, not a twin of it.
                        const created = await apiPost<FarmMarkerView>(url, body, undefined, {
                            headers: { 'Idempotency-Key': writeKey.keyFor(url, body) },
                        });
                        if (photo) {
                            const fd = new FormData();
                            fd.append('file', photo);
                            const res = await fetch(buildUrl(`/map-markers/${created.id}/photo`), { method: 'POST', body: fd });
                            if (!res.ok) {
                                await q.mutate();
                                throw new Error(t('photoFailed'));
                            }
                        }
                        writeKey.done();
                        await q.mutate();
                    }}
                />
            )}
        </>
    );

    return {
        pins,
        onOpen: setOpenId,
        onHold: canWrite ? setNewAt : undefined,
        dialogs,
    };
}

function FarmMarkerSheet({
    marker, canWrite, photoUrl, onClose, onSave, onRemove,
}: {
    marker: FarmMarkerView;
    canWrite: boolean;
    photoUrl: string;
    onClose: () => void;
    onSave: (note: string) => Promise<void>;
    onRemove: () => void;
}) {
    const t = useTranslations('farmMarkers');
    const [note, setNote] = useState(marker.note);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const changed = note.trim() !== marker.note.trim();
    useUnsavedChanges(canWrite && changed);

    return (
        <Sheet open onOpenChange={(v) => { if (!v) onClose(); }} title={t('title')} size="sm">
            <Sheet.Header title={t('title')} />
            <Sheet.Body>
                <div id="farm-marker-sheet" className="space-y-default">
                    {marker.hasPhoto && (
                        // eslint-disable-next-line @next/next/no-img-element -- an authenticated API image, not a static asset
                        <img src={photoUrl} alt={t('photo')} className="max-h-80 w-full rounded-lg object-contain" />
                    )}
                    {canWrite ? (
                        <FormField label={t('note')}>
                            <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} rows={4} />
                        </FormField>
                    ) : (
                        <p className="whitespace-pre-wrap text-content-default">{marker.note.trim() || t('withoutNote')}</p>
                    )}
                    {error && <p role="alert" className="text-sm text-content-error">{error}</p>}
                </div>
            </Sheet.Body>
            {canWrite && (
                <Sheet.Footer>
                    <Button variant="secondary" size="sm" type="button" onClick={onRemove}>{t('remove')}</Button>
                    <Button
                        variant="primary"
                        size="sm"
                        type="button"
                        loading={saving}
                        disabled={!changed || saving}
                        onClick={async () => {
                            setSaving(true);
                            setError(null);
                            try {
                                await onSave(note.trim());
                                onClose();
                            } catch {
                                setError(t('saveFailed'));
                            } finally {
                                setSaving(false);
                            }
                        }}
                    >
                        {t('save')}
                    </Button>
                </Sheet.Footer>
            )}
        </Sheet>
    );
}

function NewFarmMarkerModal({
    point, onClose, onCreate,
}: {
    point: { lon: number; lat: number };
    onClose: () => void;
    onCreate: (note: string, photo: File | null) => Promise<void>;
}) {
    const t = useTranslations('farmMarkers');
    const [note, setNote] = useState('');
    const [photo, setPhoto] = useState<File | null>(null);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    return (
        <Modal showModal setShowModal={(v) => { if (!v) onClose(); }} size="sm" title={t('add')}>
            <Modal.Header title={t('add')} description={t('addHint', { lat: point.lat.toFixed(5), lon: point.lon.toFixed(5) })} />
            <Modal.Form
                id="farm-marker-new-form"
                onSubmit={async (e) => {
                    e.preventDefault();
                    setSaving(true);
                    setError(null);
                    try {
                        await onCreate(note.trim(), photo);
                        onClose();
                    } catch (err) {
                        setError(err instanceof Error && err.message ? err.message : t('saveFailed'));
                    } finally {
                        setSaving(false);
                    }
                }}
            >
                <Modal.Body>
                    <div className="space-y-default">
                        <FormField label={t('note')}>
                            <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} rows={4} placeholder={t('notePlaceholder')} />
                        </FormField>
                        <FormField label={t('photo')}>
                            <input
                                id="farm-marker-photo"
                                type="file"
                                accept="image/jpeg,image/png,image/webp"
                                onChange={(e) => setPhoto(e.target.files?.[0] ?? null)}
                                className="text-sm text-content-default"
                            />
                        </FormField>
                        {error && <p role="alert" className="text-sm text-content-error">{error}</p>}
                    </div>
                </Modal.Body>
                <Modal.Actions>
                    <Button variant="secondary" size="sm" type="button" onClick={onClose}>{t('cancel')}</Button>
                    <Button variant="primary" size="sm" type="submit" loading={saving} disabled={saving}>{t('save')}</Button>
                </Modal.Actions>
            </Modal.Form>
        </Modal>
    );
}
