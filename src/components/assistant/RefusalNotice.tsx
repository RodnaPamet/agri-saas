'use client';

import { useTranslations } from 'next-intl';
import { InlineNotice } from '@/components/ui/inline-notice';
import { TextLink } from '@/components/ui/typography';
import type { ApiRefusal } from '@/lib/api-client';

/** What of a refusal is shown. `ApiClientError` has it as well. */
export type Refused = Pick<ApiRefusal, 'status' | 'code' | 'message' | 'retryAfterSeconds'>;

/**
 * Why, in the reader's language. The server's own sentence is used only for a
 * code that has one in the catalogue: the rest of them come in English.
 */
export function RefusalNotice({ refused, otherwise }: { refused: Refused | null | undefined; otherwise: string }) {
    const t = useTranslations('assistantPanel.refused');
    const translated = useTranslations('errors');
    if (refused?.status === 401) {
        const here = window.location.pathname + window.location.search;
        return (
            <InlineNotice variant="error">
                {t('signedOut')} <TextLink href={`/login?next=${encodeURIComponent(here)}`}>{t('signIn')}</TextLink>
            </InlineNotice>
        );
    }
    const words =
        refused?.message && (translated.has(refused.code) || translated.has(`${refused.code}.default`))
            ? refused.message
            : refused?.status === 429
              ? t('tooMany', { minutes: Math.max(1, Math.ceil((refused.retryAfterSeconds ?? 60) / 60)) })
              : otherwise;
    return <InlineNotice variant="error">{words}</InlineNotice>;
}
