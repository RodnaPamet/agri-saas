'use client';

/**
 * The assistant on the website (#3903): the same one as on the phone, beside
 * the page on a computer and over it on a tablet or a phone.
 *
 * It is mounted once, in the frame around the pages, so the conversation goes
 * on while the person moves between them. It opens pages and filled forms; the
 * person looks and saves.
 */
import { useCallback, useEffect, useId, useRef, useState, useTransition } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useAiConsentGate } from '@/components/ai/ai-consent';
import { useVoiceConsentGate } from '@/components/ai/voice-consent';
import { AssistantTurnView } from '@/components/assistant/AssistantTurnView';
import { AttachmentView } from '@/components/assistant/AttachmentView';
import { DictationBar, DictationFailure } from '@/components/assistant/DictationBar';
import { DOUBLE_CLICK_MS } from '@/components/assistant/double-click';
import { PastConversations } from '@/components/assistant/PastConversations';
import { useAssistant } from '@/components/assistant/use-assistant';
import { useDictation } from '@/components/assistant/use-dictation';
import { ACCEPTED, useAttachment, type AttachedForm } from '@/components/assistant/use-attachment';
import { useTypedOnPage } from '@/components/assistant/use-typed-on-page';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useMediaQuery } from '@/components/ui/hooks';
import { Menu, MicrophoneFill, Paperclip, PaperPlane, Plus, Xmark } from '@/components/ui/icons/nucleo';
import { IconAction } from '@/components/ui/icon-action';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Sheet } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { Heading } from '@/components/ui/typography';
import type { ScreenTarget } from '@/app-layer/ai/assistant/open-screen';
import { isDailyForm } from '@/lib/assistant/daily-forms';
import { writeDailyStart, writeFormStart } from '@/lib/assistant/form-start';
import { leaveFile, type FileUse } from '@/lib/assistant/waiting-file';
import { useTenantContext } from '@/lib/tenant-context-provider';

/** The longest question the server takes. */
const MAX_QUESTION = 2000;

export interface AssistantPanelProps {
    farmSlug: string;
    open: boolean;
    onClose: () => void;
    /** Whether this person's past conversations are theirs to see (`assistant.memory`). */
    memory?: boolean;
}

export function AssistantPanel({ farmSlug, open, onClose, memory = false }: AssistantPanelProps) {
    const t = useTranslations('assistantPanel');
    const past = useTranslations('account.assistantConversations');
    const router = useRouter();
    const pathname = usePathname();
    // Beside the page only where both have room; a tablet gets the sheet.
    const { isDesktop } = useMediaQuery();
    const wouldLose = useTypedOnPage(pathname);
    const { permissions, appPermissions } = useTenantContext();
    const { ensure, dialog } = useAiConsentGate();
    const [draft, setDraft] = useState('');
    /** What to do once the person agrees to lose what they typed. */
    const [waiting, setWaiting] = useState<(() => void) | null>(null);
    const askedAt = useRef(0);
    const [opening, startOpening] = useTransition();
    /** «Минали разговори» is up in place of the conversation. */
    const [listing, setListing] = useState(false);
    const listedAt = useRef(0);
    const shownAt = useRef(0);
    // Opened again, it is on the conversation.
    if (listing && !open) setListing(false);

    const go = useCallback(
        (address: string) => {
            if (address !== window.location.pathname + window.location.search) startOpening(() => router.push(address));
            else if (!isDesktop) onClose();
        },
        [router, isDesktop, onClose],
    );
    // Off a computer the conversation covers the page. It goes once the page is
    // there, and also when the person went to another one with «Назад».
    const before = useRef({ pathname, opening });
    useEffect(() => {
        const arrived = before.current.pathname !== pathname || (before.current.opening && !opening);
        before.current = { pathname, opening };
        if (arrived && !isDesktop) onClose();
    }, [pathname, opening, isDesktop, onClose]);
    // What stands at the right edge of the page moves over for the panel.
    const docked = open && isDesktop;
    useEffect(() => {
        if (!docked) return;
        document.documentElement.style.setProperty('--assistant-dock', '360px');
        return () => void document.documentElement.style.removeProperty('--assistant-dock');
    }, [docked]);
    const closeDocked = () => {
        onClose();
        document.getElementById('assistant-toggle')?.focus();
    };
    const addressOf = (target: ScreenTarget) => (target.outsideFarm ? target.web : `/t/${farmSlug}${target.web}`);
    const askFirst = (act: () => void) => {
        // The conversation's buttons came up under the row that was pressed.
        if (Date.now() - shownAt.current < DOUBLE_CLICK_MS) return;
        if (!wouldLose()) return act();
        askedAt.current = Date.now();
        setWaiting(() => act);
    };
    /** Without a press, only while the person is here and nothing is lost by it. */
    const mayMove = () => open && !listing && !wouldLose();
    // An answer comes later than the press it belongs to.
    const mayMoveNow = useRef(mayMove);
    useEffect(() => {
        mayMoveNow.current = mayMove;
    });

    // Its button stays either way.
    const { turns, asking, reopened, current, ask, stop, startAgain, reopen, markOpened } = useAssistant(farmSlug, (target) => {
        const may = mayMove();
        if (may) go(addressOf(target));
        return may;
    });

    const mayUse = (form: AttachedForm) =>
        form === 'plant' || (form === 'document' ? appPermissions.documents.upload : permissions.canWrite);
    const file = useAttachment(farmSlug, ensure, mayUse);
    const { attachment } = file;
    /** «Документи», «От таблица» and a block's import are on their own pages: the file goes there. */
    const handOver = (use: FileUse, page: string, given: File) => {
        leaveFile(use, page, given);
        go(page);
    };
    const pageOf = { document: `/t/${farmSlug}/documents`, table: `/t/${farmSlug}/tables` };
    const attach = async (given: File) => {
        const form = await file.take(given, draft);
        if (form !== 'document' && form !== 'table') return;
        if (mayMoveNow.current()) handOver(form, pageOf[form], given);
        else file.hold();
    };

    const agreeing = useRef(false);
    const sentAt = useRef(0);
    const send = async (question = draft.trim()) => {
        if (question === '' || asking || agreeing.current) return;
        agreeing.current = true;
        const agreed = await ensure().finally(() => (agreeing.current = false));
        if (!agreed) return;
        // What was written meanwhile is the next question.
        setDraft((now) => (now.trim() === question ? '' : now));
        sentAt.current = Date.now();
        if (!(await ask(question))) setDraft((now) => (now === '' ? question : now));
    };

    // Both agreements before the microphone: what is heard goes to the assistant next.
    const { ensure: ensureVoice, forget: forgetVoice, dialog: voiceDialog } = useVoiceConsentGate();
    const agreeToVoice = useCallback(async () => (await ensure()) && ensureVoice(), [ensure, ensureVoice]);
    const dictation = useDictation({
        farmSlug,
        active: open && !listing && reopened?.otherFarm === undefined,
        agree: agreeToVoice,
        onAgreementLost: forgetVoice,
        // A spoken question goes by itself (owner, 2026-12-26). Words begun by
        // hand, or an answer still coming, and it waits in the field instead.
        onHeard: (text) => {
            if (draft.trim() === '' && !asking) void send(text.slice(0, MAX_QUESTION));
            else setDraft((now) => `${now.trimEnd()} ${text}`.trim().slice(0, MAX_QUESTION));
        },
    });
    const { step } = dictation;
    const speaking =
        step.kind === 'recording' || step.kind === 'working' ? (
            <DictationBar step={step} onFinish={dictation.finish} onCancel={dictation.cancel} />
        ) : null;

    const conversation = listing ? (
        <PastConversations
            farmSlug={farmSlug}
            onOpen={(chosen) => {
                reopen(chosen);
                setListing(false);
            }}
            current={current}
            onBack={() => {
                shownAt.current = Date.now();
                setListing(false);
            }}
        />
    ) : (
        <Conversation
            truncated={reopened?.truncated === true}
            otherFarm={reopened?.otherFarm}
            draft={draft}
            setDraft={setDraft}
            asking={asking}
            opening={opening}
            onSend={() => void send()}
            // It stands where «Попитай» was.
            onStop={() => Date.now() - sentAt.current >= DOUBLE_CLICK_MS && stop()}
            last={turns.at(-1)?.state === 'over' ? (turns.at(-1)?.text ?? '') : ''}
            count={turns.length}
            onAttach={(file) => void attach(file)}
            onSpeak={dictation.offered ? () => void dictation.speak() : undefined}
            speaking={speaking}
            notHeard={
                step.kind === 'failed' && (
                    <DictationFailure step={step} onAgain={() => void dictation.again()} onCancel={dictation.cancel} />
                )
            }
            attached={
                attachment && (
                    <AttachmentView
                        attachment={attachment}
                        onForm={(form) =>
                            form === 'document' || form === 'table'
                                ? askFirst(() => handOver(form, pageOf[form], attachment.file))
                                : void file.choose(form)
                        }
                        onLine={(line, index) =>
                            askFirst(() => {
                                const page = writeDailyStart(farmSlug, 'cost', line);
                                if (page === null) return;
                                file.markOpened(`invoice:${index}`);
                                go(page);
                            })
                        }
                        onGoods={(goods, index) =>
                            askFirst(() => {
                                const page = writeDailyStart(farmSlug, 'stock_receipt', goods);
                                if (page === null) return;
                                file.markOpened(`delivery:${index}`);
                                go(page);
                            })
                        }
                        onBlock={(id, of) =>
                            of === 'soil'
                                ? void file.parcelsOf(id)
                                : askFirst(() => handOver('boundaries', `/t/${farmSlug}/locations/${id}`, attachment.file))
                        }
                        // The smaller copy: it is only read there, and not kept.
                        onParcel={(id) => askFirst(() => handOver('soil', `/t/${farmSlug}/parcels/${id}`, attachment.small))}
                        onRemove={file.remove}
                    />
                )
            }
        >
            {turns.map((turn) => (
                <AssistantTurnView
                    key={turn.id}
                    farmSlug={farmSlug}
                    turn={turn}
                    onOpenScreen={(target) => askFirst(() => go(addressOf(target)))}
                    onOpenRoute={(route) => askFirst(() => go(`/t/${farmSlug}${route}`))}
                    onOpenForm={(form) =>
                        askFirst(() => {
                            const page = isDailyForm(form.kind)
                                ? writeDailyStart(farmSlug, form.kind, form.draft)
                                : writeFormStart(farmSlug, form.draft);
                            if (page === null) return;
                            markOpened(turn.id, form.id);
                            go(page);
                        })
                    }
                    // Only the question asked last still waits for an answer.
                    onReply={turn === turns[turns.length - 1] && !asking && reopened?.otherFarm === undefined ? (words) => void send(words) : undefined}
                />
            ))}
        </Conversation>
    );
    /** Out of the list, but not on the second press of the one that opened it. */
    const leaveList = (act?: () => void) => {
        if (listing && Date.now() - listedAt.current < DOUBLE_CLICK_MS) return;
        act?.();
        setListing(false);
    };
    /** «Минали разговори» opens the list, and closes it again. */
    const toggleList = () => {
        if (listing) {
            if (Date.now() - listedAt.current >= DOUBLE_CLICK_MS) shownAt.current = Date.now();
            return leaveList();
        }
        if (Date.now() - shownAt.current < DOUBLE_CLICK_MS) return;
        listedAt.current = Date.now();
        setListing(true);
    };
    /** As on the phone (owner, 2026-12-27): the way out and the old ones on the left, a new one on the right. */
    const bar = (
        <div className="flex items-center gap-tight">
            <IconAction
                variant="ghost"
                icon={<Xmark className="size-4" />}
                label={t('close')}
                onClick={isDesktop ? closeDocked : onClose}
            />
            {memory && (
                <IconAction
                    variant="ghost"
                    icon={<Menu className="size-4" aria-hidden="true" />}
                    label={listing && turns.length > 0 ? t('past.back') : past('title')}
                    aria-expanded={listing}
                    onClick={toggleList}
                />
            )}
            <Heading level={3} as="h2" className="min-w-0 flex-1 truncate">{t('title')}</Heading>
            <IconAction
                variant="ghost"
                icon={<Plus className="size-4" />}
                label={t('newConversation')}
                disabled={!listing && turns.length === 0}
                onClick={() => leaveList(startAgain)}
            />
        </div>
    );

    return (
        <>
            {!isDesktop ? (
                <Sheet open={open} onOpenChange={(next) => !next && onClose()} title={t('title')}>
                    <Sheet.Header showCloseButton={false}>{bar}</Sheet.Header>
                    {/* The answers scroll and the question's field stays. */}
                    <Sheet.Body className="flex min-h-0 flex-col overflow-hidden">
                        <div data-assistant className="flex min-h-0 flex-1 flex-col gap-tight">
                            {open && conversation}
                        </div>
                    </Sheet.Body>
                </Sheet>
            ) : (
                open && (
                    <aside
                        data-assistant
                        data-shell-menu
                        data-testid="assistant-panel"
                        aria-label={t('title')}
                        className="hidden w-[360px] shrink-0 flex-col border-l border-border-subtle bg-bg-default lg:flex lg:min-h-0"
                        onKeyDown={(event) => {
                            if (event.key === 'Escape') closeDocked();
                        }}
                    >
                        <div className="border-b border-border-subtle px-4 py-3">{bar}</div>
                        <div className="flex min-h-0 flex-1 flex-col p-4">{conversation}</div>
                    </aside>
                )
            )}
            {dialog}
            {voiceDialog}
            <ConfirmDialog
                showModal={waiting !== null}
                setShowModal={(next) => {
                    if (Date.now() - askedAt.current < DOUBLE_CLICK_MS) return;
                    if (!(typeof next === 'function' ? next(true) : next)) setWaiting(null);
                }}
                tone="warning"
                title={t('leaveTitle')}
                description={t('leaveBody')}
                confirmLabel={t('leaveConfirm')}
                onConfirm={() => {
                    waiting?.();
                    setWaiting(null);
                }}
            />
        </>
    );
}

function Conversation({
    truncated,
    otherFarm,
    draft,
    setDraft,
    asking,
    opening,
    onSend,
    onStop,
    last,
    count,
    onAttach,
    onSpeak,
    speaking,
    notHeard,
    attached,
    children,
}: {
    /** The oldest turns of a past conversation are not here. */
    truncated: boolean;
    /** A past conversation of another farm: read here, continued there. */
    otherFarm: string | undefined;
    draft: string;
    setDraft: (next: string) => void;
    asking: boolean;
    /** A page is on its way. */
    opening: boolean;
    onSend: () => void;
    onStop: () => void;
    /** The answer that has just ended. */
    last: string;
    count: number;
    onAttach: (file: File) => void;
    /** Absent where nobody can be heard: the farm has it off, or the browser cannot. */
    onSpeak: (() => void) | undefined;
    /** Stands in the field's place while the person speaks. */
    speaking: React.ReactNode;
    notHeard: React.ReactNode;
    attached: React.ReactNode;
    children: React.ReactNode;
}) {
    const t = useTranslations('assistantPanel');
    const field = useRef<HTMLTextAreaElement>(null);
    const list = useRef<HTMLOListElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const fieldId = useId();
    const readOnly = useRef<HTMLDivElement>(null);

    // Again when «Нов разговор», or the end of what was said, puts the field back.
    const isSpeaking = Boolean(speaking);
    useEffect(() => {
        if (!isSpeaking) (field.current ?? readOnly.current)?.focus();
    }, [otherFarm, isSpeaking]);
    // «Нов разговор» is out of reach once it has emptied this: the question is next.
    const empty = count === 0;
    useEffect(() => {
        if (empty) field.current?.focus();
    }, [empty]);
    // To the new question, so its answer is read from the top, and again once
    // it is whole. Not on every piece: the person may be reading above.
    useEffect(() => {
        list.current?.lastElementChild?.scrollIntoView?.({ block: 'start' });
    }, [count, last]);

    return (
        <>
            <div
                className="min-h-0 flex-1 overflow-y-auto"
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                    event.preventDefault();
                    const [file] = event.dataTransfer.files;
                    if (file && otherFarm === undefined) onAttach(file);
                }}
            >
                {count === 0 && !attached ? (
                    <p className="text-sm text-content-muted">{t('intro')}</p>
                ) : (
                    <>
                        {truncated && <p className="pb-4 text-sm text-content-muted">{t('past.earlierLeftOut')}</p>}
                        <ol ref={list} className="space-y-default pb-4">{children}</ol>
                    </>
                )}
                {attached}
            </div>
            <p role="status" className="sr-only">
                {asking ? t('state.thinking') : last && t('answered')}
            </p>
            {opening && (
                <p role="status" className="pt-2 text-sm text-content-muted">
                    {t('opening')}
                </p>
            )}
            {otherFarm !== undefined ? (
                <div ref={readOnly} tabIndex={-1} className="pt-3 outline-none">
                    <InlineNotice variant="info">{t('past.otherFarm', { farm: otherFarm })}</InlineNotice>
                </div>
            ) : speaking ? (
                speaking
            ) : (
                <>
                {notHeard}
                <form
                    className="flex items-end gap-tight pt-3"
                    onSubmit={(event) => {
                        event.preventDefault();
                        onSend();
                    }}
                >
                    <input
                        ref={picker}
                        type="file"
                        className="hidden"
                        accept={ACCEPTED}
                        aria-label={t('attachment.attach')}
                        onChange={(event) => {
                            const file = event.target.files?.[0];
                            // Cleared, so the same file can be chosen again.
                            event.target.value = '';
                            if (file) onAttach(file);
                        }}
                    />
                    <IconAction
                        type="button"
                        variant="ghost"
                        icon={<Paperclip className="size-4" />}
                        label={t('attachment.attach')}
                        onClick={() => picker.current?.click()}
                    />
                    {onSpeak && !asking && (
                        <IconAction
                            type="button"
                            variant="ghost"
                            icon={<MicrophoneFill className="size-4" />}
                            label={t('voice.speak')}
                            onClick={onSpeak}
                        />
                    )}
                    <label htmlFor={fieldId} className="sr-only">
                        {t('question')}
                    </label>
                    <Textarea
                        id={fieldId}
                        ref={field}
                        rows={2}
                        maxLength={MAX_QUESTION}
                        value={draft}
                        placeholder={t('placeholder')}
                        onChange={(event) => setDraft(event.target.value)}
                        onKeyDown={(event) => {
                            // Enter while a word is still being composed ends the word.
                            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                            event.preventDefault();
                            onSend();
                        }}
                    />
                    {asking ? (
                        <Button type="button" variant="secondary" onClick={onStop} text={t('stop')} />
                    ) : (
                        <IconAction
                            type="submit"
                            variant="primary"
                            icon={<PaperPlane className="size-4" />}
                            label={t('send')}
                            disabled={draft.trim() === ''}
                        />
                    )}
                </form>
                </>
            )}
        </>
    );
}
