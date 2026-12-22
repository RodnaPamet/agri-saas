'use client';

/**
 * The way out of an erasure for a SUSPENDED person who asked for it
 * themselves (#1667, coordinator review of #3792).
 *
 * `DELETE /api/account/deletion` admits a suspended caller (`allowSuspended`),
 * and the page renders this only when `subjectMayCancelErasure` says the
 * erasure is theirs to stop — never for a moderation closure, whose cancel the
 * server refuses with `ACCOUNT_TERMINATED`. Cancelling stops the clock and
 * lifts nothing else: the account stays suspended, and the status line says
 * so, because a button that stops a clock without restoring access must not
 * read as if it did.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export function CancelErasure({ erasesAt }: { erasesAt: string }) {
    const t = useTranslations('suspended.erasure');
    const { formatDate } = useDateFormat();
    const [state, setState] = useState<'idle' | 'busy' | 'cancelled' | 'failed' | 'signedOut'>('idle');

    if (state === 'cancelled') {
        return (
            <p role="status" className="mb-6 text-sm text-content-emphasis">
                {t('cancelled')}
            </p>
        );
    }

    const cancel = async () => {
        setState('busy');
        try {
            const res = await fetch('/api/account/deletion', { method: 'DELETE' });
            // A 401 is a session that is over: signing in again, not retrying.
            setState(res.ok ? 'cancelled' : res.status === 401 ? 'signedOut' : 'failed');
        } catch {
            setState('failed');
        }
    };

    return (
        <div className="mb-6 space-y-compact">
            <p className="text-sm text-content-muted">{t('pending', { date: formatDate(erasesAt) })}</p>
            <Button variant="secondary" onClick={cancel} disabled={state === 'busy'} id="suspended-cancel-erasure">
                {t('cancel')}
            </Button>
            {state === 'failed' ? (
                <p role="status" className="text-xs text-content-error">
                    {t('failed')}
                </p>
            ) : state === 'signedOut' ? (
                <p role="status" className="text-xs text-content-error">
                    {t('signedOut')}{' '}
                    <a href={`/login?next=${encodeURIComponent('/suspended')}`} className="underline underline-offset-2">
                        {t('signInAgain')}
                    </a>
                </p>
            ) : null}
        </div>
    );
}
