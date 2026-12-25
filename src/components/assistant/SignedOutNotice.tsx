'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { InlineNotice } from '@/components/ui/inline-notice';
import { TextLink } from '@/components/ui/typography';

/** The session ended (#3903). Signing in comes back to the page open now. */
export function SignedOutNotice() {
    const t = useTranslations('assistant.problem');
    const pathname = usePathname();
    const search = useSearchParams().toString();
    const here = search ? `${pathname}?${search}` : pathname;
    return (
        <InlineNotice variant="error">
            {t('signedOut')} <TextLink href={`/login?next=${encodeURIComponent(here)}`}>{t('signIn')}</TextLink>
        </InlineNotice>
    );
}
