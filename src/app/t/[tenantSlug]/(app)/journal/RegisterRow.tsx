'use client';

import { useTranslations } from 'next-intl';

import type { RegisterFinding } from '@/lib/agro/register-check';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';

interface Checked {
    registerOf: string | null;
    findings: RegisterFinding[];
}

export interface SprayToCompare {
    itemId: string | null;
    product: string | null;
    number: string | null;
    crop: string | null;
    dose: number;
    unitKey: string | null;
    unitLabel: string | null;
    periodDays: number | null;
}

/**
 * What of the spraying does not agree with the БАБХ register (#4037), as one more
 * row of the review. Warnings only, and silence when all agrees, when the register
 * is not clear and when none is loaded: a row that always says something is not read.
 */
export function RegisterRow({ spray }: { spray: SprayToCompare }) {
    const t = useTranslations('journal.register');
    const { formatDate } = useDateFormat();
    const product: Record<string, string> | null = spray.itemId ? { itemId: spray.itemId } : spray.product ? { product: spray.product, ...(spray.number ? { number: spray.number } : {}) } : null;
    const { data } = useTenantSWR<Checked>(product && spray.crop
        ? `/journal/register-check?${new URLSearchParams({
              ...product, crop: spray.crop,
              ...(spray.dose > 0 && spray.unitKey ? { dose: String(spray.dose), unit: spray.unitKey } : {}),
              ...(spray.periodDays === null ? {} : { periodDays: String(spray.periodDays) }),
          }).toString()}`
        : null);
    // A read that failed says nothing as well: the record is made either way.
    if (data === undefined || data.registerOf === null || data.findings.length === 0) return null;

    const say = (finding: RegisterFinding): string => {
        switch (finding.code) {
            case 'NUMBER_NOT_FOUND': return t('NUMBER_NOT_FOUND', { number: finding.number });
            case 'NOT_ACTIVE': return t('NOT_ACTIVE');
            case 'OTHER_CROPS': return t('OTHER_CROPS', { crop: finding.crop, crops: finding.crops.join(', ') });
            case 'DOSE_ABOVE': case 'DOSE_BELOW': return t(finding.code, { limit: finding.limit, unit: spray.unitLabel ?? '' });
            case 'PERIOD_SHORTER': return t('PERIOD_SHORTER', { days: finding.days });
        }
    };
    return (
        <div className="grid grid-cols-[11rem_1fr] gap-compact p-default" data-testid="treatment-register">
            <dt className="text-content-muted">{t('title')}</dt>
            <dd role="status">
                {data.findings.map((finding) => (
                    <p key={finding.code} className="font-medium text-content-warning">{say(finding)}</p>
                ))}
                <p className="text-sm text-content-muted">{t('asOf', { day: formatDate(data.registerOf) })}</p>
            </dd>
        </div>
    );
}
