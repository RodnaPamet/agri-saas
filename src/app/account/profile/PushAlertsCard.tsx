'use client';

import { useTranslations } from 'next-intl';

import { usePushAlerts } from '@/components/pwa/use-push-alerts';
import { Button } from '@/components/ui/button';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';

/**
 * Web push for every farm of the person, in this browser (#3860). The field
 * page's `PushOptIn` is the same switch for one farm.
 *
 * Unlike that corner button it says WHY where it cannot work: this is the
 * place somebody comes looking for notifications.
 */
export function PushAlertsCard({
    farms,
    vapidPublicKey,
}: {
    farms: { id: string; name: string }[];
    /** Null when web push is not set up on this server; then nothing renders. */
    vapidPublicKey: string | null;
}) {
    const t = useTranslations('account.pushAlerts');
    const shared = useTranslations('pushOptIn');
    const { support, registered, busy, failed, enable, disable } = usePushAlerts(
        farms.length > 0 ? vapidPublicKey : null,
    );

    if (support === 'checking' || support === 'not-configured') return null;

    // Any registration counts as on, a farm the person has left included: it
    // still receives their messages, so they must be able to switch it off.
    const on = registered !== null && registered.length > 0;
    const missing = on ? farms.filter((f) => !registered.includes(f.id)) : [];
    const status =
        support === 'denied'
            ? t('blocked')
            : support === 'install-first'
              ? t('installFirst')
              : support === 'unsupported'
                ? t('unsupported')
                : registered === null
                  ? shared('statusUnknown')
                  : missing.length > 0
                    ? t('onSome', { farms: missing.map((f) => f.name).join(', ') })
                    : on
                      ? t('onAll')
                      : null;

    return (
        <div className="mt-6 space-y-default rounded-lg border border-border-subtle bg-bg-default p-default">
            <Explained
                title={
                    <Heading level={2} className="text-sm">
                        {t('title')}
                    </Heading>
                }
                name={t('title')}
            >
                {t('description')}
            </Explained>
            {status && (
                <p role="status" className="text-sm text-content-default">
                    {status}
                </p>
            )}
            {failed && (
                <p role="alert" className="text-sm text-content-error">
                    {shared(failed === 'disabling' ? 'turnOffFailed' : 'turnOnFailed')}
                </p>
            )}
            {support === 'ready' && registered !== null && (
                <div className="flex flex-wrap gap-compact">
                    {(!on || missing.length > 0) && (
                        <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => void enable()}>
                            {busy === 'enabling'
                                ? shared('enabling')
                                : on
                                  ? t('addMissing')
                                  : shared('enableAlerts')}
                        </Button>
                    )}
                    {on && (
                        <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => void disable()}>
                            {busy === 'disabling' ? shared('turningOff') : shared('turnOff')}
                        </Button>
                    )}
                </div>
            )}
        </div>
    );
}
