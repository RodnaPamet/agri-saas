'use client';
import { useEffect, useState, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { getProviders, signIn } from 'next-auth/react';
import { browserSupportsWebAuthn, getBrowserCapabilities, startAuthentication } from '@simplewebauthn/browser';
import { useTranslations, useLocale } from 'next-intl';

import { messageKeyForErrorParam } from '@/lib/auth/redirect-error-codes';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { InlineNotice } from '@/components/ui/inline-notice';
import { DeletionRequestedNotice } from './DeletionRequestedNotice';
import { Heading } from '@/components/ui/typography';
import { AgrentLogoMark } from '@/components/layout/AgrentLogo';
import { resolveLoginCallback } from '@/lib/auth/safe-redirect';
import { registerHref } from '@/lib/auth/registration-path';
/**
 * Reserves the credentials-form footprint while the provider list is
 * still resolving (`credentialsEnabled === null`). The login card is
 * vertically centred, so letting the ~355px form appear only AFTER the
 * async getProviders()/ui-config fetch pushed the whole card upward to
 * re-centre — a large Cumulative Layout Shift (the /login CLS budget
 * regression). Reserving the height keeps the card stable from first
 * paint, so the null→form swap is height-neutral.
 *
 * Deliberately a SINGLE static spacer, NOT an animated multi-element
 * skeleton: an earlier shimmer-skeleton version fixed CLS but its extra
 * render + teardown cycle (×4 under Lighthouse's simulated CPU throttle)
 * regressed Total Blocking Time past its budget. `min-h` ≈ the login-
 * mode block (divider + two fields + forgot + submit + the registration
 * link + resend row). The link is now conditional on
 * `social.farm-registration`, so with the flag off the real block is one
 * line shorter than this reserves — left as is deliberately: over-reserving
 * costs nothing visible, while shrinking it would reintroduce CLS the moment
 * the flag is turned on. aria-hidden: pure layout placeholder.
 */
function CredentialsFormSkeleton() {
    return <div aria-hidden="true" className="min-h-[22rem]" />;
}

function extractErrorMessage(value: unknown, fallback: string): string {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && 'message' in value) {
        const nested = (value as { message?: unknown }).message;
        if (typeof nested === 'string') return nested;
    }
    return fallback;
}

type VerifyStatus = 'verified' | 'invalid' | 'expired' | 'confirm';


function LoginForm() {
    const searchParams = useSearchParams();
    // R-1: default post-sign-in destination is /tenants so the picker logic
    // takes over (0 → /no-tenant, 1 → direct, >1 → picker list).
    //
    // P11.9: never navigate to the raw query value — `resolveLoginCallback`
    // refuses anything that leaves this origin (open redirect after sign-in).
    // `next` is the spelling `buildLoginRedirect`, `/share` and `/account`
    // send; `callbackUrl` is NextAuth's. Both go through the same resolver.
    const callbackUrl = resolveLoginCallback(
        searchParams?.get('callbackUrl') ?? searchParams?.get('next'),
        typeof window === 'undefined' ? '' : window.location.origin,
    );
    const registration = registerHref(callbackUrl);
    const verifyStatusParam = searchParams?.get('verifyStatus');
    const verifyStatus: VerifyStatus | null =
        verifyStatusParam === 'verified' ||
        verifyStatusParam === 'invalid' ||
        verifyStatusParam === 'expired' ||
        verifyStatusParam === 'confirm'
            ? verifyStatusParam
            : null;
    const t = useTranslations('login');
    /**
     * A redirect-borne failure. `OAuthAccountNotLinked` is the only one that
     * is deterministic and actionable — retrying cannot succeed, the person
     * has to sign out first — so it is the only one with its own copy. The
     * rest are transient or near-unreachable, and an unrecognised value is
     * still a real failure, so both land on the generic message rather than
     * on silence.
     */
    const redirectErrorKey = messageKeyForErrorParam(searchParams?.get('error'));
    const redirectErrorMessage = redirectErrorKey ? t(redirectErrorKey) : null;
    /**
     * Is Sign in with Apple actually available? (#1673)
     *
     * Asked rather than assumed, which is what separates this button from its
     * neighbour. Google is hardcoded because its credentials have always been
     * present (Microsoft was too, until the 2026-12-21 ruling hid it); Apple's
     * four `APPLE_*` variables are genuinely optional, and `src/auth.ts` registers the provider ONLY
     * when `mintAppleClientSecret()` succeeds AND `APPLE_SERVICES_ID` is set.
     *
     * Resolved from the `getProviders()` call the effect below ALREADY makes —
     * NextAuth's own list of what it registered, so it reflects exactly what
     * will work rather than what the env hints at. Folded in rather than given
     * its own fetch: this page's docblock records that an async provider
     * lookup used to push the card upward on load, and a second request would
     * reintroduce that for one button.
     *
     * Defaults to false, so a failed lookup HIDES it. A sign-in option that
     * cannot complete is worse than one that is absent, and Google and the
     * password form remain either way.
     */
    const [appleAvailable, setAppleAvailable] = useState(false);
    /** #3478 — the server offers passkeys AND this browser can make one. */
    const [passkeyAvailable, setPasskeyAvailable] = useState(false);
    /** …and this browser can take one from another device, by a scanned code. */
    const [passkeyElsewhere, setPasskeyElsewhere] = useState(false);
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [name, setName] = useState('');
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const [resendEmail, setResendEmail] = useState('');
    const [resendState, setResendState] = useState<'idle' | 'sending' | 'sent'>('idle');
    const [awaitingVerification, setAwaitingVerification] = useState<string | null>(null);
    // `null` = still resolving the provider list (nothing credentials-shaped
    // renders yet). `false` = server is OAuth-only, hide the form + divider
    // + register toggle. `true` = credentials is registered (dev, or prod
    // with AUTH_TEST_MODE=1), show the form.
    const locale = useLocale();
    const [credentialsEnabled, setCredentialsEnabled] = useState<boolean | null>(null);
    // Turnstile (P3.5c). `null` sitekey means bot screening is not configured
    // on this deployment and no widget renders — the live configuration today.
    const [registrationOpen, setRegistrationOpen] = useState(false);
    // Bumped after any failed register submit. A Turnstile token is
    // single-use, so without a reset the person retries with a dead token and
    // is refused forever by `timeout-or-duplicate`.

    // Opening the emailed link spends nothing (a mail scanner may be first), so
    // an account without a password is confirmed by this press.
    const [confirming, setConfirming] = useState(false);
    const confirmEmail = async () => {
        setConfirming(true);
        try {
            const res = await fetch('/api/auth/verify-email', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: searchParams?.get('verifyToken') ?? '' }),
            });
            if (!res.ok) throw new Error('verify_email_refused');
            const { status } = (await res.json()) as { status: VerifyStatus };
            window.location.href = new URL(`/login?verifyStatus=${status}`, window.location.origin).href;
        } catch {
            // Not answered: the link still works, so leave the button.
            setConfirming(false);
        }
    };

    useEffect(() => {
        let cancelled = false;
        // Resolve in parallel: (1) which providers the server has
        // registered, and (2) the runtime UI-config flag. The flag is
        // served by /api/auth/ui-config so an operator can flip
        // `AUTH_CREDENTIALS_UI_HIDDEN=1` in the VM's .env and recreate
        // the container — no rebuild. When the flag is on the form
        // stays hidden regardless of provider registration.
        Promise.all([
            getProviders().catch(() => null),
            fetch('/api/auth/ui-config')
                .then((r) => (r.ok ? r.json() : null))
                .catch(() => null),
            // Here rather than on its own, so both passkey buttons arrive in
            // one paint. Only a browser that says NO hides the second button:
            // many do not say at all.
            Promise.resolve()
                .then(getBrowserCapabilities)
                .then((can) => can.hybridTransport !== 'unsupported')
                .catch(() => true),
        ]).then(([providers, uiConfig, codeSupported]) => {
            if (cancelled) return;
            // Set BEFORE the early return below. The credentials-hidden
            // branch exits, and production HAS it set — so reading this after
            // the return would leave the registration link hidden on exactly
            // the deployment that needs it most, where sign-in is OAuth-only
            // and `/start` is the sole way to make an account. This is the
            // trap the removed Turnstile read used to carry a warning about;
            // the warning outlived the read.
            if (typeof uiConfig?.registrationOpen === 'boolean') {
                setRegistrationOpen(uiConfig.registrationOpen);
            }
            // BEFORE the early return below, for the reason the comment
            // above gives about `registrationOpen`: the credentials-hidden
            // branch exits, and production HAS it set — so reading this after
            // the return would hide the Apple button on exactly the
            // deployment where sign-in is OAuth-only (#1673).
            setAppleAvailable(Boolean(providers?.apple));
            // Before the early return too, for the same reason: passkeys are
            // for exactly the OAuth-only deployment that hides the form.
            const passkeys = Boolean(providers?.passkey) && browserSupportsWebAuthn();
            setPasskeyAvailable(passkeys);
            setPasskeyElsewhere(passkeys && codeSupported);

            if (uiConfig?.credentialsFormHidden === true) {
                setCredentialsEnabled(false);
                return;
            }
            setCredentialsEnabled(!!providers?.credentials);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const handleCredentialsSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        setError('');
        setLoading(true);

        const formData = new FormData(e.currentTarget);
        const submitEmail = (formData.get('email') as string) || email;
        const submitPassword = (formData.get('password') as string) || password;

        try {
            // Sign in via NextAuth credentials provider
            const result = await signIn('credentials', {
                email: submitEmail,
                password: submitPassword,
                redirect: false,
                callbackUrl,
            });

            if (result?.error) {
                const raw = extractErrorMessage(result.error, t('loginFailed'));
                if (raw === 'EmailNotVerified') throw new Error(t('emailNotVerified'));
                throw new Error(raw === 'CredentialsSignin' ? t('invalidCredentials') : raw);
            }

            // Force a native hard redirect. 
            // Using router.push() + router.refresh() synchronously causes App Router transition 
            // cancellations/race conditions, leaving the user stuck on /login permanently.
            window.location.href = callbackUrl;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } catch (err: any) {
            setError(err.message);
            // A Turnstile token may be redeemed once. Whatever failed — a
        } finally {
            setLoading(false);
        }
    };

    const handleResendVerification = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        if (!resendEmail) return;
        setResendState('sending');
        try {
            await fetch('/api/auth/verify-email/resend', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: resendEmail }),
            });
        } catch {
            // Uniform response is the whole point — we never branch on
            // outcome here either. Network errors get the same "sent"
            // state so the UI doesn't leak that the backend is reachable
            // for some emails and not others.
        }
        setResendState('sent');
    };

    /**
     * «Вход с passkey» (#3478): a challenge from the server, the browser's own
     * passkey sheet, then the `passkey` provider verifies. Closing the sheet
     * is the person changing their mind, so it says nothing; every other
     * failure says the same thing, like a wrong password does.
     *
     * `onAnotherDevice` asks the browser to start with a code that the phone
     * holding the passkey scans and approves. The browser draws the code, never
     * this page: its own exchange checks over Bluetooth that the two devices
     * are side by side, and the passkey signs for this host only. A code of ours
     * would have neither, so a stranger could send theirs to a farmer to scan.
     * `hints` is a preference. A browser that ignores it opens its usual sheet,
     * where another device is one of the choices.
     */
    const handlePasskeySignIn = async (onAnotherDevice = false) => {
        setError('');
        setLoading(true);
        try {
            const optionsRes = await fetch('/api/auth/passkey/options', { method: 'POST' });
            if (!optionsRes.ok) throw new Error('options');
            const { challengeId, options } = await optionsRes.json();
            const response = await startAuthentication({
                optionsJSON: onAnotherDevice ? { ...options, hints: ['hybrid'] } : options,
            });
            const result = await signIn('passkey', {
                challengeId,
                response: JSON.stringify(response),
                redirect: false,
                callbackUrl,
            });
            if (result?.error) throw new Error('signin');
            window.location.href = callbackUrl;
        } catch (err) {
            if ((err as { name?: string })?.name !== 'NotAllowedError') setError(t('passkeyFailed'));
            setLoading(false);
        }
    };

    const handleOAuthSignIn = async (provider: string) => {
        setError('');
        setLoading(true);
        try {
            await signIn(provider, { callbackUrl });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } catch (err: any) {
            setError(err.message);
            setLoading(false);
        }
    };

    return (
        <div className="min-h-screen flex items-center justify-center bg-bg-page p-4">
            {/* Background effects */}
            <div className="absolute inset-0 overflow-hidden pointer-events-none">
                <div className="absolute -top-40 -right-40 w-80 h-80 rounded-full bg-[var(--brand-default)]/10 blur-3xl" />
                <div className="absolute -bottom-40 -left-40 w-80 h-80 rounded-full bg-[var(--brand-emphasis)]/10 blur-3xl" />
            </div>

            <div className="relative w-full max-w-md">
                {/* Logo — the header tile the app uses (owner, 2026-12-20): the
                    logo's fixed gold with the furrows and the green seedling,
                    the same drawing as the phone's app icon. */}
                <div className="text-center mb-8 animate-fadeIn">
                    <div className="inline-flex mb-3">
                        <div className="w-16 h-16 rounded-lg overflow-hidden bg-gradient-to-br from-[var(--logo-tile-start)] via-[var(--logo-tile-mid)] to-[var(--logo-tile-end)] shadow-[var(--nav-band-glow)]">
                            <AgrentLogoMark className="h-full w-full" />
                        </div>
                    </div>
                    <Heading level={1}>
                        {t('title')}
                    </Heading>
                    <p className="text-content-muted text-sm mt-1">{t('subtitle')}</p>
                </div>

                {/* Form */}
                <Card className="animate-fadeIn">
                    {awaitingVerification ? null : (
                        <Heading level={2} className="mb-6">
                            {t('signIn')}
                        </Heading>
                    )}

                    {(error || redirectErrorMessage) && (
                        <InlineNotice variant="error" className="mb-4" icon={null}>
                            {error || redirectErrorMessage}
                        </InlineNotice>
                    )}

                    {awaitingVerification ? (
                        <div className="space-y-default">
                            <Heading level={3}>{t('checkInboxTitle')}</Heading>
                            <p className="text-sm text-content-muted">
                                {t('checkInboxBody', { email: awaitingVerification })}
                            </p>
                            <Button
                                type="button"
                                variant="secondary"
                                className="w-full"
                                onClick={() => setAwaitingVerification(null)}
                            >
                                {t('signInLink')}
                            </Button>
                        </div>
                    ) : null}

                    {verifyStatus === 'confirm' && (
                        <InlineNotice variant="info" className="mb-4" icon={null}>
                            <p>{t('verifyConfirmBody')}</p>
                            <Button
                                variant="primary"
                                className="mt-3"
                                disabled={confirming}
                                onClick={confirmEmail}
                            >
                                {t('verifyConfirm')}
                            </Button>
                        </InlineNotice>
                    )}
                    {/* After the deletion screen signs the person out. */}
                    <DeletionRequestedNotice
                        deletion={searchParams?.get('deletion')}
                        erasesAt={searchParams?.get('erasesAt')}
                        apple={searchParams?.get('apple')}
                    />
                    {verifyStatus === 'verified' && (
                        <InlineNotice variant="success" className="mb-4" icon={null}>
                            {t('verifyVerified')}
                        </InlineNotice>
                    )}
                    {verifyStatus === 'expired' && (
                        <InlineNotice variant="warning" className="mb-4" icon={null}>
                            {t('verifyExpired')}
                        </InlineNotice>
                    )}
                    {verifyStatus === 'invalid' && (
                        <InlineNotice variant="warning" className="mb-4" icon={null}>
                            {t('verifyInvalid')}
                        </InlineNotice>
                    )}

                    {/* From a password page or an old password link (OD71). */}
                    {searchParams?.get('passwords') === 'closed' && (
                        <InlineNotice variant="info" className="mb-4" icon={null}>
                            {t('passwordsClosed')}
                        </InlineNotice>
                    )}
                    {searchParams?.get('reset') === 'success' && (
                        <InlineNotice variant="success" className="mb-4" icon={null}>
                            {t('passwordReset')}
                        </InlineNotice>
                    )}
                    {searchParams?.get('passwordChanged') === '1' && (
                        <InlineNotice variant="success" className="mb-4" icon={null}>
                            {t('passwordChanged')}
                        </InlineNotice>
                    )}

                    {/* OAuth Buttons — Polish PR-4: <Button variant="secondary">
                        instead of hand-rolled slate utility classes. Text
                        only since 2026-12-20 (owner: «Remove the logos from
                        the website login page») — the provider's name says
                        which button is which. Suppressed while awaitingVerification so the card
                        reads as one coherent "check your inbox" state
                        rather than an inbox panel sitting above unrelated
                        sign-in affordances. */}
                    {awaitingVerification ? null : (
                        <div className="space-y-compact mb-6">
                            <Button
                                type="button"
                                variant="secondary"
                                onClick={() => handleOAuthSignIn('google')}
                                disabled={loading}
                                className="w-full"
                            >
                                {t('continueWithGoogle')}
                            </Button>
                            {/* No «Вход с Microsoft» (owner ruling 2026-12-21).
                                Production's Entra app admits ONE directory
                                (#2140), so most farmers who tapped it failed.
                                The provider stays registered in `src/auth.ts`
                                and the Entra provider rows and group mappings
                                are kept, but nothing STARTS a Microsoft
                                sign-in while this is hidden: the native
                                handoff redirects here, and this page no longer
                                offers it. Reverting the change brings it back. */}
                            {/* Apple (#1673). Rendered only when the provider
                                is registered — see `appleAvailable` above.

                                This button did not exist, and that was the
                                whole of the bug: `/api/auth/providers` listed
                                `apple` once the four variables were set, the
                                callback URL was accepted by Apple, and no user
                                could reach any of it because the login page
                                hardcodes its provider list.

                                It matters more than one missing option. An iOS
                                user who signed in with Hide My Email has a
                                `@privaterelay.appleid.com` address that no
                                other provider can match, so Apple on web is
                                their ONLY route to their account from a
                                browser. */}
                            {appleAvailable ? (
                                <Button
                                    type="button"
                                    variant="secondary"
                                    onClick={() => handleOAuthSignIn('apple')}
                                    disabled={loading}
                                    className="w-full"
                                >
                                    {t('continueWithApple')}
                                </Button>
                            ) : null}
                            {appleAvailable ? (
                                <p className="text-xs text-content-muted">{t('appleExistingAccount')}</p>
                            ) : null}
                            {/* «Вход с passkey» (#3478). Existing accounts only —
                                a passkey is added on the security page after
                                signing in the usual way. */}
                            {passkeyAvailable ? (
                                <Button
                                    type="button"
                                    variant="secondary"
                                    onClick={() => handlePasskeySignIn()}
                                    disabled={loading}
                                    className="w-full"
                                >
                                    {t('continueWithPasskey')}
                                </Button>
                            ) : null}
                            {passkeyElsewhere ? (
                                <>
                                    <Button
                                        type="button"
                                        variant="secondary"
                                        onClick={() => handlePasskeySignIn(true)}
                                        disabled={loading}
                                        className="w-full"
                                        aria-describedby="passkey-elsewhere-hint"
                                    >
                                        {t('continueWithPasskeyElsewhere')}
                                    </Button>
                                    <p id="passkey-elsewhere-hint" className="text-xs text-content-muted">
                                        {t('passkeyElsewhereHint')}
                                    </p>
                                </>
                            ) : null}
                        </div>
                    )}

                    {/* null = provider list still resolving → reserve the
                        form's space (CLS fix); true = show it; false =
                        OAuth-only server, render nothing. */}
                    {awaitingVerification ? null : credentialsEnabled === null ? (
                        <CredentialsFormSkeleton />
                    ) : credentialsEnabled ? (
                        <>
                            {/* Divider */}
                            <div className="relative mb-6">
                                <div className="absolute inset-0 flex items-center">
                                    <div className="w-full border-t border-border-subtle" />
                                </div>
                                <div className="relative flex justify-center text-xs">
                                    <span className="px-2 bg-bg-page text-content-muted">{t('orContinueWithEmail')}</span>
                                </div>
                            </div>

                            {/* Credentials Form */}
                            {/* id="credentials-form" lets E2E scope its
                                selectors inside this form so the resend-
                                verification form below (which has its own
                                email + submit button) doesn't collide with
                                `input[type="email"]` / `button[type="submit"]`
                                lookups. Don't drop this id without updating
                                tests/e2e/e2e-utils.ts. */}
                            <form id="credentials-form" onSubmit={handleCredentialsSubmit} method="post" action="#" className="space-y-default">
                                <div>
                                    <label htmlFor="login-email" className="input-label">{t('email')}</label>
                                    <input id="login-email" className="input" type="email" name="email" autoComplete="email" inputMode="email" enterKeyHint="next" value={email} onChange={(e) => setEmail(e.target.value)} required placeholder={t('emailPlaceholder')} />
                                </div>
                                <div>
                                    <label htmlFor="login-password" className="input-label">{t('password')}</label>
                                    <input id="login-password" className="input" type="password" name="password" autoComplete="current-password" enterKeyHint="done" value={password} onChange={(e) => setPassword(e.target.value)} required placeholder={t('passwordPlaceholder')} minLength={6} />
                                </div>
                                <div className="text-right -mt-2">
                                    <a href="/forgot-password" className="text-xs text-content-emphasis underline underline-offset-2 hover:text-[var(--brand-default)]">{t('forgotPassword')}</a>
                                </div>
                                <Button type="submit" variant="primary" size="sm" className="w-full" disabled={loading}>
                                    {loading ? t('pleaseWait') : t('submitLogin')}
                                </Button>
                            </form>
                        </>
                    ) : null}

                    {/* Outside the password form, and waiting only for the
                        answer about it: production can hide that form
                        (`credentialsFormHidden`), and that says nothing about
                        whether a new farmer may register.

                        Conditional on the flag for the reason the landing page
                        is: `/start` calls `notFound()` when
                        `social.farm-registration` is off, so an offer made
                        while it is off leads to a 404 — a broken site rather
                        than an unlaunched feature.

                        A plain link, not next/link: this page is sent only its
                        own strings, and a client-side navigation would keep
                        them, so the wizard would show its keys. */}
                    {!awaitingVerification && registrationOpen && registration ? (
                        <p className="mt-6 text-center text-sm text-content-muted">
                            {t('noAccount')}{' '}
                            <a
                                href={registration}
                                className="text-content-emphasis underline underline-offset-2 hover:text-[var(--brand-default)]"
                            >
                                {t('registerLink')}
                            </a>
                        </p>
                    ) : null}
                    {!awaitingVerification && credentialsEnabled ? (
                        <>
                            {/* Resend verification — shown unconditionally because
                                the endpoint returns a uniform response regardless
                                of whether the email is registered / verified / rate-
                                limited, so exposing the form doesn't leak account
                                state. Sits below the sign-in/register toggle so it
                                doesn't steal the primary eye path. */}
                            <div className="mt-6 pt-4 border-t border-border-subtle">
                                {resendState === 'sent' ? (
                                    <p
                                        role="status"
                                        className="text-xs text-content-muted text-center"
                                    >
                                        {t('resendSent')}
                                    </p>
                                ) : (
                                    <form
                                        onSubmit={handleResendVerification}
                                        className="flex items-center gap-tight"
                                    >
                                        <input
                                            type="email"
                                            name="resendEmail"
                                            autoComplete="email"
                                            inputMode="email"
                                            enterKeyHint="send"
                                            aria-label={t('resendEmailAria')}
                                            className="input flex-1 text-base md:text-xs"
                                            placeholder={t('resendEmailPlaceholder')}
                                            value={resendEmail}
                                            onChange={(e) => setResendEmail(e.target.value)}
                                        />
                                        <button
                                            type="submit"
                                            disabled={resendState === 'sending' || !resendEmail}
                                            className="text-xs text-content-emphasis underline underline-offset-2 hover:text-[var(--brand-default)] disabled:text-content-subtle disabled:no-underline"
                                        >
                                            {resendState === 'sending' ? t('resendSending') : t('resend')}
                                        </button>
                                    </form>
                                )}
                            </div>
                        </>
                    ) : null}
                </Card>
            </div>
        </div>
    );
}

function LoginFallback() {
    const t = useTranslations('login');
    return (
        <div className="min-h-screen flex items-center justify-center bg-bg-page">
            <div className="text-content-muted">{t('loading')}</div>
        </div>
    );
}

export default function LoginPage() {
    return (
        <Suspense fallback={<LoginFallback />}>
            <LoginForm />
        </Suspense>
    );
}
