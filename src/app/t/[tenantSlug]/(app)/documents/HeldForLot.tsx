'use client';

import { Fragment } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import type { HeldByLots } from './document-row';

/** Why nobody can delete it now, and the lots it has to come off first. */
export function HeldForLot({ farmSlug, until, held }: { farmSlug: string; until: string; held?: HeldByLots | null }) {
    const t = useTranslations('documents');
    const { formatDate } = useDateFormat();
    const lots = held?.lots ?? [];
    const day = formatDate(until);
    return (
        <span className="block text-content-muted">
            {lots.length === 0 ? t('heldForLot', { day }) : (
                <>
                    {t('heldByLots', { day })}{' '}
                    {lots.map((lot, i) => (
                        <Fragment key={lot.id}>
                            {i > 0 && ', '}
                            <Link href={`/t/${farmSlug}/inventory?lotId=${encodeURIComponent(lot.id)}`} className="break-words underline">{lot.lotCode}</Link>
                        </Fragment>
                    ))}
                    {held?.truncated && ` ${t('heldByMoreLots')}`}
                </>
            )}
            {held?.unnamed === 'MODULE_OFF' && ` ${t('heldModuleOff')}`}
            {held?.unnamed === 'NOT_IN_PLAN' && ` ${t('heldNotInPlan')}`}
        </span>
    );
}
