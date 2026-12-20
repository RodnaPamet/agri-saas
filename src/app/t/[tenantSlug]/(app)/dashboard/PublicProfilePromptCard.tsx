'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Card } from '@/components/ui/card';
import { Heading } from '@/components/ui/typography';
import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { recordUsageEvent } from '@/lib/telemetry/usage-client';
import { useTenantApiUrl, useTenantContext, useTenantHref } from '@/lib/tenant-context-provider';

/**
 * «Публикувайте стопанството си» on the dashboard — #2782.
 *
 * Mounted only when the SERVER says this caller should be asked
 * (`shouldPromptPublicProfile`): an owner/admin, flag on, farm not published,
 * prompt not declined. So this component holds no visibility rule of its own —
 * a second copy would be how the card and the wizard came to disagree about
 * whether a farm had already answered.
 *
 * Two ways out, and both end the prompt:
 *
 *   · «Към публичния профил» — the editor, where the farm chooses its address
 *     and agrees to the consent text. Publishing there is what removes the
 *     card; the card does not publish anything itself, because the consent is
 *     a legal artefact and the editor is where it is shown in full.
 *   · «Не сега» — recorded server-side, per farm (`PUT /farm-brand/prompt`),
 *     so no device asks again. Hidden immediately; the write is not awaited
 *     for that, and a failed one costs at most one more prompt.
 *
 * Members-only stays the default (OD3), and the copy says so: the card asks,
 * it does not presume.
 */
export function PublicProfilePromptCard() {
    const t = useTranslations('dashboard.publicProfilePrompt');
    const href = useTenantHref();
    const apiUrl = useTenantApiUrl();
    const { tenantSlug } = useTenantContext();
    const [hidden, setHidden] = useState(false);

    // Counted once per mount. A ref rather than relying on the effect's deps:
    // React's development double-invoke would otherwise count every view twice.
    const counted = useRef(false);
    useEffect(() => {
        if (counted.current) return;
        counted.current = true;
        recordUsageEvent(tenantSlug, 'profile_prompt_shown');
    }, [tenantSlug]);

    if (hidden) return null;

    const dismiss = () => {
        setHidden(true);
        void fetch(apiUrl('/farm-brand/prompt'), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dismissed: true }),
        }).catch(() => {
            // See the docblock: the worst case is one more prompt.
        });
    };

    return (
        <Card className="p-6 space-y-default" id="public-profile-prompt">
            <Heading level={2}>{t('title')}</Heading>
            <p className="text-content-muted">{t('body')}</p>
            <p className="text-content-muted">{t('membersOnly')}</p>
            <div className="flex flex-col gap-tight sm:flex-row">
                <Link
                    id="public-profile-prompt-open"
                    href={href('/admin/public-profile')}
                    className={buttonVariants({ variant: 'primary', size: 'sm' })}
                >
                    {t('open')}
                </Link>
                <Button
                    id="public-profile-prompt-dismiss"
                    variant="ghost"
                    size="sm"
                    onClick={dismiss}
                >
                    {t('notNow')}
                </Button>
            </div>
        </Card>
    );
}
