'use client';

/**
 * One table on its way in (#3899): read by the server, corrected by the
 * person, saved a few rows at a time.
 *
 * The rows that were saved are remembered here and never sent twice; and if
 * the page is lost in the middle, the same file read again answers `already`
 * for them.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import type { SavedTableRow } from '@/app-layer/usecases/table-save';
import type { TableRead, TableRow } from '@/app-layer/usecases/table-read';
import { ApiClientError, apiPost, parseApiError } from '@/lib/api-client';
import type { TableKind } from '@/lib/tables/columns';

export interface Choices {
    kind?: TableKind;
    columns?: Record<string, number>;
    dayOrder?: 'DMY' | 'MDY';
    category?: string;
}

export interface TableImportText {
    /** Saving stopped. */
    unsaved: string;
    /** No answer to the reading. */
    unread: string;
}

/** `TABLE_ROWS_PER_SAVE` on the server. */
const ROWS_PER_SAVE = 25;
/** What the server asks for after too many requests, when it does not say. */
const WAIT_SECONDS = 20;

export function useTableImport(tenantSlug: string, text: TableImportText) {
    const [file, setFile] = useState<File | null>(null);
    const [choices, setChoices] = useState<Choices>({});
    const [table, setTable] = useState<TableRead | null>(null);
    const [off, setOff] = useState<ReadonlySet<number>>(new Set());
    const [results, setResults] = useState<ReadonlyMap<string, SavedTableRow>>(new Map());
    const [busy, setBusy] = useState<'reading' | 'saving' | null>(null);
    const [error, setError] = useState<string | null>(null);
    const latest = useRef(0);

    const read = useCallback(
        async (of: File, said: Choices) => {
            const turn = (latest.current += 1);
            setBusy('reading');
            setError(null);
            try {
                const form = new FormData();
                form.set('file', of);
                form.set('choices', JSON.stringify(said));
                const res = await fetch(`/api/t/${tenantSlug}/tables/read`, { method: 'POST', body: form });
                const refused = res.ok ? null : ((await parseApiError(res)).message ?? text.unread);
                const next = refused === null ? ((await res.json()) as TableRead) : null;
                // A slower answer to an older choice says nothing any more.
                if (turn !== latest.current) return;
                if (next === null) return setError(refused);
                setTable(next);
                setOff(new Set(next.rows.filter((row) => row.hint === 'IN_COSTS').map((row) => row.line)));
            } catch {
                if (turn === latest.current) setError(text.unread);
            } finally {
                if (turn === latest.current) setBusy(null);
            }
        },
        [tenantSlug, text.unread],
    );

    const choose = useCallback(
        (chosen: File) => {
            setFile(chosen);
            setChoices({});
            setTable(null);
            setResults(new Map());
            void read(chosen, {});
        },
        [read],
    );

    const change = useCallback(
        (said: Partial<Choices>) => {
            if (!file) return;
            const next = { ...choices, ...said };
            setChoices(next);
            void read(file, next);
        },
        [file, choices, read],
    );

    const toggle = useCallback((line: number) => {
        setOff((now) => {
            const next = new Set(now);
            if (!next.delete(line)) next.add(line);
            return next;
        });
    }, []);

    /** Ready, switched on, and not in the books yet. A refused row is tried again. */
    const waiting = useMemo(
        () =>
            (table?.rows ?? []).filter(
                (row): row is TableRow & { save: NonNullable<TableRow['save']> } =>
                    row.save !== null && !off.has(row.line) && !isDone(results.get(row.save.key)),
            ),
        [table, off, results],
    );

    const save = useCallback(async () => {
        if (!table) return;
        setBusy('saving');
        setError(null);
        try {
            for (let from = 0; from < waiting.length; from += ROWS_PER_SAVE) {
                const rows = waiting.slice(from, from + ROWS_PER_SAVE).map((row) => row.save);
                const answer = await patiently(() =>
                    apiPost<{ rows: SavedTableRow[] }>(`/api/t/${tenantSlug}/tables/save`, { kind: table.kind, rows }),
                );
                setResults((now) => new Map([...now, ...answer.rows.map((row) => [row.key, row] as const)]));
            }
        } catch {
            // It may or may not have been saved. The same rows go again under
            // the same keys, so either is safe.
            setError(text.unsaved);
        } finally {
            setBusy(null);
        }
    }, [table, waiting, tenantSlug, text.unsaved]);

    return { file, choices, table, off, results, waiting, busy, error, choose, change, toggle, save };
}

export function isDone(result: SavedTableRow | undefined): boolean {
    return result !== undefined && result.result !== 'refused';
}

/** A long table is many requests: when the server says to wait, it waits, once for each. */
async function patiently<T>(send: () => Promise<T>): Promise<T> {
    try {
        return await send();
    } catch (error) {
        if (!(error instanceof ApiClientError) || error.status !== 429) throw error;
        await new Promise((resolve) => setTimeout(resolve, (error.retryAfterSeconds ?? WAIT_SECONDS) * 1000));
        return send();
    }
}
