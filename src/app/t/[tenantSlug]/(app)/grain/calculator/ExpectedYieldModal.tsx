'use client';

/**
 * What the farm expects one crop to yield this harvest year, кг/дка (#4085).
 * One number for all its land with the crop: the calculator works out the
 * harvest from it wherever no planting has a yield of its own.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { apiPut } from '@/lib/api-client';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

/** As the body takes it: up to 20 000 кг/дка, a comma or a point. Null when it is no such number. */
export function yieldTyped(text: string): number | null {
    const value = Number(text.trim().replace(',', '.'));
    return text.trim() !== '' && Number.isFinite(value) && value > 0 && value <= 20_000 ? value : null;
}

export interface ExpectedYieldModalProps {
    crops: readonly { value: string; label: string; kgPerDca: number | null }[];
    /** The crop whose row it was opened from, or the one that was said. */
    crop: string;
    harvestYear: number;
    /** What the assistant filled in. */
    startKgPerDca?: number;
    byAssistant?: boolean;
    onClose: () => void;
    onSaved: () => void;
}

/** Mounted when it opens, so it starts from what is saved now. */
export function ExpectedYieldModal({ crops, crop: first, harvestYear, startKgPerDca, byAssistant = false, onClose, onSaved }: ExpectedYieldModalProps) {
    const t = useTranslations('grain.calculator.expectedYield');
    const apiUrl = useTenantApiUrl();
    const savedOf = (value: string) => crops.find((c) => c.value === value)?.kgPerDca ?? null;
    const [crop, setCrop] = useState(first);
    const [text, setText] = useState(String(startKgPerDca ?? savedOf(first) ?? ''));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const options = crops.map(({ value, label }) => ({ value, label }));

    const save = async (kgPerDca: number | null) => {
        setBusy(true);
        setError(null);
        try {
            await apiPut(apiUrl('/grain/expected-yields'), { commodity: crop, kgPerDca });
            onSaved();
            onClose();
        } catch (e) {
            setError(e instanceof Error && e.message ? e.message : t('failed'));
            setBusy(false);
        }
    };

    return (
        <Modal showModal setShowModal={(open) => { if (!(typeof open === 'function' ? open(true) : open)) onClose(); }}
            size="sm" title={t('title')} description={t('description', { year: harvestYear })} preventDefaultClose={busy}>
            <Modal.Header title={t('title')} description={t('description', { year: harvestYear })} />
            <Modal.Form
                onSubmit={(e) => {
                    e.preventDefault();
                    const value = yieldTyped(text);
                    if (value === null) setError(t('invalid'));
                    else void save(value);
                }}
            >
                <Modal.Body>
                    <FilledByAssistant shown={byAssistant} />
                    <div className="space-y-default">
                        <FormField label={t('crop')}>
                            <Combobox
                                id="expected-yield-crop"
                                options={options}
                                selected={options.find((o) => o.value === crop) ?? null}
                                setSelected={(option) => {
                                    if (!option) return;
                                    setCrop(option.value);
                                    setText(String(savedOf(option.value) ?? ''));
                                }}
                                matchTriggerWidth
                            />
                        </FormField>
                        <FormField label={t('kgPerDca')} required error={error ?? undefined}>
                            <Input id="expected-yield-input" inputMode="decimal" autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} />
                        </FormField>
                    </div>
                </Modal.Body>
                <Modal.Actions>
                    {savedOf(crop) !== null && (
                        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void save(null)}>{t('clear')}</Button>
                    )}
                    <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
                    <Button type="submit" variant="primary" size="sm" loading={busy}>{t('save')}</Button>
                </Modal.Actions>
            </Modal.Form>
        </Modal>
    );
}
