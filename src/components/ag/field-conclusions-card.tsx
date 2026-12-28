'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { useRegisterSentence } from '@/components/ag/register-sentence';
import { Heading } from '@/components/ui/typography';
import type { FieldConclusion, FieldConclusions, Reason } from '@/lib/rules/field-conclusions';
import { farmToday } from '@/lib/calendar-day-key';
import { useTenantHref } from '@/lib/tenant-context-provider';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { RATE_UNIT_SYMBOLS } from '@/lib/agro/dose-rate';

/**
 * What the records of some fields mean for work on them, each with «Защо?» (#4041).
 * Nothing when nothing follows: a card that always says something is not read.
 */
export function FieldConclusionsCard({ parcelIds }: { parcelIds: readonly string[] }) {
    const t = useTranslations('ag.conclusions');
    const { data } = useTenantSWR<FieldConclusions & { registerOf: string | null }>(
        parcelIds.length > 0 ? `/journal/conclusions?${new URLSearchParams({ parcelIds: [...parcelIds].sort().join(','), day: farmToday() }).toString()}` : null,
    );
    const { formatDate } = useDateFormat();
    const sayFinding = useRegisterSentence();
    if (data === undefined || (data.conclusions.length === 0 && !data.cut)) return null;

    const sentence = (one: FieldConclusion): string => {
        switch (one.code) {
            case 'HARVEST_WAITS': return t(one.periodUnknown ? 'HARVEST_WAITS_OPEN' : 'HARVEST_WAITS', { from: formatDate(one.from) });
            case 'PLAN_TOO_EARLY': return t(one.periodUnknown ? 'PLAN_TOO_EARLY_OPEN' : 'PLAN_TOO_EARLY', { planned: formatDate(one.planned), from: formatDate(one.from) });
            case 'PERIOD_NOT_RECORDED': return t('PERIOD_NOT_RECORDED');
            case 'NOT_IN_REGISTER': return t('NOT_IN_REGISTER', { day: data.registerOf ? formatDate(data.registerOf) : '' });
        }
    };
    return (
        <section id="field-conclusions" className="space-y-default" aria-labelledby="field-conclusions-title" data-testid="field-conclusions">
            <Heading level={2} id="field-conclusions-title">{t('title')}</Heading>
            <ul className="space-y-default rounded-md border border-border-subtle px-3 py-2 text-sm">
                {data.conclusions.map((one, i) => (
                    <li key={`${one.code}-${i}`} className="space-y-tight">
                        <p className="font-medium text-content-warning">{sentence(one)}</p>
                        {one.code === 'NOT_IN_REGISTER' && one.findings.map((finding) => (
                            <p key={finding.code}>{sayFinding(finding, 'unit' in finding ? RATE_UNIT_SYMBOLS[finding.unit] ?? finding.unit : null)}</p>
                        ))}
                        <details>
                            <summary className="cursor-pointer text-content-muted">{t('why')}</summary>
                            <ul className="mt-tight space-y-tight">
                                {one.because.map((reason, n) => <li key={n}><ReasonLine reason={reason} /></li>)}
                            </ul>
                        </details>
                    </li>
                ))}
                {data.cut && <li className="text-content-warning">{t('cut')}</li>}
                <li className="text-content-muted">{t('checked')}</li>
            </ul>
        </section>
    );
}

function ReasonLine({ reason }: { reason: Reason }) {
    const t = useTranslations('ag.conclusions');
    const href = useTenantHref();
    const { formatDate } = useDateFormat();
    const day = formatDate(reason.day);
    const text = reason.kind === 'TASK' ? t('TASK', { title: reason.title, day })
        : reason.periodDays === null ? t('SPRAY_NO_PERIOD', { product: reason.product, day, parcels: reason.parcels.join(', ') })
        : t('SPRAY', { product: reason.product, day, days: reason.periodDays, parcels: reason.parcels.join(', ') });
    const to = reason.kind === 'TASK' ? href(`/farm-tasks/${reason.taskId}`) : reason.entryId ? href(`/journal/${reason.entryId}`) : null;
    return to ? <Link href={to} className="underline underline-offset-2">{text}</Link> : <span>{text}</span>;
}
