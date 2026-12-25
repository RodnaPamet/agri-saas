'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { askAssistant } from '@/components/assistant/ask';
import { afterEvent, finish, newTurn, type AssistantTurn } from '@/components/assistant/turns';
import { ApiClientError } from '@/lib/api-client';
import { pageContextFor } from '@/lib/assistant/page-context';
import type { ScreenTarget } from '@/app-layer/ai/assistant/open-screen';

/**
 * Each farm's conversation, for when the person has been outside the farm and
 * comes back. In memory: signing out loads the page anew.
 */
export const conversations = new Map<string, { turns: readonly AssistantTurn[]; id: string | undefined }>();

/**
 * The conversation with the assistant (#3903). It is kept above the pages, so
 * it goes on while the person moves between them, and one question runs at a
 * time. `onOpen` is called for a page the person asked to be taken to, and
 * answers whether it was opened.
 */
export function useAssistant(farmSlug: string, onOpen: (target: ScreenTarget) => boolean) {
    const t = useTranslations('assistantPanel');
    const [turns, setTurns] = useState<readonly AssistantTurn[]>(() =>
        (conversations.get(farmSlug)?.turns ?? []).map((turn) => finish(turn, 'interrupted')),
    );
    const [asking, setAsking] = useState(false);
    const conversationId = useRef(conversations.get(farmSlug)?.id);
    const running = useRef<AbortController | null>(null);
    const open = useRef(onOpen);
    useEffect(() => {
        open.current = onOpen;
    });

    useEffect(() => () => running.current?.abort(), []);
    useEffect(() => {
        conversations.set(farmSlug, { turns, id: conversationId.current });
    }, [farmSlug, turns]);

    /** Whether anything came of it. If not, the person will want to send it again. */
    const ask = useCallback(
        async (question: string): Promise<boolean> => {
            const controller = new AbortController();
            running.current = controller;
            const id = crypto.randomUUID();
            const change = (to: (turn: AssistantTurn) => AssistantTurn) => {
                if (controller.signal.aborted) return;
                setTurns((all) => all.map((turn) => (turn.id === id ? to(turn) : turn)));
            };
            const words = { truncated: t('truncated'), partial: t('partial') };
            let answered = false;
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
                    if (controller.signal.aborted) return true;
                    if (event.type === 'answer' || event.type === 'refusal' || event.type === 'halt') answered = true;
                    if (event.type === 'conversation') conversationId.current = event.conversationId;
                    change((turn) => afterEvent(turn, event, words));
                    if (event.type === 'answer' && event.open?.mode === 'now' && !open.current(event.open)) {
                        change((turn) => ({ ...turn, held: true }));
                    }
                }
                change((turn) => finish(turn, 'interrupted'));
            } catch (error) {
                change((turn) =>
                    error instanceof ApiClientError
                        ? { ...turn, state: 'over', refused: error }
                        : finish(turn, 'interrupted'),
                );
            } finally {
                if (running.current === controller) {
                    running.current = null;
                    setAsking(false);
                }
            }
            return answered || controller.signal.aborted;
        },
        [farmSlug, t],
    );

    const abort = useCallback(() => {
        running.current?.abort();
        running.current = null;
        setAsking(false);
    }, []);
    /** What has been written so far stays, and is said to be stopped. */
    const stop = useCallback(() => {
        abort();
        setTurns((all) => all.map((turn) => (turn.state === 'over' ? turn : { ...turn, state: 'over', failed: 'stopped' })));
    }, [abort]);
    const startAgain = useCallback(() => {
        abort();
        conversationId.current = undefined;
        setTurns([]);
    }, [abort]);

    const markOpened = useCallback((turnId: string, form: string) => {
        setTurns((all) =>
            all.map((turn) => (turn.id === turnId ? { ...turn, opened: [...(turn.opened ?? []), form] } : turn)),
        );
    }, []);

    return { turns, asking, ask, stop, startAgain, markOpened };
}
