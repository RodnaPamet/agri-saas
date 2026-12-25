'use client';

import { useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'next-intl';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { parseYMD } from '@/components/ui/date-picker/date-utils';
import { Heading } from '@/components/ui/typography';
import { Modal } from '@/components/ui/modal';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { DailyValues } from '@/lib/assistant/daily-forms';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { useWriteKey } from '@/lib/hooks/use-write-key';
import { localizedWeedOptions } from '@/lib/agriculture/weed-options';

/**
 * Record which weeds were identified.
 *
 * The catalogue and the free-text box submit as ONE list — the server decides
 * which entries are catalogue binomials. That is deliberate: a client that
 * chose the column could put a typo in the half that year-over-year reporting
 * depends on.
 */
export function AddWeedObservationModal({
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
    options: ReturnType<typeof localizedWeedOptions>;
    /** What the assistant prepared (#3903). Read once: mount a new form for it. */
    start?: DailyValues<'weeds'> | null;
    onSaved: () => void;
}) {
    const t = useTranslations('ag.parcelHistory');
    const buildUrl = useTenantApiUrl();
    const writeKey = useWriteKey();
    /** When «now» was first sent: the same press again has to be the same record. */
    const now = useRef<Date | null>(null);
    const listed = (weed: string) => options.some((o) => o.value === weed);
    const [picked, setPicked] = useState<string[]>(start?.weeds?.filter(listed) ?? []);
    const [other, setOther] = useState(start?.weeds?.filter((weed) => !listed(weed)).join(', ') ?? '');
    // Empty is now.
    const [observedOn, setObservedOn] = useState<Date | null>(parseYMD(start?.observedOn));
    const [notes, setNotes] = useState(start?.notes ?? '');
    const [saving, setSaving] = useState(false);
    const [err, setErr] = useState<string | null>(null);

    const toggle = (value: string) =>
        setPicked((prev) =>
            prev.includes(value) ? prev.filter((v) => v !== value) : [...prev, value],
        );

    const submit = async () => {
        const weeds = [...picked, ...other.split(',').map((s) => s.trim()).filter(Boolean)];
        if (weeds.length === 0) return;
        setSaving(true);
        setErr(null);
        try {
            await writeKey.post(buildUrl(`/agro/parcels/${parcelId}/weed-observations`), {
                observedAt: (observedOn ?? (now.current ??= new Date())).toISOString(),
                weeds,
                ...(notes.trim() ? { notes: notes.trim() } : {}),
            });
            now.current = null;
            setOpen(false);
            setPicked([]);
            setOther('');
            setObservedOn(null);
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
                <Heading level={3}>{t('weedsAdd')}</Heading>
                <FilledByAssistant shown={start !== null} />
                <FormField label={t('fieldWeeds')} description={t('fieldWeedsHint')}>
                    <div className="flex flex-wrap gap-tight">
                        {options.map((o) => (
                            <Button
                                key={o.value}
                                type="button"
                                size="sm"
                                variant={picked.includes(o.value) ? 'primary' : 'secondary'}
                                onClick={() => toggle(o.value)}
                            >
                                {o.label}
                            </Button>
                        ))}
                    </div>
                </FormField>
                <FormField label={t('otherWeed')}>
                    <Input value={other} onChange={(e) => setOther(e.target.value)} />
                </FormField>
                <FormField label={t('fieldObserved')}>
                    <DatePicker
                        className="w-full"
                        value={observedOn}
                        onChange={setObservedOn}
                        clearable
                        placeholder={t('observedNow')}
                        aria-label={t('fieldObserved')}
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
                    <Button
                        variant="primary"
                        size="sm"
                        loading={saving}
                        disabled={picked.length === 0 && other.trim() === ''}
                        onClick={submit}
                    >
                        {t('save')}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}
