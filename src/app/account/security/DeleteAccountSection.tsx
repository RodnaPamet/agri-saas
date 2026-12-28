'use client';

/**
 * «Изтриване на профила» — the web half of the deletion flow (owner decision
 * 2026-12-22). The privacy notice said a person could ask "from the settings"
 * and there was no such screen; this is it.
 *
 * Stages, and only one goes forward without a deliberate act:
 *
 *   idle      → what goes and what stays, in the privacy notice's OWN words
 *               (`privacy.delete*`), so the screen and the notice cannot drift.
 *   review    → every farm the person is the only owner of, and every
 *               organisation they alone administer (#3797). Each must be
 *               RESOLVED — handed over, or explicitly left — before the
 *               confirm step opens; a farm with nobody else on it is only
 *               mentioned. If the check itself fails, the person may retry or
 *               go on without it: the deletion never depends on an advisory
 *               read.
 *   confirm   → type a word. Not the password: accounts made through Google,
 *               Apple, Entra or SSO have none.
 *   pending   → the date, «Отмени изтриването», and the same farm rows minus
 *               «skip» (there is nothing left to skip past). A request revokes
 *               every session, so after it the person is signed out; signing
 *               back in during the 30 days lands here.
 *
 * A handover is confirmed in a dialog naming the person and the farm, because
 * it takes effect at once and is NOT reversed if the deletion is cancelled.
 *
 * The request and the sign-out are separate outcomes. A 2xx is recorded,
 * whatever the sign-out then does, so "not recorded" is never shown after one.
 * A 401, a 5xx or a lost answer means UNKNOWN — the request may have landed
 * and revoked this very session — so the person is told to sign in and check.
 *
 * The farm rows live in `@/components/account/SoleOwnerFarms`: they name a
 * farm by its slug, and the account subtree is held to needing no farm.
 *
 * State holds discriminants and codes, never rendered copy — `DeviceList`
 * records why: a translator in a callback's dependency list refetches in a
 * loop.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Heading } from '@/components/ui/typography';
import {
    fetchSoleOwnerFarms,
    SIGN_IN_AGAIN_HREF,
    SoleOwnerFarmList,
    type FarmsState,
} from '@/components/account/SoleOwnerFarms';
import { SecondFactorOwedNotice, secondFactorOwedBy } from '@/components/account/SecondFactorOwed';
import { UnsentWorkNotice } from '@/components/account/UnsentWorkNotice';
import { signOutAndPurge } from '@/lib/auth/sign-out';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export interface DeletionState {
    requestedAt: string;
    erasesAt: string;
    /** False for a moderation closure — the server refuses that cancel. */
    cancellable?: boolean;
}

type Stage = 'idle' | 'review' | 'confirm';
type RequestOutcome = null | 'failed' | 'unknown' | 'recordedSignOutFailed';

export function DeleteAccountSection({
    graceDays,
    initialDeletion,
    appleConfirm = false,
}: {
    graceDays: number;
    initialDeletion: DeletionState | null;
    /** Apple is connected, and one more confirmation there can end the link (#3881). */
    appleConfirm?: boolean;
}) {
    const t = useTranslations('account.security.deletion');
    const notice = useTranslations('privacy');
    const { formatDate } = useDateFormat();
    const router = useRouter();

    const [deletion, setDeletion] = useState<DeletionState | null>(initialDeletion);
    const [stage, setStage] = useState<Stage>('idle');
    // A pending deletion loads its farm rows on mount, so it STARTS loading.
    const [farms, setFarms] = useState<FarmsState>(initialDeletion ? { status: 'loading' } : { status: 'idle' });
    // Whether every farm that needs a decision has one; the rows report it.
    // A new `runId` starts the rows over.
    const [rowsResolved, setRowsResolved] = useState(false);
    const [runId, setRunId] = useState(0);
    const [word, setWord] = useState('');
    const [busy, setBusy] = useState(false);
    const [requestOutcome, setRequestOutcome] = useState<RequestOutcome>(null);
    const [cancelState, setCancelState] = useState<'idle' | 'failed' | 'signedOut' | 'done'>('idle');
    // A request or cancel refused with `MFA_REQUIRED`: which farm owes its code.
    const [owedBy, setOwedBy] = useState<{ farm: string | null } | null>(null);

    // Focus follows the step, so a keyboard or screen-reader user is taken to
    // what just appeared rather than left on a button that is gone.
    const reviewRef = useRef<HTMLDivElement>(null);
    const confirmRef = useRef<HTMLDivElement>(null);
    const startRef = useRef<HTMLButtonElement>(null);
    const previousStage = useRef<Stage>(stage);
    useEffect(() => {
        if (stage === 'review') reviewRef.current?.focus();
        if (stage === 'confirm') confirmRef.current?.focus();
        // «Назад» back to the start: the button that opened the flow again.
        if (stage === 'idle' && previousStage.current !== 'idle') startRef.current?.focus();
        previousStage.current = stage;
    }, [stage]);

    const loadFarms = useCallback(async () => {
        setFarms({ status: 'loading' });
        setFarms(await fetchSoleOwnerFarms());
    }, []);

    // A pending deletion shows the farm rows straight away: the handover is
    // still possible during the 30 days, and the freeze is what it is for.
    // Mount only — a deletion made pending later is followed by a sign-out.
    const pending = deletion !== null;
    const initiallyPending = initialDeletion !== null;
    useEffect(() => {
        if (!initiallyPending) return;
        let live = true;
        void fetchSoleOwnerFarms().then((next) => {
            if (live) setFarms(next);
        });
        return () => {
            live = false;
        };
    }, [initiallyPending]);

    const start = async () => {
        setRunId((n) => n + 1);
        setRowsResolved(false);
        setRequestOutcome(null);
        setCancelState('idle');
        setOwedBy(null);
        setStage('review');
        await loadFarms();
    };

    const request = async () => {
        setBusy(true);
        setRequestOutcome(null);
        setOwedBy(null);
        let res: Response;
        try {
            res = await fetch('/api/account/deletion', {
                method: 'POST',
                ...(appleConfirm
                    ? {
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ appleConfirmOnWeb: true }),
                      }
                    : {}),
            });
        } catch {
            // The answer was lost; the request may still have landed.
            setRequestOutcome('unknown');
            setBusy(false);
            return;
        }
        if (res.status === 401) {
            // This session was already revoked — perhaps by this very request
            // arriving earlier — or it expired. Not "not recorded".
            setRequestOutcome('unknown');
            setBusy(false);
            return;
        }
        if (res.status >= 500) {
            // A server failure can come after the write committed.
            setRequestOutcome('unknown');
            setBusy(false);
            return;
        }
        const requestOwedBy = await secondFactorOwedBy(res);
        if (requestOwedBy !== undefined) {
            setOwedBy({ farm: requestOwedBy });
            setBusy(false);
            return;
        }
        if (!res.ok) {
            setRequestOutcome('failed');
            setBusy(false);
            return;
        }

        // Recorded. Every session was revoked by it, this one included, so
        // signing out says so instead of leaving a page that fails on its next
        // click — and purges what this device cached, like every sign-out.
        let erasesAt: string | null = null;
        let appleConfirmUrl: string | null = null;
        let appleLink = 'by_hand';
        try {
            const body = (await res.json()) as { erasesAt?: unknown; appleConfirmUrl?: unknown; appleLink?: unknown };
            if (typeof body.appleLink === 'string') appleLink = body.appleLink;
            appleConfirmUrl = typeof body.appleConfirmUrl === 'string' ? body.appleConfirmUrl : null;
            erasesAt = typeof body.erasesAt === 'string' ? body.erasesAt : null;
        } catch {
            erasesAt = null;
        }
        // Straight on to Apple when it can end the link; Apple's answer comes
        // back to the same line on `/login`, with how it went. Somebody who was
        // told that Apple would ask, and cannot be sent there, is told there that
        // the link is theirs to remove.
        const callbackUrl = appleConfirmUrl
            ?? '/login?deletion=requested'
                + (erasesAt ? `&erasesAt=${encodeURIComponent(erasesAt)}` : '')
                + (appleConfirm ? `&apple=${encodeURIComponent(appleLink)}` : '');
        try {
            await signOutAndPurge({ callbackUrl });
        } catch {
            setRequestOutcome('recordedSignOutFailed');
            setBusy(false);
        }
    };

    const cancel = async () => {
        setBusy(true);
        setOwedBy(null);
        try {
            const res = await fetch('/api/account/deletion', { method: 'DELETE' });
            if (res.status === 401) {
                setCancelState('signedOut');
                return;
            }
            const cancelOwedBy = await secondFactorOwedBy(res);
            if (cancelOwedBy !== undefined) {
                setCancelState('idle');
                setOwedBy({ farm: cancelOwedBy });
                return;
            }
            if (!res.ok) throw new Error('cancel');
            setDeletion(null);
            setStage('idle');
            setWord('');
            setFarms({ status: 'idle' });
            setCancelState('done');
            // The banner and the rest of the page are server-rendered from the
            // pending deletion; this section's state survives the refresh, so
            // focus does too.
            router.refresh();
        } catch {
            setCancelState('failed');
        } finally {
            setBusy(false);
        }
    };

    // After a cancel the pending box is gone; put focus on the way back in.
    useEffect(() => {
        if (cancelState === 'done') startRef.current?.focus();
    }, [cancelState]);

    const allResolved = farms.status === 'skipped' || (farms.status === 'ready' && rowsResolved);
    const wordMatches = word.trim().toLocaleUpperCase() === t('confirmWord').toLocaleUpperCase();

    // Mounted only once the list is READY: an empty list reports "every farm
    // decided", which while it is still loading would be a lie.
    const farmRows = (allowSkip: boolean) =>
        farms.status !== 'ready' ? null : (
        <SoleOwnerFarmList
            key={runId}
            farms={farms.farms}
            organizations={farms.organizations}
            allowSkip={allowSkip}
            deletionPending={pending}
            locked={busy || stage === 'confirm'}
            onAllResolvedChange={setRowsResolved}
        />
    );

    const signInAgain = (
        <a href={SIGN_IN_AGAIN_HREF} className="underline underline-offset-2">
            {t('signInAgain')}
        </a>
    );

    const farmsFailure =
        farms.status === 'secondFactor' ? (
            <SecondFactorOwedNotice farm={farms.farm} anchor="#delete-account" />
        ) : farms.status === 'signedOut' ? (
            <p role="status" className="text-xs text-content-error">
                {t('failed.signedOut')} {signInAgain}
            </p>
        ) : farms.status === 'failed' ? (
            <div className="space-y-compact">
                <p role="status" className="text-xs text-content-error">
                    {t('failed.load')}
                </p>
                <div className="flex flex-wrap gap-compact">
                    <Button variant="secondary" onClick={() => void loadFarms()} id="retry-deletion-farms">
                        {t('retry')}
                    </Button>
                    {!pending ? (
                        <Button variant="ghost" onClick={() => setFarms({ status: 'skipped' })}>
                            {t('continueWithoutCheck')}
                        </Button>
                    ) : null}
                </div>
                {!pending ? <p className="text-xs text-content-muted">{t('continueWithoutCheckHint')}</p> : null}
            </div>
        ) : null;

    return (
        <section className="space-y-default" aria-labelledby="account-deletion" id="delete-account">
            <Heading level={3} id="account-deletion">
                {notice('deleteTitle')}
            </Heading>

            {deletion ? (
                <div className="space-y-default rounded-lg border border-border-default p-3">
                    <p className="text-sm text-content-emphasis">
                        {t('pendingTitle', { date: formatDate(deletion.erasesAt) })}
                    </p>
                    <p className="text-xs text-content-muted">{t('pendingBody')}</p>
                    {/* Asking to leave took down the page of any farm this
                        person was the last accountable owner of; cancelling
                        does not republish it (#3802). */}
                    <p className="text-xs text-content-muted">{t('pendingPublicPage')}</p>
                    {/* Signing in with Apple to get here made the link anew. */}
                    <p className="text-xs text-content-muted">{t('pendingApple')}</p>
                    {deletion.cancellable !== false ? (
                        <div className="space-y-compact">
                            <Button variant="primary" onClick={cancel} disabled={busy} id="cancel-account-deletion">
                                {t('cancel')}
                            </Button>
                            {cancelState === 'failed' ? (
                                <p role="status" className="text-xs text-content-error">
                                    {t('failed.cancel')}
                                </p>
                            ) : cancelState === 'signedOut' ? (
                                <p role="status" className="text-xs text-content-error">
                                    {t('failed.signedOut')} {signInAgain}
                                </p>
                            ) : owedBy ? (
                                <SecondFactorOwedNotice farm={owedBy.farm} anchor="#delete-account" />
                            ) : null}
                        </div>
                    ) : null}
                    {farms.status === 'loading' ? (
                        <p className="text-xs text-content-muted">{t('farms.loading')}</p>
                    ) : null}
                    {farmsFailure}
                    {farmRows(false)}
                </div>
            ) : (
                <>
                    {cancelState === 'done' ? (
                        <p role="status" className="text-xs text-content-success">
                            {t('cancelled')}
                        </p>
                    ) : null}

                    {(['deleteRequest', 'deleteWhatHappens', 'deleteFiles', 'deleteIncomplete'] as const).map(
                        (line) => (
                            <p key={line} className="text-xs text-content-muted">
                                {notice(line, { graceDays })}
                            </p>
                        ),
                    )}
                    {/* Where we can end the link at Apple, say that Apple will
                        ask once more. Otherwise how to remove it by hand, to
                        everybody: the link at Apple can outlive the one we
                        hold. */}
                    <p className="text-xs text-content-muted">{t(appleConfirm ? 'appleConfirm' : 'appleRemoval')}</p>

                    {stage === 'idle' ? (
                        <Button
                            ref={startRef}
                            variant="secondary"
                            onClick={start}
                            disabled={busy}
                            id="start-account-deletion"
                        >
                            {t('start')}
                        </Button>
                    ) : null}

                    {stage !== 'idle' ? (
                        <div ref={reviewRef} tabIndex={-1} className="space-y-default outline-none">
                            <UnsentWorkNotice disabled={busy} />
                            {farms.status === 'loading' ? (
                                <p className="text-xs text-content-muted">{t('farms.loading')}</p>
                            ) : null}
                            {farmsFailure}
                            {farms.status === 'skipped' ? (
                                <p role="status" className="text-xs text-content-warning">
                                    {t('checkSkipped')}
                                </p>
                            ) : null}
                            {farmRows(true)}
                        </div>
                    ) : null}

                    {stage === 'review' ? (
                        <div className="flex flex-wrap gap-compact">
                            <Button
                                variant="secondary"
                                onClick={() => setStage('confirm')}
                                disabled={busy || !allResolved}
                                id="continue-account-deletion"
                            >
                                {t('continue')}
                            </Button>
                            <Button variant="ghost" onClick={() => setStage('idle')} disabled={busy}>
                                {t('back')}
                            </Button>
                        </div>
                    ) : null}

                    {stage === 'confirm' ? (
                        <div
                            ref={confirmRef}
                            tabIndex={-1}
                            className="space-y-default rounded-lg border border-border-emphasis p-3 outline-none"
                        >
                            {/* Download first: once the erasure runs there is nothing to export. */}
                            <p className="text-xs text-content-muted">
                                {t('exportFirst')}{' '}
                                <a className="underline" href="#download-data">
                                    {t('exportFirstLink')}
                                </a>
                            </p>
                            <FormField
                                label={t('confirmLabel', { word: t('confirmWord') })}
                                description={t('confirmHint', { graceDays })}
                            >
                                <Input
                                    id="account-deletion-confirm-word"
                                    value={word}
                                    autoComplete="off"
                                    onChange={(e) => setWord(e.target.value)}
                                />
                            </FormField>
                            <div className="flex flex-wrap gap-compact">
                                <Button
                                    variant="destructive"
                                    onClick={request}
                                    disabled={busy || !wordMatches || !allResolved}
                                    id="confirm-account-deletion"
                                >
                                    {t('confirmAction')}
                                </Button>
                                <Button
                                    variant="ghost"
                                    onClick={() => {
                                        setStage('idle');
                                        setWord('');
                                    }}
                                    disabled={busy}
                                >
                                    {t('back')}
                                </Button>
                            </div>
                            {owedBy ? (
                                <SecondFactorOwedNotice farm={owedBy.farm} anchor="#delete-account" />
                            ) : null}
                            {requestOutcome ? (
                                <p
                                    role="status"
                                    className={
                                        requestOutcome === 'failed'
                                            ? 'text-xs text-content-error'
                                            : 'text-xs text-content-warning'
                                    }
                                >
                                    {t(`requestOutcome.${requestOutcome}`)}{' '}
                                    {requestOutcome !== 'failed' ? (
                                        signInAgain
                                    ) : null}
                                </p>
                            ) : null}
                        </div>
                    ) : null}
                </>
            )}
        </section>
    );
}
