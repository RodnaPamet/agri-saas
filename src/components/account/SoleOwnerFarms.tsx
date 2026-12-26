'use client';

/**
 * The farms a person is the only owner of, as the deletion section shows them
 * (#3792): one row per farm, each handed over or explicitly left.
 *
 * It lives here rather than beside the section because the account subtree is
 * held to working with no farm context at all
 * (`account-sections-are-reachable`): the rows name a farm by its slug, for the
 * handover call and the code page, and that knowledge stays in this file.
 *
 * A handover whose answer is lost — a thrown fetch, a 401, a 5xx, or
 * `FARM_NOT_OWNED` (another tab may have handed it over first) — is UNKNOWN,
 * not "not handed over": the change may have committed. The row says so and
 * re-reads the list; a farm no longer listed was handed over. Only a re-read
 * that still lists it says the handover did not happen.
 *
 * A farm that is gone names the person this tab SENT, never whoever the
 * picker shows now: the picker can move while an answer is unknown. And it
 * names nobody when it cannot know — after `FARM_NOT_OWNED` (another tab, or
 * an earlier attempt, may have handed it to someone else), or when a second
 * attempt went to a different person before the first was settled. Then it
 * says «Стопанството вече има друг собственик или не изисква действие.», the
 * phone's sentence. A 401 means this session is over, so the row offers
 * signing in again rather than checking again.
 *
 * State holds discriminants and codes, never rendered copy (see `DeviceList`).
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { codePageHref, currentPagePath, secondFactorOwedBy } from '@/components/account/SecondFactorOwed';

interface Candidate {
    userId: string;
    name: string | null;
    email: string;
    role: string;
}

export interface FarmLeftWithoutOwner {
    tenantSlug: string;
    farmName: string;
    otherActiveMembers: number;
    excludedMechanisators: number;
    /** The farm's second factor is owed: `candidates` is empty and a handover answers `MFA_REQUIRED`. */
    needsSecondFactor: boolean;
    candidates: Candidate[];
}

export type FarmsState =
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'ready'; farms: FarmLeftWithoutOwner[] }
    | { status: 'failed' }
    /** The check answered 401: this session is over. */
    | { status: 'signedOut' }
    /** A farm's code is owed first (`MFA_REQUIRED`); the farm when the refusal named one. */
    | { status: 'secondFactor'; farm: string | null }
    /** The person chose to go on after a failed check. */
    | { status: 'skipped' };

/**
 * Per farm: handed to a named person, gone to an owner this tab cannot name,
 * or left.
 */
type Resolution = { kind: 'handedOver'; name: string } | { kind: 'ownerUnknown' } | { kind: 'skipped' };

/** Where «Влезте отново» goes: back to the deletion section. */
export const SIGN_IN_AGAIN_HREF = `/login?next=${encodeURIComponent('/account/security')}`;

/** The farms check, as the state it leads to — never throws. */
export async function fetchSoleOwnerFarms(): Promise<FarmsState> {
    try {
        const res = await fetch('/api/account/deletion/farms', { cache: 'no-store' });
        if (res.status === 401) return { status: 'signedOut' };
        if (res.status === 403) {
            const owedBy = await secondFactorOwedBy(res);
            if (owedBy !== undefined) return { status: 'secondFactor', farm: owedBy };
        }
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

/** How a candidate is named: by name, or with the email when the name is missing or shared. */
function candidateNames(candidates: Candidate[], unnamed: string): Map<string, string> {
    const counts = new Map<string, number>();
    for (const c of candidates) if (c.name) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
    return new Map(
        candidates.map((c) => {
            const ambiguous = !c.name || (counts.get(c.name) ?? 0) > 1;
            return [c.userId, ambiguous ? `${c.name ?? unnamed} (${c.email})` : (c.name as string)];
        }),
    );
}

/**
 * The rows. `onAllResolvedChange` reports whether every farm that needs a
 * decision has one; a farm with nobody else on it needs none. Mount it with a
 * new `key` to start over.
 */
export function SoleOwnerFarmList({
    farms,
    allowSkip,
    deletionPending = false,
    locked,
    onAllResolvedChange,
}: {
    farms: FarmLeftWithoutOwner[];
    allowSkip: boolean;
    /** While the deletion is pending, a role change is frozen: say to cancel first. */
    deletionPending?: boolean;
    locked: boolean;
    onAllResolvedChange?: (allResolved: boolean) => void;
}) {
    const t = useTranslations('account.security.deletion.farms');
    const [resolved, setResolved] = useState<Record<string, Resolution>>({});

    const allResolved = farms.filter((f) => f.otherActiveMembers > 0).every((f) => resolved[f.tenantSlug]);
    useEffect(() => {
        onAllResolvedChange?.(allResolved);
    }, [allResolved, onAllResolvedChange]);

    if (farms.length === 0) return null;
    return (
        <div className="space-y-default">
            <p className="text-xs font-[560] text-content-emphasis">{t('title')}</p>
            <p className="text-xs text-content-muted">{t('explanation')}</p>
            <ul className="space-y-default">
                {farms.map((farm) => (
                    <FarmRow
                        key={farm.tenantSlug}
                        farm={farm}
                        resolution={resolved[farm.tenantSlug]}
                        locked={locked}
                        allowSkip={allowSkip}
                        deletionPending={deletionPending}
                        onHandedOver={(name) =>
                            setResolved((r) => ({
                                ...r,
                                [farm.tenantSlug]: name === null ? { kind: 'ownerUnknown' } : { kind: 'handedOver', name },
                            }))
                        }
                        onSkip={() => setResolved((r) => ({ ...r, [farm.tenantSlug]: { kind: 'skipped' } }))}
                    />
                ))}
            </ul>
        </div>
    );
}

/**
 * 'unknown' while re-reading, 'unknownStill' if the re-read failed too,
 * 'signedOut' if it answered 401.
 */
type Failure = null | 'generic' | 'notHandedOver' | 'unknown' | 'unknownStill' | 'signedOut' | string;

/**
 * An attempt whose outcome is not known: who it was SENT to, or null when
 * more than one person may have been sent.
 */
type Unsettled = { name: string | null } | null;

function FarmRow({
    farm,
    resolution,
    locked,
    allowSkip,
    deletionPending,
    onHandedOver,
    onSkip,
}: {
    farm: FarmLeftWithoutOwner;
    resolution: Resolution | undefined;
    locked: boolean;
    allowSkip: boolean;
    deletionPending: boolean;
    /** Null: the farm is gone, to an owner this tab cannot name. */
    onHandedOver: (name: string | null) => void;
    onSkip: () => void;
}) {
    const t = useTranslations('account.security.deletion.farms');
    const section = useTranslations('account.security.deletion');
    const roles = useTranslations('authEnums.role');
    const errors = useTranslations('errors');

    const [pickedId, setPickedId] = useState<string | null>(null);
    const [confirming, setConfirming] = useState(false);
    const [busy, setBusy] = useState(false);
    /** A refusal code, or one of the row's own outcomes — the copy is chosen at render. */
    const [failure, setFailure] = useState<Failure>(null);
    const [unsettled, setUnsettled] = useState<Unsettled>(null);

    // Focus follows the decision: the row's own status once it is resolved, so
    // a keyboard or screen-reader user is not left on a control that is gone.
    const outcomeRef = useRef<HTMLParagraphElement>(null);
    useEffect(() => {
        if (resolution) outcomeRef.current?.focus();
    }, [resolution]);

    const names = candidateNames(farm.candidates, t('unnamedMember'));
    const options: ComboboxOption[] = farm.candidates.map((c) => ({
        value: c.userId,
        label: `${names.get(c.userId)} — ${roles(c.role)}`,
    }));
    const picked = farm.candidates.find((c) => c.userId === pickedId) ?? null;
    const pickedName = picked ? (names.get(picked.userId) ?? picked.email) : '';

    /**
     * Did it happen? The list is the answer: a farm no longer listed was
     * handed over — to `who`, or to somebody this tab cannot name (null).
     */
    const settleUnknown = async (who: string | null) => {
        setUnsettled({ name: who });
        setFailure('unknown');
        const next = await fetchSoleOwnerFarms();
        if (next.status === 'signedOut') {
            setFailure('signedOut');
            return;
        }
        if (next.status !== 'ready') {
            setFailure('unknownStill');
            return;
        }
        // Still listed: still this person's, so no attempt took effect.
        setUnsettled(null);
        if (next.farms.some((f) => f.tenantSlug === farm.tenantSlug)) {
            setFailure('notHandedOver');
            return;
        }
        setFailure(null);
        onHandedOver(who);
    };

    const handOver = async () => {
        if (!picked) return;
        const name = picked.name ?? picked.email;
        // If an earlier attempt to somebody else is still unsettled, a lost
        // answer now could mean either of them.
        const who = unsettled && unsettled.name !== name ? null : name;
        setBusy(true);
        setFailure(null);
        try {
            let res: Response;
            try {
                res = await fetch('/api/account/deletion/handover', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ tenantSlug: farm.tenantSlug, newOwnerUserId: picked.userId }),
                });
            } catch {
                await settleUnknown(who);
                return;
            }
            if (res.ok) {
                // This request made them the owner; nothing earlier did, or
                // this one would have been refused.
                setUnsettled(null);
                onHandedOver(name);
                return;
            }
            const code = await errorCodeOf(res);
            if (code === 'FARM_NOT_OWNED') {
                // Not this person's any more — but to whom, this tab cannot say.
                await settleUnknown(null);
                return;
            }
            if (res.status === 401 || res.status >= 500) {
                await settleUnknown(who);
                return;
            }
            setFailure(code ?? 'generic');
        } finally {
            setBusy(false);
        }
    };

    // The server's own sentence for a coded refusal, when the catalogue has
    // one; otherwise the screen's.
    const failureText = (() => {
        switch (failure) {
            case null:
                return null;
            case 'unknown':
                return t('handoverUnknown', { farm: farm.farmName });
            case 'unknownStill':
                return t('handoverUnknownStill', { farm: farm.farmName });
            case 'signedOut':
                return t('handoverSignedOut', { farm: farm.farmName });
            case 'notHandedOver':
            case 'generic':
                return t('handoverFailed');
            default:
                return typeof errors.has === 'function' && errors.has(failure) ? errors(failure) : t('handoverFailed');
        }
    })();

    return (
        <li className="space-y-compact rounded-lg border border-border-subtle p-3">
            <p className="text-xs font-[560] text-content-emphasis">
                {t('row', { farm: farm.farmName, count: farm.otherActiveMembers })}
            </p>

            {farm.otherActiveMembers === 0 ? (
                <p className="text-xs text-content-muted">{t('alone', { farm: farm.farmName })}</p>
            ) : resolution?.kind === 'handedOver' ? (
                <p ref={outcomeRef} tabIndex={-1} role="status" className="text-xs text-content-success outline-none">
                    {t('done', { name: resolution.name, farm: farm.farmName })}
                </p>
            ) : resolution?.kind === 'ownerUnknown' ? (
                <p ref={outcomeRef} tabIndex={-1} role="status" className="text-xs text-content-muted outline-none">
                    {t('ownerUnknown')}
                </p>
            ) : resolution?.kind === 'skipped' ? (
                <p ref={outcomeRef} tabIndex={-1} role="status" className="text-xs text-content-warning outline-none">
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
                            <Link href={codePageHref(farm.tenantSlug, currentPagePath('#delete-account'))} className="text-content-link underline">
                                {t('enterCode')}
                            </Link>
                        </p>
                    ) : options.length === 0 ? (
                        <p className="text-xs text-content-muted">{t('nobodyEligible', { farm: farm.farmName })}</p>
                    ) : null}
                    {options.length > 0 ? (
                        <div className="flex flex-wrap items-end gap-compact">
                            {/* A long «Име (имейл) — роля» must ellipsise at phone width
                                rather than be cut: the field may shrink, and the trigger
                                fills it so its own truncation applies. */}
                            <FormField label={t('picker')} className="w-full min-w-0">
                                <Combobox
                                    id={`handover-${farm.tenantSlug}`}
                                    options={options}
                                    selected={options.find((o) => o.value === pickedId) ?? null}
                                    setSelected={(opt) => setPickedId(opt?.value ?? null)}
                                    placeholder={t('picker')}
                                    matchTriggerWidth
                                    buttonProps={{ className: 'w-full' }}
                                />
                            </FormField>
                            <Button
                                variant="secondary"
                                onClick={() => setConfirming(true)}
                                disabled={locked || busy || !picked || failure === 'unknown' || failure === 'signedOut'}
                            >
                                {t('handOver')}
                            </Button>
                        </div>
                    ) : null}
                    {failureText ? (
                        <p
                            role="status"
                            className={
                                failure === 'unknown' || failure === 'unknownStill' || failure === 'signedOut'
                                    ? 'text-xs text-content-warning'
                                    : 'text-xs text-content-error'
                            }
                        >
                            {failureText}
                            {failure === 'signedOut' ? (
                                <>
                                    {' '}
                                    <a href={SIGN_IN_AGAIN_HREF} className="underline underline-offset-2">
                                        {section('signInAgain')}
                                    </a>
                                </>
                            ) : null}
                        </p>
                    ) : null}
                    {failure === 'unknownStill' && unsettled ? (
                        <Button variant="ghost" onClick={() => void settleUnknown(unsettled.name)}>
                            {t('checkAgain')}
                        </Button>
                    ) : null}
                    {farm.excludedMechanisators > 0 ? (
                        <p className="text-xs text-content-muted">
                            {t(deletionPending ? 'mechanisatorNotePending' : 'mechanisatorNote')}
                        </p>
                    ) : null}
                    {allowSkip ? (
                        <Button
                            variant="ghost"
                            onClick={onSkip}
                            disabled={locked || busy || failure === 'unknown' || failure === 'signedOut'}
                        >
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
                    title={t('confirmTitle', { name: pickedName, farm: farm.farmName })}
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
