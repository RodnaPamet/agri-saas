'use client';
import { useEffect, useState, Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { getProviders, signIn } from 'next-auth/react';
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { useTranslations, useLocale } from 'next-intl';

import { messageKeyForErrorParam } from '@/lib/auth/redirect-error-codes';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Heading } from '@/components/ui/typography';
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

type VerifyStatus = 'verified' | 'invalid' | 'expired';


function LoginForm() {
    const searchParams = useSearchParams();
    // R-1: default post-sign-in destination is /tenants so the picker logic
    // takes over (0 → /no-tenant, 1 → direct, >1 → picker list).
    const callbackUrl = searchParams?.get('callbackUrl') || '/tenants';
    const verifyStatusParam = searchParams?.get('verifyStatus');
    const verifyStatus: VerifyStatus | null =
        verifyStatusParam === 'verified' ||
        verifyStatusParam === 'invalid' ||
        verifyStatusParam === 'expired'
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
     * two neighbours. Google and Microsoft are hardcoded because their
     * credentials have always been present; Apple's four `APPLE_*` variables
     * are genuinely optional, and `src/auth.ts` registers the provider ONLY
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
     * cannot complete is worse than one that is absent, and the other two
     * remain either way.
     */
    const [appleAvailable, setAppleAvailable] = useState(false);
    /** #3478 — the server offers passkeys AND this browser can make one. */
    const [passkeyAvailable, setPasskeyAvailable] = useState(false);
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
        ]).then(([providers, uiConfig]) => {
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
            setPasskeyAvailable(Boolean(providers?.passkey) && browserSupportsWebAuthn());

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
     */
    const handlePasskeySignIn = async () => {
        setError('');
        setLoading(true);
        try {
            const optionsRes = await fetch('/api/auth/passkey/options', { method: 'POST' });
            if (!optionsRes.ok) throw new Error('options');
            const { challengeId, options } = await optionsRes.json();
            const response = await startAuthentication({ optionsJSON: options });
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
                {/* Logo */}
                <div className="text-center mb-8 animate-fadeIn">
                    <div className="inline-flex items-center gap-tight mb-2">
                        <div className="w-10 h-10 rounded-lg bg-[var(--brand-default)] flex items-center justify-center">
                            <svg className="w-6 h-6 text-content-inverted" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
                            </svg>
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
                        instead of hand-rolled slate utility classes. The
                        SVG icons keep their brand colours (Google's
                        red/blue/green/yellow, Microsoft's four-square)
                        because those are the third-party brand marks.
                        Suppressed while awaitingVerification so the card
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
                                <svg className="w-5 h-5" viewBox="0 0 24 24" aria-hidden="true">
                                    <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" />
                                    <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
                                    <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
                                    <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
                                </svg>
                            </Button>
                            <Button
                                type="button"
                                variant="secondary"
                                onClick={() => handleOAuthSignIn('microsoft-entra-id')}
                                disabled={loading}
                                className="w-full"
                            >
                                {t('continueWithMicrosoft')}
                                <svg className="w-5 h-5" viewBox="0 0 21 21" aria-hidden="true">
                                    <rect x="1" y="1" width="9" height="9" fill="#F25022" />
                                    <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
                                    <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
                                    <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
                                </svg>
                            </Button>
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
                                browser.

                                The mark is `currentColor`, not a brand colour:
                                Apple's guidelines require the logo in black or
                                white, so it follows the theme rather than
                                fighting it. */}
                            {appleAvailable ? (
                                <Button
                                    type="button"
                                    variant="secondary"
                                    onClick={() => handleOAuthSignIn('apple')}
                                    disabled={loading}
                                    className="w-full"
                                >
                                    {t('continueWithApple')}
                                    <svg className="w-5 h-5" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
                                        <path d="M17.05 12.73c-.02-2.2 1.8-3.26 1.88-3.31-1.02-1.5-2.61-1.7-3.18-1.73-1.35-.14-2.64.79-3.33.79-.69 0-1.75-.77-2.87-.75-1.48.02-2.84.86-3.6 2.18-1.54 2.66-.39 6.6 1.1 8.76.73 1.06 1.6 2.25 2.74 2.21 1.1-.05 1.52-.71 2.85-.71 1.33 0 1.7.71 2.86.69 1.18-.02 1.93-1.08 2.65-2.14.84-1.23 1.18-2.42 1.2-2.48-.03-.01-2.3-.88-2.32-3.51zM14.88 5.9c.61-.74 1.02-1.77.91-2.8-.88.04-1.94.59-2.57 1.32-.56.65-1.05 1.7-.92 2.7.98.08 1.98-.5 2.58-1.22z" />
                                    </svg>
                                </Button>
                            ) : null}
                            {/* «Вход с passkey» (#3478). Existing accounts only —
                                a passkey is added on the security page after
                                signing in the usual way. */}
                            {passkeyAvailable ? (
                                <Button
                                    type="button"
                                    variant="secondary"
                                    onClick={handlePasskeySignIn}
                                    disabled={loading}
                                    className="w-full"
                                >
                                    {t('continueWithPasskey')}
                                </Button>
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

                            {/* The legacy in-page register form is gone: it
                                posted to `/api/auth/register`, which created a
                                user AND a tenant in one call and recorded no
                                terms acceptance (#1376). Registration is the
                                `/start` wizard now.

                                Conditional on the flag for the reason the
                                landing page is: `/start` calls `notFound()`
                                when `social.farm-registration` is off, so an
                                offer made while it is off leads to a 404 — a
                                broken site rather than an unlaunched feature.
                                With it off, this renders nothing and sign-in is
                                the only thing on offer, which is honest. */}
                            {registrationOpen && (
                                <div className="mt-6 text-center text-sm text-content-muted">
                                    <span>
                                        {t('noAccount')}{' '}
                                        <Link
                                            href="/start"
                                            className="text-content-emphasis underline underline-offset-2 hover:text-[var(--brand-default)]"
                                        >
                                            {t('registerLink')}
                                        </Link>
                                    </span>
                                </div>
                            )}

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
