'use client';

import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';

import { RefusalNotice } from '@/components/assistant/RefusalNotice';
import type { DictationStep } from '@/components/assistant/use-dictation';
import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';

/** «0:07». */
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** In the question's place while the person speaks, and while their words are read. */
export function DictationBar({ step, onFinish, onCancel }: {
    step: Extract<DictationStep, { kind: 'recording' | 'working' }>;
    onFinish: () => void;
    onCancel: () => void;
}) {
    const t = useTranslations('assistantPanel.voice');
    const done = useRef<HTMLButtonElement>(null);
    const recording = step.kind === 'recording';
    // The microphone's button has gone from under the person's hand.
    useEffect(() => done.current?.focus(), []);
    return (
        <div className="flex flex-wrap items-center gap-tight pt-3" data-testid="assistant-dictation">
            {/* The clock is not in the live words, or it would be read out every second. */}
            <p className="flex-1 text-sm">
                <span role="status">{t(recording ? 'listening' : 'working')}</span>{' '}
                {recording && <span className="tabular-nums text-content-muted">{clock(step.seconds)}</span>}
            </p>
            <Button type="button" variant="ghost" onClick={onCancel} text={t('cancel')} />
            {recording && <Button ref={done} type="button" variant="primary" onClick={onFinish} text={t('done')} />}
        </div>
    );
}

/** Why there are no words, over the question's field. */
export function DictationFailure({ step, onAgain, onCancel }: {
    step: Extract<DictationStep, { kind: 'failed' }>;
    onAgain: () => void;
    onCancel: () => void;
}) {
    const t = useTranslations('assistantPanel.voice');
    return (
        <div className="space-y-tight pt-3">
            {step.why === 'refused' ? (
                <RefusalNotice refused={step.refused} otherwise={t('failed.broken')} />
            ) : (
                <InlineNotice variant={step.why === 'silent' ? 'info' : 'error'}>{t(`failed.${step.why}`)}</InlineNotice>
            )}
            {step.again && (
                <div className="flex gap-tight">
                    <Button type="button" size="sm" variant="secondary" onClick={onAgain} text={t('again')} />
                    <Button type="button" size="sm" variant="ghost" onClick={onCancel} text={t('cancel')} />
                </div>
            )}
        </div>
    );
}
