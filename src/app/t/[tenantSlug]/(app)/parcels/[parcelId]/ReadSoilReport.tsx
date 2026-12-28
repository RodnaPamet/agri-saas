'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';

import { useAiConsentGate } from '@/components/ai/ai-consent';
import { RefusalNotice, type Refused } from '@/components/assistant/RefusalNotice';
import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import type { SoilAnalysis, SoilValueName } from '@/lib/agriculture/soil-analysis';
import { readRefusal } from '@/lib/api-client';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

/** One sample of a report, as the form takes it. */
export interface ReadSample {
    place: string | null;
    analysis: Omit<SoilAnalysis, 'id' | 'sampledOn' | 'notes'> & { sampledOn: string | null };
    leftOut: SoilValueName[];
}

type Step =
    | { kind: 'idle' }
    | { kind: 'reading' }
    | { kind: 'read'; samples: ReadSample[]; more: number; chosen: number | null }
    | { kind: 'failed'; refused: Refused | null };

/**
 * «Прочети протокол» over a new analysis (#4012): a photo or a PDF goes to the
 * AI, and the form below is filled for the person to compare with the paper.
 * Neither the paper nor the figures are kept by this. A report of several
 * fields asks which of its samples is this parcel's: it is not guessed.
 */
export function ReadSoilReport({ paper, onSample }: {
    /** Attached in the conversation: read without being chosen again. */
    paper: File | null;
    onSample: (sample: ReadSample) => void;
}) {
    const t = useTranslations('ag.soilAnalysis');
    const buildUrl = useTenantApiUrl();
    const { ensure, dialog } = useAiConsentGate();
    const picker = useRef<HTMLInputElement>(null);
    const [step, setStep] = useState<Step>({ kind: 'idle' });

    const read = async (file: File) => {
        if (!(await ensure())) return;
        setStep({ kind: 'reading' });
        try {
            const body = new FormData();
            body.append('file', file);
            const res = await fetch(buildUrl('/agro/soil-report-scan'), { method: 'POST', body, signal: AbortSignal.timeout(120_000) });
            if (!res.ok) return setStep({ kind: 'failed', refused: await readRefusal(res) });
            const { samples, more } = (await res.json()) as { samples: ReadSample[]; more: number };
            const only = samples.length === 1 ? samples[0] : undefined;
            setStep({ kind: 'read', samples, more, chosen: only ? 0 : null });
            if (only) onSample(only);
        } catch {
            setStep({ kind: 'failed', refused: null });
        }
    };

    // Once for the file, though an effect may run twice.
    const begun = useRef<File | null>(null);
    useEffect(() => {
        if (paper === null || begun.current === paper) return;
        // Not before this copy of the form is the one that stays: on a phone the
        // dialog is built twice as it opens, and each copy would send the report.
        const start = setTimeout(() => {
            begun.current = paper;
            void read(paper);
        }, 0);
        return () => clearTimeout(start);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the paper alone starts it
    }, [paper]);

    const chosen = step.kind === 'read' && step.chosen !== null ? step.samples[step.chosen] : undefined;
    return (
        <div className="space-y-tight" data-testid="read-soil-report">
            <input
                ref={picker}
                type="file"
                className="hidden"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                aria-label={t('read')}
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (file) void read(file);
                }}
            />
            <Button
                type="button"
                variant="secondary"
                size="sm"
                loading={step.kind === 'reading'}
                onClick={() => picker.current?.click()}
                text={t('read')}
            />
            {step.kind === 'reading' && <p role="status" className="text-sm text-content-muted">{t('reading')}</p>}
            {step.kind === 'failed' && <RefusalNotice refused={step.refused} otherwise={t('readFailed')} />}
            {step.kind === 'read' && step.samples.length > 1 && (
                <div role="group" aria-label={t('whichSample')} className="space-y-1">
                    <p className="text-sm">{t('whichSample')}</p>
                    <div className="flex flex-wrap gap-tight">
                        {step.samples.map((sample, index) => (
                            <Button
                                key={index}
                                type="button"
                                size="sm"
                                variant={step.chosen === index ? 'primary' : 'secondary'}
                                aria-pressed={step.chosen === index}
                                onClick={() => {
                                    setStep({ ...step, chosen: index });
                                    onSample(sample);
                                }}
                                text={sample.place ?? t('sampleNumber', { number: index + 1 })}
                            />
                        ))}
                    </div>
                    {step.more > 0 && <p className="text-xs text-content-muted">{t('moreSamples', { count: step.more })}</p>}
                </div>
            )}
            {chosen && <InlineNotice variant="info">{t('filled')}</InlineNotice>}
            {chosen && chosen.leftOut.length > 0 && (
                <InlineNotice variant="warning">
                    {t('leftOut', { values: chosen.leftOut.map((name) => t(`values.${name}`)).join(', ') })}
                </InlineNotice>
            )}
            {dialog}
        </div>
    );
}
