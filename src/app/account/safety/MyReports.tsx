'use client';

/**
 * «Моите сигнали» — the caller's own notices and what became of each (#3848).
 *
 * Reads `GET /api/social/reports`, which existed with no web caller while the
 * report form's own closing sentence promised it.
 *
 * The status says whether we acted and never what was done: the measure is
 * between us and the person it falls on.
 */
import { useTranslations } from 'next-intl';
import useSWR from 'swr';

import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusBadge } from '@/components/ui/status-badge';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';
import { apiGet } from '@/lib/api-client';
import { useDateFormat } from '@/lib/i18n/use-date-format';

interface OwnReportWire {
    id: string;
    createdAt: string;
    subjectKind: string;
    reasonCode: string;
    detail: string | null;
    status: string;
}

export function MyReports() {
    const t = useTranslations('account.safety.reports');
    // The report form's reasons and the queue's kinds: one label for one thing.
    const tReason = useTranslations('trustSafety.report.reason');
    const tKind = useTranslations('moderationQueue.subjectKind');
    const { formatDate } = useDateFormat();
    const { data, error, mutate } = useSWR<{ reports: OwnReportWire[] }>(
        '/api/social/reports',
        (url: string) => apiGet<{ reports: OwnReportWire[] }>(url),
    );

    return (
        <section className="space-y-default" aria-labelledby="my-reports">
            <Explained title={<Heading level={3} id="my-reports">{t('title')}</Heading>} name={t('title')}>
                {t('intro')}
            </Explained>

            {data ? (
                data.reports.length === 0 ? (
                    <EmptyState title={t('empty')} />
                ) : (
                    <ul className="space-y-default">
                        {data.reports.map((r) => (
                            <li
                                key={r.id}
                                className="space-y-tight rounded-lg border border-border-subtle p-3 text-sm"
                            >
                                <div className="flex flex-wrap items-center gap-tight">
                                    <span className="font-[560] text-content-emphasis">
                                        {tKind(r.subjectKind)}: {tReason(r.reasonCode)}
                                    </span>
                                    <StatusBadge variant={r.status === 'ACTIONED' ? 'success' : 'neutral'}>
                                        {t(`status.${r.status}`)}
                                    </StatusBadge>
                                </div>
                                <p className="text-xs text-content-muted">
                                    {t('filed', { date: formatDate(r.createdAt), id: r.id })}
                                </p>
                                {r.detail ? (
                                    <p className="whitespace-pre-wrap break-words">{r.detail}</p>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                )
            ) : error ? (
                <ErrorState description={t('loadFailed')} onRetry={() => void mutate()} />
            ) : (
                <Skeleton className="h-12 w-full rounded-lg" />
            )}
        </section>
    );
}
