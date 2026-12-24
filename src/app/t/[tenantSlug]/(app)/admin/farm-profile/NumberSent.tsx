'use client';

import { useTranslations } from 'next-intl';

/** Says that the number in the field is the one just sent; a second sending changes nothing else on the page. */
export function NumberSent({ shown }: { shown: boolean }) {
    const t = useTranslations('admin.farmProfile');
    return (
        <p role="status" className="text-xs text-content-muted">
            {shown ? t('numberSent') : null}
        </p>
    );
}
