'use client';

/**
 * One question and its answer (#3903).
 *
 * The answer is plain text on purpose: a model wrote it, so nothing in it may
 * become markup or a link. Adverts stand apart from it, under their own
 * heading, and each keeps the safety wording the law requires beside it.
 */
import { usePathname, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Heading, TextLink } from '@/components/ui/typography';
import { useDateFormat } from '@/lib/i18n/use-date-format';

import type { AssistantTurn } from './store';
import type { AssistantAnswer, AssistantProblem, AssistantPromotion } from './stream-client';

export interface AnswerTurnProps {
    turn: AssistantTurn;
    /** Ask the same again. Given for the last question only. */
    onRetry?: () => void;
}

export function AnswerTurn({ turn, onRetry }: AnswerTurnProps) {
    const t = useTranslations('assistant');
    const { question, answer } = turn;
    const { status, text, notice, problem, promotions } = answer;

    return (
        <li className="space-y-default">
            <div className="ml-auto w-fit max-w-[85%] rounded-lg bg-bg-muted px-3 py-2">
                <span className="sr-only">{t('yourQuestion')}</span>
                <p className="whitespace-pre-wrap break-words text-sm text-content-emphasis">{question}</p>
            </div>

            {text !== '' && (
                <div>
                    <span className="sr-only">{t('answer')}</span>
                    <p className="whitespace-pre-wrap break-words text-sm text-content-default">{text}</p>
                </div>
            )}
            {status === 'running' && <p className="text-xs text-content-muted">{t('answering')}</p>}
            {status === 'stopped' && (
                <div className="text-xs text-content-muted">
                    <p>{t('stopped')}</p>
                    <RetryButton onRetry={onRetry} />
                </div>
            )}

            {/* The server's sentence, already in the reader's language. */}
            {notice && <InlineNotice variant="warning">{notice.message}</InlineNotice>}
            <Disclosures answer={answer} />
            {problem && <Problem problem={problem} onRetry={onRetry} />}

            {promotions.length > 0 && <Promotions promotions={promotions} />}
        </li>
    );
}

/** What the answer left out, unless the notice above has just said the same. */
function Disclosures({ answer }: { answer: AssistantAnswer }) {
    const t = useTranslations('errors');
    const said = answer.notice?.code;
    return (
        <>
            {answer.truncatedAny && said !== 'ASSISTANT_TRUNCATED_RESULT' && (
                <InlineNotice variant="warning">{t('ASSISTANT_TRUNCATED_RESULT')}</InlineNotice>
            )}
            {answer.partialAny && said !== 'ASSISTANT_PARTIAL_DATA' && (
                <InlineNotice variant="warning">{t('ASSISTANT_PARTIAL_DATA')}</InlineNotice>
            )}
        </>
    );
}

function Problem({ problem, onRetry }: { problem: AssistantProblem; onRetry?: () => void }) {
    const t = useTranslations('assistant.problem');
    const tErrors = useTranslations('errors');
    const pathname = usePathname();
    const search = useSearchParams().toString();

    if (problem.kind === 'signed-out') {
        const here = search ? `${pathname}?${search}` : pathname;
        return (
            <InlineNotice variant="error">
                {t('signedOut')}{' '}
                <TextLink href={`/login?next=${encodeURIComponent(here)}`}>{t('signIn')}</TextLink>
            </InlineNotice>
        );
    }
    // Asking again cannot help while it is switched off.
    if (problem.kind === 'switched-off') return <InlineNotice variant="error">{t('switchedOff')}</InlineNotice>;

    const sentence =
        problem.kind === 'too-many'
            ? t('tooMany', { seconds: problem.seconds })
            : problem.kind === 'refused'
              ? tErrors.has(problem.code)
                  ? tErrors(problem.code)
                  : t('refused')
              : t(problem.kind);
    return (
        <InlineNotice variant="error">
            <p>{sentence}</p>
            <RetryButton onRetry={onRetry} />
        </InlineNotice>
    );
}

function RetryButton({ onRetry }: { onRetry?: () => void }) {
    const t = useTranslations('assistant.problem');
    if (!onRetry) return null;
    return (
        <Button variant="secondary" size="sm" className="mt-2" onClick={onRetry}>
            {t('retry')}
        </Button>
    );
}

function Promotions({ promotions }: { promotions: readonly AssistantPromotion[] }) {
    const t = useTranslations('assistant');
    const tOffers = useTranslations('ag.offers');
    const { formatDate } = useDateFormat();
    return (
        <section aria-label={t('promotions')} className="space-y-tight rounded-lg border border-border-subtle p-3">
            <Heading level={3}>{t('promotions')}</Heading>
            <p className="text-xs text-content-muted">{t('promotionsNote')}</p>
            <ul className="space-y-default">
                {promotions.map((p) => (
                    <li key={p.id} className="space-y-1 break-words text-sm text-content-default">
                        <p>
                            <span className="font-medium text-content-emphasis">{p.product}</span> · {p.company}
                        </p>
                        {p.details && <p>{p.details}</p>}
                        {p.validTo && (
                            <p className="text-xs text-content-muted">
                                {tOffers('validUntil', { date: formatDate(p.validTo) })}
                            </p>
                        )}
                        {p.safetyWording && <p className="font-medium">{p.safetyWording}</p>}
                    </li>
                ))}
            </ul>
        </section>
    );
}
