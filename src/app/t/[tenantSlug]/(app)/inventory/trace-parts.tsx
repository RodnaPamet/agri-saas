'use client';

/**
 * Pieces of a lot trace shown in both places it is read: the lot window and the
 * full trace page.
 */
import { useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { lotCodesOf, type TraceLotResult, type TraceUnharvestedUse } from '@/lib/inventory/trace-contract';

/**
 * A link's kind in words, with how a harvest's input came to be linked: by its
 * field, named by a person, or not recorded which. A server that does not say
 * adds nothing.
 */
export function useLinkLabel(): (link: { type: string; origin?: string | null }) => string {
    const t = useTranslations('inventory');
    return useCallback(
        (link) => {
            const kinds: Record<string, string> = {
                DERIVATION: t('traceLinkType.DERIVATION'),
                MERGE: t('traceLinkType.MERGE'),
                SPLIT: t('traceLinkType.SPLIT'),
            };
            const kind = kinds[link.type] ?? link.type;
            if (link.type !== 'DERIVATION' || !link.origin) return kind;
            const origins: Record<string, string> = {
                FIELD: t('traceOrigin.FIELD'),
                NAMED: t('traceOrigin.NAMED'),
            };
            return `${kind} · ${origins[link.origin] ?? t('traceOrigin.NOT_RECORDED')}`;
        },
        [t],
    );
}

/**
 * What the lot lists cannot show: stock that went onto a field and may be in no
 * listed harvest, and stock used while the journal was off. A server that does
 * not say which uses are open is unknown, and said so. `max` keeps the lot
 * window short; what it leaves out is counted, never dropped in silence.
 */
const productsOf = (sprays: readonly { product: string }[]) => [...new Set(sprays.map((spray) => spray.product))].join(', ');

export function TraceUseGaps({ trace, idPrefix, max }: { trace: TraceLotResult; idPrefix: string; max?: number }) {
    const t = useTranslations('inventory');
    const { formatDate } = useDateFormat();
    const uses = trace.unharvestedUses ?? [];
    const withoutEntry = [trace.root, ...trace.ancestors, ...trace.descendants].flatMap((n) => {
        const fields = n.fields.filter((f) => f.usedWithoutJournalEntry).map((f) => f.name);
        return fields.length > 0 ? [{ id: n.id, code: n.lotCode, fields: fields.join(', ') }] : [];
    });
    const codes = lotCodesOf(trace);
    const shownUses = uses.slice(0, max);
    const shownWithoutEntry = withoutEntry.slice(0, max);
    const more = (all: number, shown: number) =>
        all > shown ? <li>{t('traceMoreNotShown', { count: String(all - shown) })}</li> : null;
    const sentenceOf = (u: TraceUnharvestedUse) =>
        u.harvestedSince
            ? 'traceUseHarvestNotLinked'
            : u.harvestedSameDay
              ? 'traceUseSameDayHarvest'
              : 'traceUseNoHarvest';
    const early = [...(trace.earlyHarvests ?? []), ...(trace.unclearHarvests ?? []).map((h) => ({ ...h, from: null, periodUnknown: true }))];
    return (
        <>
            {early.length > 0 && (
                <div role="note" id={`${idPrefix}-early-harvests`} className="space-y-tight text-sm text-content-warning">
                    <p>{t('traceEarlyIntro')}</p>
                    <ul className="list-disc space-y-tight pl-5">
                        {early.slice(0, max).map((e) => (
                            <li key={e.lotId}>
                                {t(e.from === null ? 'traceEarlyUnknown' : e.periodUnknown ? 'traceEarlyOpen' : 'traceEarlyHarvest', {
                                    code: codes.get(e.lotId) ?? t('traceLotNotFound'), field: e.parcel,
                                    harvested: formatDate(e.harvestedOn), from: e.from === null ? '' : formatDate(e.from),
                                    products: productsOf(e.because.filter((spray) => spray.periodDays !== null)),
                                    unknown: productsOf(e.because.filter((spray) => spray.periodDays === null)),
                                })}
                            </li>
                        ))}
                        {more(early.length, early.slice(0, max).length)}
                        {trace.earlyHarvestsTruncated && <li>{t('traceEarlyCut')}</li>}
                    </ul>
                </div>
            )}
            {trace.unharvestedUses === undefined && (
                <p role="note" id={`${idPrefix}-unharvested-unknown`} className="text-sm text-content-warning">
                    {t('traceUnharvestedUnknown')}
                </p>
            )}
            {uses.length > 0 && (
                <div role="note" id={`${idPrefix}-unharvested-uses`} className="space-y-tight text-sm text-content-warning">
                    <p>{t('traceUnharvestedIntro')}</p>
                    <ul className="list-disc space-y-tight pl-5">
                        {shownUses.map((u) => (
                            <li key={`${u.lotId}-${u.field.id}-${sentenceOf(u)}`}>
                                {t(sentenceOf(u), {
                                    code: codes.get(u.lotId) ?? t('traceLotNotFound'),
                                    field: u.field.name,
                                    date: formatDate(u.lastUsedAt),
                                })}
                            </li>
                        ))}
                        {more(uses.length, shownUses.length)}
                        {trace.unharvestedUsesTruncated && <li>{t('traceUnharvestedCut')}</li>}
                    </ul>
                </div>
            )}
            {withoutEntry.length > 0 && (
                <div role="note" id={`${idPrefix}-used-without-journal`} className="space-y-tight text-sm text-content-warning">
                    <p>{t('traceWithoutJournalIntro')}</p>
                    <ul className="list-disc space-y-tight pl-5">
                        {shownWithoutEntry.map((n) => (
                            <li key={n.id}>{t('traceWithoutJournalItem', { code: n.code, fields: n.fields })}</li>
                        ))}
                        {more(withoutEntry.length, shownWithoutEntry.length)}
                    </ul>
                </div>
            )}
        </>
    );
}
