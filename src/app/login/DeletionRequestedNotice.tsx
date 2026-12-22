'use client';

/**
 * The line `/login` shows after the deletion screen signs the person out
 * (coordinator review of #3792): when the account goes, and where to cancel.
 * The request revoked every session, so this page is where they land — and
 * the place they would otherwise learn nothing about what just happened.
 *
 * Takes the raw query values; an unparseable date drops the DATE, never the
 * notice.
 */
import { useTranslations } from 'next-intl';

import { InlineNotice } from '@/components/ui/inline-notice';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export function DeletionRequestedNotice({
    deletion,
    erasesAt,
}: {
    deletion: string | null | undefined;
    erasesAt: string | null | undefined;
}) {
    const t = useTranslations('login');
    const { formatDate } = useDateFormat();
    if (deletion !== 'requested') return null;
    const date = erasesAt && !Number.isNaN(Date.parse(erasesAt)) ? erasesAt : null;
    return (
        <InlineNotice variant="info" className="mb-4" icon={null}>
            {date ? t('deletionRequested', { date: formatDate(date) }) : t('deletionRequestedNoDate')}
        </InlineNotice>
    );
}
