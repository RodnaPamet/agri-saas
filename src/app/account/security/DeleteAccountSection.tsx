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
 *   review    → every farm the person is the only owner of. Each must be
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
 * A 401 or a lost answer means UNKNOWN — the request may have landed and
 * revoked this very session — so the person is told to sign in and check.
 *
 * State holds discriminants and codes, never rendered copy — `DeviceList`
 * records why: a translator in a callback's dependency list refetches in a
 * loop.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Heading } from '@/components/ui/typography';
import { signOutAndPurge } from '@/lib/auth/sign-out';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export interface DeletionState {
    requestedAt: string;
    erasesAt: string;
    /** False for a moderation closure — the server refuses that cancel. */
    cancellable?: boolean;
}

interface Candidate {
    userId: string;
    name: string | null;
    email: string;
    role: string;
}

interface FarmLeftWithoutOwner {
    tenantSlug: string;
    farmName: string;
    otherActiveMembers: number;
    excludedMechanisators: number;
    /** The farm's second factor is owed: `candidates` is empty and a handover answers `MFA_REQUIRED`. */
    needsSecondFactor: boolean;
    candidates: Candidate[];
}

/**
 * The farm's code page, coming back to this section afterwards. `next` goes
 * through `sanitizeRedirectPath` on that page, and a same-site path with a
 * fragment survives it.
 */
function codePageHref(tenantSlug: string): string {
    return `/t/${encodeURIComponent(tenantSlug)}/auth/mfa?next=${encodeURIComponent('/account/security#delete-account')}`;
}

type Stage = 'idle' | 'review' | 'confirm';
type FarmsState =
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'ready'; farms: FarmLeftWithoutOwner[] }
    | { status: 'failed' }
    /** The person chose to go on after a failed check. */
    | { status: 'skipped' };
type RequestOutcome = null | 'failed' | 'unknown' | 'recordedSignOutFailed';
/** Per farm: handed to someone (their display label), or left. */
type Resolution = { kind: 'handedOver'; name: string } | { kind: 'skipped' };

/** The farms check, as the state it leads to — never throws. */
async function fetchFarms(): Promise<FarmsState> {
    try {
        const res = await fetch('/api/account/deletion/farms', { cache: 'no-store' });
        if (!res.ok) return { status: 'failed' };
        const data = (await res.json()) as { farms: FarmLeftWithoutOwner[] };
        return { status: 'ready', farms: data.farms };
    } catch {
        return { status: 'failed' };
    }
}

/** A coded refusal's code, or null — the copy is chosen at render. */
async function errorCodeOf(res: Response): Promise<string | null> {
    try {
        const body = (await res.json()) as { error?: { code?: unknown } };
        return typeof body?.error?.code === 'string' ? body.error.code : null;
    } catch {
        return null;
    }
}

export function DeleteAccountSection({
    graceDays,
    initialDeletion,
}: {
    graceDays: number;
    initialDeletion: DeletionState | null;
}) {
    const t = useTranslations('account.security.deletion');
    const notice = useTranslations('privacy');
    const { formatDate } = useDateFormat();

    const [deletion, setDeletion] = useState<DeletionState | null>(initialDeletion);
    const [stage, setStage] = useState<Stage>('idle');
    // A pending deletion loads its farm rows on mount, so it STARTS loading.
    const [farms, setFarms] = useState<FarmsState>(initialDeletion ? { status: 'loading' } : { status: 'idle' });
    const [resolved, setResolved] = useState<Record<string, Resolution>>({});
    const [word, setWord] = useState('');
    const [busy, setBusy] = useState(false);
    const [requestOutcome, setRequestOutcome] = useState<RequestOutcome>(null);
    const [cancelState, setCancelState] = useState<'idle' | 'failed' | 'done'>('idle');

    // Focus follows the step, so a keyboard or screen-reader user is taken to
    // what just appeared rather than left on a button that is gone.
    const reviewRef = useRef<HTMLDivElement>(null);
    const confirmRef = useRef<HTMLDivElement>(null);
    const startRef = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        if (stage === 'review') reviewRef.current?.focus();
        if (stage === 'confirm') confirmRef.current?.focus();
    }, [stage]);

    const loadFarms = useCallback(async () => {
        setFarms({ status: 'loading' });
        setFarms(await fetchFarms());
    }, []);

    // A pending deletion shows the farm rows straight away: the handover is
    // still possible during the 30 days, and the freeze is what it is for.
    // Mount only — a deletion made pending later is followed by a sign-out.
    const pending = deletion !== null;
    const initiallyPending = initialDeletion !== null;
    useEffect(() => {
        if (!initiallyPending) return;
        let live = true;
        void fetchFarms().then((next) => {
            if (live) setFarms(next);
        });
        return () => {
            live = false;
        };
    }, [initiallyPending]);

    const start = async () => {
        setResolved({});
        setRequestOutcome(null);
        setCancelState('idle');
        setStage('review');
        await loadFarms();
    };

    const request = async () => {
        setBusy(true);
        setRequestOutcome(null);
        let res: Response;
        try {
            res = await fetch('/api/account/deletion', { method: 'POST' });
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
        if (!res.ok) {
            setRequestOutcome('failed');
            setBusy(false);
            return;
        }

        // Recorded. Every session was revoked by it, this one included, so
        // signing out says so instead of leaving a page that fails on its next
        // click — and purges what this device cached, like every sign-out.
        let erasesAt: string | null = null;
        try {
            const body = (await res.json()) as { erasesAt?: unknown };
            erasesAt = typeof body.erasesAt === 'string' ? body.erasesAt : null;
        } catch {
            erasesAt = null;
        }
        const callbackUrl = erasesAt
            ? `/login?deletion=requested&erasesAt=${encodeURIComponent(erasesAt)}`
            : '/login?deletion=requested';
        try {
            await signOutAndPurge({ callbackUrl });
        } catch {
            setRequestOutcome('recordedSignOutFailed');
            setBusy(false);
        }
    };

    const cancel = async () => {
        setBusy(true);
        try {
            const res = await fetch('/api/account/deletion', { method: 'DELETE' });
            if (!res.ok) throw new Error('cancel');
            setDeletion(null);
            setStage('idle');
            setWord('');
            setFarms({ status: 'idle' });
            setCancelState('done');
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

    const listed = farms.status === 'ready' ? farms.farms : [];
    // A farm with nobody else on it needs no decision; every other one does.
    const needsDecision = listed.filter((f) => f.otherActiveMembers > 0);
    const allResolved =
        farms.status === 'skipped' ||
        (farms.status === 'ready' && needsDecision.every((f) => resolved[f.tenantSlug]));
    const wordMatches = word.trim().toLocaleUpperCase() === t('confirmWord').toLocaleUpperCase();

    const farmRows = (allowSkip: boolean) =>
        listed.length > 0 ? (
            <div className="space-y-default">
                <p className="text-xs font-[560] text-content-emphasis">{t('farms.title')}</p>
                <p className="text-xs text-content-muted">{t('farms.explanation')}</p>
                <ul className="space-y-default">
                    {listed.map((farm) => (
                        <FarmRow
                            key={farm.tenantSlug}
                            farm={farm}
                            resolution={resolved[farm.tenantSlug]}
                            locked={busy || stage === 'confirm'}
                            allowSkip={allowSkip}
                            onHandedOver={(name) =>
                                setResolved((r) => ({ ...r, [farm.tenantSlug]: { kind: 'handedOver', name } }))
                            }
                            onSkip={() => setResolved((r) => ({ ...r, [farm.tenantSlug]: { kind: 'skipped' } }))}
                        />
                    ))}
                </ul>
            </div>
        ) : null;

    const farmsFailure =
        farms.status === 'failed' ? (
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
                    {deletion.cancellable !== false ? (
                        <div className="space-y-compact">
                            <Button variant="primary" onClick={cancel} disabled={busy} id="cancel-account-deletion">
                                {t('cancel')}
                            </Button>
                            {cancelState === 'failed' ? (
                                <p role="status" className="text-xs text-content-error">
                                    {t('failed.cancel')}
                                </p>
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
                                    disabled={busy || !wordMatches}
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
                                        <a href="/login?next=/account/security" className="underline underline-offset-2">
                                            {t('signInAgain')}
                                        </a>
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

/** Two members with one name, or none, are told apart by email. */
function candidateLabels(
    candidates: Candidate[],
    unnamed: string,
    roleOf: (r: string) => string,
): { value: string; label: string }[] {
    const counts = new Map<string, number>();
    for (const c of candidates) if (c.name) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
    return candidates.map((c) => {
        const ambiguous = !c.name || (counts.get(c.name) ?? 0) > 1;
        const who = ambiguous ? `${c.name ?? unnamed} (${c.email})` : (c.name as string);
        return { value: c.userId, label: `${who} — ${roleOf(c.role)}` };
    });
}

function FarmRow({
    farm,
    resolution,
    locked,
    allowSkip,
    onHandedOver,
    onSkip,
}: {
    farm: FarmLeftWithoutOwner;
    resolution: Resolution | undefined;
    locked: boolean;
    allowSkip: boolean;
    onHandedOver: (name: string) => void;
    onSkip: () => void;
}) {
    const t = useTranslations('account.security.deletion.farms');
    const roles = useTranslations('authEnums.role');
    const errors = useTranslations('errors');

    const [pickedId, setPickedId] = useState<string | null>(null);
    const [confirming, setConfirming] = useState(false);
    const [busy, setBusy] = useState(false);
    /** A refusal code, or 'generic' — the copy is chosen at render. */
    const [failure, setFailure] = useState<string | null>(null);

    const options: { value: string; label: string }[] = candidateLabels(farm.candidates, t('unnamedMember'), (r) => roles(r));
    const picked = farm.candidates.find((c) => c.userId === pickedId) ?? null;
    const pickedLabel = options.find((o) => o.value === pickedId)?.label ?? '';

    const handOver = async () => {
        if (!picked) return;
        setBusy(true);
        setFailure(null);
        try {
            const res = await fetch('/api/account/deletion/handover', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tenantSlug: farm.tenantSlug, newOwnerUserId: picked.userId }),
            });
            if (!res.ok) {
                setFailure((await errorCodeOf(res)) ?? 'generic');
                return;
            }
            onHandedOver(picked.name ?? picked.email);
        } catch {
            setFailure('generic');
        } finally {
            setBusy(false);
        }
    };

    // The server's own sentence for a coded refusal, when the catalogue has
    // one; otherwise the screen's.
    const failureText =
        failure === null
            ? null
            : failure !== 'generic' && typeof errors.has === 'function' && errors.has(failure)
              ? errors(failure)
              : t('handoverFailed');

    return (
        <li className="space-y-compact rounded-lg border border-border-subtle p-3">
            <p className="text-xs font-[560] text-content-emphasis">
                {t('row', { farm: farm.farmName, count: farm.otherActiveMembers })}
            </p>

            {farm.otherActiveMembers === 0 ? (
                <p className="text-xs text-content-muted">{t('alone', { farm: farm.farmName })}</p>
            ) : resolution?.kind === 'handedOver' ? (
                <p role="status" className="text-xs text-content-success">
                    {t('done', { name: resolution.name, farm: farm.farmName })}
                </p>
            ) : resolution?.kind === 'skipped' ? (
                <p role="status" className="text-xs text-content-warning">
                    {t('skipWarning', { farm: farm.farmName })}
                </p>
            ) : (
                <div className="space-y-compact">
                    {farm.needsSecondFactor ? (
                        // A list with no candidates here does NOT mean nobody can
                        // take over: the server withholds them until the farm's
                        // code is presented, and a handover would answer
                        // MFA_REQUIRED. Skipping stays possible below.
                        <p className="text-xs text-content-muted">
                            {t('needsSecondFactor', { farm: farm.farmName })}{' '}
                            <Link
                                href={codePageHref(farm.tenantSlug)}
                                className="text-content-link underline"
                            >
                                {t('enterCode')}
                            </Link>
                        </p>
                    ) : options.length === 0 ? (
                        <p className="text-xs text-content-muted">
                            {t('nobodyEligible', { farm: farm.farmName })}
                        </p>
                    ) : null}
                    {options.length > 0 ? (
                        <div className="flex flex-wrap items-end gap-compact">
                            <FormField label={t('picker')}>
                                <Combobox
                                    id={`handover-${farm.tenantSlug}`}
                                    options={options as ComboboxOption[]}
                                    selected={(options as ComboboxOption[]).find((o) => o.value === pickedId) ?? null}
                                    setSelected={(opt) => setPickedId(opt?.value ?? null)}
                                    placeholder={t('picker')}
                                    matchTriggerWidth
                                />
                            </FormField>
                            <Button
                                variant="primary"
                                onClick={() => setConfirming(true)}
                                disabled={locked || busy || !picked}
                            >
                                {t('handOver')}
                            </Button>
                        </div>
                    ) : null}
                    {failureText ? (
                        <p role="status" className="text-xs text-content-error">
                            {failureText}
                        </p>
                    ) : null}
                    {farm.excludedMechanisators > 0 ? (
                        <p className="text-xs text-content-muted">{t('mechanisatorNote')}</p>
                    ) : null}
                    {allowSkip ? (
                        <Button variant="ghost" onClick={onSkip} disabled={locked || busy}>
                            {t('skip')}
                        </Button>
                    ) : null}
                </div>
            )}

            {confirming && picked ? (
                <ConfirmDialog
                    showModal
                    setShowModal={() => setConfirming(false)}
                    tone="warning"
                    title={t('confirmTitle', { name: pickedLabel, farm: farm.farmName })}
                    description={t('confirmBody')}
                    confirmLabel={t('handOver')}
                    onConfirm={async () => {
                        setConfirming(false);
                        await handOver();
                    }}
                />
            ) : null}
        </li>
    );
}
