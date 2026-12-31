'use client';

/**
 * Pieces of a lot trace shown in both places it is read: the lot window and the
 * full trace page. The words are `trace-statements`', which the files use too.
 */
import { useCallback, useMemo } from 'react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/cn';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import type { TraceLotResult } from '@/lib/inventory/trace-contract';
import {
    documentsStatements,
    gapStatements,
    headWords,
    inWords,
    linkWords,
    traceStatements,
    type TraceSay,
    type TraceStatement,
    type TraceTone,
} from '@/lib/inventory/trace-statements';

export function useTraceSay(): TraceSay {
    const t = useTranslations('inventory');
    return useCallback((key, params) => t(key, params), [t]);
}

/** A link's kind in words, with how a harvest's input came to be linked. */
export function useLinkLabel(): (link: { type: string; origin?: string | null }) => string {
    const say = useTraceSay();
    return useCallback((link) => linkWords(link, say), [say]);
}

const TONE: Record<TraceTone, string> = {
    warning: 'text-content-warning',
    plain: 'text-content-default',
    note: 'text-content-muted',
};

function Statement({ statement: s, idPrefix }: { statement: TraceStatement; idPrefix: string }) {
    const say = useTraceSay();
    const role = s.tone === 'warning' ? 'note' : undefined;
    const more = s.more ? say('traceMoreNotShown', { count: String(s.more) }) : null;
    if (!s.items) {
        return (
            <p role={role} id={`${idPrefix}-${s.id}`} className={cn('text-sm', TONE[s.tone])}>
                {[inWords(s, say), more].filter(Boolean).join(' ')}
            </p>
        );
    }
    return (
        <div role={role} id={`${idPrefix}-${s.id}`} className={cn('space-y-tight text-sm', TONE[s.tone])}>
            <p>{headWords(s, say)}</p>
            <ul className="list-disc space-y-tight pl-5">
                {s.items.map((item) => <li key={item.id}>{inWords(item, say)}</li>)}
                {more && <li>{more}</li>}
                {(s.also ?? []).map((key) => <li key={key}>{say(key)}</li>)}
            </ul>
        </div>
    );
}

/** Everything said about the trace as a whole, the warnings first. */
export function TraceStatements({ trace, idPrefix }: { trace: TraceLotResult; idPrefix: string }) {
    const say = useTraceSay();
    const { formatDate } = useDateFormat();
    const statements = useMemo(
        () => traceStatements(trace, { formatDate, lotNotFound: say('traceLotNotFound'), documentNames: true }),
        [trace, formatDate, say],
    );
    return <>{statements.map((s) => <Statement key={s.id} statement={s} idPrefix={idPrefix} />)}</>;
}

/**
 * What the lot lists cannot show, and the linked files, for the lot window. `max` keeps the window
 * short; what it leaves out is counted, never dropped in silence.
 */
export function TraceUseGaps({ trace, idPrefix, max }: { trace: TraceLotResult; idPrefix: string; max?: number }) {
    const say = useTraceSay();
    const { formatDate } = useDateFormat();
    const wording = { formatDate, lotNotFound: say('traceLotNotFound'), max, documentNames: true };
    const statements = [...gapStatements(trace, wording), ...documentsStatements(trace, wording)];
    return <>{statements.map((s) => <Statement key={s.id} statement={s} idPrefix={idPrefix} />)}</>;
}
