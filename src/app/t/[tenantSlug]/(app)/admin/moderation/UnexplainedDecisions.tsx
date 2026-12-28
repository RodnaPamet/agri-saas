'use client';

/**
 * «Решения без изложение на мотивите» — decisions nobody was told about (#3863).
 *
 * Queueing a statement is best-effort: a decision that could not be explained
 * is still taken (`queueStatementForAction` never throws). So a decision can
 * exist with no statement behind it, and until this list the console could not
 * say so. The list beside it shows statements written and NOT SENT, which is a
 * different failure with a different remedy.
 *
 * Each row hands its action id to the form that already queues a statement.
 * The recipient is handed over only for a decision about an ACCOUNT, where the
 * subject is the person. For content the moderator names them, as the form's
 * own hint says: guessing would send a legal notice to the wrong person.
 */
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { Explained } from '@/components/ui/explained';
import { Skeleton } from '@/components/ui/skeleton';
import { Heading } from '@/components/ui/typography';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export interface UnexplainedDecisionWire {
    id: string;
    actionKind: string;
    subjectKind: string;
    subjectId: string;
    reportId: string | null;
    createdAt: string;
}

/** The most the route gives in one answer; a full page may not be all of them. */
export const UNEXPLAINED_LIMIT = 200;
export const UNEXPLAINED_PATH = `/admin/moderation/unexplained-decisions?limit=${UNEXPLAINED_LIMIT}`;
export const UNEXPLAINED_ANCHOR = 'unexplained-decisions';

export function UnexplainedDecisions({
    decisions,
    isLoading,
    failed,
    onPrepare,
}: {
    decisions: readonly UnexplainedDecisionWire[] | undefined;
    isLoading: boolean;
    failed: boolean;
    onPrepare: (decision: UnexplainedDecisionWire) => void;
}) {
    const t = useTranslations('moderationQueue');
    const { formatDate } = useDateFormat();
    const rows = decisions ?? [];

    return (
        <section
            id={UNEXPLAINED_ANCHOR}
            className="rounded-lg border border-border-subtle p-default space-y-default"
        >
            <Explained
                title={<Heading level={2}>{t('unexplained.title')}</Heading>}
                name={t('unexplained.title')}
            >
                {t('unexplained.intro')}
            </Explained>

            {isLoading ? <Skeleton className="h-16" /> : null}
            {/* A list that could not be read must not look like an empty one. */}
            {failed && rows.length === 0 ? <ErrorState title={t('unexplained.loadFailed')} /> : null}
            {decisions && !failed && rows.length === 0 ? (
                <EmptyState variant="no-records" title={t('unexplained.empty')} />
            ) : null}

            {rows.length > 0 ? (
                <ul className="space-y-default">
                    {rows.map((d) => (
                        <li key={d.id} className="flex flex-wrap items-center justify-between gap-tight">
                            <div className="min-w-0 space-y-tight">
                                <p>
                                    <span className="font-[560]">{t(`unexplained.kind.${d.actionKind}`)}</span>
                                    {', '}
                                    {formatDate(d.createdAt)}
                                </p>
                                <p className="break-all text-content-muted">
                                    {t('subjectLine', {
                                        kind: t(`subjectKind.${d.subjectKind}`),
                                        id: d.subjectId,
                                    })}
                                </p>
                                <p className="break-all text-content-muted">{t('actionId', { id: d.id })}</p>
                            </div>
                            <Button variant="secondary" onClick={() => onPrepare(d)}>
                                {t('unexplained.prepare')}
                            </Button>
                        </li>
                    ))}
                </ul>
            ) : null}
            {rows.length >= UNEXPLAINED_LIMIT ? (
                <p className="text-content-muted">{t('unexplained.capped', { count: rows.length })}</p>
            ) : null}
        </section>
    );
}
