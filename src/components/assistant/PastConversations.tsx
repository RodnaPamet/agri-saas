'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { RefusalNotice, type Refused } from '@/components/assistant/RefusalNotice';
import {
    readPastConversation,
    usePastConversations,
    type PastConversation,
    type PastConversationDetail,
} from '@/components/assistant/use-past-conversations';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { IconAction } from '@/components/ui/icon-action';
import { Trash } from '@/components/ui/icons/nucleo';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';
import { useDateFormat } from '@/lib/i18n/use-date-format';

/** «Минали разговори» inside the assistant's panel, with the words of the list in the profile. */
export function PastConversations({
    farmSlug,
    current,
    onOpen,
    onBack,
}: {
    farmSlug: string;
    /** The conversation behind the list. */
    current: string | undefined;
    onOpen: (past: PastConversationDetail) => void;
    onBack: () => void;
}) {
    const t = useTranslations('assistantPanel.past');
    const words = useTranslations('account.assistantConversations');
    const { formatDate } = useDateFormat();
    const { items, error, reload, remove } = usePastConversations(true);
    const [opening, setOpening] = useState<string | null>(null);
    const [failed, setFailed] = useState<{ item: PastConversation; refused: Refused } | null>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    /** The last one chosen, until the list is left: an earlier one that comes late opens nothing. */
    const wanted = useRef<string | null>(null);

    useEffect(() => {
        heading.current?.focus();
        return () => void (wanted.current = null);
    }, []);

    const open = async (item: PastConversation) => {
        // As it is, with its buttons and a running answer: the stored one has neither.
        if (item.id === current) return onBack();
        wanted.current = item.id;
        setOpening(item.id);
        setFailed(null);
        try {
            const past = await readPastConversation(item.id);
            if (wanted.current === item.id) onOpen(past);
        } catch (refused) {
            if (wanted.current !== item.id) return;
            setOpening(null);
            setFailed({ item, refused: refused as Refused });
            if ((refused as Refused).status !== 404) return;
            // Deleted meanwhile: its row goes too, and the focus was on it.
            heading.current?.focus();
            void reload();
        }
    };

    /** The button goes away when this helps, or while it is tried. */
    const again = (attempt: () => Promise<unknown>) => {
        heading.current?.focus();
        void attempt();
    };

    return (
        <>
            <Explained
                title={
                    <Heading level={3} ref={heading} tabIndex={-1} className="outline-none">
                        {words('title')}
                    </Heading>
                }
                name={words('title')}
                className="pb-2"
            >
                {t('hint')}
            </Explained>
            {failed && (
                <div className="space-y-tight pb-2">
                    <RefusalNotice refused={failed.refused} otherwise={t('openFailed')} />
                    {failed.refused.status !== 404 && (
                        <Button variant="secondary" size="sm" onClick={() => again(() => open(failed.item))} text={t('retry')} />
                    )}
                </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto">
                {items === undefined ? (
                    error ? (
                        <div className="space-y-tight">
                            <RefusalNotice refused={error as Refused} otherwise={t('listFailed')} />
                            <Button variant="secondary" size="sm" onClick={() => again(reload)} text={t('retry')} />
                        </div>
                    ) : (
                        <p role="status" className="text-sm text-content-muted">
                            {t('loading')}
                        </p>
                    )
                ) : items.length === 0 ? (
                    <EmptyState title={words('emptyTitle')} description={words('emptyBody')} />
                ) : (
                    <ul className="divide-y divide-border-subtle">
                        {items.map((item) => (
                            <li key={item.id} className="flex items-start gap-tight py-2">
                                <button
                                    type="button"
                                    className="min-h-11 min-w-0 flex-1 rounded-md px-2 py-1 text-left hover:bg-bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    onClick={() => void open(item)}
                                >
                                    <span id={`past-${item.id}`} className="line-clamp-3 break-words text-sm text-content-default">
                                        {item.opening ?? words('noOpening')}
                                    </span>{' '}
                                    <span className="block text-xs text-content-muted">
                                        {words('meta', { date: formatDate(item.lastTurnAt), turns: item.turns })}
                                    </span>
                                    {item.id === current && (
                                        <span className="block text-xs text-content-muted">{t('current')}</span>
                                    )}
                                    {item.farm.slug !== farmSlug && (
                                        <span className="block break-words text-xs text-content-muted">
                                            {t('fromFarm', { farm: item.farm.name })}
                                        </span>
                                    )}
                                    {opening === item.id && (
                                        <span role="status" className="block text-xs text-content-muted">
                                            {t('loading')}
                                        </span>
                                    )}
                                </button>
                                <IconAction
                                    variant="ghost"
                                    icon={<Trash className="size-4" />}
                                    label={words('delete')}
                                    aria-describedby={`past-${item.id}`}
                                    onClick={() => {
                                        if (!remove(item)) return;
                                        if (wanted.current === item.id) {
                                            wanted.current = null;
                                            setOpening(null);
                                        }
                                        // Its button is gone with the row.
                                        heading.current?.focus();
                                    }}
                                />
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </>
    );
}
