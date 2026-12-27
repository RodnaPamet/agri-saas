'use client';

/**
 * `<Explained>`: an explanation behind «ⓘ», beside the title it explains.
 *
 * Owner, 2026-12-27: the small texts under titles fill the page and are read
 * once. The phone folds them (agrent-ios#965); this is the same on the web.
 *
 *   <Explained title={<Heading level={2}>Рента</Heading>} name="Рента">
 *       {t('rentHow')}
 *   </Explained>
 *
 * With no `title` it is «ⓘ Пояснение» on its own line, for a text with no
 * title beside it. The shared headers and `<FormField>` take the same text as
 * `explains`.
 *
 * Not `<InfoTooltip>`: a tooltip closes itself after six seconds on a phone
 * and can hold no link. This stays open until it is pressed again.
 *
 * NEVER for what a person must see before acting: warnings, errors, consent,
 * what a button deletes, sends or costs, a field's format, an estimate's
 * caveat, a licence credit.
 */
import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { CircleInfo } from '@/components/ui/icons/nucleo';
import { cn } from '@/lib/cn';

export interface ExplainedProps {
    /** The title, already a heading or a label. */
    title?: ReactNode;
    /** The title in words, for the button's name when `title` is an element. */
    name?: string;
    /** The explanation. */
    children: ReactNode;
    /** On the explanation, for `aria-describedby`. */
    id?: string;
    className?: string;
}

export function Explained({ title, name, children, id, className }: ExplainedProps) {
    const t = useTranslations('ui.explained');
    const autoId = useId();
    const [open, setOpen] = useState(false);
    const textId = id ?? autoId;
    const about = name ?? (typeof title === 'string' ? title : undefined);
    const button = (
        <button
            type="button"
            aria-expanded={open}
            aria-controls={textId}
            aria-label={about ? t('about', { title: about }) : undefined}
            onClick={() => setOpen((o) => !o)}
            className={cn(
                // The glyph is small; what a finger hits is 44px wide, and
                // less below it, where a field starts.
                'relative inline-flex shrink-0 items-center gap-tight rounded-full text-xs text-content-muted outline-none transition-colors after:absolute after:-inset-x-3.5 after:-top-3.5 after:-bottom-1.5 hover:text-content-emphasis focus-visible:ring-2 focus-visible:ring-ring',
                open && 'text-content-emphasis',
            )}
        >
            <CircleInfo className="size-4" aria-hidden="true" />
            {title === undefined ? t('label') : !about && <span className="sr-only">{t('label')}</span>}
        </button>
    );
    return (
        <div className={className} data-explained>
            <div className="flex min-w-0 items-center gap-tight">
                {title}
                {button}
            </div>
            <div id={textId} hidden={!open} className="mt-1 max-w-prose whitespace-pre-line text-xs text-content-muted">
                {children}
            </div>
        </div>
    );
}
