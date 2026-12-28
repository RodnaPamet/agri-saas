'use client';

/**
 * «Собственици и наследници» — the «Аренда» register (#3636, owner
 * 2026-12-20: the owners and heirs register first). People without ЕГН (name,
 * address, phone), their deed shares as exact fractions, a deceased owner's
 * heirs, and who holds an имот today read down the chain. A likely duplicate
 * is flagged for the farmer to look at, never refused.
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { PageHeader } from '@/components/layout/PageHeader';
import { Button } from '@/components/ui/button';
import { cardVariants } from '@/components/ui/card-variants';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { DatePicker } from '@/components/ui/date-picker';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Heading } from '@/components/ui/typography';
import { StatusBadge } from '@/components/ui/status-badge';
import { useToastWithUndo } from '@/components/ui/hooks';
import { Plus } from '@/components/ui/icons/nucleo';
import { apiDelete, apiPatch, apiPut } from '@/lib/api-client';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { startDay, startText, type FormStartValues } from '@/lib/assistant/form-start';
import { useFormStart } from '@/lib/hooks/use-form-start';
import { useStartRecord } from '@/lib/hooks/use-start-record';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { cn } from '@/lib/cn';
import { refusalMessage } from '@/lib/errors/refusal-message';
import { MergePersonModal } from './MergePersonModal';
import { PropertiesSection, propertyLabel, type LandPropertyRow } from './PropertiesSection';
import { useWriteKey } from '@/lib/hooks/use-write-key';

export interface LandOwnerRow {
    id: string;
    fullName: string;
    address: string | null;
    phone: string | null;
    notes: string | null;
    deceasedAt: string | null;
    possibleDuplicateOf: string[];
    shares: Array<{ propertyId: string; cadastralId: string; locality: string | null; numerator: number; denominator: number }>;
    heirs: Array<{ heirId: string; numerator: number; denominator: number }>;
    heirOf: Array<{ deceasedId: string; numerator: number; denominator: number }>;
}

interface PropertyOwners {
    holders: Array<{
        ownerId: string;
        fullName: string;
        numerator: number;
        denominator: number;
        via: Array<{ ownerId: string; fullName: string }>;
    }>;
    total: { numerator: number; denominator: number };
    unresolved: Array<{ ownerId: string; fullName: string }>;
}

interface FractionRow {
    target: string;
    numerator: string;
    denominator: string;
}

const NO_OWNERS: LandOwnerRow[] = [];

function fraction(n: number, d: number): string {
    return `${n}/${d}`;
}

export function OwnersClient({ canWrite }: { canWrite: boolean }) {
    const t = useTranslations('ag.landOwners');
    const tr = useTranslations('ag.rent');
    const tenantHref = useTenantHref();
    const apiUrl = useTenantApiUrl();
    const { formatDate } = useDateFormat();
    const ownersQ = useTenantSWR<{ owners: LandOwnerRow[] }>('/arenda/owners');
    const propertiesQ = useTenantSWR<{ properties: LandPropertyRow[] }>('/arenda/properties');
    const owners = ownersQ.data?.owners ?? NO_OWNERS;
    const nameOf = useMemo(() => new Map(owners.map((o) => [o.id, o.fullName])), [owners]);
    // Shares are of a cadastral имот (owner, 2026-12-21), not of a field.
    const propertyOptions: ComboboxOption[] = useMemo(
        () => (propertiesQ.data?.properties ?? []).map((p) => ({ value: p.id, label: propertyLabel(p) })),
        [propertiesQ.data],
    );
    const [editing, setEditing] = useState<LandOwnerRow | 'new' | null>(null);
    // What the assistant left for this page: a new person, or a correction (#3891).
    const { start: ownerStart, done: forgetStart } = useFormStart('land_owner', canWrite);
    const startOwner = useStartRecord<LandOwnerRow>({
        id: ownerStart?.record?.id,
        rows: owners,
        url: () => apiUrl('/arenda/owners'),
        inside: 'owners',
        onMissing: forgetStart,
    });
    const ownerFilled = ownerStart !== null && (ownerStart.record === undefined || startOwner !== null);
    const [sharesFor, setSharesFor] = useState<LandOwnerRow | null>(null);
    const [heirsFor, setHeirsFor] = useState<LandOwnerRow | null>(null);
    const [merging, setMerging] = useState<LandOwnerRow | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [hidden, setHidden] = useState<Set<string>>(new Set());
    const triggerUndoToast = useToastWithUndo();

    const remove = (owner: LandOwnerRow) => {
        setError(null);
        setHidden((s) => new Set(s).add(owner.id));
        triggerUndoToast({
            message: t('removed', { name: owner.fullName }),
            undoMessage: t('undo'),
            action: async () => {
                await apiDelete(apiUrl(`/arenda/owners/${owner.id}`));
                await ownersQ.mutate();
            },
            onUndo: () => setHidden((s) => { const n = new Set(s); n.delete(owner.id); return n; }),
            onError: (e) => {
                setHidden((s) => { const n = new Set(s); n.delete(owner.id); return n; });
                setError(refusalMessage(e) ?? t('saveFailed'));
            },
        });
    };

    const visible = owners.filter((o) => !hidden.has(o.id));

    return (
        <>
            <PageHeader
                breadcrumbs={[
                    { label: tr('bcDashboard'), href: tenantHref('/dashboard') },
                    { label: tr('title'), href: tenantHref('/rent') },
                    { label: t('title') },
                ]}
                title={t('title')}
                explains={t('description')}
                actions={canWrite ? (
                    <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')} id="land-owner-new">
                        {t('person')}
                    </Button>
                ) : null}
            />
            {error ? <p role="alert" className="text-content-error">{error}</p> : null}
            <PropertiesSection
                properties={propertiesQ.data?.properties ?? []}
                canWrite={canWrite}
                onChanged={() => { void propertiesQ.mutate(); void ownersQ.mutate(); }}
            />
            <PropertyHolders propertyOptions={propertyOptions} />
            {ownersQ.isLoading && !ownersQ.data ? null : visible.length === 0 ? (
                <EmptyState title={t('noneTitle')} description={t('noneBody')} />
            ) : (
                <div className="grid gap-default md:grid-cols-2" id="land-owner-list">
                    {visible.map((o) => (
                        <section key={o.id} className={cn(cardVariants(), 'space-y-tight')} id={`land-owner-${o.id}`}>
                            <div className="flex flex-wrap items-center gap-compact">
                                <Heading level={3}>{o.fullName}</Heading>
                                {o.deceasedAt ? (
                                    <StatusBadge variant="neutral">{t('deceased', { date: formatDate(o.deceasedAt) })}</StatusBadge>
                                ) : null}
                                {o.possibleDuplicateOf.length > 0 ? (
                                    <StatusBadge variant="warning">{t('possibleDuplicate')}</StatusBadge>
                                ) : null}
                            </div>
                            {o.address || o.phone ? (
                                <p className="text-sm text-content-muted">{[o.address, o.phone].filter(Boolean).join(' · ')}</p>
                            ) : null}
                            {o.shares.length > 0 ? (
                                <p className="text-sm">
                                    {t('sharesLine', {
                                        list: o.shares.map((s) => `${s.cadastralId} ${fraction(s.numerator, s.denominator)}`).join(', '),
                                    })}
                                </p>
                            ) : null}
                            {o.heirs.length > 0 ? (
                                <p className="text-sm">
                                    {t('heirsLine', {
                                        list: o.heirs.map((h) => `${nameOf.get(h.heirId) ?? ''} ${fraction(h.numerator, h.denominator)}`).join(', '),
                                    })}
                                </p>
                            ) : null}
                            {canWrite ? (
                                <div className="flex flex-wrap gap-tight pt-tight">
                                    <Button variant="secondary" size="sm" onClick={() => setEditing(o)}>{t('edit')}</Button>
                                    <Button variant="secondary" size="sm" onClick={() => setSharesFor(o)}>{t('shares')}</Button>
                                    {o.deceasedAt ? (
                                        <Button variant="secondary" size="sm" onClick={() => setHeirsFor(o)}>{t('heirs')}</Button>
                                    ) : null}
                                    {visible.length > 1 ? (
                                        <Button variant="secondary" size="sm" onClick={() => setMerging(o)}>{t('merge')}</Button>
                                    ) : null}
                                    <Button variant="secondary" size="sm" onClick={() => remove(o)}>{t('remove')}</Button>
                                </div>
                            ) : null}
                        </section>
                    ))}
                </div>
            )}
            {ownerFilled ? (
                <PersonModal
                    owner={startOwner}
                    starting={ownerStart.values}
                    onClose={forgetStart}
                    onSaved={() => { forgetStart(); void ownersQ.mutate(); }}
                />
            ) : editing ? (
                <PersonModal
                    owner={editing === 'new' ? null : editing}
                    onClose={() => setEditing(null)}
                    onSaved={() => { setEditing(null); void ownersQ.mutate(); }}
                />
            ) : null}
            {merging ? (
                <MergePersonModal
                    person={merging}
                    owners={visible}
                    onClose={() => setMerging(null)}
                    onMerged={() => { setMerging(null); setError(null); void ownersQ.mutate(); void propertiesQ.mutate(); }}
                />
            ) : null}
            {sharesFor ? (
                <FractionsModal
                    title={t('sharesTitle', { name: sharesFor.fullName })}
                    targetLabel={t('propertyPick')}
                    options={propertyOptions}
                    initial={sharesFor.shares.map((s) => ({ target: s.propertyId, numerator: String(s.numerator), denominator: String(s.denominator) }))}
                    onClose={() => setSharesFor(null)}
                    save={async (rows) => {
                        await apiPut(apiUrl(`/arenda/owners/${sharesFor.id}/shares`), {
                            shares: rows.map((r) => ({ propertyId: r.target, numerator: Number(r.numerator), denominator: Number(r.denominator) })),
                        });
                        setSharesFor(null);
                        void ownersQ.mutate();
                        void propertiesQ.mutate();
                    }}
                />
            ) : null}
            {heirsFor ? (
                <FractionsModal
                    title={t('heirsTitle', { name: heirsFor.fullName })}
                    targetLabel={t('heir')}
                    options={owners.filter((o) => o.id !== heirsFor.id).map((o) => ({ value: o.id, label: o.fullName }))}
                    initial={heirsFor.heirs.map((h) => ({ target: h.heirId, numerator: String(h.numerator), denominator: String(h.denominator) }))}
                    onClose={() => setHeirsFor(null)}
                    save={async (rows) => {
                        await apiPut(apiUrl(`/arenda/owners/${heirsFor.id}/heirs`), {
                            heirs: rows.map((r) => ({ heirId: r.target, numerator: Number(r.numerator), denominator: Number(r.denominator) })),
                        });
                        setHeirsFor(null);
                        void ownersQ.mutate();
                    }}
                />
            ) : null}
        </>
    );
}

/** Who holds an имот today, read down the heirs. */
function PropertyHolders({ propertyOptions }: { propertyOptions: ComboboxOption[] }) {
    const t = useTranslations('ag.landOwners');
    const [propertyId, setPropertyId] = useState<string | null>(null);
    const q = useTenantSWR<PropertyOwners>(propertyId ? `/arenda/properties/${propertyId}/owners` : null);
    const whole = q.data && q.data.total.numerator === q.data.total.denominator;
    return (
        <section className={cn(cardVariants(), 'space-y-tight')} id="land-property-holders">
            <Heading level={2}>{t('holdersTitle')}</Heading>
            <FormField label={t('propertyPick')}>
                <Combobox
                    id="land-holders-property"
                    options={propertyOptions}
                    selected={propertyOptions.find((o) => o.value === propertyId) ?? null}
                    setSelected={(o) => setPropertyId(o?.value ?? null)}
                />
            </FormField>
            {q.data ? (
                q.data.holders.length === 0 ? (
                    <p className="text-sm text-content-muted">{t('noHolders')}</p>
                ) : (
                    <ul className="space-y-tight text-sm">
                        {q.data.holders.map((h) => (
                            <li key={h.ownerId}>
                                <span className="font-medium">{h.fullName}</span>{' '}
                                <span className="tabular-nums">{fraction(h.numerator, h.denominator)}</span>
                                {h.via.length > 0 ? (
                                    <span className="text-content-muted">
                                        {' '}{t('via', { names: h.via.map((v) => v.fullName).join(' ← ') })}
                                    </span>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                )
            ) : null}
            {q.data && q.data.holders.length > 0 && !whole ? (
                <p className="text-sm text-content-warning">
                    {t('incomplete', { total: fraction(q.data.total.numerator, q.data.total.denominator) })}
                </p>
            ) : null}
            {q.data && q.data.unresolved.length > 0 ? (
                <p className="text-sm text-content-warning">
                    {t('unresolved', { names: q.data.unresolved.map((u) => u.fullName).join(', ') })}
                </p>
            ) : null}
        </section>
    );
}

function PersonModal({
    owner, starting, onClose, onSaved,
}: {
    owner: LandOwnerRow | null;
    /** What the assistant filled in. Read once, when the modal is mounted. */
    starting?: FormStartValues;
    onClose: () => void;
    onSaved: () => void;
}) {
    const t = useTranslations('ag.landOwners');
    const apiUrl = useTenantApiUrl();
    const [fullName, setFullName] = useState(startText(starting, 'fullName') ?? owner?.fullName ?? '');
    const [address, setAddress] = useState(startText(starting, 'address') ?? owner?.address ?? '');
    const [phone, setPhone] = useState(startText(starting, 'phone') ?? owner?.phone ?? '');
    const [notes, setNotes] = useState(startText(starting, 'notes') ?? owner?.notes ?? '');
    const [deceased, setDeceased] = useState<Date | null>(
        startDay(starting, 'deceasedAt') ?? (owner?.deceasedAt ? new Date(owner.deceasedAt) : null),
    );
    const writeKey = useWriteKey();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const save = async () => {
        setBusy(true);
        setError(null);
        const body = {
            fullName,
            address: address || null,
            phone: phone || null,
            notes: notes || null,
            deceasedAt: deceased ? deceased.toISOString().slice(0, 10) : null,
        };
        try {
            if (owner) await apiPatch(apiUrl(`/arenda/owners/${owner.id}`), body);
            else await writeKey.post(apiUrl('/arenda/owners'), body);
            onSaved();
        } catch (e) {
            setError(refusalMessage(e) ?? t('saveFailed'));
        } finally {
            setBusy(false);
        }
    };

    const title = owner ? t('editTitle') : t('newTitle');
    return (
        <Modal showModal setShowModal={(next) => { const open = typeof next === 'function' ? next(true) : next; if (!open && !busy) onClose(); }} title={title}>
            <Modal.Header title={title} description={t('idWithoutEgn')} />
            <Modal.Form id="land-owner-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
                <FilledByAssistant shown={starting !== undefined} />
                <div className="space-y-default">
                    <FormField label={t('fullName')} required>
                        <Input id="land-owner-name" value={fullName} onChange={(e) => setFullName(e.target.value)} />
                    </FormField>
                    <FormField label={t('address')}>
                        <Input id="land-owner-address" value={address} onChange={(e) => setAddress(e.target.value)} />
                    </FormField>
                    <FormField label={t('phone')}>
                        <Input id="land-owner-phone" value={phone} onChange={(e) => setPhone(e.target.value)} />
                    </FormField>
                    <FormField label={t('notes')}>
                        <Input id="land-owner-notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
                    </FormField>
                    <FormField label={t('deceasedOn')}>
                        <DatePicker
                            id="land-owner-deceased"
                            value={deceased ? new Date(`${deceased.toISOString().slice(0, 10)}T00:00:00Z`) : null}
                            onChange={(v) => setDeceased(v)}
                            clearable
                        />
                    </FormField>
                </div>
                {error ? <p role="alert" className="text-content-error">{error}</p> : null}
                <Modal.Footer>
                    <Button variant="secondary" type="button" onClick={onClose}>{t('cancel')}</Button>
                    <Button variant="primary" type="submit" disabled={busy || !fullName.trim()} id="land-owner-save">{t('save')}</Button>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}

/** A list of «X: n/d» rows — a person's имоти, or a deceased person's heirs. */
function FractionsModal({
    title,
    targetLabel,
    options,
    initial,
    onClose,
    save,
}: {
    title: string;
    targetLabel: string;
    options: ComboboxOption[];
    initial: FractionRow[];
    onClose: () => void;
    save: (rows: FractionRow[]) => Promise<void>;
}) {
    const t = useTranslations('ag.landOwners');
    const [rows, setRows] = useState<FractionRow[]>(initial.length ? initial : [{ target: '', numerator: '1', denominator: '1' }]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const valid = rows.every((r) => r.target && Number(r.numerator) >= 1 && Number(r.denominator) >= Number(r.numerator));
    const set = (i: number, patch: Partial<FractionRow>) => setRows((list) => list.map((r, j) => (j === i ? { ...r, ...patch } : r)));

    const submit = async () => {
        setBusy(true);
        setError(null);
        try {
            await save(rows.filter((r) => r.target));
        } catch (e) {
            setError(refusalMessage(e) ?? t('saveFailed'));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal showModal setShowModal={(next) => { const open = typeof next === 'function' ? next(true) : next; if (!open && !busy) onClose(); }} title={title} size="lg">
            <Modal.Header title={title} description={t('fractionHint')} />
            <Modal.Form id="land-fractions-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
                <div className="space-y-default">
                    {rows.map((r, i) => (
                        <div key={i} className="grid grid-cols-[1fr_4.5rem_4.5rem_auto] items-end gap-compact">
                            <FormField label={targetLabel}>
                                <Combobox
                                    id={`land-fraction-target-${i}`}
                                    options={options}
                                    selected={options.find((o) => o.value === r.target) ?? null}
                                    setSelected={(o) => set(i, { target: o?.value ?? '' })}
                                />
                            </FormField>
                            <FormField label={t('numerator')}>
                                <Input id={`land-fraction-n-${i}`} inputMode="numeric" value={r.numerator} onChange={(e) => set(i, { numerator: e.target.value })} />
                            </FormField>
                            <FormField label={t('denominator')}>
                                <Input id={`land-fraction-d-${i}`} inputMode="numeric" value={r.denominator} onChange={(e) => set(i, { denominator: e.target.value })} />
                            </FormField>
                            <Button variant="secondary" size="sm" type="button" onClick={() => setRows((list) => list.filter((_, j) => j !== i))}>
                                {t('removeRow')}
                            </Button>
                        </div>
                    ))}
                    <Button variant="secondary" size="sm" type="button" icon={<Plus />}
                        onClick={() => setRows((list) => [...list, { target: '', numerator: '1', denominator: '1' }])}>
                        {t('row')}
                    </Button>
                </div>
                {error ? <p role="alert" className="text-content-error">{error}</p> : null}
                <Modal.Footer>
                    <Button variant="secondary" type="button" onClick={onClose}>{t('cancel')}</Button>
                    <Button variant="primary" type="submit" disabled={busy || !valid} id="land-fractions-save">{t('save')}</Button>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}
