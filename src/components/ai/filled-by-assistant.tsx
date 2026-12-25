'use client';

import { useTranslations } from 'next-intl';
import { InlineNotice } from '@/components/ui/inline-notice';

/** At the top of a form the assistant filled: the person has not checked it yet. */
export function FilledByAssistant({
    shown,
    left = [],
}: {
    shown: boolean;
    /** What was said and this form could not take, in the person's own words. */
    left?: readonly string[];
}) {
    const t = useTranslations('common');
    if (!shown) return null;
    return (
        <InlineNotice variant="info" className="mb-4" data-testid="filled-by-assistant">
            {t('filledByAssistant')}
            {left.length > 0 && <span className="block">{t('leftByAssistant', { what: left.join(', ') })}</span>}
        </InlineNotice>
    );
}
