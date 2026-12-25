'use client';

/**
 * A file attached in the conversation (#3898; owner, 2026-12-25: the AI
 * recognises it, buttons when it is not sure).
 *
 * Field boundaries and office files are known by their type and nobody is
 * asked. A photo or a PDF goes to the server for one word. Recognising saves
 * nothing, and neither does this: each form keeps its own button.
 */
import { useCallback, useRef, useState } from 'react';
import { sendPhotoHint, type PhotoHintView } from '@/components/ag/photo-hint-dialog';
import { apiGet, parseApiError } from '@/lib/api-client';
import { readDailyForm, type DailyValues } from '@/lib/assistant/daily-forms';

export type AttachedForm = 'invoice' | 'delivery' | 'plant' | 'document' | 'boundaries';
const ANSWERED: readonly AttachedForm[] = ['invoice', 'delivery', 'plant', 'document'];

export type AttachmentStep =
    | { readonly kind: 'recognising' }
    /** What it was taken for, or null: the person is asked. */
    | { readonly kind: 'known'; readonly taken: AttachedForm | null }
    | { readonly kind: 'reading' }
    | { readonly kind: 'lines'; readonly lines: readonly DailyValues<'cost'>[]; readonly warnings: readonly PaperWarning[] }
    | { readonly kind: 'goods'; readonly goods: readonly DailyValues<'stock_receipt'>[]; readonly warnings: readonly PaperWarning[] }
    | { readonly kind: 'hint'; readonly hint: PhotoHintView }
    | { readonly kind: 'blocks'; readonly blocks: readonly { id: string; name: string }[] }
    /** The server's sentence, or null when it sent none. */
    | { readonly kind: 'failed'; readonly message: string | null };

/** What the server says of the paper as a whole; the words are here. */
export interface PaperWarning {
    readonly code: string;
    readonly params?: Readonly<Record<string, number>>;
}

export interface Attachment {
    readonly id: string;
    readonly file: File;
    readonly forms: readonly AttachedForm[];
    readonly step: AttachmentStep;
}

/** What the server looks at (`FILE_KIND_MAX_BYTES`). A larger file is asked about. */
const MAX_BYTES = 10 * 1024 * 1024;

/** What a file can be by its type alone. */
export function possibleForms(file: File): readonly AttachedForm[] {
    if (/\.(kml|kmz|geojson|json|zip)$/i.test(file.name)) return ['boundaries', 'document'];
    if (/^image\/(jpeg|png|webp)$/.test(file.type)) return ['invoice', 'delivery', 'plant', 'document'];
    if (file.type === 'application/pdf') return ['invoice', 'delivery', 'document'];
    return ['document'];
}

/** The lines of an invoice as the expense form takes them. A line that does not read is left out. */
export function linesOf(body: unknown): DailyValues<'cost'>[] {
    const lines = (body as { lines?: unknown } | null)?.lines;
    if (!Array.isArray(lines)) return [];
    return lines.flatMap((line: Record<string, unknown>) => {
        const said = Object.fromEntries(
            ['category', 'amount', 'incurredOn', 'supplier', 'description', 'commodityCanonical', 'invoiceFileId']
                .map((field) => [field, line[field]] as const)
                .filter(([, value]) => value !== null && value !== undefined && value !== ''),
        );
        const read = readDailyForm('cost', { ...said, ...(said.amount === undefined ? {} : { amount: Number(said.amount) }) });
        return read === null ? [] : [read];
    });
}

function warningsOf(body: unknown): PaperWarning[] {
    const warnings = (body as { warnings?: unknown } | null)?.warnings;
    return Array.isArray(warnings) ? (warnings as PaperWarning[]) : [];
}

/** The goods of a delivery note as «Нова доставка» takes them. */
export function goodsOf(body: unknown): { goods: DailyValues<'stock_receipt'>[]; warnings: PaperWarning[] } {
    const { lines, inCosts } = (body ?? {}) as { lines?: unknown; inCosts?: unknown };
    const recorded = new Set(Array.isArray(inCosts) ? inCosts : []);
    return {
        goods: (Array.isArray(lines) ? lines : []).flatMap(
            (line, i) => readDailyForm('stock_receipt', recorded.has(i) ? { ...(line as object), inCosts: true } : line) ?? [],
        ),
        warnings: warningsOf(body),
    };
}

export function useAttachment(farmSlug: string, ensure: () => Promise<boolean>) {
    const [attachment, setAttachment] = useState<Attachment | null>(null);
    const current = useRef<string | null>(null);
    const farm = `/api/t/${farmSlug}`;

    /** Only while the same file is still there: an answer can come late. */
    const step = useCallback((id: string, to: AttachmentStep, forms?: readonly AttachedForm[]) => {
        setAttachment((now) => (now?.id === id ? { ...now, step: to, forms: forms ?? now.forms } : now));
    }, []);

    const remove = useCallback(() => {
        current.current = null;
        setAttachment(null);
    }, []);

    /** Reads what the form needs. «Документи» needs nothing: its page takes the file. */
    const prepare = useCallback(
        async (id: string, file: File, form: AttachedForm) => {
            if (form === 'boundaries') {
                step(id, { kind: 'reading' });
                try {
                    const blocks = await apiGet<{ id: string; name: string }[]>(`${farm}/locations`);
                    step(id, { kind: 'blocks', blocks });
                } catch {
                    step(id, { kind: 'failed', message: null });
                }
                return;
            }
            if (form === 'document' || !(await ensure())) return;
            step(id, { kind: 'reading' });
            if (form === 'plant') {
                const outcome = await sendPhotoHint(farmSlug, `${farm}/photo-hint`, file);
                step(id, outcome.kind === 'shown' ? { kind: 'hint', hint: outcome.hint } : { kind: 'failed', message: outcome.message });
                return;
            }
            try {
                const body = new FormData();
                body.append('file', file);
                const res = await fetch(`${farm}/${form === 'invoice' ? 'grain/costs/invoice-scan' : 'inventory/note-scan'}`, {
                    method: 'POST',
                    body,
                    signal: AbortSignal.timeout(120_000),
                });
                if (!res.ok) return step(id, { kind: 'failed', message: (await parseApiError(res)).message });
                const read: unknown = await res.json();
                step(id, form === 'invoice' ? { kind: 'lines', lines: linesOf(read), warnings: warningsOf(read) } : { kind: 'goods', ...goodsOf(read) });
            } catch {
                step(id, { kind: 'failed', message: null });
            }
        },
        [ensure, farm, farmSlug, step],
    );

    const take = useCallback(
        async (file: File, words: string): Promise<AttachedForm | null> => {
            const id = crypto.randomUUID();
            current.current = id;
            const possible = possibleForms(file);
            const known = possible[0] === 'boundaries' || possible.length === 1 ? possible[0] : null;
            const ask = known === null && file.size <= MAX_BYTES;
            setAttachment({ id, file, forms: possible, step: ask ? { kind: 'recognising' } : { kind: 'known', taken: known } });
            let taken = known;
            if (ask && (await ensure())) {
                try {
                    const body = new FormData();
                    body.append('file', file);
                    body.append('words', words.slice(0, 500));
                    const res = await fetch(`${farm}/assistant/file-kind`, {
                        method: 'POST',
                        body,
                        signal: AbortSignal.timeout(60_000),
                    });
                    if (res.ok) {
                        const answer = (await res.json()) as { kind: string; opens: string[] };
                        const opens = ANSWERED.filter((form) => answer.opens.includes(form));
                        taken = opens.find((form) => form === answer.kind) ?? null;
                        step(id, { kind: 'known', taken }, opens.length > 0 ? opens : possible);
                    }
                } catch {
                    // Not recognised: they know what they attached.
                }
            }
            if (current.current !== id) return null;
            if (taken === null) step(id, { kind: 'known', taken: null });
            else await prepare(id, file, taken);
            return current.current === id ? taken : null;
        },
        [ensure, farm, prepare, step],
    );

    const choose = useCallback(
        async (form: AttachedForm) => {
            if (attachment) await prepare(attachment.id, attachment.file, form);
        },
        [attachment, prepare],
    );

    return { attachment, take, choose, remove };
}
