'use client';

/**
 * Before a person confirms deleting their account: the work this device still
 * holds and has not sent (#3796). The request ends every session, so nothing
 * queued here can be sent after it.
 *
 * A courtesy, never a gate: it reports, offers to sync first, and disables
 * nothing. A store the phone emptied reads as an empty one, so silence here is
 * not a promise.
 *
 * The figures are the shared ones (`outbox-state.ts`): one queue per device,
 * so they cover EVERY farm this person works on, and leave out what another
 * person queued on it. A parked 409 is outside `pending` and is just as
 * unsent, so it is added, as one that cannot go.
 */
import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { isForeign, whenFlushEnds } from '@/lib/offline/outbox-state';
import { useOfflineSync } from '@/lib/offline/use-offline-sync';

export function UnsentWorkNotice({ disabled }: { disabled: boolean }) {
    const t = useTranslations('account.security.deletion.unsent');
    const { pending, blocked, conflicts, readable, lost, online, flush } = useOfflineSync();
    const [syncing, setSyncing] = useState(false);
    const [tried, setTried] = useState(false);
    const lostCount = lost?.entries.length ?? 0;
    const [lostBefore, setLostBefore] = useState(0);
    const boxRef = useRef<HTMLDivElement>(null);

    const parked = conflicts.filter((i) => !isForeign(i)).length;
    const count = pending + parked;
    const stuck = blocked + parked;

    const sync = async () => {
        setSyncing(true);
        setLostBefore(lostCount);
        try {
            await flush();
            // Coming back to the app starts a flush of its own, and ours then
            // returned at once. The answer is how THAT one ends.
            await whenFlushEnds();
        } catch {
            // The queue could not be read; the sentence below still stands.
        }
        setTried(true);
        setSyncing(false);
        // The button may be gone now; keep the reader where the answer is.
        // Never when they have gone on: they may be typing the word below.
        const at = document.activeElement;
        if (!at || at === document.body || boxRef.current?.contains(at)) boxRef.current?.focus();
    };

    // An unreadable queue, or work the phone deleted meanwhile, is not a sent
    // one. The lost record is sticky, so an OLDER loss says nothing here.
    const allSent = tried && readable && lostCount <= lostBefore;

    return (
        <div ref={boxRef} tabIndex={-1} role="status" className="space-y-compact outline-none" id="deletion-unsent-work">
            {count > 0 ? (
                <>
                    <p className="text-xs text-content-warning">
                        {stuck > 0 ? t('waitingSomeStuck', { count, stuck }) : t('waiting', { count })}
                    </p>
                    {tried && !syncing ? <p className="text-xs text-content-muted">{t('notAllSent')}</p> : null}
                    {online ? (
                        <Button
                            variant="secondary"
                            onClick={() => void sync()}
                            loading={syncing}
                            disabled={disabled || syncing}
                            id="sync-before-deletion"
                        >
                            {t('sync')}
                        </Button>
                    ) : null}
                </>
            ) : allSent ? (
                <p className="text-xs text-content-success">{t('allSent')}</p>
            ) : null}
        </div>
    );
}
