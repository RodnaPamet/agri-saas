'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { askAssistant } from '@/components/assistant/ask';
import { afterEvent, finish, newTurn, type AssistantTurn } from '@/components/assistant/turns';
import { ApiClientError } from '@/lib/api-client';
import { pageContextFor } from '@/lib/assistant/page-context';
import type { ScreenTarget } from '@/app-layer/ai/assistant/open-screen';

/**
 * The conversation with the assistant (#3903). It is kept above the pages, so
 * it goes on while the person moves between them, and one question runs at a
 * time. `onOpen` is called for a page the person asked to be taken to.
 */
export function useAssistant(farmSlug: string, onOpen: (target: ScreenTarget) => void) {
    const t = useTranslations('assistantPanel');
    const [turns, setTurns] = useState<readonly AssistantTurn[]>([]);
    const [asking, setAsking] = useState(false);
    const conversationId = useRef<string | undefined>(undefined);
    const running = useRef<AbortController | null>(null);
    const open = useRef(onOpen);
    useEffect(() => {
        open.current = onOpen;
    });

    useEffect(() => () => running.current?.abort(), []);

    const ask = useCallback(
        async (question: string) => {
            const controller = new AbortController();
            running.current = controller;
            const id = crypto.randomUUID();
            const change = (to: (turn: AssistantTurn) => AssistantTurn) => {
                if (controller.signal.aborted) return;
                setTurns((all) => all.map((turn) => (turn.id === id ? to(turn) : turn)));
            };
            const words = { truncated: t('truncated'), partial: t('partial') };
            setTurns((all) => [...all, newTurn(id, question)]);
            setAsking(true);
            try {
                const events = askAssistant(
                    farmSlug,
                    {
                        question,
                        pageContext: pageContextFor(window.location.pathname, window.location.search),
                        conversationId: conversationId.current,
                    },
                    controller.signal,
                );
                for await (const event of events) {
                    if (controller.signal.aborted) return;
                    if (event.type === 'conversation') conversationId.current = event.conversationId;
                    change((turn) => afterEvent(turn, event, words));
                    if (event.type === 'answer' && event.open?.mode === 'now') open.current(event.open);
                }
                change((turn) => finish(turn, 'interrupted'));
            } catch (error) {
                const said = error instanceof ApiClientError ? error.message : '';
                change((turn) =>
                    said === ''
                        ? finish(turn, 'interrupted')
                        : { ...turn, state: 'over', notes: [...turn.notes, said] },
                );
            } finally {
                if (running.current === controller) {
                    running.current = null;
                    setAsking(false);
                }
            }
        },
        [farmSlug, t],
    );

    const startAgain = useCallback(() => {
        running.current?.abort();
        running.current = null;
        conversationId.current = undefined;
        setAsking(false);
        setTurns([]);
    }, []);

    return { turns, asking, ask, startAgain };
}
