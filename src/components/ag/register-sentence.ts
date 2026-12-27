'use client';

import { useTranslations } from 'next-intl';

import type { RegisterFinding } from '@/lib/agro/register-check';

/** One finding of the БАБХ register check, as it is said everywhere (#4037). */
export function useRegisterSentence(): (finding: RegisterFinding, unitLabel?: string | null) => string {
    const t = useTranslations('journal.register');
    return (finding, unitLabel) => {
        switch (finding.code) {
            case 'NUMBER_NOT_FOUND': return t('NUMBER_NOT_FOUND', { number: finding.number });
            case 'NOT_ACTIVE': return t('NOT_ACTIVE');
            case 'OTHER_CROPS': return t('OTHER_CROPS', { crop: finding.crop, crops: finding.crops.join(', ') });
            case 'DOSE_ABOVE': case 'DOSE_BELOW': return t(finding.code, { limit: finding.limit, unit: unitLabel ?? '' });
            case 'PERIOD_SHORTER': return t('PERIOD_SHORTER', { days: finding.days });
        }
    };
}
