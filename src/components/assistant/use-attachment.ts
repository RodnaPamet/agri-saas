'use client';

/**
 * A file attached in the conversation (#3898; owner, 2026-12-25: the AI
 * recognises it, buttons when it is not sure).
 *
 * Field boundaries, tables and office files are known by their type and nobody
 * is asked. A photo or a PDF goes to the server for one word. Recognising saves
 * nothing, and neither does this: each form keeps its own button.
 */
import { useCallback, useRef, useState } from 'react';
import { sendPhotoHint, type PhotoHintView } from '@/components/ag/photo-hint-dialog';
import type { Refused } from '@/components/assistant/RefusalNotice';
import { apiGet, readRefusal } from '@/lib/api-client';
import { readDailyForm, type DailyValues } from '@/lib/assistant/daily-forms';
import { downscalePhoto } from '@/lib/image/downscale-photo';

export type AttachedForm = 'invoice' | 'delivery' | 'soil' | 'plant' | 'document' | 'boundaries' | 'table';
const ANSWERED: readonly AttachedForm[] = ['invoice', 'delivery', 'soil', 'plant', 'document'];

export type AttachmentStep =
    | { readonly kind: 'recognising' }
    /** What it was taken for, or null. The person is asked then, and before an invoice is kept. */
    | { readonly kind: 'known'; readonly taken: AttachedForm | null }
    | { readonly kind: 'reading' }
    | {
          readonly kind: 'lines';
          readonly lines: readonly DailyValues<'cost'>[];
          /** Some of the invoice's lines are not among them. */
          readonly leftOut: boolean;
          readonly warnings: readonly PaperWarning[];
      }
    | { readonly kind: 'goods'; readonly goods: readonly DailyValues<'stock_receipt'>[]; readonly warnings: readonly PaperWarning[] }
    | { readonly kind: 'hint'; readonly hint: PhotoHintView }
    /** `soil` goes on to the block's parcels: a report belongs to one of them. */
    | { readonly kind: 'blocks'; readonly of: 'boundaries' | 'soil'; readonly blocks: readonly { id: string; name: string }[] }
    | { readonly kind: 'parcels'; readonly parcels: readonly { id: string; name: string }[] }
    /** Not one of the pictures that can be read. */
    | { readonly kind: 'unreadable' }
    | { readonly kind: 'too-large' }
    /** The server's refusal, or null when none came. */
    | { readonly kind: 'failed'; readonly refused: Refused | null };

/** What the server says of the paper as a whole; the words are here. */
export interface PaperWarning {
    readonly code: string;
    readonly params?: Readonly<Record<string, number>>;
}

export interface Attachment {
    readonly id: string;
    /** As it was attached, for «Документи». */
    readonly file: File;
    /** The same made smaller, for what is read: a phone's photo is larger than the server takes. */
    readonly small: File;
    readonly forms: readonly AttachedForm[];
    readonly step: AttachmentStep;
    /** The lines already opened, as `invoice:0`, so the same one is not saved twice. */
    readonly opened: readonly string[];
}

/** The largest file the server reads (`FILE_KIND_MAX_BYTES`), and photo of a plant (`PHOTO_HINT_MAX_BYTES`). */
export const MAX_READ_MB = 10;
export const MAX_PHOTO_MB = 8;
const tooLarge = (file: File, form?: AttachedForm) =>
    file.size > (form === 'plant' ? MAX_PHOTO_MB : MAX_READ_MB) * 1024 * 1024;

/** What an iPhone takes. Safari can turn it into a JPEG, and the server reads none. */
const isHeic = (file: File) => /\.(heic|heif)$/i.test(file.name) || /^image\/hei[cf]/.test(file.type);

/** What can be attached. No HEIC in it, so an iPhone gives a JPEG by itself. */
export const ACCEPTED =
    'image/jpeg,image/png,image/webp,application/pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.kml,.kmz,.geojson,.json,.zip';

/** What a file can be by its type alone. */
export function possibleForms(file: File): readonly AttachedForm[] {
    // «Документи» does not take the first three.
    if (/\.(kml|kmz|geojson)$/i.test(file.name)) return ['boundaries'];
    if (/\.(json|zip)$/i.test(file.name)) return ['boundaries', 'document'];
    if (/^image\/(jpeg|png|webp)$/.test(file.type)) return ['invoice', 'delivery', 'soil', 'plant', 'document'];
    // An old .xls is not one the table page can read (#3899).
    if (/\.(xlsx|csv)$/i.test(file.name)) return ['table', 'document'];
    if (file.type === 'application/pdf') return ['invoice', 'delivery', 'soil', 'document'];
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

/** One sentence says all of these: lines of the invoice are missing here. */
const LINES_LEFT_OUT: readonly string[] = [
    'INVOICE_LINES_TRUNCATED',
    'INVOICE_LINES_UNREADABLE',
    'INVOICE_LINE_FOREIGN_CURRENCY',
    'INVOICE_LINE_AMOUNT_UNREADABLE',
];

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

/** `mayUse` says which of the forms this person has on this farm. */
export function useAttachment(
    farmSlug: string,
    ensure: () => Promise<boolean>,
    mayUse: (form: AttachedForm) => boolean = () => true,
) {
    const [attachment, setAttachment] = useState<Attachment | null>(null);
    const current = useRef<string | null>(null);
    /**
     * What was already read, so the lines opened stay marked, and the farm's
     * copy of the invoice: a second reading would keep a second one.
     */
    const scan = useRef<{ id: string; fileId?: string; invoice?: AttachmentStep; delivery?: AttachmentStep } | null>(null);
    const farm = `/api/t/${farmSlug}`;

    /** Only while the same file is still there: an answer can come late. */
    const step = useCallback((id: string, to: AttachmentStep, more?: Partial<Attachment>) => {
        setAttachment((now) => (now?.id === id ? { ...now, ...more, step: to } : now));
    }, []);

    const remove = useCallback(() => {
        current.current = null;
        setAttachment(null);
    }, []);

    /** Reads what the form needs. «Документи» and «От таблица» need nothing: their pages take the file. */
    const prepare = useCallback(
        async (id: string, file: File, form: AttachedForm) => {
            if (form === 'boundaries' || form === 'soil') {
                if (tooLarge(file)) return step(id, { kind: 'too-large' });
                step(id, { kind: 'reading' });
                try {
                    const blocks = await apiGet<{ id: string; name: string }[]>(`${farm}/locations?kind=FIELD`);
                    step(id, { kind: 'blocks', of: form, blocks });
                } catch {
                    step(id, { kind: 'failed', refused: null });
                }
                return;
            }
            if (form === 'document' || form === 'table') return;
            const before = scan.current?.id === id ? scan.current : null;
            const already = form === 'plant' ? undefined : before?.[form];
            if (already) return step(id, already);
            if (tooLarge(file, form)) return step(id, { kind: 'too-large' });
            if (!(await ensure())) return;
            step(id, { kind: 'reading' });
            if (form === 'plant') {
                const outcome = await sendPhotoHint(farmSlug, `${farm}/photo-hint`, file);
                step(id, outcome.kind === 'shown' ? { kind: 'hint', hint: outcome.hint } : { kind: 'failed', refused: outcome.refused ?? null });
                return;
            }
            try {
                const body = new FormData();
                if (form === 'invoice' && before?.fileId) body.append('fileId', before.fileId);
                else body.append('file', file);
                const res = await fetch(`${farm}/${form === 'invoice' ? 'grain/costs/invoice-scan' : 'inventory/note-scan'}`, {
                    method: 'POST',
                    body,
                    signal: AbortSignal.timeout(120_000),
                });
                if (!res.ok) {
                    const refused = await readRefusal(res);
                    // Kept, though it could not be read: the next try reads that one.
                    if (refused.params?.invoiceFileId) scan.current = { ...before, id, fileId: String(refused.params.invoiceFileId) };
                    return step(id, { kind: 'failed', refused });
                }
                const read = (await res.json()) as { lines?: unknown[] };
                let found: AttachmentStep;
                if (form === 'delivery') found = { kind: 'goods', ...goodsOf(read) };
                else {
                    const lines = linesOf(read);
                    const said = warningsOf(read);
                    const warnings = said.filter(({ code }) => !LINES_LEFT_OUT.includes(code));
                    const leftOut = warnings.length < said.length || lines.length < (read.lines?.length ?? 0);
                    found = { kind: 'lines', lines, leftOut, warnings };
                }
                scan.current = { ...before, id, [form]: found };
                step(id, found);
            } catch {
                step(id, { kind: 'failed', refused: null });
            }
        },
        [ensure, farm, farmSlug, step],
    );

    const take = useCallback(
        async (file: File, words: string): Promise<AttachedForm | null> => {
            const id = crypto.randomUUID();
            current.current = id;
            setAttachment({ id, file, small: file, forms: [], step: { kind: 'recognising' }, opened: [] });
            const small = await downscalePhoto(file);
            const heic = isHeic(file);
            if (heic && isHeic(small)) {
                step(id, { kind: 'unreadable' });
                return null;
            }
            const possible = possibleForms(small);
            const forms = possible.filter(mayUse);
            const certain = possible[0] === 'boundaries' || possible[0] === 'table' || possible.length === 1;
            const known = certain ? (forms[0] ?? null) : null;
            const ask = known === null && forms.length > 0 && !tooLarge(small);
            step(id, ask ? { kind: 'recognising' } : { kind: 'known', taken: known }, {
                small,
                forms,
                // «Документи» does not take a HEIC either.
                ...(heic ? { file: small } : {}),
            });
            let taken = known;
            if (ask && (await ensure())) {
                try {
                    const body = new FormData();
                    body.append('file', small);
                    body.append('words', words.slice(0, 500));
                    const res = await fetch(`${farm}/assistant/file-kind`, {
                        method: 'POST',
                        body,
                        signal: AbortSignal.timeout(60_000),
                    });
                    if (res.ok) {
                        const answer = (await res.json()) as { kind: string; opens: string[] };
                        const opens = ANSWERED.filter((form) => answer.opens.includes(form) && mayUse(form));
                        taken = opens.find((form) => form === answer.kind) ?? null;
                        step(id, { kind: 'known', taken }, { forms: opens });
                    }
                } catch {
                    // Not recognised: they know what they attached.
                }
            }
            if (current.current !== id) return null;
            // Reading an invoice keeps it on the farm, so that waits for a press
            // (owner, 2026-12-25).
            if (taken === null || taken === 'invoice') step(id, { kind: 'known', taken });
            else await prepare(id, small, taken);
            return current.current === id ? taken : null;
        },
        [ensure, farm, mayUse, prepare, step],
    );

    const choose = useCallback(
        async (form: AttachedForm) => {
            if (attachment) await prepare(attachment.id, attachment.small, form);
        },
        [attachment, prepare],
    );

    /** A soil report's block: which of its parcels. */
    const parcelsOf = useCallback(
        async (blockId: string) => {
            const id = current.current;
            if (id === null) return;
            step(id, { kind: 'reading' });
            try {
                const { parcels } = await apiGet<{ parcels: { id: string; name: string; displayName?: string | null }[] }>(
                    // Only the names are used: the outlines as light as they come.
                    `${farm}/locations/${blockId}/parcels?simplify=0.01`,
                );
                step(id, { kind: 'parcels', parcels: parcels.map((p) => ({ id: p.id, name: p.displayName?.trim() || p.name })) });
            } catch {
                step(id, { kind: 'failed', refused: null });
            }
        },
        [farm, step],
    );

    /** Not taken where it goes by itself: the person presses the button. */
    const hold = useCallback(() => {
        if (current.current !== null) step(current.current, { kind: 'known', taken: null });
    }, [step]);
    const markOpened = useCallback((line: string) => {
        setAttachment((now) => (now ? { ...now, opened: [...now.opened, line] } : now));
    }, []);

    return { attachment, take, choose, parcelsOf, hold, markOpened, remove };
}
