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

import type { PageContext } from '@/app-layer/schemas/assistant';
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

/**
 * The panel's width while it is docked, as a CSS variable. What the app pins to
 * the right edge of the window moves over by it, or it would cover the box.
 */
const DOCK_VARIABLE = '--assistant-dock';

/**
 * «Спри» comes up where «Попитай» was. A press this soon after a question is
 * the second half of a double one, and must not stop the answer.
 */
const DOUBLE_PRESS_MS = 600;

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

    const docked = width !== undefined && width >= DOCKED_FROM_PX;
    const [sending, setSending] = useState(false);
    const askedAt = useRef(0);

    // The sheet covers most of the page, so going to another one closes it.
    const lastPathname = useRef(pathname);
    useEffect(() => {
        if (lastPathname.current === pathname) return;
        lastPathname.current = pathname;
        if (!docked) setAssistantOpen(false);
    }, [pathname, docked]);

    useEffect(() => {
        if (!docked || !open) return;
        const { style } = document.documentElement;
        style.setProperty(DOCK_VARIABLE, '380px');
        return () => {
            style.removeProperty(DOCK_VARIABLE);
        };
    }, [docked, open]);

    /** Consent is asked before EVERY question. Without it nothing is sent. */
    const ask = async (question: string, pageContext: PageContext | undefined): Promise<boolean> => {
        if (sending) return false;
        setSending(true);
        try {
            if (!(await ensure()) || !askQuestion(owner, question, pageContext)) return false;
            askedAt.current = Date.now();
            return true;
        } finally {
            setSending(false);
        }
    };

    const send = async (): Promise<void> => {
        const question = draft;
        if (!(await ask(question, pageContextOf(pathname, search)))) return;
        // The check can take a while, and what was typed meanwhile is not sent.
        setDraft((now) => (now === question ? '' : now));
        // The button pressed is «Спри» now, and goes grey after the answer. Not
        // on a phone, where this would bring the keyboard up over the answer.
        if (docked) boxRef.current?.focus();
    };
    const last = turns.at(-1);

    // Not known on the first render.
    if (width === undefined) return null;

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
            <Conversation turns={turns} onRetry={(turn) => void ask(turn.question, turn.pageContext)} />
            {/* Said once, when the whole answer is there, and not for every
                piece. With no text the ending itself is said: a screen reader
                can miss a notice that comes on the page already filled. */}
            <p role="status" className="sr-only">
                {last?.answer.status !== 'done'
                    ? ''
                    : last.answer.text !== ''
                      ? t('answerReady')
                      : last.answer.notice?.message}
            </p>
            <AssistantComposer
                boxRef={boxRef}
                takeFocus={!cameBackOpen}
                value={draft}
                onChange={setDraft}
                onSend={() => void send()}
                onStop={() => {
                    if (Date.now() - askedAt.current > DOUBLE_PRESS_MS) stopAnswer(owner);
                }}
                sending={sending}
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
    onRetry: (turn: AssistantTurn) => void;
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
                            onRetry={turn === last ? () => onRetry(turn) : undefined}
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
