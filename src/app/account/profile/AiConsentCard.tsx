'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { Heading } from '@/components/ui/typography';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/hooks';
import {
    AI_CONSENT_URL,
    forgetAiConsentThisPage,
    useAiConsentGate,
} from '@/components/ai/ai-consent';
import { apiDelete } from '@/lib/api-client';
import { useDateFormat } from '@/lib/i18n/use-date-format';

/**
 * The AI consent control (owner ruling 2026-12-21; App Store 5.1.2(i)).
 *
 * The one-time screen asks BEFORE first use; this card is the other half the
 * ruling requires — a way to WITHDRAW, and to agree again later. Withdrawal is
 * a plain button rather than an undo toast or a confirm dialog: it is fully
 * reversible from the same card, and nothing is deleted (it clears two
 * columns on the person's own row).
 *
 * The initial state is resolved on the server and passed in, so the card
 * paints the right sentence without a client round-trip.
 */
export function AiConsentCard({
    initialConsentedAt,
    provider,
}: {
    initialConsentedAt: string | null;
    provider: string;
}) {
    const t = useTranslations('aiConsent.settings');
    const toast = useToast();
    const { formatDate } = useDateFormat();
    const { ensure, dialog } = useAiConsentGate();
    const [consentedAt, setConsentedAt] = useState<string | null>(initialConsentedAt);
    const [saving, setSaving] = useState(false);

    async function withdraw() {
        setSaving(true);
        try {
            await apiDelete(AI_CONSENT_URL);
            forgetAiConsentThisPage();
            setConsentedAt(null);
            toast.success(t('withdrawn'));
        } catch {
            toast.error(t('failed'));
        } finally {
            setSaving(false);
        }
    }

    async function agree() {
        if (await ensure()) setConsentedAt(new Date().toISOString());
    }

    return (
        <div
            className="mt-6 space-y-default rounded-lg border border-border-subtle bg-bg-default p-default"
            id="ai-consent-card"
        >
            <div className="space-y-1">
                <Heading level={2} className="text-sm">
                    {t('title')}
                </Heading>
                <p className="text-xs text-content-muted" id="ai-consent-state">
                    {consentedAt
                        ? t('onDescription', { date: formatDate(consentedAt), provider })
                        : t('offDescription', { provider })}
                </p>
            </div>
            {consentedAt ? (
                <Button
                    variant="secondary"
                    onClick={() => void withdraw()}
                    loading={saving}
                    id="ai-consent-withdraw"
                >
                    {t('withdraw')}
                </Button>
            ) : (
                <Button variant="secondary" onClick={() => void agree()} id="ai-consent-enable">
                    {t('agree')}
                </Button>
            )}
            {dialog}
        </div>
    );
}

export default AiConsentCard;
