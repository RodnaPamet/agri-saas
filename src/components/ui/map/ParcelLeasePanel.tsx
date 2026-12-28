'use client';

/**
 * ParcelLeasePanel — the land-use (аренда/наем) register for one parcel
 * (roadmap 2/3). Lists the parcel's leases, and adds / edits / removes them.
 * "Owned vs leased" is derived from whether an active lease exists. The lessor
 * pre-fills from the parcel's КАИС legal-entity owner when known.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useToastWithUndo } from '@/components/ui/hooks';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { apiPatch, apiDelete } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/status-badge';
import { Plus, PenWriting, Trash } from '@/components/ui/icons/nucleo';
import {
    LeaseFormFields,
    EMPTY_LEASE_FORM,
    leaseToForm,
    leaseFormToBody,
    validateLeaseForm,
    type LeaseFormState,
} from '@/components/agro/LeaseFormFields';
import { useRentFormat } from '@/lib/agro/use-rent-format';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useWriteKey } from '@/lib/hooks/use-write-key';
type FormState = LeaseFormState;
const EMPTY_FORM = EMPTY_LEASE_FORM;

export interface LeaseDTO {
    id: string;
    lessorName: string;
    lessorEik: string | null;
    kind: 'ARENDA' | 'NAEM';
    rentAmount: string | number | null;
    rentUnit: string | null;
    startDate: string | null;
    endDate: string | null;
    documentRef: string | null;
    notes: string | null;
}

export function ParcelLeasePanel({
    locationId,
    parcelId,
    prefillLessor,
    prefillEik,
}: {
    locationId: string;
    parcelId: string;
    prefillLessor?: string | null;
    prefillEik?: string | null;
}) {
    const t = useTranslations('ag.lease');
    const triggerUndoToast = useToastWithUndo();
    const tc = useTranslations('common');
    const { num, unit } = useRentFormat();
    const { formatDate } = useDateFormat();
    const buildUrl = useTenantApiUrl();
    const writeKey = useWriteKey();
    const leasesQ = useTenantSWR<{ leases: LeaseDTO[] }>(
        `/locations/${locationId}/parcels/${parcelId}/leases`,
    );
    const leases = leasesQ.data?.leases ?? [];

    const [editing, setEditing] = useState<null | 'new' | string>(null);
    const [form, setForm] = useState<FormState>(EMPTY_FORM);
    const [saving, setSaving] = useState(false);
    const [err, setErr] = useState<string | null>(null);

    const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));

    const startAdd = () => {
        setForm({ ...EMPTY_FORM, lessorName: prefillLessor ?? '', lessorEik: prefillEik ?? '' });
        setErr(null);
        setEditing('new');
    };
    const startEdit = (l: LeaseDTO) => {
        setForm(leaseToForm(l));
        setErr(null);
        setEditing(l.id);
    };

    const save = async () => {
        const invalid = validateLeaseForm(form);
        if (invalid) {
            setErr(t(invalid));
            return;
        }
        const payload = leaseFormToBody(form);
        setSaving(true);
        setErr(null);
        try {
            const base = buildUrl(`/locations/${locationId}/parcels/${parcelId}/leases`);
            if (editing === 'new') await writeKey.post(base, payload);
            else await apiPatch(`${base}/${editing}`, payload);
            setEditing(null);
            await leasesQ.mutate();
        } catch (e) {
            setErr(e instanceof Error ? e.message : t('saveFailed'));
        } finally {
            setSaving(false);
        }
    };

    /**
     * Epic 67 — optimistic remove plus a 5s undo window; the DELETE only fires
     * if the farmer does not press Отмени (#2193).
     *
     * It was a bare `apiDelete` with a silent catch: one mis-tap on a phone
     * removed a lease from the register with no confirmation, no undo and —
     * because the catch swallowed — no sign if the write then failed. The same
     * lease removal on the Rent page has had the undo window since Epic 67
     * shipped; this is the map panel catching up.
     */
    const remove = (id: string) => {
        let snapshot: LeaseDTO[] = [];
        void leasesQ.mutate(
            (cur) => {
                snapshot = cur?.leases ?? [];
                return { leases: snapshot.filter((x) => x.id !== id) };
            },
            { revalidate: false },
        );
        const restore = () => {
            void leasesQ.mutate({ leases: snapshot }, { revalidate: false });
        };
        triggerUndoToast({
            action: () =>
                apiDelete(buildUrl(`/locations/${locationId}/parcels/${parcelId}/leases/${id}`)),
            undoAction: restore,
            onCommit: () => {
                void leasesQ.mutate();
            },
            // The rollback alone was silent — the row un-removed itself and
            // the farmer was left to notice.
            onError: restore,
            message: t('leaseRemoved'),
            undoMessage: t('undo'),
        });
    };

    const kindLabel = (k: 'ARENDA' | 'NAEM') => (k === 'ARENDA' ? t('kindArenda') : t('kindNaem'));
    const rentLabel = (l: LeaseDTO) =>
        l.rentAmount != null ? `${num(l.rentAmount)} ${unit(l.rentUnit)}`.trim() : null;
    const termLabel = (l: LeaseDTO) => {
        const s = l.startDate ? formatDate(l.startDate) : null;
        const e = l.endDate ? formatDate(l.endDate) : null;
        if (s && e) return `${s} – ${e}`;
        if (e) return `→ ${e}`;
        if (s) return `${s} →`;
        return null;
    };

    return (
        <div className="space-y-default">
            <div className="flex items-center justify-between gap-default">
                <StatusBadge variant={leases.length > 0 ? 'warning' : 'neutral'}>
                    {leases.length > 0 ? t('leased') : t('owned')}
                </StatusBadge>
                {editing === null ? (
                    <Button variant="secondary" size="sm" icon={<Plus />} onClick={startAdd}>
                        {t('lease')}
                    </Button>
                ) : null}
            </div>

            {leases.map((l) => (
                <div key={l.id} className="rounded-lg border border-border-subtle p-3 text-sm">
                    <div className="flex items-start justify-between gap-tight">
                        <div className="min-w-0">
                            <p className="font-medium text-content-emphasis">{l.lessorName}</p>
                            <p className="text-xs text-content-subtle">
                                {kindLabel(l.kind)}
                                {rentLabel(l) ? ` · ${rentLabel(l)}` : ''}
                                {termLabel(l) ? ` · ${termLabel(l)}` : ''}
                            </p>
                            {l.documentRef ? (
                                <p className="text-xs text-content-subtle">
                                    {t('documentRef')}: {l.documentRef}
                                </p>
                            ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-tight">
                            <button
                                type="button"
                                onClick={() => startEdit(l)}
                                aria-label={tc('edit')}
                                className="text-content-subtle hover:text-content-default"
                            >
                                <PenWriting className="size-4" aria-hidden="true" />
                            </button>
                            <button
                                type="button"
                                onClick={() => remove(l.id)}
                                aria-label={tc('delete')}
                                className="text-content-subtle hover:text-content-error"
                            >
                                <Trash className="size-4" aria-hidden="true" />
                            </button>
                        </div>
                    </div>
                </div>
            ))}

            {editing !== null ? (
                <div className="space-y-default rounded-lg border border-border-default p-3">
                    <LeaseFormFields form={form} setField={set} />
                    {err ? <p className="text-xs text-content-error">{err}</p> : null}
                    <div className="flex items-center gap-tight">
                        <Button variant="secondary" size="sm" onClick={save} disabled={saving}>
                            {tc('save')}
                        </Button>
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                                setEditing(null);
                                setErr(null);
                            }}
                        >
                            {tc('cancel')}
                        </Button>
                    </div>
                </div>
            ) : null}
        </div>
    );
}

export default ParcelLeasePanel;
