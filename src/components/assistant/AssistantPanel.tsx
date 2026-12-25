'use client';

/**
 * «Асистент» (#3903): ask, and read the answer as it is written.
 *
 * On a wide screen it stands beside the page, which stays usable. On anything
 * narrower it is the app's usual sheet. Closing it does not stop an answer:
 * the conversation is in `store.ts`, not here. It opens a page by itself only
 * for an answer that has just come, and only when nothing would be lost.
 */
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react';

import type { PageContext } from '@/app-layer/schemas/assistant';
import {
    AI_CONSENT_URL,
    AiExtraDataInvitation,
    useAiConsentGate,
    type AiConsentStateView,
} from '@/components/ai/ai-consent';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useMediaQuery } from '@/components/ui/hooks';
import { IconAction } from '@/components/ui/icon-action';
import { PenWriting, Xmark } from '@/components/ui/icons/nucleo';
import { Sheet } from '@/components/ui/sheet';
import { Heading } from '@/components/ui/typography';
import { apiGet } from '@/lib/api-client';
import { hasUnsavedChanges } from '@/lib/unsaved/registry';

import { AnswerTurn, type AnswerTurnProps } from './AnswerTurn';
import { AssistantComposer } from './AssistantComposer';
import { ASSISTANT_LAUNCHER_ID } from './AssistantLauncher';
import { pageOfScreen, type OpenablePage } from './open-target';
import { pageContextOf } from './page-context';
import { setAssistantOpen, useAssistantPanel } from './panel-state';
import {
    askQuestion,
    draftOf,
    isAnswering,
    onAnswered,
    setDraft,
    startNewConversation,
    stopAnswer,
    useAssistantDraft,
    useAssistantTurns,
    type AssistantTurn,
} from './store';
import { hasTypedFields } from './typed-fields';

/** From here on the page keeps enough room beside the panel. */
const DOCKED_FROM_PX = 1280;

/**
 * The panel's width while it is docked, as a CSS variable. What the app pins to
 * the right edge of the window moves over by it, or it would cover the box.
 */
const DOCK_VARIABLE = '--assistant-dock';

/**
 * A press this soon after the one before is the second half of a double one. It
 * must not stop the answer («Спри» comes up where «Попитай» was), nor answer the
 * question about unsaved work, which comes up under it.
 */
const DOUBLE_PRESS_MS = 600;
const doublePress = (since: number): boolean => Date.now() - since <= DOUBLE_PRESS_MS;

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
    const draft = useAssistantDraft(owner);
    const boxRef = useRef<HTMLTextAreaElement>(null);
    const { width } = useMediaQuery();
    const { ensure, dialog } = useAiConsentGate();
    const router = useRouter();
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

    const [opening, startOpening] = useTransition();
    /** The page opened from here, once it is on the screen. */
    const [opened, setOpened] = useState<OpenablePage | null>(null);
    /** Why the last answer did not open its page, though its text says it does. */
    const [held, setHeld] = useState<'unsaved' | 'notice' | null>(null);
    const openPage = (page: OpenablePage): void => {
        setHeld(null);
        setOpened(null);
        startOpening(() => {
            router.push(page.href);
            // In the page's own transition, so it comes true together with it.
            setOpened(page);
        });
    };
    // Not left to the effect above: the same page with other filters has the
    // same pathname.
    const lastOpened = useRef(opened);
    useEffect(() => {
        if (lastOpened.current === opened) return;
        lastOpened.current = opened;
        if (opened && !docked) setAssistantOpen(false);
    }, [opened, docked]);

    // An answer to «отвори …» opens it, once, as it comes. With something
    // unsaved, or a notice to read, it is a button like any other.
    useEffect(() =>
        onAnswered(owner, (answer) => {
            if (!open || answer.open?.mode !== 'now') return;
            const page = pageOfScreen(answer.open, tenantSlug);
            if (!page) return;
            if (hasUnsavedChanges() || hasTypedFields()) setHeld('unsaved');
            else if (answer.notice) setHeld('notice');
            else openPage(page);
        }),
    );

    /** Pressed while something is unsaved. The question in the box is not such a thing. */
    const [leaving, setLeaving] = useState<OpenablePage | null>(null);
    const leavingSince = useRef(0);
    const pressed = useRef<HTMLElement | null>(null);
    useEffect(() => {
        if (leaving !== null) return;
        pressed.current?.focus();
        pressed.current = null;
    }, [leaving]);
    const onOpen = (page: OpenablePage, button: HTMLElement): void => {
        if (!hasUnsavedChanges()) {
            openPage(page);
            return;
        }
        pressed.current = button;
        leavingSince.current = Date.now();
        setLeaving(page);
    };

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
            setOpened(null);
            setHeld(null);
            return true;
        } finally {
            setSending(false);
        }
    };

    const send = async (): Promise<void> => {
        const question = draft;
        if (!(await ask(question, pageContextOf(pathname, search)))) return;
        // The check can take a while, and what was typed meanwhile is not sent.
        if (draftOf(owner) === question) setDraft(owner, '');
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
                        setHeld(null);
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
            <Conversation
                turns={turns}
                tenantSlug={tenantSlug}
                onOpen={onOpen}
                onRetry={(turn) => void ask(turn.question, turn.pageContext)}
            />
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
            {/* Outside the answers, so it is in view wherever the button was. */}
            <p role="status" className="shrink-0 px-default text-sm text-content-muted not-empty:pb-tight">
                {opening ? t('opening') : held && t(`held.${held}`)}
            </p>
            <AssistantComposer
                boxRef={boxRef}
                takeFocus={!cameBackOpen}
                value={draft}
                onChange={(text) => setDraft(owner, text)}
                onSend={() => void send()}
                onStop={() => {
                    if (!doublePress(askedAt.current)) stopAnswer(owner);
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
            <ConfirmDialog
                showModal={leaving !== null}
                setShowModal={() => {
                    if (!doublePress(leavingSince.current)) setLeaving(null);
                }}
                focusCancel
                title={t('unsaved.title')}
                description={t('unsaved.description')}
                confirmLabel={t('unsaved.open')}
                cancelLabel={t('unsaved.stay')}
                onConfirm={() => {
                    if (leaving && !doublePress(leavingSince.current)) openPage(leaving);
                }}
            />
            {/* Outside the sheet, which closes as the page opens. */}
            <div aria-live="polite" className="sr-only">
                {opened && t('opened')}
            </div>
        </>
    );
}

function focusLauncher(): void {
    document.getElementById(ASSISTANT_LAUNCHER_ID)?.focus();
}

function Conversation({
    turns,
    tenantSlug,
    onOpen,
    onRetry,
}: Pick<AnswerTurnProps, 'tenantSlug' | 'onOpen'> & {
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
                            tenantSlug={tenantSlug}
                            onOpen={onOpen}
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
