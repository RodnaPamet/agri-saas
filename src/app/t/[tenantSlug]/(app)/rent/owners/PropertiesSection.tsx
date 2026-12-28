'use client';

/**
 * The register's cadastral имоти (#3636; owner, 2026-12-21): what an owner
 * holds an ideal share of — an имот by its КИ number, as аренда contracts list
 * land, not one of the farm's fields. Listed, added and taken off the register
 * (behind the Epic 67 undo toast); the shares themselves are set on a person.
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Explained } from '@/components/ui/explained';
import { Button } from '@/components/ui/button';
import { cardVariants } from '@/components/ui/card-variants';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Heading } from '@/components/ui/typography';
import { useToastWithUndo } from '@/components/ui/hooks';
import { Plus } from '@/components/ui/icons/nucleo';
import { useRentFormat } from '@/lib/agro/use-rent-format';
import { apiDelete } from '@/lib/api-client';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { startRecordId, startText, type FormStartValues } from '@/lib/assistant/form-start';
import { useFormStart } from '@/lib/hooks/use-form-start';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { cn } from '@/lib/cn';
import { useWriteKey } from '@/lib/hooks/use-write-key';

export interface LandPropertyRow {
    id: string;
    cadastralId: string;
    areaDca: number | null;
    locality: string | null;
    landCategory: string | null;
    parcelId: string | null;
    shares: Array<{ ownerId: string; numerator: number; denominator: number }>;
    leaseIds: string[];
}

interface ParcelOption {
    id: string;
    name: string;
    locationName: string;
}

/** «99871.13.2 · СИНТЕТИЧНА» — how an имот is named in a picker. */
export function propertyLabel(p: { cadastralId: string; locality: string | null }): string {
    return p.locality ? `${p.cadastralId} · ${p.locality}` : p.cadastralId;
}

export function PropertiesSection({
    properties, canWrite, onChanged,
}: {
    properties: LandPropertyRow[];
    canWrite: boolean;
    onChanged: () => void;
}) {
    const t = useTranslations('ag.landOwners');
    const { area } = useRentFormat();
    const apiUrl = useTenantApiUrl();
    const triggerUndoToast = useToastWithUndo();
    const [adding, setAdding] = useState(false);
    // What the assistant left for this page (#3891).
    const { start, done: forgetStart } = useFormStart('land_property', canWrite);
    const [hidden, setHidden] = useState<Set<string>>(new Set());
    const [error, setError] = useState<string | null>(null);
    const visible = properties.filter((p) => !hidden.has(p.id));

    const remove = (p: LandPropertyRow) => {
        setHidden((s) => new Set(s).add(p.id));
        triggerUndoToast({
            message: t('propertyRemoved', { id: p.cadastralId }),
            undoMessage: t('undo'),
            action: async () => {
                await apiDelete(apiUrl(`/arenda/properties/${p.id}`));
                onChanged();
            },
            onUndo: () => setHidden((s) => { const n = new Set(s); n.delete(p.id); return n; }),
            onError: () => {
                setHidden((s) => { const n = new Set(s); n.delete(p.id); return n; });
                setError(t('saveFailed'));
            },
        });
    };

    return (
        <section className={cn(cardVariants(), 'space-y-tight')} id="land-properties">
            <div className="flex flex-wrap items-center justify-between gap-compact">
                <Explained
                    title={<Heading level={2}>{t('propertiesTitle')}</Heading>}
                    name={t('propertiesTitle')}
                    className="min-w-0 grow basis-48"
                >
                    {t('propertiesHint')}
                </Explained>
                {canWrite ? (
                    <Button variant="secondary" size="sm" icon={<Plus />} onClick={() => setAdding(true)} id="land-property-new">
                        {t('property')}
                    </Button>
                ) : null}
            </div>
            {error ? <p className="text-content-error">{error}</p> : null}
            {visible.length === 0 ? (
                <p className="text-sm text-content-muted">{t('propertiesEmpty')}</p>
            ) : (
                <ul className="divide-y divide-border-subtle text-sm" id="land-property-list">
                    {visible.map((p) => (
                        <li key={p.id} className="flex flex-wrap items-center justify-between gap-compact py-tight">
                            <span>
                                <span className="font-medium tabular-nums">{p.cadastralId}</span>
                                {p.locality ? <span className="text-content-muted"> · {p.locality}</span> : null}
                                {p.areaDca != null ? (
                                    <span className="text-content-muted tabular-nums"> · {t('areaValue', { area: area(p.areaDca) })}</span>
                                ) : null}
                            </span>
                            {canWrite ? (
                                <Button variant="secondary" size="sm" onClick={() => remove(p)}>{t('remove')}</Button>
                            ) : null}
                        </li>
                    ))}
                </ul>
            )}
            {start ? (
                <PropertyModal starting={start.values} onClose={forgetStart} onSaved={() => { forgetStart(); onChanged(); }} />
            ) : adding ? (
                <PropertyModal onClose={() => setAdding(false)} onSaved={() => { setAdding(false); onChanged(); }} />
            ) : null}
        </section>
    );
}

function PropertyModal({
    starting, onClose, onSaved,
}: {
    /** What the assistant filled in. Read once, when the modal is mounted. */
    starting?: FormStartValues;
    onClose: () => void;
    onSaved: () => void;
}) {
    const t = useTranslations('ag.landOwners');
    const apiUrl = useTenantApiUrl();
    const parcelsQ = useTenantSWR<{ parcels: ParcelOption[] }>('/leases/parcel-options');
    const fieldOptions: ComboboxOption[] = useMemo(
        () => (parcelsQ.data?.parcels ?? []).map((p) => ({ value: p.id, label: `${p.name} · ${p.locationName}` })),
        [parcelsQ.data],
    );
    const [cadastralId, setCadastralId] = useState(startText(starting, 'cadastralId') ?? '');
    const [area, setArea] = useState(startText(starting, 'areaDca') ?? '');
    const [locality, setLocality] = useState(startText(starting, 'locality') ?? '');
    const [landCategory, setLandCategory] = useState(startText(starting, 'landCategory') ?? '');
    const [parcelId, setParcelId] = useState<string | null>(startRecordId(starting, 'chosenParcel') ?? null);
    const writeKey = useWriteKey();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const save = async () => {
        setBusy(true);
        setError(null);
        const areaDca = area.trim() ? Number(area.replace(',', '.')) : null;
        try {
            await writeKey.post(apiUrl('/arenda/properties'), {
                cadastralId,
                areaDca: areaDca != null && Number.isFinite(areaDca) ? areaDca : null,
                locality: locality || null,
                landCategory: landCategory || null,
                parcelId,
            });
            onSaved();
        } catch (e) {
            setError(e instanceof Error ? e.message : t('saveFailed'));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal showModal setShowModal={(next) => { const open = typeof next === 'function' ? next(true) : next; if (!open && !busy) onClose(); }} title={t('newPropertyTitle')}>
            <Modal.Header title={t('newPropertyTitle')} description={t('propertiesHint')} />
            <Modal.Form id="land-property-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
                <FilledByAssistant shown={starting !== undefined} />
                <div className="space-y-default">
                    <FormField label={t('cadastralId')} required>
                        <Input id="land-property-ki" value={cadastralId} onChange={(e) => setCadastralId(e.target.value)} placeholder="ЕКАТТЕ.масив.имот" />
                    </FormField>
                    <FormField label={t('areaDca')}>
                        <Input id="land-property-area" inputMode="decimal" value={area} onChange={(e) => setArea(e.target.value)} />
                    </FormField>
                    <FormField label={t('locality')}>
                        <Input id="land-property-locality" value={locality} onChange={(e) => setLocality(e.target.value)} />
                    </FormField>
                    <FormField label={t('landCategory')}>
                        <Input id="land-property-category" value={landCategory} onChange={(e) => setLandCategory(e.target.value)} />
                    </FormField>
                    <FormField label={t('field')}>
                        <Combobox
                            id="land-property-field"
                            options={fieldOptions}
                            selected={fieldOptions.find((o) => o.value === parcelId) ?? null}
                            setSelected={(o) => setParcelId(o?.value ?? null)}
                        />
                    </FormField>
                </div>
                {error ? <p className="text-content-error">{error}</p> : null}
                <Modal.Footer>
                    <Button variant="secondary" type="button" onClick={onClose}>{t('cancel')}</Button>
                    <Button variant="primary" type="submit" disabled={busy || !cadastralId.trim()} id="land-property-save">{t('save')}</Button>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}
