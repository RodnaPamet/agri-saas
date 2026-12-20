'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { Heading } from '@/components/ui/typography';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { apiPut } from '@/lib/api-client';
import { useToast } from '@/components/ui/hooks';
import { NAV_TRIAL_LAYOUTS, type NavTrialLayout } from '@/lib/nav/hub-trial';

/**
 * The bottom-bar trial's layout switch (ADR 0003) — shown ONLY to the
 * `nav.hub-trial` cohort; the server pages that mount it resolve the flag and
 * render nothing otherwise (P5.3: a disabled control advertises a feature that
 * does not exist).
 *
 * It lives on `/account/profile`, which is reachable in both layouts, and on
 * the Профил hub, so a person can switch from inside either one.
 *
 * Optimistic and reverting, like `ChannelDigestCard`: it flips at once and
 * flips back with a toast if the write fails. On success it refreshes the
 * route, because the bar is resolved by the SERVER layout — a client-only
 * state change would leave the old bar on screen.
 */
export function NavTrialCard({ initialLayout }: { initialLayout: NavTrialLayout }) {
    const t = useTranslations('account.navTrial');
    const toast = useToast();
    const router = useRouter();
    const [layout, setLayout] = useState<NavTrialLayout>(initialLayout);
    const [saving, setSaving] = useState(false);

    async function change(next: NavTrialLayout): Promise<void> {
        if (next === layout) return;
        const previous = layout;
        setLayout(next);
        setSaving(true);
        try {
            await apiPut('/api/account/nav-trial', { layout: next });
            router.refresh();
        } catch {
            setLayout(previous);
            toast.error(t('saveFailed'));
        } finally {
            setSaving(false);
        }
    }

    return (
        <div
            className="mt-6 space-y-default rounded-lg border border-border-subtle bg-bg-default p-default"
            data-testid="nav-trial-card"
        >
            <div className="space-y-1">
                <Heading level={2} className="text-sm">
                    {t('title')}
                </Heading>
                <p className="text-xs text-content-muted">{t('description')}</p>
            </div>
            <RadioGroup
                value={layout}
                onValueChange={(v) => void change(v as NavTrialLayout)}
                disabled={saving}
                aria-label={t('label')}
                className="flex flex-col gap-compact"
            >
                {NAV_TRIAL_LAYOUTS.map((value) => (
                    <label key={value} className="flex items-start gap-compact text-sm">
                        <RadioGroupItem value={value} />
                        <span>
                            <span className="font-[560]">{t(value === 'USAGE' ? 'usage' : 'hubs')}</span>
                            <span className="block text-content-muted">
                                {t(value === 'USAGE' ? 'usageHint' : 'hubsHint')}
                            </span>
                        </span>
                    </label>
                ))}
            </RadioGroup>
        </div>
    );
}

export default NavTrialCard;
