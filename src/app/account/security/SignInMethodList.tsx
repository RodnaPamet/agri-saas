'use client';

/**
 * «Вход с Google и Apple» on the security page (#3741): connect a provider to
 * this account, move it here from an empty second one, or remove it.
 *
 * The provider returns the browser to this page with a one-time code. The page
 * spends it, because only this session may; the address is cleaned first, so
 * a reload or a shared link carries nothing.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';
import { useDateFormat } from '@/lib/i18n/use-date-format';

type Provider = 'google' | 'apple' | 'microsoft-entra-id';
const NAMES: Record<Provider, string> = { google: 'Google', apple: 'Apple', 'microsoft-entra-id': 'Microsoft' };

interface Method {
    provider: Provider;
    connected: boolean;
    canDisconnect: boolean;
    connectableOnWeb: boolean;
}
interface Methods {
    methods: Method[];
    signedInRecently: boolean;
}
interface Outcome {
    provider: Provider;
    outcome: 'connected' | 'moved' | 'already_connected';
    otherAccountErasesAt: string | null;
}
type Notice = { tone: 'good' | 'bad'; text: string } | null;

const API = '/api/account/sign-in-methods';

class Refusal extends Error {
    constructor(readonly code: string | null, readonly sentence: string | null) {
        super(code ?? 'request failed');
    }
}

async function call<T>(path: string, method: 'GET' | 'POST' | 'DELETE', body?: object): Promise<T> {
    const res = await fetch(`${API}${path}`, {
        method,
        cache: 'no-store',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
        // A coded refusal says what to do instead, already localised.
        throw new Refusal(json?.error?.code ?? null, json?.error?.message ?? null);
    }
    return json as T;
}

export function SignInMethodList({ graceDays }: { graceDays: number }) {
    const t = useTranslations('account.security.signInMethods');
    const { formatDate } = useDateFormat();

    const [data, setData] = useState<Methods | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [notice, setNotice] = useState<Notice>(null);
    const [mustSignIn, setMustSignIn] = useState(false);
    const [moving, setMoving] = useState<{ code: string; provider: Provider } | null>(null);
    const [removing, setRemoving] = useState<Provider | null>(null);
    const [busy, setBusy] = useState(false);
    const returned = useRef(false);

    const load = useCallback(async () => {
        try {
            const next = await call<Methods>('', 'GET');
            setData(next);
            setMustSignIn(!next.signedInRecently);
            setLoadFailed(false);
        } catch {
            setLoadFailed(true);
        }
    }, []);

    const refused = useCallback((err: unknown) => {
        const refusal = err instanceof Refusal ? err : null;
        if (refusal?.code === 'RECENT_SIGN_IN_REQUIRED') {
            setMustSignIn(true);
            return;
        }
        setNotice({ tone: 'bad', text: refusal?.sentence ?? t('failed') });
    }, [t]);

    const finish = useCallback(async (code: string, move: boolean, provider?: Provider) => {
        setBusy(true);
        try {
            const done = await call<Outcome>('/connect/complete', 'POST', { code, move });
            const name = NAMES[done.provider];
            setNotice({
                tone: 'good',
                text: done.outcome === 'moved' && done.otherAccountErasesAt
                    ? t('doneMoved', { provider: name, date: formatDate(done.otherAccountErasesAt) })
                    : t(done.outcome === 'already_connected' ? 'doneAlready' : 'doneConnected', { provider: name }),
            });
        } catch (err) {
            if (err instanceof Refusal && err.code === 'IDENTITY_ON_EMPTY_ACCOUNT' && provider) {
                setMoving({ code, provider });
            } else {
                refused(err);
            }
        } finally {
            setBusy(false);
            await load();
        }
    }, [formatDate, load, refused, t]);

    useEffect(() => {
        // Once per visit, whatever re-renders: the code is single-use.
        if (returned.current) return;
        returned.current = true;
        const url = new URL(window.location.href);
        const code = url.searchParams.get('connect_code');
        const error = url.searchParams.get('connect_error');
        const provider: Provider = url.searchParams.get('connect_provider') === 'google' ? 'google' : 'apple';
        if (code || error) {
            for (const key of ['connect_code', 'connect_error', 'connect_provider']) url.searchParams.delete(key);
            window.history.replaceState(null, '', url.toString());
        }
        const arrive = async () => {
            await load();
            if (code) await finish(code, false, provider);
            else if (error) {
                const known = error === 'cancelled' || error === 'expired' ? error : 'failed';
                setNotice({ tone: 'bad', text: t(known) });
            }
        };
        void arrive();
    }, [finish, load, t]);

    const connect = async (provider: Provider) => {
        setBusy(true);
        setNotice(null);
        try {
            const { authorizeUrl } = await call<{ authorizeUrl: string }>('/connect', 'POST', { provider, client: 'web' });
            window.location.assign(authorizeUrl);
        } catch (err) {
            refused(err);
            setBusy(false);
        }
    };

    const remove = async (provider: Provider) => {
        setBusy(true);
        setNotice(null);
        try {
            await call(`/${provider}`, 'DELETE');
            setNotice({ tone: 'good', text: t('doneRemoved', { provider: NAMES[provider] }) });
            await load();
        } catch (err) {
            refused(err);
        } finally {
            setBusy(false);
        }
    };

    return (
        <section className="space-y-default" aria-labelledby="account-sign-in-methods">
            <Explained
                title={
                    <Heading level={3} id="account-sign-in-methods">
                        {t('title')}
                    </Heading>
                }
                name={t('title')}
            >
                {t('intro')}
            </Explained>

            {notice || loadFailed ? (
                <p
                    role="status"
                    aria-live="polite"
                    className={`text-xs ${notice?.tone === 'good' ? 'text-content-success' : 'text-content-error'}`}
                >
                    {notice?.text ?? t('loadFailed')}
                </p>
            ) : null}

            {mustSignIn ? (
                <div className="space-y-tight rounded-lg border border-border-subtle p-3">
                    <p className="text-xs text-content-default">{t('recentNeeded')}</p>
                    <Link
                        href="/login?next=/account/security"
                        id="sign-in-methods-again"
                        className={buttonVariants({ variant: 'secondary' })}
                    >
                        {t('signInAgain')}
                    </Link>
                </div>
            ) : null}

            {data === null ? (
                loadFailed ? null : <p className="text-xs text-content-muted">{t('loading')}</p>
            ) : (
                <ul className="space-y-default">
                    {data.methods.map((method) => (
                        <li
                            key={method.provider}
                            className="flex flex-wrap items-center justify-between gap-default rounded-lg border border-border-subtle p-3"
                        >
                            <div className="min-w-0 space-y-tight">
                                <span className="text-xs font-[560] text-content-emphasis">{NAMES[method.provider]}</span>
                                <p className="text-xs text-content-muted">
                                    {method.connected
                                        ? t(method.canDisconnect ? 'connected' : 'last')
                                        : t(method.connectableOnWeb ? 'notConnected' : 'unavailable')}
                                </p>
                            </div>
                            {method.connected && method.canDisconnect ? (
                                <Button
                                    variant="secondary"
                                    onClick={() => setRemoving(method.provider)}
                                    disabled={busy || mustSignIn}
                                >
                                    {t('remove')}
                                </Button>
                            ) : null}
                            {!method.connected && method.connectableOnWeb ? (
                                <Button
                                    variant="primary"
                                    onClick={() => connect(method.provider)}
                                    disabled={busy || mustSignIn}
                                >
                                    {t('connect', { provider: NAMES[method.provider] })}
                                </Button>
                            ) : null}
                        </li>
                    ))}
                </ul>
            )}

            {moving ? (
                <ConfirmDialog
                    showModal
                    setShowModal={() => setMoving(null)}
                    tone="warning"
                    title={t('moveTitle', { provider: NAMES[moving.provider] })}
                    description={t('moveBody', { provider: NAMES[moving.provider], days: graceDays })}
                    confirmLabel={t('moveConfirm', { provider: NAMES[moving.provider] })}
                    onConfirm={async () => {
                        const { code, provider } = moving;
                        setMoving(null);
                        await finish(code, true, provider);
                    }}
                />
            ) : null}

            {removing ? (
                <ConfirmDialog
                    showModal
                    setShowModal={() => setRemoving(null)}
                    tone="danger"
                    title={t('removeTitle', { provider: NAMES[removing] })}
                    description={t('removeBody', { provider: NAMES[removing] })}
                    confirmLabel={t('removeConfirm', { provider: NAMES[removing] })}
                    onConfirm={async () => {
                        const target = removing;
                        setRemoving(null);
                        await remove(target);
                    }}
                />
            ) : null}
        </section>
    );
}
