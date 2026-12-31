'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { AnswerText } from '@/components/assistant/AnswerText';
import { downloadOffered, type OfferedDocument } from '@/components/assistant/download-document';
import { RefusalNotice, type Refused } from '@/components/assistant/RefusalNotice';
import type { AssistantTurn } from '@/components/assistant/turns';
import type { AssistantAnswerEvent } from '@/app-layer/ai/assistant/stream-events';
import type { ScreenTarget } from '@/app-layer/ai/assistant/open-screen';
import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { isDailyForm, pageOfDailyForm } from '@/lib/assistant/daily-forms';
import { readPageForm } from '@/lib/assistant/page-forms';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export type PreparedForm = NonNullable<AssistantAnswerEvent['proposals']>[number];

export interface AssistantTurnViewProps {
    farmSlug: string;
    turn: AssistantTurn;
    /** A page of the farm, by the address the answer gave for it. */
    onOpenScreen: (target: ScreenTarget) => void;
    onOpenRoute: (route: string) => void;
    onOpenForm: (proposal: PreparedForm) => void;
    /** Sends one of the answers offered. Absent: this question was answered already. */
    onReply?: (words: string) => void;
}

/** One question and everything its answer brought. */
export function AssistantTurnView({ farmSlug, turn, onOpenScreen, onOpenRoute, onOpenForm, onReply }: AssistantTurnViewProps) {
    const t = useTranslations('assistantPanel');
    const { formatDate } = useDateFormat();
    const answer = turn.answer;
    // A page opened by itself keeps its button: the person may want it again,
    // and it is the only way there when something was typed on this one.
    const screens = [...(answer?.open ? [answer.open] : []), ...(answer?.choices ?? [])];
    const forms = (answer?.proposals ?? []).map((proposal) => {
        // Without a page here, it is said so in place of the button.
        const form =
            proposal.kind === 'page_form'
                ? readPageForm(proposal.draft)?.form
                : isDailyForm(proposal.kind) && pageOfDailyForm(proposal.kind, proposal.draft) !== null
                  ? proposal.kind
                  : undefined;
        return { proposal, form };
    });

    return (
        <li className="space-y-tight" data-testid="assistant-turn">
            {turn.notContinued && <InlineNotice variant="warning">{t('past.notContinued')}</InlineNotice>}
            <p className="ml-6 whitespace-pre-line break-words rounded-lg bg-bg-muted px-3 py-2 text-sm text-content-emphasis">
                <span className="sr-only">{t('youAsked')} </span>
                {turn.question}
            </p>
            {turn.text !== '' && <AnswerText text={turn.text} />}
            {turn.state !== 'over' && turn.answer === undefined && (
                <p className="text-sm text-content-muted">{t(`state.${turn.state}`)}</p>
            )}
            {turn.failed && <InlineNotice variant="warning">{t(`failed.${turn.failed}`)}</InlineNotice>}
            {turn.refused && <RefusalNotice refused={turn.refused} otherwise={t('failed.refused')} />}
            {turn.notes.map((note) => (
                <InlineNotice key={note} variant="info">
                    {note}
                </InlineNotice>
            ))}
            {forms.map(({ proposal, form }) => (
                <div key={proposal.id} className="space-y-1">
                    <p className="text-sm text-content-muted">
                        {form === undefined ? t('formOnPhone') : t('formReady', { form: t(`forms.${form}`) })}
                    </p>
                    {turn.opened?.includes(proposal.id) && <p className="text-sm">{t('openedBefore')}</p>}
                    {form !== undefined && (
                        <Button
                            variant={turn.opened?.includes(proposal.id) ? 'secondary' : 'primary'}
                            size="sm"
                            onClick={() => onOpenForm(proposal)}
                            text={t('openForm')}
                        />
                    )}
                </div>
            ))}
            {turn.held && <p className="text-sm text-content-muted">{t('held')}</p>}
            {screens.length > 0 && (
                <div className="flex flex-wrap gap-tight">
                    {screens.map((screen) => (
                        <Button
                            key={`${screen.key} ${screen.web}`}
                            variant="secondary"
                            size="sm"
                            onClick={() => onOpenScreen(screen)}
                            text={screen.label}
                        />
                    ))}
                </div>
            )}
            {onReply && (answer?.replies ?? []).length > 0 && (
                <div className="flex flex-wrap gap-tight" data-testid="assistant-replies">
                    {(answer?.replies ?? []).map((words) => (
                        <Button key={words} variant="secondary" size="sm" onClick={() => onReply(words)} text={words} />
                    ))}
                </div>
            )}
            {answer?.documents?.map((offered, i) => <Download key={i} farmSlug={farmSlug} offered={offered} />)}
            {(answer?.links ?? []).length > 0 && (
                <ul className="space-y-1">
                    {(answer?.links ?? []).map((link) => (
                        <li key={link.route}>
                            <Button variant="ghost" size="sm" onClick={() => onOpenRoute(link.route)} text={link.label} />
                        </li>
                    ))}
                </ul>
            )}
            {(answer?.promotions ?? []).map((promotion) => (
                <aside
                    key={promotion.id}
                    aria-label={t('promotionFrom', { company: promotion.company })}
                    className="space-y-1 rounded-lg border border-border-subtle p-3 text-sm"
                    data-testid="assistant-promotion"
                >
                    <p className="text-xs font-semibold text-content-muted">
                        {t('promotionFrom', { company: promotion.company })}
                    </p>
                    <p className="font-semibold text-content-emphasis">{promotion.product}</p>
                    {promotion.details && <p className="text-content-muted">{promotion.details}</p>}
                    {promotion.validTo && (
                        <p className="text-content-muted">{t('until', { day: formatDate(promotion.validTo) })}</p>
                    )}
                    {/* Required by law beside an advert for a plant protection product. */}
                    {promotion.safetyWording && <p className="font-medium">{promotion.safetyWording}</p>}
                </aside>
            ))}
        </li>
    );
}

function Download({ farmSlug, offered }: { farmSlug: string; offered: OfferedDocument }) {
    const t = useTranslations('assistantPanel');
    const [busy, setBusy] = useState(false);
    const [refusal, setRefusal] = useState<{ refused: Refused | null } | null>(null);
    return (
        <div className="space-y-1">
            <Button
                variant="secondary"
                size="sm"
                loading={busy}
                text={offered.label}
                onClick={async () => {
                    setBusy(true);
                    setRefusal(null);
                    setRefusal(await downloadOffered(farmSlug, offered));
                    setBusy(false);
                }}
            />
            {refusal && <RefusalNotice refused={refusal.refused} otherwise={t('downloadFailed')} />}
        </div>
    );
}
