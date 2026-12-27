'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { CONSENT_SWITCH_TARGET } from '@/components/ai/ai-consent';
import { VOICE_CONSENT_URL, VoiceConsentDialog } from '@/components/ai/voice-consent';
import { useToast } from '@/components/ui/hooks';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Heading } from '@/components/ui/typography';
import { apiDelete } from '@/lib/api-client';
import { useDateFormat } from '@/lib/i18n/use-date-format';

/**
 * The person's own agreement to send their voice (#3903), given and taken back
 * here as in the phone's «Профил». On asks with the words, because agreeing
 * needs them; off is at once, since it deletes nothing.
 */
export function VoiceConsentCard({ initialConsentedAt, currentVersion }: { initialConsentedAt: string | null; currentVersion: string }) {
    const t = useTranslations('voiceConsent');
    const toast = useToast();
    const { formatDate } = useDateFormat();
    const [consentedAt, setConsentedAt] = useState(initialConsentedAt);
    const [saving, setSaving] = useState(false);
    const [asking, setAsking] = useState(false);

    async function withdraw() {
        setSaving(true);
        try {
            await apiDelete(VOICE_CONSENT_URL);
            setConsentedAt(null);
        } catch {
            toast.error(t('saveFailed'));
        } finally {
            setSaving(false);
        }
    }

    return (
        <div className="mt-6 space-y-1 rounded-lg border border-border-subtle bg-bg-default p-default" id="voice-consent-card">
            <Heading level={2} className="text-sm">{t('title')}</Heading>
            <div className="flex items-center justify-between gap-default">
                <Label htmlFor="voice-consent-switch" className="cursor-pointer text-sm font-medium">{t('switch')}</Label>
                <Switch
                    id="voice-consent-switch"
                    aria-label={t('switch')}
                    aria-describedby="voice-consent-state"
                    checked={consentedAt !== null}
                    disabled={saving}
                    onCheckedChange={(on) => (on ? setAsking(true) : void withdraw())}
                    className={CONSENT_SWITCH_TARGET}
                />
            </div>
            <p className="text-xs text-content-muted" id="voice-consent-state">
                {consentedAt ? t('on', { date: formatDate(consentedAt) }) : t('off')}
            </p>
            {asking && (
                <VoiceConsentDialog
                    currentVersion={currentVersion}
                    onAgreed={(next) => {
                        setAsking(false);
                        setConsentedAt(next.consentedAt);
                    }}
                    onDismiss={() => setAsking(false)}
                />
            )}
        </div>
    );
}
