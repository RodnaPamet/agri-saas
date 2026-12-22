'use client';

/**
 * «Моите устройства» — the device list on the account Security screen (#3271).
 *
 * The self-service surface over `GET`/`DELETE /api/account/sessions`. Before
 * this, the only remedy a person had was «sign out everywhere»
 * (`security/sessions/revoke-current`, which increments a single counter and
 * ends every session in every farm), so the fix for a lost phone also signed
 * them out of the phone in their hand.
 *
 * Shipped WITH the routes rather than left for the native client, because a
 * capability nothing mounts is unreachable — #2844 and #3030 each cost exactly
 * that, and `pages-are-reachable` exists because of it.
 *
 * A `ConfirmDialog tone="danger"` and NOT the Epic 67 undo toast, for the
 * reason its sibling on `/admin/security` already records: a revoked session
 * cannot be un-revoked. «Revoke» is also the canonical verb for invalidating a
 * credential, which `destructive-vocabulary` requires of a danger confirm.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { StatusBadge } from '@/components/ui/status-badge';
import { Heading } from '@/components/ui/typography';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import type { AccountSession, AccountSessionsResponse } from '@/lib/dto/account-sessions.dto';
import { purgeDeviceCaches } from '@/lib/auth/sign-out';

export function DeviceList() {
    const t = useTranslations('account.security.devices');
    const { formatDateTime } = useDateFormat();

    const [sessions, setSessions] = useState<AccountSession[] | null>(null);
    /**
     * WHICH failure, not its sentence.
     *
     * Holding the rendered string would put `t` in `load`'s dependency list,
     * and a translator whose identity changes per render then re-creates
     * `load`, which re-fires the effect that calls it — an unbounded refetch
     * loop on a security screen. Found by the rendered test, where the mocked
     * `useTranslations` returns a fresh closure each render and fetch was
     * called three times before a single click. Copy belongs in the render;
     * state holds the discriminant.
     */
    const [failure, setFailure] = useState<'load' | 'revoke' | null>(null);
    /** The session awaiting confirmation. CAPTURED, never re-read at confirm time. */
    const [pending, setPending] = useState<AccountSession | null>(null);
    const [busy, setBusy] = useState(false);

    // No dependencies, deliberately — see `failure` above.
    const load = useCallback(async () => {
        try {
            const res = await fetch('/api/account/sessions', { cache: 'no-store' });
            if (!res.ok) throw new Error('load');
            const data = (await res.json()) as AccountSessionsResponse;
            setSessions(data.sessions);
            setFailure(null);
        } catch {
            // The list is NOT emptied on a failed refresh: an empty device list
            // reads as "you are signed in nowhere", which is never true of the
            // session making the request. Stale rows beside an error beat a
            // confident lie — the `isError && rows.length === 0` rule.
            setFailure('load');
        }
    }, []);

    // No `set-state-in-effect` disable needed: every setState in `load` lands
    // after an await, in a later task, which is not the synchronous render
    // cascade that rule is about. Its sibling on `/admin/security` carries one
    // because its loader sets state on a path the rule does see.
    useEffect(() => {
        load();
    }, [load]);

    const revoke = async (session: AccountSession) => {
        setBusy(true);
        try {
            const res = await fetch('/api/account/sessions', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId: session.sessionId }),
            });
            if (!res.ok) throw new Error('revoke');
            if (session.current) {
                // This was the session doing the asking. A full navigation, not
                // a refresh: every cached server render belongs to a session
                // that no longer exists.
                await purgeDeviceCaches();
                window.location.href = '/login';
                return;
            }
            await load();
        } catch {
            setFailure('revoke');
        } finally {
            setBusy(false);
        }
    };

    return (
        <section className="space-y-default" aria-labelledby="account-devices">
            {/* The primitive, not a raw `<hN className>`: `heading-primitive-
                discipline` and `typography-eradication` both hold that at
                zero, and the page's shell already owns the <h1>. */}
            <Heading level={3} id="account-devices">
                {t('title')}
            </Heading>
            <p className="text-xs text-content-muted">{t('intro')}</p>

            {failure ? (
                <p role="status" aria-live="polite" className="text-xs text-content-error">
                    {failure === 'load' ? t('loadFailed') : t('revokeFailed')}
                </p>
            ) : null}

            {sessions === null ? (
                <p className="text-xs text-content-muted">{t('loading')}</p>
            ) : sessions.length === 0 ? (
                // Reachable only if every row expired between the request and
                // the render. Said plainly rather than shown as a blank panel.
                <EmptyState title={t('emptyTitle')} description={t('emptyBody')} />
            ) : (
                <ul className="space-y-default">
                    {sessions.map((session) => (
                        <li
                            key={session.sessionId}
                            className="flex flex-wrap items-start justify-between gap-default rounded-lg border border-border-subtle p-3"
                        >
                            <div className="min-w-0 space-y-tight">
                                <div className="flex items-center gap-tight">
                                    <span className="break-all text-xs font-[560] text-content-emphasis">
                                        {/* Self-reported by whatever signed in, so it is a HINT
                                            and never styled as a device name we vouch for. */}
                                        {session.userAgent ?? t('unknownDevice')}
                                    </span>
                                    {session.current ? (
                                        <StatusBadge variant="info">{t('thisDevice')}</StatusBadge>
                                    ) : null}
                                </div>
                                <p className="text-xs text-content-muted">
                                    {t('lastActive', { when: formatDateTime(session.lastActiveAt) })}
                                </p>
                                <p className="text-xs text-content-muted">
                                    {session.ipAddress
                                        ? t('fromAddress', { address: session.ipAddress })
                                        : t('addressUnknown')}
                                </p>
                            </div>
                            <Button
                                variant="secondary"
                                onClick={() => setPending(session)}
                                disabled={busy}
                            >
                                {session.current ? t('signOutHere') : t('signOut')}
                            </Button>
                        </li>
                    ))}
                </ul>
            )}

            {pending ? (
                <ConfirmDialog
                    showModal
                    setShowModal={() => setPending(null)}
                    tone="danger"
                    title={pending.current ? t('confirmSelfTitle') : t('confirmTitle')}
                    description={
                        pending.current
                            ? t('confirmSelfBody')
                            : t('confirmBody', { device: pending.userAgent ?? t('unknownDevice') })
                    }
                    confirmLabel={t('confirmAction')}
                    onConfirm={async () => {
                        // Captured, then cleared: the dialog's own state must not
                        // be read after it closes, or a second click could revoke
                        // a different row.
                        const target = pending;
                        setPending(null);
                        await revoke(target);
                    }}
                />
            ) : null}
        </section>
    );
}
