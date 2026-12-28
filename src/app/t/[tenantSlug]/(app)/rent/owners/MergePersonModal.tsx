'use client';

/**
 * «Обедини с…» for a person entered twice (#3765). The farmer picks the entry
 * that stays; before they confirm, the page says what moves to it, what does
 * not, and that it cannot be undone. The server works all of that out, so what
 * is shown is what the merge does, and a refusal is met here and not after.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Modal } from '@/components/ui/modal';
import { apiPost } from '@/lib/api-client';
import { refusalMessage } from '@/lib/errors/refusal-message';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import type { LandOwnerRow } from './OwnersClient';

interface Part {
    numerator: number;
    denominator: number;
}

type Detail = 'address' | 'phone' | 'notes';

interface MergePreview {
    shares: Array<{ propertyId: string; cadastralId: string; moving: Part; existing: Part | null; total: Part }>;
    heirs: number;
    inherits: Array<{ deceasedId: string; fullName: string; moving: Part; existing: Part | null; total: Part }>;
    payouts: { count: number; eur: number; kg: number };
    namesDiffer: boolean;
    idsUnlike: boolean;
    becomesDeceased: boolean;
    filledDetails: Detail[];
    droppedDetails: Detail[];
    planId: string;
}

const part = (p: Part) => `${p.numerator}/${p.denominator}`;

/** Two entries of one person carry one name, so the list says what else tells them apart. */
function describe(o: LandOwnerRow): string {
    const more = [o.address, o.phone, ...o.shares.map((s) => `${s.cadastralId} ${part(s)}`)].filter(Boolean).slice(0, 3);
    return [o.fullName, ...more].join(' · ');
}

export function MergePersonModal({
    person, owners, onClose, refresh,
}: {
    person: LandOwnerRow;
    owners: LandOwnerRow[];
    onClose: () => void;
    /** Read the register again. */
    refresh: () => Promise<unknown>;
}) {
    const t = useTranslations('ag.landOwners');
    const apiUrl = useTenantApiUrl();
    const { formatFixed, formatDecimal } = useNumberFormat();
    const [intoId, setIntoId] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const likely = new Set(person.possibleDuplicateOf);
    const others = owners.filter((o) => o.id !== person.id);
    const options: ComboboxOption[] = [...others.filter((o) => likely.has(o.id)), ...others.filter((o) => !likely.has(o.id))]
        .map((o) => ({ value: o.id, label: describe(o) }));

    // Never the last person's plan while the next one loads, and never an old one.
    const plan = useTenantSWR<MergePreview>(
        intoId ? `/arenda/owners/${person.id}/merge?into=${encodeURIComponent(intoId)}` : null,
        { keepPreviousData: false, dedupingInterval: 0 },
    );
    const ready = plan.data && !plan.error && !plan.isValidating ? plan.data : null;
    const refused = plan.error ? refusalMessage(plan.error) ?? t('mergeCheckFailed') : null;

    const merge = async () => {
        if (!intoId || !ready) return;
        setBusy(true);
        setError(null);
        try {
            await apiPost(apiUrl(`/arenda/owners/${person.id}/merge`), { intoId, planId: ready.planId });
        } catch (e) {
            setError(refusalMessage(e) ?? t('saveFailed'));
            // Somebody changed the records meanwhile, or the merge went through
            // and only its answer was lost: show how things stand.
            await Promise.all([refresh(), plan.mutate()]).catch(() => undefined);
            setBusy(false);
            return;
        }
        // Before closing: «Дялове» on the kept entry replaces its whole list,
        // and opened on the old one it would drop what just moved there.
        await refresh().catch(() => undefined);
        onClose();
    };

    const sums = ready
        ? [
              ready.payouts.eur > 0 ? `${formatFixed(ready.payouts.eur, 2)} €` : null,
              ready.payouts.kg > 0 ? t('mergeKg', { kg: formatDecimal(ready.payouts.kg, 1) }) : null,
          ].filter(Boolean).join(', ')
        : '';
    const nothing = ready && ready.shares.length + ready.heirs + ready.inherits.length + ready.payouts.count === 0;
    const names = (list: Detail[]) => list.map((k) => t(k)).join(', ');
    const title = t('mergeTitle', { name: person.fullName });

    return (
        <Modal showModal setShowModal={(next) => { const open = typeof next === 'function' ? next(true) : next; if (!open && !busy) onClose(); }} title={title} size="lg">
            <Modal.Header title={title} description={t('mergeHint')} />
            <Modal.Form id="land-owner-merge-form" onSubmit={(e) => { e.preventDefault(); void merge(); }}>
                <div className="space-y-default">
                    <FormField label={t('mergeInto')} required>
                        <Combobox
                            id="land-owner-merge-into"
                            options={options}
                            selected={options.find((o) => o.value === intoId) ?? null}
                            setSelected={(o) => { setIntoId(o?.value ?? null); setError(null); }}
                        />
                    </FormField>
                    {refused ? <InlineNotice variant="error">{refused}</InlineNotice> : null}
                    {ready ? (
                        <div className="space-y-compact text-sm" id="land-owner-merge-plan">
                            {nothing ? (ready.filledDetails.length === 0 ? <p>{t('mergeNothing')}</p> : null) : (
                                <>
                                    <p className="font-medium">{t('mergeMoves')}</p>
                                    <ul className="space-y-tight">
                                        {ready.shares.length > 0 ? (
                                            <li>{t('sharesLine', { list: ready.shares.map((s) => `${s.cadastralId} ${part(s.moving)}`).join(', ') })}</li>
                                        ) : null}
                                        {ready.heirs > 0 ? <li>{t('mergeHeirs', { count: ready.heirs })}</li> : null}
                                        {ready.inherits.length > 0 ? (
                                            <li>{t('mergeInherits', { list: ready.inherits.map((i) => `${i.fullName} ${part(i.moving)}`).join(', ') })}</li>
                                        ) : null}
                                        {ready.payouts.count > 0 ? (
                                            <li>{t('mergePayouts', { count: ready.payouts.count, sums })}</li>
                                        ) : null}
                                    </ul>
                                </>
                            )}
                            {ready.filledDetails.length > 0 ? <p>{t('mergeFilled', { list: names(ready.filledDetails) })}</p> : null}
                            {ready.namesDiffer ? <p className="text-content-warning">{t('mergeNamesDiffer')}</p> : null}
                            {ready.idsUnlike ? <p className="text-content-warning">{t('mergeIdsUnlike')}</p> : null}
                            {ready.shares.map((s) => (s.existing ? (
                                <p key={s.propertyId} className="text-content-warning">
                                    {t('mergeOverlap', { id: s.cadastralId, existing: part(s.existing), moving: part(s.moving), total: part(s.total) })}
                                </p>
                            ) : null))}
                            {ready.inherits.map((i) => (i.existing ? (
                                <p key={i.deceasedId} className="text-content-warning">
                                    {t('mergeInheritOverlap', { name: i.fullName, existing: part(i.existing), moving: part(i.moving), total: part(i.total) })}
                                </p>
                            ) : null))}
                            {ready.becomesDeceased ? <p className="text-content-warning">{t('mergeDeceased')}</p> : null}
                            {ready.droppedDetails.length > 0 ? (
                                <p className="text-content-warning">
                                    {t('mergeDropped', { list: names(ready.droppedDetails) })}
                                </p>
                            ) : null}
                            <p className="font-medium">{t('mergeFinal', { name: person.fullName })}</p>
                        </div>
                    ) : null}
                </div>
                {error ? <p role="alert" className="text-content-error">{error}</p> : null}
                <Modal.Footer>
                    <Button variant="secondary" type="button" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
                    <Button variant="primary" type="submit" disabled={busy || !ready} id="land-owner-merge-confirm">{t('mergeConfirm')}</Button>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}
