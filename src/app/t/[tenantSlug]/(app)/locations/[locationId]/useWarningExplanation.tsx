'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { AiSuggestionCard } from '@/components/ag/ai-suggestion-card';
import { useAiConsentGate } from '@/components/ai/ai-consent';
import { Button } from '@/components/ui/button';
import { API_TIMEOUT_CODE, ApiClientError, apiPost, isOfflineError } from '@/lib/api-client';
import { WARNING_EXPLANATION_CLIENT_TIMEOUT_MS } from '@/lib/ai/warning-explanation-timing';
import { usePermissions, useTenantApiUrl } from '@/lib/tenant-context-provider';
import type { WarningExplanation } from '@/app-layer/usecases/warning-explanation';

type Kind = WarningExplanation['kind'];

/**
 * What to say when «Обясни» fails. Only a coded refusal from our own server
 * carries a message already in the reader's language; everything else — no
 * connection, no answer in time, a rate limit, or a proxy's bare 502 — would
 * show the client's English, so it is said from the catalogue.
 */
function explainError(err: unknown, t: (key: string) => string): string {
    if (isOfflineError(err)) return t('explainOffline');
    if (!(err instanceof ApiClientError)) return t('explainFailed');
    if (err.code === API_TIMEOUT_CODE) return t('explainTimeout');
    if (err.status === 429) return t('explainRateLimited');
    // `handleErrorResponse` falls back to UNKNOWN when the body carried no code:
    // that is a proxy or a crash, not one of our translated refusals.
    if (err.code === 'UNKNOWN' || !err.code) return t('explainFailed');
    return err.message;
}

/**
 * «Обясни» beside a block's warning (#3773): the button for each warning, and
 * the one answer under them. Nothing is sent before the person has agreed to
 * AI, and nobody without `knowledge.view` is offered it — the server refuses
 * them anyway.
 */
export function useWarningExplanation(locationId: string) {
    const t = useTranslations('locations.smart');
    const buildUrl = useTenantApiUrl();
    const canAsk = usePermissions().knowledge.view;
    const { ensure, dialog } = useAiConsentGate();
    const [asking, setAsking] = useState<Kind | null>(null);
    const [answer, setAnswer] = useState<WarningExplanation | null>(null);
    const [error, setError] = useState<string | null>(null);
    // A ref, not the state: two taps in one frame both read the old state.
    const busy = useRef(false);

    const ask = async (kind: Kind) => {
        // Busy BEFORE the consent check: a second tap while the check is
        // awaited would otherwise send a second request.
        if (busy.current) return;
        busy.current = true;
        setAsking(kind);
        setError(null);
        try {
            if (!(await ensure())) return;
            setAnswer(null);
            setAnswer(
                await apiPost<WarningExplanation>(
                    buildUrl(`/locations/${locationId}/warning-explanation`),
                    { kind },
                    undefined,
                    // The server may try two answers on two models; the
                    // default 20 s gave up first. See the timing module.
                    { signal: AbortSignal.timeout(WARNING_EXPLANATION_CLIENT_TIMEOUT_MS) },
                ),
            );
        } catch (err) {
            // A failure that never reached the server, or one it did not answer
            // in time, carries English text from the client; say it in the
            // reader's language.
            setError(explainError(err, t));
        } finally {
            busy.current = false;
            setAsking(null);
        }
    };

    const button = (kind: Kind, warning: string) =>
        canAsk ? (
            <Button
                variant="secondary"
                size="sm"
                type="button"
                className="mt-1"
                text={t('explain')}
                aria-label={t('explainLabel', { warning })}
                loading={asking === kind}
                disabled={asking !== null}
                onClick={() => void ask(kind)}
            />
        ) : null;

    /** `warnings` names each warning on screen; an answer to one that has gone is not shown. */
    const result = (warnings: Partial<Record<Kind, string>>) => {
        const warning = answer ? warnings[answer.kind] : undefined;
        return (
            <>
                <div aria-live="polite">
                    {error ? <p className="text-sm text-content-error">{error}</p> : null}
                    {answer && warning ? (
                        <AiSuggestionCard title={t('explainTitle', { warning })} confidence={answer.confidence}>
                            <p>{answer.explanation}</p>
                            {answer.factors.length > 0 ? (
                                <ul className="list-disc pl-4 space-y-tight">
                                    {answer.factors.map((f) => (
                                        <li key={f}>{f}</li>
                                    ))}
                                </ul>
                            ) : null}
                        </AiSuggestionCard>
                    ) : null}
                </div>
                {dialog}
            </>
        );
    };

    return { button, result };
}
