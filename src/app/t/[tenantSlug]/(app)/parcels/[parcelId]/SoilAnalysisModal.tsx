'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { DatePicker } from '@/components/ui/date-picker';
import { parseYMD, toYMD } from '@/components/ui/date-picker/date-utils';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Textarea } from '@/components/ui/textarea';
import { Heading } from '@/components/ui/typography';
import {
    PHOSPHORUS_UNITS, POTASSIUM_UNITS, SOIL_UNIT_LABELS, SOIL_VALUE_NAMES,
    type PhosphorusUnit, type PotassiumUnit, type SoilAnalysis, type SoilValueName,
} from '@/lib/agriculture/soil-analysis';
import { ApiClientError, apiPatch } from '@/lib/api-client';
import { useWriteKey } from '@/lib/hooks/use-write-key';
import type { Locale } from '@/lib/i18n/locales';
import { parseTypedNumber } from '@/lib/inventory/typed-number';
import { formatDecimal } from '@/lib/number-format';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

import { ReadSoilReport, type ReadSample } from './ReadSoilReport';

const unitOptions = <T extends PhosphorusUnit | PotassiumUnit>(units: readonly T[]) =>
    units.map((value) => ({ value, label: SOIL_UNIT_LABELS[value] }));

/**
 * A laboratory's report, typed as it says it (#4012). Mount a new one for each
 * record: what it opens with is read once.
 */
export function SoilAnalysisModal({ parcelId, record, paper = null, onClose, onSaved }: {
    parcelId: string;
    /** The one being corrected; null for a new one. */
    record: SoilAnalysis | null;
    /** A report to read as soon as it opens. */
    paper?: File | null;
    onClose: () => void;
    onSaved: () => void;
}) {
    const t = useTranslations('ag.soilAnalysis');
    const locale = useLocale() as Locale;
    const buildUrl = useTenantApiUrl();
    const writeKey = useWriteKey();
    const typed = (value: number | null) => (value === null ? '' : formatDecimal(value, locale, 3));

    const [sampledOn, setSampledOn] = useState<Date | null>(parseYMD(record?.sampledOn));
    const [laboratory, setLaboratory] = useState(record?.laboratory ?? '');
    const [depth, setDepth] = useState({ from: String(record?.depthFromCm ?? ''), to: String(record?.depthToCm ?? '') });
    const [values, setValues] = useState(
        () => Object.fromEntries(SOIL_VALUE_NAMES.map((n) => [n, typed(record?.[n] ?? null)])) as Record<SoilValueName, string>,
    );
    const [phosphorusUnit, setPhosphorusUnit] = useState<PhosphorusUnit | null>(record?.phosphorusUnit ?? null);
    const [potassiumUnit, setPotassiumUnit] = useState<PotassiumUnit | null>(record?.potassiumUnit ?? null);
    const [notes, setNotes] = useState(record?.notes ?? '');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    /** What was read from the paper stands in the place of what was typed; the note is the person's own. */
    const fill = ({ analysis }: ReadSample) => {
        setSampledOn(parseYMD(analysis.sampledOn));
        setLaboratory(analysis.laboratory ?? '');
        setDepth({ from: String(analysis.depthFromCm ?? ''), to: String(analysis.depthToCm ?? '') });
        setValues(Object.fromEntries(SOIL_VALUE_NAMES.map((n) => [n, typed(analysis[n])])) as Record<SoilValueName, string>);
        setPhosphorusUnit(analysis.phosphorusUnit);
        setPotassiumUnit(analysis.potassiumUnit);
    };

    const numbers = Object.fromEntries(
        SOIL_VALUE_NAMES.map((n) => [n, parseTypedNumber(values[n])]),
    ) as Record<SoilValueName, number | null>;
    const depths = { from: parseTypedNumber(depth.from), to: parseTypedNumber(depth.to) };
    const isBad = (n: number | null) => n !== null && Number.isNaN(n);
    const anyBad = [...Object.values(numbers), depths.from, depths.to].some(isBad);
    const lacksUnit =
        (numbers.phosphorus !== null && phosphorusUnit === null) || (numbers.potassium !== null && potassiumUnit === null);
    const measured = Object.values(numbers).some((n) => n !== null);

    const save = async () => {
        if (!sampledOn || anyBad || lacksUnit || !measured) return;
        const body = {
            sampledOn: toYMD(sampledOn),
            laboratory: laboratory.trim() || null,
            depthFromCm: depths.from,
            depthToCm: depths.to,
            ...numbers,
            phosphorusUnit: numbers.phosphorus === null ? null : phosphorusUnit,
            potassiumUnit: numbers.potassium === null ? null : potassiumUnit,
            notes: notes.trim() || null,
        };
        const url = buildUrl(`/agro/parcels/${parcelId}/soil-analyses`);
        setSaving(true);
        setError(null);
        try {
            if (record) await apiPatch(`${url}/${record.id}`, body);
            else await writeKey.post(url, body);
            onSaved();
            onClose();
        } catch (failure) {
            setError(failure instanceof ApiClientError ? failure.message : t('saveFailed'));
        } finally {
            setSaving(false);
        }
    };

    const figure = (name: SoilValueName) => (
        <FormField label={t(`values.${name}`)}>
            <Input
                inputMode="decimal"
                value={values[name]}
                invalid={isBad(numbers[name])}
                onChange={(e) => setValues((now) => ({ ...now, [name]: e.target.value }))}
            />
        </FormField>
    );
    return (
        <Modal showModal setShowModal={(next) => !(typeof next === 'function' ? next(true) : next) && onClose()} size="md">
            <Modal.Header title={t(record ? 'edit' : 'add')} />
            <Modal.Body>
                <div className="space-y-default">
                    <p className="text-sm text-content-muted">{t('intro')}</p>
                    {record === null && <ReadSoilReport paper={paper} onSample={fill} />}
                    <div className="grid gap-default sm:grid-cols-2">
                        <FormField label={t('sampledOn')} required>
                            <DatePicker
                                className="w-full"
                                value={sampledOn}
                                onChange={setSampledOn}
                                disabledDays={{ after: new Date() }}
                                aria-label={t('sampledOn')}
                            />
                        </FormField>
                        <FormField label={t('laboratory')}>
                            <Input value={laboratory} maxLength={120} onChange={(e) => setLaboratory(e.target.value)} />
                        </FormField>
                        <FormField label={t('depthFrom')}>
                            <Input
                                inputMode="numeric"
                                value={depth.from}
                                invalid={isBad(depths.from)}
                                onChange={(e) => setDepth((now) => ({ ...now, from: e.target.value }))}
                            />
                        </FormField>
                        <FormField label={t('depthTo')}>
                            <Input
                                inputMode="numeric"
                                value={depth.to}
                                invalid={isBad(depths.to)}
                                onChange={(e) => setDepth((now) => ({ ...now, to: e.target.value }))}
                            />
                        </FormField>
                        {figure('phKcl')}
                        {figure('phWater')}
                        {figure('humusPct')}
                        {figure('totalNitrogenPct')}
                        {figure('mineralNitrogen')}
                        <div className="hidden sm:block" />
                        {figure('phosphorus')}
                        <FormField label={t('phosphorusUnit')}>
                            <Combobox
                                options={unitOptions(PHOSPHORUS_UNITS)}
                                selected={unitOptions(PHOSPHORUS_UNITS).find((o) => o.value === phosphorusUnit) ?? null}
                                setSelected={(o) => setPhosphorusUnit((o?.value as PhosphorusUnit | undefined) ?? null)}
                                hideSearch
                            />
                        </FormField>
                        {figure('potassium')}
                        <FormField label={t('potassiumUnit')}>
                            <Combobox
                                options={unitOptions(POTASSIUM_UNITS)}
                                selected={unitOptions(POTASSIUM_UNITS).find((o) => o.value === potassiumUnit) ?? null}
                                setSelected={(o) => setPotassiumUnit((o?.value as PotassiumUnit | undefined) ?? null)}
                                hideSearch
                            />
                        </FormField>
                    </div>
                    {lacksUnit && <p className="text-sm text-content-muted">{t('unitNeeded')}</p>}
                    <FormField label={t('notes')}>
                        <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
                    </FormField>
                    {error && <p role="alert" className="text-sm text-content-error">{error}</p>}
                </div>
            </Modal.Body>
            <Modal.Footer>
                <Button variant="secondary" size="sm" onClick={onClose} text={t('cancel')} />
                <Button
                    variant="primary"
                    size="sm"
                    loading={saving}
                    disabled={!sampledOn || anyBad || lacksUnit || !measured}
                    onClick={() => void save()}
                    text={t('save')}
                />
            </Modal.Footer>
        </Modal>
    );
}
