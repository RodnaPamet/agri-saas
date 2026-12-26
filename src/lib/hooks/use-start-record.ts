'use client';

import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useToast } from '@/components/ui/hooks';

/**
 * The saved record a start is about, on a page that lists such records.
 *
 * Taken from the rows the page has already loaded, and read on its own when it
 * is not among them: the list is filtered, and it is cut at a number of rows,
 * so a record that exists may well be missing from it. When it cannot be read
 * either, the person is told and `onMissing` is called.
 */
export function useStartRecord<T extends { id: string }>({
    id,
    rows,
    url,
    inside,
    onMissing,
}: {
    /** Undefined while no start names a record. */
    id: string | undefined;
    rows: readonly T[];
    /** Where the record is read: its own address, or the whole list's when it has none. */
    url: (id: string) => string;
    /** The name the answer keeps its list under, or its lists, when they are not the whole answer. */
    inside?: string | readonly string[];
    onMissing: () => void;
}): T | null {
    const t = useTranslations('common');
    const { error: sayError } = useToast();
    const listed = id === undefined ? undefined : rows.find((row) => row.id === id);
    const address = id === undefined ? null : url(id);
    const query = useQuery<T>({
        queryKey: ['form-start-record', address, id],
        queryFn: async () => {
            const res = await fetch(address ?? '');
            if (!res.ok) throw new Error('Failed to load the record');
            const answer = await res.json();
            const body: T | T[] =
                inside === undefined ? answer : [inside].flat().flatMap((name) => answer?.[name] ?? []);
            const record = Array.isArray(body) ? body.find((row) => row.id === id) : body;
            if (record === undefined) throw new Error('The record is gone');
            return record;
        },
        enabled: address !== null && listed === undefined,
        retry: 1,
    });
    const missing = id !== undefined && listed === undefined && query.isError;
    useEffect(() => {
        if (!missing) return;
        sayError(t('startRecordMissing'));
        onMissing();
    }, [missing, onMissing, sayError, t]);
    return listed ?? (id === undefined ? null : (query.data ?? null));
}
