'use client';

/**
 * The assistant on the website (#3903): the same one as on the phone, beside
 * the page on a computer and over it on a tablet or a phone.
 *
 * It is mounted once, in the frame around the pages, so the conversation goes
 * on while the person moves between them. It opens pages and filled forms; the
 * person looks and saves.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useAiConsentGate } from '@/components/ai/ai-consent';
import { AssistantTurnView } from '@/components/assistant/AssistantTurnView';
import { AttachmentView } from '@/components/assistant/AttachmentView';
import { useAssistant } from '@/components/assistant/use-assistant';
import { useAttachment } from '@/components/assistant/use-attachment';
import { useTypedOnPage } from '@/components/assistant/use-typed-on-page';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useMediaQuery } from '@/components/ui/hooks';
import { Paperclip, PaperPlane, Xmark } from '@/components/ui/icons/nucleo';
import { IconAction } from '@/components/ui/icon-action';
import { Sheet } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { Heading } from '@/components/ui/typography';
import type { ScreenTarget } from '@/app-layer/ai/assistant/open-screen';
import { isDailyForm } from '@/lib/assistant/daily-forms';
import { writeDailyStart, writeFormStart } from '@/lib/assistant/form-start';
import { leaveFile } from '@/lib/assistant/waiting-file';

/** The longest question the server takes. */
const MAX_QUESTION = 2000;

export interface AssistantPanelProps {
    farmSlug: string;
    open: boolean;
    onClose: () => void;
}

export function AssistantPanel({ farmSlug, open, onClose }: AssistantPanelProps) {
    const t = useTranslations('assistantPanel');
    const router = useRouter();
    const pathname = usePathname();
    // Beside the page only where both have room; a tablet gets the sheet.
    const { isDesktop } = useMediaQuery();
    const hasTyped = useTypedOnPage(pathname);
    const { ensure, dialog } = useAiConsentGate();
    const [draft, setDraft] = useState('');
    /** What to do once the person agrees to lose what they typed. */
    const [waiting, setWaiting] = useState<(() => void) | null>(null);

    const go = useCallback(
        (address: string) => {
            if (address !== window.location.pathname + window.location.search) router.push(address);
            // Off a computer the conversation covers the page it opened.
            if (!isDesktop) onClose();
        },
        [router, isDesktop, onClose],
    );
    const addressOf = (target: ScreenTarget) => (target.outsideFarm ? target.web : `/t/${farmSlug}${target.web}`);
    const askFirst = (act: () => void) => (hasTyped() ? setWaiting(() => act) : act());

    // Opened by itself only when nothing is lost by it; its button stays.
    const { turns, asking, ask, startAgain } = useAssistant(farmSlug, (target) => {
        if (!hasTyped()) go(addressOf(target));
    });

    const { attachment, take, choose, remove } = useAttachment(farmSlug, ensure);
    /** «Документи» and a block's import are on their own pages: the file goes there. */
    const toDocuments = (file: File) =>
        askFirst(() => {
            leaveFile('document', farmSlug, file);
            go(`/t/${farmSlug}/documents`);
        });
    const attach = async (file: File) => {
        if ((await take(file, draft)) === 'document') toDocuments(file);
    };

    const send = async () => {
        const question = draft.trim();
        if (question === '' || asking) return;
        if (!(await ensure())) return;
        setDraft('');
        await ask(question);
    };

    const conversation = (
        <Conversation
            draft={draft}
            setDraft={setDraft}
            asking={asking}
            onSend={() => void send()}
            last={turns.at(-1)?.state === 'over' ? (turns.at(-1)?.text ?? '') : ''}
            count={turns.length}
            onAttach={(file) => void attach(file)}
            attached={
                attachment && (
                    <AttachmentView
                        attachment={attachment}
                        onForm={(form) => (form === 'document' ? toDocuments(attachment.file) : void choose(form))}
                        onLine={(line) =>
                            askFirst(() => {
                                const page = writeDailyStart(farmSlug, 'cost', line);
                                if (page !== null) go(page);
                            })
                        }
                        onGoods={(goods) =>
                            askFirst(() => {
                                const page = writeDailyStart(farmSlug, 'stock_receipt', goods);
                                if (page !== null) go(page);
                            })
                        }
                        onBlock={(id) =>
                            askFirst(() => {
                                leaveFile('boundaries', farmSlug, attachment.file);
                                go(`/t/${farmSlug}/locations/${id}`);
                            })
                        }
                        onRemove={remove}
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
                            if (page !== null) go(page);
                        })
                    }
                />
            ))}
        </Conversation>
    );
    const newConversation = turns.length > 0 && (
        <Button variant="ghost" size="sm" onClick={startAgain} text={t('newConversation')} />
    );

    return (
        <>
            {!isDesktop ? (
                <Sheet open={open} onOpenChange={(next) => !next && onClose()} title={t('title')}>
                    <Sheet.Header title={t('title')} />
                    {/* The answers scroll and the question's field stays. */}
                    <Sheet.Body className="flex min-h-[50vh] flex-col overflow-hidden">
                        <div data-assistant className="flex min-h-0 flex-1 flex-col gap-tight">
                            {newConversation}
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
                            if (event.key === 'Escape') onClose();
                        }}
                    >
                        <div className="flex items-center justify-between gap-tight border-b border-border-subtle px-4 py-3">
                            <Heading level={3} as="h2">{t('title')}</Heading>
                            <div className="flex items-center gap-tight">
                                {newConversation}
                                <IconAction variant="ghost" icon={<Xmark className="size-4" />} label={t('close')} onClick={onClose} />
                            </div>
                        </div>
                        <div className="flex min-h-0 flex-1 flex-col p-4">{conversation}</div>
                    </aside>
                )
            )}
            {dialog}
            <ConfirmDialog
                showModal={waiting !== null}
                setShowModal={(next) => {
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
    draft,
    setDraft,
    asking,
    onSend,
    last,
    count,
    onAttach,
    attached,
    children,
}: {
    draft: string;
    setDraft: (next: string) => void;
    asking: boolean;
    onSend: () => void;
    /** The answer that has just ended, read aloud once and whole. */
    last: string;
    count: number;
    onAttach: (file: File) => void;
    attached: React.ReactNode;
    children: React.ReactNode;
}) {
    const t = useTranslations('assistantPanel');
    const field = useRef<HTMLTextAreaElement>(null);
    const list = useRef<HTMLOListElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const fieldId = useId();

    useEffect(() => field.current?.focus(), []);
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
                    if (file) onAttach(file);
                }}
            >
                {count === 0 && !attached ? (
                    <p className="text-sm text-content-muted">{t('intro')}</p>
                ) : (
                    <ol ref={list} className="space-y-default pb-4">{children}</ol>
                )}
                {attached}
            </div>
            <p role="status" className="sr-only">
                {asking ? t('state.thinking') : last && t('answered', { text: last })}
            </p>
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
                <IconAction
                    type="submit"
                    variant="primary"
                    icon={<PaperPlane className="size-4" />}
                    label={t('send')}
                    loading={asking}
                    disabled={draft.trim() === ''}
                />
            </form>
        </>
    );
}
