'use client';

import { useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'next-intl';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { parseYMD } from '@/components/ui/date-picker/date-utils';
import { Heading } from '@/components/ui/typography';
import { Modal } from '@/components/ui/modal';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import { Textarea } from '@/components/ui/textarea';
import type { DailyValues } from '@/lib/assistant/daily-forms';
import { parseTypedNumber } from '@/lib/inventory/typed-number';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { localizedCropOptions } from '@/lib/agriculture/crop-options';
import { useWriteKey } from '@/lib/hooks/use-write-key';

/** Record what the parcel grew in a harvest year. Back-filling is the point. */
export function AddCropSeasonModal({
    open,
    setOpen,
    parcelId,
    options,
    start = null,
    onSaved,
}: {
    open: boolean;
    setOpen: Dispatch<SetStateAction<boolean>>;
    parcelId: string;
    options: ReturnType<typeof localizedCropOptions>;
    /** What the assistant prepared (#3903). Read once: mount a new form for it. */
    start?: DailyValues<'crop_season'> | null;
    onSaved: () => void;
}) {
    const t = useTranslations('ag.parcelHistory');
    const buildUrl = useTenantApiUrl();
    const writeKey = useWriteKey();
    const [year, setYear] = useState(String(start?.year ?? new Date().getUTCFullYear()));
    const known = options.some((o) => o.value === start?.cropType);
    const [crop, setCrop] = useState<string | null>(known ? (start?.cropType ?? null) : null);
    const [yieldText, setYieldText] = useState(String(start?.yieldKgPerDca ?? ''));
    const [sownOn, setSownOn] = useState<Date | null>(parseYMD(start?.sownOn));
    const [harvestedOn, setHarvestedOn] = useState<Date | null>(parseYMD(start?.harvestedOn));
    const [notes, setNotes] = useState(start?.notes ?? '');
    const [saving, setSaving] = useState(false);
    const [err, setErr] = useState<string | null>(null);

    const yieldKgPerDca = parseTypedNumber(yieldText);
    const yieldInvalid = yieldKgPerDca !== null && !(yieldKgPerDca >= 0);

    const submit = async () => {
        if (!crop || yieldInvalid) return;
        setSaving(true);
        setErr(null);
        try {
            await writeKey.post(buildUrl(`/agro/parcels/${parcelId}/crop-seasons`), {
                year: Number(year),
                cropType: crop,
                ...(yieldKgPerDca === null ? {} : { yieldKgPerDca }),
                ...(sownOn ? { sownAt: sownOn.toISOString() } : {}),
                ...(harvestedOn ? { harvestedAt: harvestedOn.toISOString() } : {}),
                ...(notes.trim() ? { notes: notes.trim() } : {}),
            });
            setOpen(false);
            setCrop(null);
            setYieldText('');
            setSownOn(null);
            setHarvestedOn(null);
            setNotes('');
            onSaved();
        } catch {
            setErr(t('saveFailed'));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal showModal={open} setShowModal={setOpen} size="sm">
            <div className="space-y-default p-4">
                <Heading level={3}>{t('cropsAdd')}</Heading>
                <FilledByAssistant
                    shown={start !== null}
                    left={start?.cropType && !known ? [start.cropType] : []}
                />
                <FormField label={t('fieldYear')} description={t('fieldYearHint')}>
                    <Input
                        type="number"
                        inputMode="numeric"
                        value={year}
                        onChange={(e) => setYear(e.target.value)}
                    />
                </FormField>
                <FormField label={t('fieldCrop')}>
                    <Combobox
                        options={options}
                        selected={options.find((o) => o.value === crop) ?? null}
                        setSelected={(o) => setCrop(o?.value ?? null)}
                    />
                </FormField>
                <FormField label={t('fieldYield')}>
                    <Input
                        inputMode="decimal"
                        value={yieldText}
                        invalid={yieldInvalid}
                        onChange={(e) => setYieldText(e.target.value)}
                    />
                </FormField>
                <FormField label={t('fieldSown')}>
                    <DatePicker className="w-full" value={sownOn} onChange={setSownOn} clearable aria-label={t('fieldSown')} />
                </FormField>
                <FormField label={t('fieldHarvested')}>
                    <DatePicker
                        className="w-full"
                        value={harvestedOn}
                        onChange={setHarvestedOn}
                        clearable
                        aria-label={t('fieldHarvested')}
                    />
                </FormField>
                <FormField label={t('fieldNotes')}>
                    <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
                </FormField>
                {err ? <p className="text-sm text-content-error">{err}</p> : null}
                <div className="flex justify-end gap-tight">
                    <Button variant="secondary" size="sm" onClick={() => setOpen(false)}>
                        {t('cancel')}
                    </Button>
                    <Button variant="primary" size="sm" loading={saving} disabled={!crop || yieldInvalid} onClick={submit}>
                        {t('save')}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}
