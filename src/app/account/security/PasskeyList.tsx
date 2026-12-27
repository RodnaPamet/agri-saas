'use client';

/**
 * «Passkey» on the security page (#3478, owner 2026-12-10): the passkeys this
 * person signs in with, «Добави passkey», and «Премахни» for each.
 *
 * Adding runs the browser's own passkey sheet (`@simplewebauthn/browser`);
 * the server verifies. A passkey made on an iPhone also appears here — the
 * list is the account's, not this browser's.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';

import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';
import { useDateFormat } from '@/lib/i18n/use-date-format';

interface Passkey {
    id: string;
    name: string | null;
    deviceType: string;
    createdAt: string;
    lastUsedAt: string | null;
}

/** A name the person will recognise, from the browser they made it in. */
function guessName(): string | null {
    const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua)) return 'iPad';
    if (/Android/.test(ua)) return 'Android';
    if (/Macintosh/.test(ua)) return 'Mac';
    if (/Windows/.test(ua)) return 'Windows';
    return null;
}

export function PasskeyList() {
    const t = useTranslations('account.security.passkeys');
    const ts = useTranslations('account.security.signInMethods');
    const { formatDateTime } = useDateFormat();

    const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
    const [failure, setFailure] = useState<'load' | 'add' | 'remove' | null>(null);
    const [refusal, setRefusal] = useState<string | null>(null);
    const [mustSignIn, setMustSignIn] = useState(false);
    const [pending, setPending] = useState<Passkey | null>(null);
    const [busy, setBusy] = useState(false);
    const [supported, setSupported] = useState(false);

    const load = useCallback(async () => {
        try {
            const res = await fetch('/api/account/passkeys', { cache: 'no-store' });
            if (!res.ok) throw new Error('load');
            setPasskeys(((await res.json()) as { passkeys: Passkey[] }).passkeys);
            setFailure(null);
        } catch {
            setFailure('load');
        }
    }, []);

    useEffect(() => {
        setSupported(browserSupportsWebAuthn());
        load();
    }, [load]);

    // A coded refusal says what to do instead, already localised.
    const readRefusal = async (res: Response) => {
        const body = await res.json().catch(() => null);
        if (typeof body?.error?.message === 'string') setRefusal(body.error.message);
        setMustSignIn(body?.error?.code === 'RECENT_SIGN_IN_REQUIRED');
    };

    const begin = () => {
        setBusy(true);
        setFailure(null);
        setRefusal(null);
        setMustSignIn(false);
    };

    const add = async () => {
        begin();
        try {
            const optionsRes = await fetch('/api/account/passkeys/options', { method: 'POST' });
            if (!optionsRes.ok) {
                await readRefusal(optionsRes);
                throw new Error('options');
            }
            const { challengeId, options } = await optionsRes.json();
            const response = await startRegistration({ optionsJSON: options });
            const saved = await fetch('/api/account/passkeys', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ challengeId, response, name: guessName() }),
            });
            if (!saved.ok) {
                await readRefusal(saved);
                throw new Error('save');
            }
            await load();
        } catch (err) {
            // Closing the system sheet is the person changing their mind,
            // not a failure to report.
            if ((err as { name?: string })?.name !== 'NotAllowedError') setFailure('add');
        } finally {
            setBusy(false);
        }
    };

    const remove = async (passkey: Passkey) => {
        begin();
        try {
            const res = await fetch(`/api/account/passkeys/${encodeURIComponent(passkey.id)}`, { method: 'DELETE' });
            if (!res.ok) {
                await readRefusal(res);
                throw new Error('remove');
            }
            await load();
        } catch {
            setFailure('remove');
        } finally {
            setBusy(false);
        }
    };

    const failureText = failure === 'load' ? t('loadFailed') : (refusal ?? t(failure === 'add' ? 'addFailed' : 'removeFailed'));

    return (
        <section className="space-y-default" aria-labelledby="account-passkeys">
            <Explained
                title={
                    <Heading level={3} id="account-passkeys">
                        {t('title')}
                    </Heading>
                }
                name={t('title')}
            >
                {t('intro')}
            </Explained>

            {failure ? (
                <p role="status" aria-live="polite" className="text-xs text-content-error">
                    {failureText}
                </p>
            ) : null}
            {mustSignIn ? (
                <a href="/login?next=/account/security" className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
                    {ts('signInAgain')}
                </a>
            ) : null}

            {passkeys === null ? (
                <p className="text-xs text-content-muted">{t('loading')}</p>
            ) : passkeys.length === 0 ? (
                <EmptyState title={t('emptyTitle')} description={t('emptyBody')} />
            ) : (
                <ul className="space-y-default">
                    {passkeys.map((passkey) => (
                        <li
                            key={passkey.id}
                            className="flex flex-wrap items-start justify-between gap-default rounded-lg border border-border-subtle p-3"
                        >
                            <div className="min-w-0 space-y-tight">
                                <span className="text-xs font-[560] text-content-emphasis">
                                    {passkey.name ?? t('unnamed')}
                                </span>
                                <p className="text-xs text-content-muted">
                                    {t('added', { when: formatDateTime(passkey.createdAt) })}
                                </p>
                                <p className="text-xs text-content-muted">
                                    {passkey.lastUsedAt
                                        ? t('lastUsed', { when: formatDateTime(passkey.lastUsedAt) })
                                        : t('neverUsed')}
                                </p>
                            </div>
                            <Button variant="secondary" onClick={() => setPending(passkey)} disabled={busy}>
                                {t('remove')}
                            </Button>
                        </li>
                    ))}
                </ul>
            )}

            {supported ? (
                <Button variant="primary" onClick={add} disabled={busy}>
                    {t('add')}
                </Button>
            ) : (
                <p className="text-xs text-content-muted">{t('unsupported')}</p>
            )}

            {pending ? (
                <ConfirmDialog
                    showModal
                    setShowModal={() => setPending(null)}
                    tone="danger"
                    title={t('confirmTitle')}
                    description={t('confirmBody', { name: pending.name ?? t('unnamed') })}
                    confirmLabel={t('confirmAction')}
                    onConfirm={async () => {
                        const target = pending;
                        setPending(null);
                        await remove(target);
                    }}
                />
            ) : null}
        </section>
    );
}
