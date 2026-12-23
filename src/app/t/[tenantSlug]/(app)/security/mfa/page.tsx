'use client';
/* TODO(swr-migration): this file has fetch-on-mount + setState
 * patterns flagged by react-hooks/set-state-in-effect. Each call site
 * carries an inline disable directive; collectively they should
 * migrate to useTenantSWR (Epic 69 shape) so the rule can lift. */

import { useDateFormat } from '@/lib/i18n/use-date-format';
import { Card, cardVariants } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/status-badge';
import { cn } from '@/lib/cn';

import { useState, useEffect, useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { sanitizeRedirectPath } from '@/lib/auth/safe-redirect';
import { useTenantApiUrl, useTenantContext, useTenantHref } from '@/lib/tenant-context-provider';
import { goToFullPage } from '@/lib/navigation/full-page';
import { Button } from '@/components/ui/button';
import { ShieldCheck, QrCode as QrCodeIcon, Copy, CheckCircle, XCircle, Trash2, AlertTriangle, X } from 'lucide-react';
// The REAL one. Both modules export `QrCode`; importing the icon by that
// name is what put a decorative glyph where a scannable code belongs (#1646).
import { QrCode } from '@/components/ui/qr-code';
import { useToast } from '@/components/ui/hooks/use-toast';
import { useCopyToClipboard } from '@/components/ui/hooks';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Heading } from '@/components/ui/typography';

interface MfaStatus {
    isEnrolled: boolean;
    isVerified: boolean;
    enrolledAt: string | null;
    verifiedAt: string | null;
    tenantMfaPolicy: string;
    mfaRequired: boolean;
}

interface EnrollmentResult {
    otpauthUrl: string;
    secret: string;
    enrollmentId: string;
}

type Step = 'status' | 'enrolling' | 'verifying';

export default function UserMfaPage() {
    const { formatDate } = useDateFormat();
    const t = useTranslations('mfa');
    const te = useTranslations('mfa.enroll');
    const searchParams = useSearchParams();
    const apiUrl = useTenantApiUrl();
    const tenantHref = useTenantHref();
    // A machine operator may reach this page to present or set up a code, and
    // nothing else: removing one is refused for them, so it is not offered.
    const isOperator = useTenantContext().role === 'MECHANISATOR';
    const [status, setStatus] = useState<MfaStatus | null>(null);
    const [step, setStep] = useState<Step>('status');
    const [enrollment, setEnrollment] = useState<EnrollmentResult | null>(null);
    const [code, setCode] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [submitting, setSubmitting] = useState(false);
    const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);
    const { copy, copied } = useCopyToClipboard({ timeout: 2500 });
    const toast = useToast();

    const fetchStatus = useCallback(async () => {
        try {
            const res = await fetch(apiUrl('/security/mfa/enroll'));
            if (res.ok) {
                setStatus(await res.json());
            }
        } catch {
            setError(te('loadFailed'));
        } finally {
            setLoading(false);
        }
    }, [apiUrl, te]);

    // eslint-disable-next-line react-hooks/set-state-in-effect -- the setState lands after an await, in a later task, so this is not the synchronous render cascade the rule is about; the loader is an async useCallback whose deps cannot change while mounted, so it runs once
    useEffect(() => { fetchStatus(); }, [fetchStatus]);

    const startEnroll = async () => {
        setSubmitting(true);
        setError(null);
        try {
            const res = await fetch(apiUrl('/security/mfa/enroll/start'), { method: 'POST' });
            if (!res.ok) {
                const data = await res.json();
                throw new Error(data.error || 'Failed to start enrollment');
            }
            const data = await res.json();
            setEnrollment(data);
            setStep('enrolling');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Enrollment failed');
        } finally {
            setSubmitting(false);
        }
    };

    const verifyCode = async () => {
        if (code.length !== 6 || !/^\d{6}$/.test(code)) {
            setError(t('invalidCode'));
            return;
        }
        setSubmitting(true);
        setError(null);
        try {
            const res = await fetch(apiUrl('/security/mfa/enroll/verify'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code }),
            });
            const data = await res.json();
            if (data.success) {
                // Somebody sent here mid-sign-in has somewhere to go back TO,
                // and leaving them on this status card is a dead end: in the
                // phone's sign-in sheet the only way onward is the back
                // arrow, which nobody will guess. `next` is set by the
                // challenge page's enrol link; it is sanitised here as well
                // as there, because this page can also be opened directly.
                const resume = searchParams.get('next');
                if (resume) {
                    goToFullPage(sanitizeRedirectPath(resume));
                    return;
                }
                // A first verified code (this card offers set-up only while
                // nothing is verified) makes a farm with a code policy owe
                // one from now on, and this session has not presented it: the
                // cookie still says nothing is owed, so the next in-app
                // navigation is refused until a full load. Go to the code page
                // now, by a full load, and come back here. If the session owes
                // nothing after all, that page re-mints and sends it straight
                // back.
                if (status && status.tenantMfaPolicy !== 'DISABLED') {
                    goToFullPage(
                        `${tenantHref('/auth/mfa')}?next=${encodeURIComponent(tenantHref('/security/mfa'))}`,
                    );
                    return;
                }
                setSuccess(te('enrolledSuccess'));
                setStep('status');
                setEnrollment(null);
                setCode('');
                await fetchStatus();
            } else {
                setError(data.error || te('invalidCodeRetry'));
            }
        } catch {
            setError('Verification failed');
        } finally {
            setSubmitting(false);
        }
    };

    const removeMfa = () => setShowRemoveConfirm(true);

    const performRemoveMfa = async () => {
        setSubmitting(true);
        setError(null);
        try {
            const res = await fetch(apiUrl('/security/mfa/enroll'), { method: 'DELETE' });
            if (res.ok) {
                setSuccess(te('mfaRemoved'));
                await fetchStatus();
                setTimeout(() => setSuccess(null), 3000);
            } else {
                // Refused (a code still owed, an operator, a farm that requires
                // one): say so, rather than closing the dialog on nothing.
                setError(te('removeRefused'));
            }
        } catch {
            setError(te('removeRefused'));
        } finally {
            setSubmitting(false);
        }
    };

    const copySecret = async () => {
        if (!enrollment) return;
        const ok = await copy(enrollment.secret);
        if (ok) {
            toast.success(te('setupKeyCopied'));
        } else {
            toast.error(te('copyFailed'));
        }
    };

    if (loading) {
        return (
            <div className="space-y-section animate-fadeIn">
                <Heading level={2} className="flex items-center gap-tight">
                    <ShieldCheck className="w-6 h-6 text-[var(--brand-default)]" />
                    {t('loadingTitle')}
                </Heading>
                <Card>
                    <div className="animate-pulse space-y-default">
                        <div className="h-4 bg-bg-elevated rounded w-1/3" />
                        <div className="h-20 bg-bg-elevated rounded w-full" />
                    </div>
                </Card>
            </div>
        );
    }

    return (
        <div className="space-y-section animate-fadeIn max-w-2xl">
            <Heading level={1} className="flex items-center gap-tight">
                <ShieldCheck className="w-6 h-6 text-[var(--brand-default)]" />
                {t('title')}
            </Heading>

            {error && (
                <div className={cn(cardVariants({ density: 'compact' }), 'border border-border-error bg-bg-error flex items-center gap-tight')}>
                    <XCircle className="w-4 h-4 text-content-error shrink-0" />
                    <span className="text-sm text-content-error">{error}</span>
                    <button onClick={() => setError(null)} className="ml-auto text-xs text-content-muted hover:text-content-emphasis">
                        <X className="w-4 h-4" />
                    </button>
                </div>
            )}

            {success && (
                <div className={cn(cardVariants({ density: 'compact' }), 'border border-border-success bg-bg-success flex items-center gap-tight')}>
                    <CheckCircle className="w-4 h-4 text-content-success shrink-0" />
                    <span className="text-sm text-content-success">{success}</span>
                </div>
            )}

            {/* Status Card */}
            {step === 'status' && status && (
                <div className={cn(cardVariants(), 'space-y-default')}>
                    <div className="flex items-center justify-between">
                        <div>
                            <Heading level={2}>{te('statusTitle')}</Heading>
                            <p className="text-sm text-content-muted mt-1">
                                {te('tenantPolicy')} <span className="font-medium text-content-default">{status.tenantMfaPolicy}</span>
                            </p>
                        </div>
                        <div>
                            {/* Roadmap-2 PR-7 — canonical StatusBadge
                                replaces the hand-rolled enrolment
                                pill. CheckCircle stays inline as
                                an icon-prefix because the badge
                                doesn't own iconography; future PR
                                may extend StatusBadge to take an
                                `icon` slot. */}
                            {status.isVerified ? (
                                <StatusBadge variant="success">
                                    <CheckCircle className="w-3.5 h-3.5" aria-hidden="true" />
                                    {te('enrolled')}
                                </StatusBadge>
                            ) : (
                                <StatusBadge variant="neutral">
                                    {te('notEnrolled')}
                                </StatusBadge>
                            )}
                        </div>
                    </div>

                    {status.isVerified && status.verifiedAt && (
                        <p className="text-xs text-content-subtle">
                            {te('enrolledSince', { date: formatDate(status.verifiedAt) })}
                        </p>
                    )}

                    {status.mfaRequired && !status.isVerified && (
                        <div className="p-3 rounded-lg border border-border-warning bg-bg-warning flex items-start gap-tight">
                            <AlertTriangle className="w-4 h-4 text-content-warning mt-0.5 shrink-0" />
                            <p className="text-sm text-content-warning">
                                {te('orgRequires')}
                            </p>
                        </div>
                    )}

                    <div className="flex gap-tight pt-2">
                        {!status.isVerified && (
                            <Button
                                variant="primary"
                                onClick={startEnroll}
                                disabled={submitting}
                                id="mfa-enroll-btn"
                                icon={<QrCodeIcon className="w-4 h-4" />}
                            >
                                {submitting ? te('starting') : t('setUpMfa')}
                            </Button>
                        )}
                        {status.isVerified && status.tenantMfaPolicy !== 'REQUIRED' && !isOperator && (
                            <Button
                                variant="destructive-outline"
                                onClick={removeMfa}
                                disabled={submitting}
                                id="mfa-remove-btn"
                                icon={<Trash2 className="w-4 h-4" />}
                            >
                                {t('removeMfa')}
                            </Button>
                        )}
                    </div>
                </div>
            )}

            {/* Enrollment Step: Show Secret + QR */}
            {step === 'enrolling' && enrollment && (
                <div className={cn(cardVariants(), 'space-y-default')}>
                    <div>
                        <Heading level={2} className="mb-1">{te('setupTitle')}</Heading>
                        <p className="text-sm text-content-muted">
                            {te('setupStep1')}
                        </p>
                        <p className="text-sm text-content-muted">
                            {te('setupStep2')}
                        </p>
                    </div>

                    {/* The actual, scannable QR — and a tap-to-hand-off link.
                      *
                      * This was `<QrCode className="…" />` from `lucide-react`:
                      * a PICTURE of a QR code, on a white card, at the size an
                      * enrolment QR goes, in exactly the right place. It looked
                      * finished and could not be scanned. `otpauthUrl` was
                      * declared in the props type above and never referenced —
                      * the server computed it and the page dropped it (#1646).
                      *
                      * The name collision is the whole story: `lucide-react`
                      * exports `QrCode` and so does `@/components/ui/qr-code`.
                      * The icon is now imported as `QrCodeIcon`, which is what
                      * the button on the status card actually wants.
                      *
                      * The ANCHOR is what serves a phone. A person sent here
                      * from the native sign-in sheet has no second device to
                      * scan with, so a QR code is useless to them however real
                      * it is. agrent-ios verified that tapping an `otpauth://`
                      * link inside `ASWebAuthenticationSession` hands off to
                      * the authenticator and does NOT cancel the session — the
                      * sheet is still there afterwards. It must stay a plain
                      * `<a href>`: they tested that and not a scripted
                      * navigation.
                      *
                      * Order is deliberate — link, then QR, then the setup key
                      * below. That covers tap-on-this-phone,
                      * scan-from-a-laptop and copy-into-a-desktop-authenticator
                      * from one layout, instead of treating the native flow as
                      * a special case.
                      */}
                    <div className="flex flex-col items-center gap-default py-4">
                        <a
                            href={enrollment.otpauthUrl}
                            className="text-sm text-[var(--brand-muted)] underline underline-offset-4 hover:no-underline"
                        >
                            {te('openInAuthenticator')}
                        </a>
                        <div className="bg-white p-4 rounded-lg">
                            <QrCode
                                value={enrollment.otpauthUrl}
                                size={192}
                                title={te('setupTitle')}
                            />
                        </div>
                        <p className="text-xs text-content-subtle">
                            {te('cannotScan')}
                        </p>
                    </div>

                    {/* Setup Key */}
                    <div className="p-4 rounded-lg border border-border-default bg-bg-default/50">
                        <label className="text-xs text-content-muted block mb-1">{te('setupKey')}</label>
                        <div className="flex items-center gap-tight">
                            <code className="text-sm font-mono text-[var(--brand-muted)] tracking-wider break-all flex-1">
                                {enrollment.secret}
                            </code>
                            <Button
                                variant="secondary"
                                size="xs"
                                className="shrink-0"
                                onClick={copySecret}
                                icon={copied ? <CheckCircle className="w-3.5 h-3.5 text-content-success" /> : <Copy className="w-3.5 h-3.5" />}
                            >
                                {copied ? te('copied') : te('copy')}
                            </Button>
                        </div>
                    </div>

                    {/* Verification */}
                    <div>
                        <Heading level={3} className="mb-2">
                            {te('setupStep3')}
                        </Heading>
                        <div className="flex gap-tight">
                            <input
                                type="text"
                                inputMode="numeric"
                                maxLength={6}
                                placeholder="000000"
                                value={code}
                                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                                className="input text-center text-lg font-mono tracking-[0.3em] w-full sm:w-40"
                                id="mfa-code-input"
                                autoFocus
                            />
                            <Button
                                variant="primary"
                                onClick={verifyCode}
                                disabled={submitting || code.length !== 6}
                                id="mfa-verify-btn"
                            >
                                {submitting ? t('verifying') : te('verifyEnable')}
                            </Button>
                        </div>
                    </div>

                    <button
                        onClick={() => { setStep('status'); setEnrollment(null); setCode(''); }}
                        className="text-xs text-content-subtle hover:text-content-default transition"
                    >
                        {te('cancelEnrollment')}
                    </button>
                </div>
            )}
            <ConfirmDialog
                showModal={showRemoveConfirm}
                setShowModal={setShowRemoveConfirm}
                tone="danger"
                title={te('removeConfirmTitle')}
                description={te('removeConfirmDesc')}
                confirmLabel={t('removeMfa')}
                onConfirm={performRemoveMfa}
            />
        </div>
    );
}
