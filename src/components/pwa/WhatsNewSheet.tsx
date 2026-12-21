'use client';

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Sheet } from '@/components/ui/sheet';
import {
    entryLines,
    markWhatsNewSeen,
    takeWhatsNew,
    type WhatsNewEntry,
} from '@/lib/pwa/whats-new';

/**
 * «Какво ново» — shown once after an update that carries a changelog entry
 * (P11.5). The rule — once per version per person, never on first install —
 * is `@/lib/pwa/whats-new`; this is only the sheet.
 *
 * A `<Sheet>` per Epic 54: it is read and dismissed, never edited, and on a
 * phone it rises from the bottom where the thumb already is. Every way out
 * counts as SEEN — the button, the close control, Escape, a swipe down — so
 * nobody is asked twice about the same update because they dismissed it the
 * "wrong" way.
 *
 * Decided after mount, never during render: localStorage does not exist on
 * the server, and deciding there would be a hydration mismatch by
 * construction.
 */
export function WhatsNewSheet({ userId }: { userId: string }) {
    const t = useTranslations('pwa.whatsNew');
    const locale = useLocale();
    const [entries, setEntries] = useState<readonly WhatsNewEntry[]>([]);
    const [open, setOpen] = useState(false);

    useEffect(() => {
        // Deferred one microtask: the decision reads (and on a first run
        // writes) localStorage, which is the external system this effect
        // synchronises with, and the sheet opens from that answer.
        let cancelled = false;
        queueMicrotask(() => {
            if (cancelled) return;
            const pending = takeWhatsNew(userId);
            if (pending.length > 0) {
                setEntries(pending);
                setOpen(true);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [userId]);

    const onOpenChange = (next: boolean) => {
        setOpen(next);
        if (!next) markWhatsNewSeen(userId);
    };

    if (entries.length === 0) return null;

    return (
        <Sheet open={open} onOpenChange={onOpenChange} title={t('title')} size="sm">
            <Sheet.Header title={t('title')} description={t('intro')} />
            <Sheet.Body>
                <div id="whats-new-entries" className="space-y-default">
                    {entries.map((entry) => (
                        <ul key={entry.id} className="list-disc space-y-compact pl-5 text-content-default">
                            {entryLines(entry, locale).map((line) => (
                                <li key={line}>{line}</li>
                            ))}
                        </ul>
                    ))}
                </div>
            </Sheet.Body>
            <Sheet.Footer>
                <Button id="whats-new-dismiss" variant="primary" onClick={() => onOpenChange(false)}>
                    {t('dismiss')}
                </Button>
            </Sheet.Footer>
        </Sheet>
    );
}
