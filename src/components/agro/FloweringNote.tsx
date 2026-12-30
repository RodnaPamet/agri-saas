'use client';

import { useTranslations } from 'next-intl';
import { beesVisit } from '@/lib/agro/bee-crops';

/** What the law bans if these crops are in flower that day (#4110). Never blocks saving. */
export function FloweringNote({ crops }: { crops: readonly string[] }) {
    const t = useTranslations('journal');
    const visited = [...new Set(crops.filter(beesVisit))];
    if (visited.length === 0) return null;
    return <p className="text-sm text-content-warning" data-testid="flowering-note">{t('floweringNote', { crops: visited.join(', ') })}</p>;
}
