'use client';

/**
 * The noun a table counts («4 задачи», «Няма намерени задачи.»), in the
 * viewer's language.
 *
 * `resourceName` takes a plain function, so several lists passed English words
 * straight in and a Bulgarian reader met "tasks" in a Bulgarian sentence
 * (#3879). A screen with its own wording may still pass its own function.
 */
import { useCallback } from 'react';
import { useTranslations } from 'next-intl';

export type TableNoun = 'tasks' | 'links' | 'entries' | 'articles';

export function useTableNoun(noun: TableNoun): (plural: boolean) => string {
    const t = useTranslations('ui.table.nouns');
    return useCallback((plural: boolean) => t(`${noun}.${plural ? 'many' : 'one'}`), [t, noun]);
}
