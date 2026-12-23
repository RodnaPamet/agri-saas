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
 *
 * ## A farm that asks for a code
 *
 * The cancel is NOT exempt from a farm's second factor: a session that owes
 * one is refused with `MFA_REQUIRED`. The farm's own code page is out of
 * reach, because the tenant layout sends a suspended person here first. So
 * this asks for the code itself, farm by farm, through that farm's
 * `challenge/verify`, re-mints the session the way the code page does, and
 * cancels once nothing is owed. A farm whose code was never set up cannot be
 * answered from here, so the page names a contact instead of a dead button.
 */
import { useEffect, useRef, useState } from 'react';
import { getCsrfToken } from 'next-auth/react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export interface OwingFarm {
    readonly tenantId: string;
    readonly slug: string;
    readonly name: string;
    readonly canPresent: boolean;
}

type State = 'idle' | 'busy' | 'cancelled' | 'failed' | 'signedOut';

/**
 * Re-mint the token so it reflects the code just presented, and return the
 * farms it still owes — `null` when the answer could not be read.
 */
async function remintOwed(): Promise<string[] | null> {
    try {
        const csrfToken = await getCsrfToken();
        const res = await fetch('/api/auth/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ csrfToken, data: {} }),
        });
        if (!res.ok) return null;
        const session = (await res.json()) as { user?: { mfaPendingTenantIds?: unknown } } | null;
        const owed = session?.user?.mfaPendingTenantIds;
        return Array.isArray(owed) ? owed.filter((x): x is string => typeof x === 'string') : null;
    } catch {
        return null;
    }
}

/** The refusal's code, and the farm a `MFA_REQUIRED` names (#3792). */
async function refusal(res: Response): Promise<{ code: string | null; tenantSlug: string | null }> {
    try {
        const body = (await res.json()) as { error?: { code?: unknown; params?: { tenantSlug?: unknown } } } | null;
        const slug = body?.error?.params?.tenantSlug;
        return {
            code: typeof body?.error?.code === 'string' ? body.error.code : null,
            tenantSlug: typeof slug === 'string' && slug ? slug : null,
        };
    } catch {
        return { code: null, tenantSlug: null };
    }
}

export function CancelErasure({
    erasesAt,
    owing: initialOwing,
    contactEmail,
}: {
    erasesAt: string;
    owing: readonly OwingFarm[];
    contactEmail: string | null;
}) {
    const t = useTranslations('suspended.erasure');
    const { formatDate } = useDateFormat();
    const [state, setState] = useState<State>('idle');
    const [owing, setOwing] = useState<readonly OwingFarm[]>(initialOwing);
    // The code step opens only once the person asked to cancel.
    const [asking, setAsking] = useState(false);
    const [code, setCode] = useState('');
    // `wait` carries whole seconds from the verify route's `retryAfterMs`:
    // a rate-limited person is told how long, never to try again at once.
    const [codeError, setCodeError] = useState<'wrong' | 'failed' | { wait: number } | null>(null);
    const codeInput = useRef<HTMLInputElement>(null);

    // Focus the code field when the step opens and again for each next farm,
    // so a keyboard or screen-reader user lands where the answer goes. The
    // slug is derived the way `current` is below, before any early return.
    const currentSlug = asking && owing.every((f) => f.canPresent) ? owing[0]?.slug ?? null : null;
    useEffect(() => {
        if (currentSlug) codeInput.current?.focus();
    }, [currentSlug]);

    if (state === 'cancelled') {
        return (
            <p role="status" className="mb-6 text-sm text-content-emphasis">
                {t('cancelled')}
            </p>
        );
    }

    const blocked = owing.find((f) => !f.canPresent) ?? null;
    const current = asking && !blocked ? owing[0] ?? null : null;

    const cancel = async (retried = false): Promise<void> => {
        setState('busy');
        try {
            const res = await fetch('/api/account/deletion', { method: 'DELETE' });
            if (res.ok) return setState('cancelled');
            // A 401 is a session that is over: signing in again, not retrying.
            if (res.status === 401) return setState('signedOut');
            const refused = res.status === 403 ? await refusal(res) : null;
            if (refused?.code === 'MFA_REQUIRED') {
                // The cookie disagrees with what the page read: re-mint it and
                // ask it which farms are still owed.
                const owed = await remintOwed();
                const known = owed ? initialOwing.filter((f) => owed.includes(f.tenantId)) : [];
                if (known.length > 0) {
                    setOwing(known);
                    setAsking(true);
                    return setState('idle');
                }
                // A farm the page's list did not know about, named by the
                // refusal itself: ask for its code by slug. After the code the
                // cancel is the final check.
                if (refused.tenantSlug && owed && owed.length > 0) {
                    setOwing([{ tenantId: '', slug: refused.tenantSlug, name: refused.tenantSlug, canPresent: true }]);
                    setAsking(true);
                    return setState('idle');
                }
                // Nothing owed after the re-mint: the cookie was stale. Once.
                if (owed && owed.length === 0 && !retried) return cancel(true);
            }
            setState('failed');
        } catch {
            setState('failed');
        }
    };

    const start = () => {
        if (owing.length > 0) {
            setAsking(true);
            return;
        }
        void cancel();
    };

    const presentCode = async () => {
        if (!current) return;
        if (!/^\d{6}$/.test(code)) {
            setCodeError('wrong');
            return;
        }
        setState('busy');
        setCodeError(null);
        try {
            const res = await fetch(`/api/t/${encodeURIComponent(current.slug)}/security/mfa/challenge/verify`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code }),
            });
            if (res.status === 401) return setState('signedOut');
            const body = (await res.json().catch(() => null)) as
                | { success?: unknown; retryAfterMs?: unknown; error?: { code?: unknown } }
                | null;
            // No code set up for this farm after all (the page's list was
            // stale): say so, with the contact, rather than "wrong code".
            if (res.status === 400 && body?.error?.code === 'MFA_NOT_CONFIGURED') {
                setOwing(owing.map((f) => (f === current ? { ...f, canPresent: false } : f)));
                return setState('idle');
            }
            if (res.status === 429) {
                const ms = typeof body?.retryAfterMs === 'number' && body.retryAfterMs > 0 ? body.retryAfterMs : 60_000;
                setCodeError({ wait: Math.ceil(ms / 1000) });
                return setState('idle');
            }
            if (!res.ok || body?.success !== true) {
                setCodeError(res.ok ? 'wrong' : 'failed');
                return setState('idle');
            }
            setCode('');
            const owed = await remintOwed();
            // An unreadable answer drops only the farm just answered; the
            // cancel itself is the final check.
            const remaining = owing.filter((f) => f.tenantId !== current.tenantId && (owed ? owed.includes(f.tenantId) : true));
            setOwing(remaining);
            if (remaining.length > 0) return setState('idle');
            await cancel();
        } catch {
            setCodeError('failed');
            setState('idle');
        }
    };

    return (
        <div className="mb-6 space-y-compact text-left">
            <p className="text-sm text-content-muted">{t('pending', { date: formatDate(erasesAt) })}</p>
            {blocked ? (
                <p role="status" className="text-sm text-content-warning" id="suspended-cancel-needs-contact">
                    {contactEmail ? (
                        <>
                            {t('codeNotSetUp', { farm: blocked.name })}{' '}
                            <a href={`mailto:${contactEmail}`} className="underline underline-offset-2">
                                {contactEmail}
                            </a>
                        </>
                    ) : (
                        <>
                            {t('codeNotSetUpNoAddress', { farm: blocked.name })}{' '}
                            <a href="/privacy" className="underline underline-offset-2">
                                {t('privacyLink')}
                            </a>
                        </>
                    )}
                </p>
            ) : current ? (
                <form
                    className="space-y-compact"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (state !== 'busy' && code.length === 6) void presentCode();
                    }}
                >
                    {/* Announced when the step opens and for each next farm. */}
                    <p role="status" className="text-sm text-content-default" id="suspended-cancel-code-instruction">
                        {t('codeNeeded', { farm: current.name })}
                    </p>
                    <FormField label={t('codeLabel')} className="w-full min-w-0">
                        <Input
                            ref={codeInput}
                            id="suspended-cancel-code"
                            inputMode="numeric"
                            autoComplete="one-time-code"
                            maxLength={6}
                            value={code}
                            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        />
                    </FormField>
                    <Button
                        type="submit"
                        variant="secondary"
                        disabled={state === 'busy' || code.length !== 6}
                        id="suspended-cancel-code-submit"
                    >
                        {t('codeSubmit')}
                    </Button>
                    {codeError ? (
                        <p role="status" className="text-xs text-content-error">
                            {codeError === 'wrong'
                                ? t('codeWrong')
                                : codeError === 'failed'
                                  ? t('failed')
                                  : t('codeWait', { seconds: codeError.wait })}
                        </p>
                    ) : null}
                </form>
            ) : (
                <Button variant="secondary" onClick={start} disabled={state === 'busy'} id="suspended-cancel-erasure">
                    {t('cancel')}
                </Button>
            )}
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
