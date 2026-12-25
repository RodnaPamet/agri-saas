'use client';

/**
 * The assistant's conversations (#3903). Whether its panel is open is apart, in
 * `panel-state.ts`.
 *
 * Kept at module level so they outlive the panel: it is taken off the page on
 * `/account` and when it is closed, and an answer goes on arriving meanwhile.
 * Kept by person AND farm, and never on disk: the answers are the farm's
 * records in words. Signing out loads the page anew, which clears them.
 */
import { useSyncExternalStore } from 'react';

import type { PageContext } from '@/app-layer/schemas/assistant';

import { NO_ANSWER_YET, askAssistant, type AssistantAnswer } from './stream-client';

/** Whose conversation it is. */
export interface AssistantOwner {
    readonly userId: string;
    readonly tenantSlug: string;
}

export interface AssistantTurn {
    /** For the list's keys only. */
    readonly id: number;
    readonly question: string;
    /** Where it was asked from. «Опитай отново» means that page, not the one open now. */
    readonly pageContext?: PageContext;
    readonly answer: AssistantAnswer;
}

interface Conversation {
    readonly turns: readonly AssistantTurn[];
    /** The next question, as far as it is typed. */
    readonly draft: string;
    /** The server's id. None until its first answer begins. */
    readonly conversationId?: string;
    readonly stop?: () => void;
}

const NOTHING_SAID: Conversation = { turns: [], draft: '' };

const conversations = new Map<string, Conversation>();
let lastTurnId = 0;

const listeners = new Set<() => void>();
const changed = (): void => listeners.forEach((listener) => listener());

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

const whenAnswered = new Set<(key: string, answer: AssistantAnswer) => void>();

const keyOf = (owner: AssistantOwner): string => `${owner.userId} ${owner.tenantSlug}`;

function change(key: string, by: Partial<Conversation>): void {
    conversations.set(key, { ...(conversations.get(key) ?? NOTHING_SAID), ...by });
    changed();
}

function changeAnswer(key: string, id: number, answer: AssistantAnswer): void {
    const { turns } = conversations.get(key) ?? NOTHING_SAID;
    change(key, { turns: turns.map((turn) => (turn.id === id ? { ...turn, answer } : turn)) });
}

/** What was asked and answered, oldest first. */
export function turnsOf(owner: AssistantOwner): readonly AssistantTurn[] {
    return (conversations.get(keyOf(owner)) ?? NOTHING_SAID).turns;
}

/** Only the last answer can still be arriving. */
export function isAnswering(turns: readonly AssistantTurn[]): boolean {
    return turns.at(-1)?.answer.status === 'running';
}

/** Ask. False when there is nothing to ask, or an answer is still arriving. */
export function askQuestion(owner: AssistantOwner, text: string, pageContext?: PageContext): boolean {
    const key = keyOf(owner);
    const question = text.trim();
    const before = conversations.get(key) ?? NOTHING_SAID;
    if (question === '' || isAnswering(before.turns)) return false;

    const id = ++lastTurnId;
    change(key, {
        turns: [...before.turns, { id, question, pageContext, answer: NO_ANSWER_YET }],
        stop: askAssistant(
            { tenantSlug: owner.tenantSlug, question, conversationId: before.conversationId, pageContext },
            {
                onConversation: (conversationId) => change(key, { conversationId }),
                onAnswer: (answer) => {
                    changeAnswer(key, id, answer);
                    if (answer.status === 'done') [...whenAnswered].forEach((listener) => listener(key, answer));
                },
            },
        ),
    });
    return true;
}

/** «Спри»: what has arrived stays. */
export function stopAnswer(owner: AssistantOwner): void {
    const key = keyOf(owner);
    const { turns, stop } = conversations.get(key) ?? NOTHING_SAID;
    const last = turns.at(-1);
    if (!last || !isAnswering(turns)) return;
    stop?.();
    changeAnswer(key, last.id, { ...last.answer, status: 'stopped' });
}

/** «Нов разговор»: nothing of the old one stays or arrives. The next question does. */
export function startNewConversation(owner: AssistantOwner): void {
    const key = keyOf(owner);
    const { stop, draft } = conversations.get(key) ?? NOTHING_SAID;
    stop?.();
    conversations.set(key, { ...NOTHING_SAID, draft });
    changed();
}

export function draftOf(owner: AssistantOwner): string {
    return (conversations.get(keyOf(owner)) ?? NOTHING_SAID).draft;
}

export function setDraft(owner: AssistantOwner, draft: string): void {
    change(keyOf(owner), { draft });
}

/**
 * Hear of each answer of this conversation as it is completed. An event and
 * not a state, so whoever comes later, or draws the answer again, hears nothing.
 */
export function onAnswered(owner: AssistantOwner, listener: (answer: AssistantAnswer) => void): () => void {
    const mine = keyOf(owner);
    const hear = (key: string, answer: AssistantAnswer): void => {
        if (key === mine) listener(answer);
    };
    whenAnswered.add(hear);
    return () => {
        whenAnswered.delete(hear);
    };
}

export function useAssistantTurns(owner: AssistantOwner): readonly AssistantTurn[] {
    return useSyncExternalStore(
        subscribe,
        () => turnsOf(owner),
        () => NOTHING_SAID.turns,
    );
}

export function useAssistantDraft(owner: AssistantOwner): string {
    return useSyncExternalStore(
        subscribe,
        () => draftOf(owner),
        () => NOTHING_SAID.draft,
    );
}
