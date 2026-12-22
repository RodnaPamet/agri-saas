'use client';

/**
 * The line `/login` shows after the deletion screen signs the person out
 * (coordinator review of #3792): when the account goes, and where to cancel.
 * The request revoked every session, so this page is where they land — and
 * the place they would otherwise learn nothing about what just happened.
 *
 * The values come from the URL, so anybody can craft them. The notice only
 * INFORMS: it renders one of two fixed sentences, calls nothing, and never
 * echoes the raw query. `erasesAt` is accepted only in the exact form the
 * server emits (`toISOString()`), only if it round-trips (so 2027-02-31 is
 * refused), and only inside the grace window — a link claiming the account
 * goes in 2099 gets the sentence without a date.
 */
import { useTranslations } from 'next-intl';

import { InlineNotice } from '@/components/ui/inline-notice';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { DELETION_GRACE_DAYS } from '@/lib/privacy/deletion-grace';

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The date to show, or null. Exported for the test. */
export function parseErasesAt(raw: string | null | undefined, now: number = Date.now()): string | null {
    if (typeof raw !== 'string' || !ISO_INSTANT.test(raw)) return null;
    const at = Date.parse(raw);
    if (Number.isNaN(at) || new Date(at).toISOString() !== raw) return null;
    // A request made just now erases GRACE days out; a day either side
    // absorbs clock skew and a person reading the page a little later.
    if (at < now - DAY_MS || at > now + (DELETION_GRACE_DAYS + 1) * DAY_MS) return null;
    return raw;
}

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
    const date = parseErasesAt(erasesAt);
    return (
        <InlineNotice variant="info" className="mb-4" icon={null}>
            {date
                ? t('deletionRequested', { date: formatDate(date) })
                : t('deletionRequestedNoDate', { graceDays: DELETION_GRACE_DAYS })}
        </InlineNotice>
    );
}
