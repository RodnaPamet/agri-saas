'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { Heading } from '@/components/ui/typography';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { useToast } from '@/components/ui/hooks';
import {
    AI_CONSENT_TEXT_VERSION,
    AI_CONSENT_URL,
    AI_EXTRA_DATA_URL,
    AiConsentDialog,
    CONSENT_SWITCH_TARGET,
    forgetAiConsentThisPage,
    isStaleConsentText,
    type AiConsentStateView,
} from '@/components/ai/ai-consent';
import { apiDelete, apiPost } from '@/lib/api-client';
import { useDateFormat } from '@/lib/i18n/use-date-format';

/**
 * The AI consent controls (owner rulings 2026-12-21 and 2026-12-22; App Store
 * 5.1.2(i)): the same two switches as the one-time screen, each changeable at
 * any time.
 *
 * - «Функции с ИИ» ON opens the full consent screen, because agreeing needs
 *   the words; OFF withdraws both (the second means nothing alone).
 * - «Асистентът да вижда данните на стопанството» is a plain switch, disabled
 *   while the first is off; its sentence says what it sends.
 *
 * Switching off is immediate rather than an undo toast or a confirm: it is
 * reversible from the same card and deletes nothing.
 *
 * The initial state is resolved on the server and passed in, so the card
 * paints the right sentences without a client round-trip.
 */
export function AiConsentCard({
    initialConsentedAt,
    initialExtraConsentedAt,
    provider,
    currentVersion,
}: {
    initialConsentedAt: string | null;
    initialExtraConsentedAt: string | null;
    provider: string;
    currentVersion: string;
}) {
    const t = useTranslations('aiConsent.settings');
    const tDialog = useTranslations('aiConsent.dialog');
    const toast = useToast();
    const { formatDate } = useDateFormat();
    const [consentedAt, setConsentedAt] = useState<string | null>(initialConsentedAt);
    const [extraAt, setExtraAt] = useState<string | null>(
        initialConsentedAt ? initialExtraConsentedAt : null,
    );
    const [saving, setSaving] = useState(false);
    const [asking, setAsking] = useState(false);
    // This page carries older words than the server asks about.
    const [stale, setStale] = useState(currentVersion !== AI_CONSENT_TEXT_VERSION);

    function adopt(next: AiConsentStateView) {
        setConsentedAt(next.consentedAt);
        setExtraAt(next.extraData.enabled ? next.extraData.consentedAt : null);
    }

    async function run(call: () => Promise<void>) {
        setSaving(true);
        try {
            await call();
        } catch (err) {
            if (isStaleConsentText(err)) setStale(true);
            else toast.error(t('failed'));
        } finally {
            setSaving(false);
        }
    }

    function setAi(on: boolean) {
        if (on) {
            setAsking(true);
            return;
        }
        void run(async () => {
            // Withdraws BOTH on the server; the card says so at once.
            await apiDelete(AI_CONSENT_URL);
            forgetAiConsentThisPage();
            setConsentedAt(null);
            setExtraAt(null);
        });
    }

    function setExtra(on: boolean) {
        void run(async () => {
            if (on) {
                adopt(
                    await apiPost<AiConsentStateView>(AI_EXTRA_DATA_URL, {
                        agree: true,
                        version: AI_CONSENT_TEXT_VERSION,
                    }),
                );
            } else {
                await apiDelete(AI_EXTRA_DATA_URL);
                setExtraAt(null);
            }
        });
    }

    return (
        <div
            className="mt-6 space-y-default rounded-lg border border-border-subtle bg-bg-default p-default"
            id="ai-consent-card"
        >
            <Heading level={2} className="text-sm">
                {t('title')}
            </Heading>
            <div className="space-y-1">
                <div className="flex items-center justify-between gap-default">
                    <Label htmlFor="ai-consent-card-ai" className="text-sm font-medium cursor-pointer">
                        {tDialog('aiSwitch')}
                    </Label>
                    <Switch
                        id="ai-consent-card-ai"
                        aria-label={tDialog('aiSwitch')}
                        aria-describedby="ai-consent-state"
                        checked={consentedAt !== null}
                        disabled={saving || (stale && consentedAt === null)}
                        onCheckedChange={setAi}
                        className={CONSENT_SWITCH_TARGET}
                    />
                </div>
                <p className="text-xs text-content-muted" id="ai-consent-state">
                    {consentedAt
                        ? t('aiOn', { date: formatDate(consentedAt) })
                        : t('aiOff', { provider })}
                </p>
            </div>
            <div className="space-y-1">
                <div className="flex items-center justify-between gap-default">
                    <Label htmlFor="ai-consent-card-extra" className="text-sm font-medium cursor-pointer">
                        {tDialog('extraSwitch')}
                    </Label>
                    <Switch
                        id="ai-consent-card-extra"
                        aria-label={tDialog('extraSwitch')}
                        aria-describedby="ai-consent-extra-body ai-consent-extra-state"
                        checked={extraAt !== null}
                        disabled={saving || consentedAt === null || (stale && extraAt === null)}
                        onCheckedChange={setExtra}
                        className={CONSENT_SWITCH_TARGET}
                    />
                </div>
                <p className="text-xs text-content-muted" id="ai-consent-extra-body">
                    {tDialog('extraBody', { provider })}
                </p>
                <p className="text-xs text-content-muted" id="ai-consent-extra-state">
                    {consentedAt === null
                        ? t('extraNeedsAi')
                        : extraAt
                          ? t('extraOn', { date: formatDate(extraAt) })
                          : t('extraOff')}
                </p>
            </div>
            {stale && (
                <p role="alert" className="text-xs text-content-error" id="ai-consent-card-stale">
                    {tDialog('reload')}
                </p>
            )}
            {asking && (
                <AiConsentDialog
                    state={{
                        consentedAt: null,
                        version: null,
                        currentVersion,
                        provider,
                        required: true,
                        extraData: { enabled: false, consentedAt: null, version: null },
                    }}
                    onAgreed={(next) => {
                        setAsking(false);
                        adopt(next);
                    }}
                    onDismiss={() => setAsking(false)}
                />
            )}
        </div>
    );
}

export default AiConsentCard;
