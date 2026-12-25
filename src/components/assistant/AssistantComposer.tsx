'use client';

/**
 * Where a question is typed (#3903). Enter makes a new line and Ctrl+Enter
 * sends, as in the app's other message boxes.
 */
import { useEffect, type RefObject } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { useEnterSubmit } from '@/components/ui/hooks';
import { PaperPlane } from '@/components/ui/icons/nucleo';
import { Textarea } from '@/components/ui/textarea';

import { ASSISTANT_QUESTION_ID } from './panel-state';
import { MAX_QUESTION_CHARS } from './stream-client';

/** Past this the box scrolls, so it never pushes the conversation away. */
const MAX_BOX_PX = 112;

export interface AssistantComposerProps {
    boxRef: RefObject<HTMLTextAreaElement | null>;
    /** Ready to type in as soon as the panel opens. */
    takeFocus: boolean;
    value: string;
    onChange: (value: string) => void;
    onSend: () => void;
    onStop: () => void;
    /** Pressed, and not sent yet: the consent is being checked. */
    sending: boolean;
    /** An answer is arriving: the button stops it instead of sending. */
    answering: boolean;
}

export function AssistantComposer({
    boxRef,
    takeFocus,
    value,
    onChange,
    onSend,
    onStop,
    sending,
    answering,
}: AssistantComposerProps) {
    const t = useTranslations('assistant');
    const { handleKeyDown } = useEnterSubmit({ onSubmit: onSend });

    useEffect(() => {
        if (takeFocus) boxRef.current?.focus();
    }, [boxRef, takeFocus]);
    useEffect(() => {
        const box = boxRef.current;
        if (!box) return;
        // `auto` first, or the box could only ever grow.
        box.style.height = 'auto';
        box.style.height = `${Math.min(box.scrollHeight, MAX_BOX_PX)}px`;
    }, [boxRef, value]);

    return (
        <div className="flex shrink-0 items-end gap-tight border-t border-border-subtle px-default py-default">
            <Textarea
                ref={boxRef}
                id={ASSISTANT_QUESTION_ID}
                value={value}
                onChange={(event) => onChange(event.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={t('questionPlaceholder')}
                aria-label={t('questionLabel')}
                maxLength={MAX_QUESTION_CHARS}
                rows={1}
                className="max-h-[112px] min-h-0 resize-none py-tight"
            />
            {answering ? (
                <Button id="assistant-stop" variant="secondary" onClick={onStop}>
                    {t('stop')}
                </Button>
            ) : (
                <Button
                    id="assistant-send"
                    variant="primary"
                    icon={<PaperPlane />}
                    loading={sending}
                    disabled={sending || value.trim() === ''}
                    onClick={onSend}
                >
                    {t('send')}
                </Button>
            )}
        </div>
    );
}
