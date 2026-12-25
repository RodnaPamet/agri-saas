'use client';

/**
 * «Асистент» (#3903): ask, and read the answer as it is written.
 *
 * On a wide screen it stands beside the page, which stays usable. On anything
 * narrower it is the app's usual sheet. Closing it does not stop an answer:
 * the conversation is in `store.ts`, not here.
 */
import { usePathname, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import {
    AI_CONSENT_URL,
    AiExtraDataInvitation,
    useAiConsentGate,
    type AiConsentStateView,
} from '@/components/ai/ai-consent';
import { useMediaQuery } from '@/components/ui/hooks';
import { IconAction } from '@/components/ui/icon-action';
import { PenWriting, Xmark } from '@/components/ui/icons/nucleo';
import { Sheet } from '@/components/ui/sheet';
import { Heading } from '@/components/ui/typography';
import { apiGet } from '@/lib/api-client';

import { AnswerTurn } from './AnswerTurn';
import { AssistantComposer } from './AssistantComposer';
import { ASSISTANT_LAUNCHER_ID } from './AssistantLauncher';
import { pageContextOf } from './page-context';
import { setAssistantOpen, useAssistantPanel } from './panel-state';
import {
    askQuestion,
    isAnswering,
    startNewConversation,
    stopAnswer,
    useAssistantTurns,
    type AssistantTurn,
} from './store';

/** From here on the page keeps enough room beside the panel. */
const DOCKED_FROM_PX = 1280;

/** Closer to the end than this, the person is following the answer. */
const FOLLOWING_PX = 40;

export interface AssistantPanelProps {
    userId: string;
    tenantSlug: string;
    /** It was open before this page came up, so the page keeps the focus. */
    cameBackOpen: boolean;
}

export function AssistantPanel({ userId, tenantSlug, cameBackOpen }: AssistantPanelProps) {
    const t = useTranslations('assistant');
    const owner = { userId, tenantSlug };
    const { open } = useAssistantPanel();
    const turns = useAssistantTurns(owner);
    const answering = isAnswering(turns);
    const [draft, setDraft] = useState('');
    const boxRef = useRef<HTMLTextAreaElement>(null);
    const { width } = useMediaQuery();
    const { ensure, dialog } = useAiConsentGate();
    const pathname = usePathname();
    const search = useSearchParams();

    /** Consent is asked before EVERY question. Without it nothing is sent. */
    const ask = async (question: string): Promise<boolean> =>
        (await ensure()) && askQuestion(owner, question, pageContextOf(pathname, search));

    const send = async (): Promise<void> => {
        if (await ask(draft)) setDraft('');
    };
    const last = turns.at(-1);

    // Not known on the first render.
    if (width === undefined) return null;
    const docked = width >= DOCKED_FROM_PX;

    const close = (): void => {
        setAssistantOpen(false);
        if (docked) focusLauncher();
    };
    const content = (title: ReactNode) => (
        <>
            <div className="flex shrink-0 items-center gap-tight border-b border-border-subtle px-default py-tight md:py-default">
                <div className="min-w-0 flex-1">{title}</div>
                <IconAction
                    id="assistant-new-conversation"
                    variant="ghost"
                    icon={<PenWriting />}
                    label={t('newConversation')}
                    onClick={() => {
                        startNewConversation(owner);
                        boxRef.current?.focus();
                    }}
                />
                <IconAction
                    id="assistant-close"
                    variant="ghost"
                    icon={<Xmark />}
                    label={t('close')}
                    onClick={close}
                />
            </div>
            <Conversation turns={turns} onRetry={(question) => void ask(question)} />
            {/* Said once, when the whole answer is there, and not for every piece. */}
            <p role="status" className="sr-only">
                {last?.answer.status === 'done' && last.answer.text !== '' ? t('answerReady') : ''}
            </p>
            <AssistantComposer
                boxRef={boxRef}
                takeFocus={!cameBackOpen}
                value={draft}
                onChange={setDraft}
                onSend={() => void send()}
                onStop={() => stopAnswer(owner)}
                answering={answering}
            />
        </>
    );

    return (
        <>
            {docked ? (
                open && (
                    <aside
                        aria-label={t('title')}
                        className="flex w-[380px] shrink-0 flex-col border-l border-border-subtle bg-bg-default"
                    >
                        {content(<Heading level={2}>{t('title')}</Heading>)}
                    </aside>
                )
            ) : (
                <Sheet
                    open={open}
                    onOpenChange={setAssistantOpen}
                    size="sm"
                    title={t('title')}
                    contentProps={{
                        onCloseAutoFocus: (event) => {
                            event.preventDefault();
                            focusLauncher();
                        },
                    }}
                >
                    {content(<Sheet.Title>{t('title')}</Sheet.Title>)}
                </Sheet>
            )}
            {dialog}
        </>
    );
}

function focusLauncher(): void {
    document.getElementById(ASSISTANT_LAUNCHER_ID)?.focus();
}

function Conversation({
    turns,
    onRetry,
}: {
    turns: readonly AssistantTurn[];
    onRetry: (question: string) => void;
}) {
    const t = useTranslations('assistant');
    const scroller = useRef<HTMLDivElement>(null);
    const following = useRef(true);
    const last = turns.at(-1);

    // Keep to the end as the answer grows, unless the person scrolled up to
    // read. Their next question always comes into view.
    const lastId = last?.id;
    useEffect(() => {
        following.current = true;
    }, [lastId]);
    useEffect(() => {
        const el = scroller.current;
        if (el && following.current) el.scrollTop = el.scrollHeight;
    }, [turns]);

    return (
        <div
            ref={scroller}
            // Focusable, so that the arrow keys can scroll it.
            tabIndex={0}
            role="region"
            aria-label={t('conversation')}
            className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-default py-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onScroll={(event) => {
                const el = event.currentTarget;
                following.current = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOWING_PX;
            }}
        >
            {last === undefined ? (
                <div className="space-y-default text-sm text-content-muted">
                    <p>{t('intro')}</p>
                    <p>{t('caution')}</p>
                    <FarmDataInvitation />
                </div>
            ) : (
                <ol className="space-y-section">
                    {turns.map((turn) => (
                        <AnswerTurn
                            key={turn.id}
                            turn={turn}
                            onRetry={turn === last ? () => onRetry(turn.question) : undefined}
                        />
                    ))}
                </ol>
            )}
        </div>
    );
}

/**
 * With the second consent switch off the assistant sees the question alone, so
 * «Колко карбамид имам?» cannot be answered. Offered to somebody who agreed to
 * the first one only: the consent screen asks everybody else for both.
 */
function FarmDataInvitation() {
    const t = useTranslations('assistant');
    const [needed, setNeeded] = useState(false);
    useEffect(() => {
        let live = true;
        apiGet<AiConsentStateView>(AI_CONSENT_URL).then(
            (state) => {
                if (live) setNeeded(!state.required && !state.extraData.enabled);
            },
            // Only an offer: without an answer there is nothing to say.
            () => undefined,
        );
        return () => {
            live = false;
        };
    }, []);
    if (!needed) return null;
    return <AiExtraDataInvitation lead={t('farmDataLead')} onEnabled={() => setNeeded(false)} />;
}
