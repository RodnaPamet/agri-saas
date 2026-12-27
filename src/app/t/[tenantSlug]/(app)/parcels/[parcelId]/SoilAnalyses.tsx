'use client';

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { SOIL_UNIT_LABELS, SOIL_VALUE_NAMES, type SoilAnalysis, type SoilValueName } from '@/lib/agriculture/soil-analysis';
import { apiDelete } from '@/lib/api-client';
import { takeFile, WAITING_FILE_EVENT } from '@/lib/assistant/waiting-file';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import type { Locale } from '@/lib/i18n/locales';
import { formatDecimal } from '@/lib/number-format';
import { useTenantApiUrl, useTenantContext } from '@/lib/tenant-context-provider';
import { SoilAnalysisModal } from './SoilAnalysisModal';

/**
 * «Почвен анализ» (#4012; the owner, 2026-12-27: a folding title in the parcel's
 * history): what the laboratories found, the newest sample first. The figures
 * stand as the reports give them, and nothing is advised from them.
 */
export function SoilAnalyses({ parcelId, analyses, older, onChanged }: {
    parcelId: string;
    analyses: readonly SoilAnalysis[];
    /** «По-стари», when there are more. */
    older: React.ReactNode;
    onChanged: () => void;
}) {
    const t = useTranslations('ag.soilAnalysis');
    const { formatDate } = useDateFormat();
    const { permissions } = useTenantContext();
    const buildUrl = useTenantApiUrl();
    /** `null`: closed. `'new'`: an empty form. */
    const [form, setForm] = useState<SoilAnalysis | 'new' | null>(null);
    const [removing, setRemoving] = useState<SoilAnalysis | null>(null);
    const [newest] = analyses;
    // A report attached in the conversation: its form opens here and reads it.
    const [attached, setAttached] = useState<File | null>(null);
    useEffect(() => {
        const take = () => {
            const file = takeFile('soil');
            if (!file) return;
            setAttached(file);
            setForm('new');
        };
        take();
        window.addEventListener(WAITING_FILE_EVENT, take);
        return () => window.removeEventListener(WAITING_FILE_EVENT, take);
    }, []);

    return (
        <section data-testid="soil-analyses">
            <Accordion type="single" collapsible className="rounded-lg border border-border-subtle">
                <AccordionItem value="soil" density="compact">
                    <AccordionTrigger size="sm" className="px-4">
                        <span className="flex flex-wrap items-baseline gap-tight">
                            <span className="font-medium">{t('title')}</span>
                            {newest && <span className="text-xs text-content-muted">{formatDate(newest.sampledOn)}</span>}
                        </span>
                    </AccordionTrigger>
                    <AccordionContent size="sm">
                        <div className="space-y-default px-4 pb-4">
                            {analyses.length === 0 && <p className="text-sm text-content-muted">{t('empty')}</p>}
                            <ul className="space-y-default">
                                {analyses.map((analysis) => (
                                    <li key={analysis.id} className="space-y-tight rounded-md border border-border-subtle p-3">
                                        <OneAnalysis analysis={analysis} />
                                        {permissions.canWrite && (
                                            <div className="flex gap-tight">
                                                <Button variant="ghost" size="sm" onClick={() => setForm(analysis)} text={t('edit')} />
                                                <Button variant="ghost" size="sm" onClick={() => setRemoving(analysis)} text={t('remove')} />
                                            </div>
                                        )}
                                    </li>
                                ))}
                            </ul>
                            {older}
                            {permissions.canWrite && (
                                <Button variant="secondary" size="sm" onClick={() => setForm('new')} text={t('add')} />
                            )}
                        </div>
                    </AccordionContent>
                </AccordionItem>
            </Accordion>
            {form !== null && (
                <SoilAnalysisModal
                    parcelId={parcelId}
                    record={form === 'new' ? null : form}
                    paper={attached}
                    onClose={() => {
                        setForm(null);
                        setAttached(null);
                    }}
                    onSaved={onChanged}
                />
            )}
            <ConfirmDialog
                showModal={removing !== null}
                setShowModal={() => setRemoving(null)}
                tone="danger"
                title={t('removeTitle')}
                description={removing ? t('removeBody', { day: formatDate(removing.sampledOn) }) : ''}
                confirmLabel={t('remove')}
                onConfirm={async () => {
                    if (!removing) return;
                    await apiDelete(buildUrl(`/agro/parcels/${parcelId}/soil-analyses/${removing.id}`));
                    setRemoving(null);
                    onChanged();
                }}
            />
        </section>
    );
}

function OneAnalysis({ analysis }: { analysis: SoilAnalysis }) {
    const t = useTranslations('ag.soilAnalysis');
    const locale = useLocale() as Locale;
    const { formatDate } = useDateFormat();
    const { depthFromCm: from, depthToCm: to } = analysis;
    const facts = [
        analysis.laboratory,
        from !== null && to !== null ? t('depth', { from, to }) : null,
    ].filter((fact): fact is string => fact !== null);
    /** Phosphorus and potassium with the unit of their own report. */
    const label = (name: SoilValueName) => {
        const unit = name === 'phosphorus' ? analysis.phosphorusUnit : name === 'potassium' ? analysis.potassiumUnit : null;
        return unit === null ? t(`values.${name}`) : `${t(`values.${name}`)} (${SOIL_UNIT_LABELS[unit]})`;
    };
    return (
        <>
            <p className="text-sm">
                <span className="font-semibold tabular-nums">{formatDate(analysis.sampledOn)}</span>
                {facts.length > 0 && <span className="text-content-muted"> · {facts.join(' · ')}</span>}
            </p>
            <dl className="grid gap-x-default gap-y-1 text-sm sm:grid-cols-2">
                {SOIL_VALUE_NAMES.filter((name) => analysis[name] !== null).map((name) => (
                    <div key={name} className="flex items-baseline justify-between gap-tight">
                        <dt className="text-content-muted">{label(name)}</dt>
                        <dd className="font-medium tabular-nums">{formatDecimal(analysis[name]!, locale, 3)}</dd>
                    </div>
                ))}
            </dl>
            {analysis.notes && <p className="whitespace-pre-line text-sm text-content-muted">{analysis.notes}</p>}
        </>
    );
}
