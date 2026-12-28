'use client';

/**
 * «Парцели по договора» — which of the register's parcels a lease contract
 * covers, and any parcel's own rent per дка (#3636; owner, 2026-12-21: «an
 * имот may override the rate»). The register calls them «парцели» (owner,
 * same day). This is the only way in to `PUT …/arenda/leases/{id}/properties`
 * on the web, and «Рента за година» counts nothing without it.
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { RENT_UNIT_EUR } from '@/lib/agro/rent-units';
import { useRentFormat } from '@/lib/agro/use-rent-format';
import { apiPut } from '@/lib/api-client';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';

interface RegisterParcel {
    id: string;
    cadastralId: string;
    areaDca: number | null;
    locality: string | null;
}

interface LeaseParcel extends RegisterParcel {
    leaseRentAmount: number | null;
}

export interface LeaseParcelsTarget {
    id: string;
    lessorName: string;
    rentUnit: string | null;
}

/** The form's own value: ticked, and the own rate as typed (empty = the contract's). */
type Picked = Map<string, string>;

export function LeaseParcelsModal({ lease, onSaved, onClose }: { lease: LeaseParcelsTarget; onSaved: () => void; onClose: () => void }) {
    const t = useTranslations('ag.leaseParcels');
    const tl = useTranslations('ag.landOwners');
    const rent = useRentFormat();
    const apiUrl = useTenantApiUrl();
    const tenantHref = useTenantHref();
    const registerQ = useTenantSWR<{ properties: RegisterParcel[] }>('/arenda/properties');
    const onLeaseQ = useTenantSWR<{ properties: LeaseParcel[] }>(`/arenda/leases/${lease.id}/properties`);
    // The farmer's edits, once there are any. Until then the form reads the
    // contract's current list, so a revalidation never overwrites a tick.
    const [edits, setEdits] = useState<Picked | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const seeded = useMemo<Picked | null>(
        () =>
            onLeaseQ.data
                ? new Map(onLeaseQ.data.properties.map((p) => [p.id, p.leaseRentAmount == null ? '' : String(p.leaseRentAmount)]))
                : null,
        [onLeaseQ.data],
    );
    const picked = edits ?? seeded;

    const parcels = registerQ.data?.properties ?? [];
    const unit = rent.unit(lease.rentUnit ?? RENT_UNIT_EUR);

    const toggle = (id: string, on: boolean) => {
        const next = new Map(picked ?? []);
        if (on) next.set(id, next.get(id) ?? '');
        else next.delete(id);
        setEdits(next);
    };
    const setRate = (id: string, value: string) => setEdits(new Map(picked ?? []).set(id, value));

    const save = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!picked) return;
        setBusy(true);
        setError(null);
        try {
            const propertyIds = [...picked.keys()];
            const rates = [...picked.entries()]
                .filter(([, v]) => v.trim() !== '' && Number.isFinite(Number(v.replace(',', '.'))))
                .map(([propertyId, v]) => ({ propertyId, rentAmount: Number(v.replace(',', '.')) }));
            await apiPut(apiUrl(`/arenda/leases/${lease.id}/properties`), { propertyIds, rates });
            // Read again before closing: opened straight after, the form would
            // start from the old list, and saving it would undo this.
            await onLeaseQ.mutate();
            onSaved();
            onClose();
        } catch {
            setError(t('saveFailed'));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal showModal setShowModal={(next) => {
                const open = typeof next === 'function' ? next(true) : next;
                if (!open && !busy) onClose();
            }} size="md" title={t('title', { lessor: lease.lessorName })}>
            <Modal.Header title={t('title', { lessor: lease.lessorName })} description={t('hint')} />
            <Modal.Form id="lease-parcels-form" onSubmit={save}>
                <Modal.Body>
                    {error ? (
                        <p role="alert" className="text-sm text-content-error">
                            {error}
                        </p>
                    ) : null}
                    {registerQ.data && parcels.length === 0 ? (
                        <p className="text-sm text-content-muted">
                            {t('none')}{' '}
                            <a href={tenantHref('/rent/owners')} className="text-content-link hover:underline">
                                {t('toRegister')}
                            </a>
                        </p>
                    ) : (
                        <ul className="space-y-tight" id="lease-parcels-list">
                            {parcels.map((p) => {
                                const on = picked?.has(p.id) ?? false;
                                return (
                                    <li key={p.id} className="flex flex-wrap items-center gap-compact">
                                        <label className="flex min-w-0 flex-1 items-center gap-tight text-sm">
                                            <Checkbox
                                                id={`lease-parcel-${p.id}`}
                                                checked={on}
                                                disabled={!picked}
                                                onCheckedChange={(v) => toggle(p.id, v === true)}
                                            />
                                            <span className="tabular-nums">
                                                {p.cadastralId}
                                                {p.locality ? ` · ${p.locality}` : ''}
                                                {p.areaDca != null ? ` · ${tl('areaValue', { area: rent.area(p.areaDca) })}` : ''}
                                            </span>
                                        </label>
                                        {on ? (
                                            <Input
                                                id={`lease-parcel-rate-${p.id}`}
                                                inputMode="decimal"
                                                className="w-full sm:w-32"
                                                aria-label={`${t('ownRate')} — ${p.cadastralId}`}
                                                placeholder={t('ownRate')}
                                                value={picked?.get(p.id) ?? ''}
                                                onChange={(e) => setRate(p.id, e.target.value)}
                                            />
                                        ) : null}
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                    <p className="text-xs text-content-muted">{t('ownRateHint', { unit })}</p>
                </Modal.Body>
                <Modal.Actions>
                    <Button variant="secondary" size="sm" type="button" disabled={busy} onClick={onClose}>
                        {t('cancel')}
                    </Button>
                    <Button variant="primary" size="sm" type="submit" loading={busy} disabled={busy || !picked}>
                        {t('save')}
                    </Button>
                </Modal.Actions>
            </Modal.Form>
        </Modal>
    );
}
