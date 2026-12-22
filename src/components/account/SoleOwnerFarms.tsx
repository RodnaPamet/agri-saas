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
 * State holds discriminants and codes, never rendered copy (see `DeviceList`).
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';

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
    /** The person chose to go on after a failed check. */
    | { status: 'skipped' };

/** Per farm: handed to someone (their display label), or left. */
type Resolution = { kind: 'handedOver'; name: string } | { kind: 'skipped' };

/** The farms check, as the state it leads to — never throws. */
export async function fetchSoleOwnerFarms(): Promise<FarmsState> {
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

/**
 * The farm's code page, coming back to the deletion section afterwards. `next`
 * goes through `sanitizeRedirectPath` on that page, and a same-site path with a
 * fragment survives it.
 */
function codePageHref(tenantSlug: string): string {
    return `/t/${encodeURIComponent(tenantSlug)}/auth/mfa?next=${encodeURIComponent('/account/security#delete-account')}`;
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
    locked,
    onAllResolvedChange,
}: {
    farms: FarmLeftWithoutOwner[];
    allowSkip: boolean;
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
                        onHandedOver={(name) =>
                            setResolved((r) => ({ ...r, [farm.tenantSlug]: { kind: 'handedOver', name } }))
                        }
                        onSkip={() => setResolved((r) => ({ ...r, [farm.tenantSlug]: { kind: 'skipped' } }))}
                    />
                ))}
            </ul>
        </div>
    );
}

/** 'unknown' while re-reading, 'unknownStill' if the re-read failed too. */
type Failure = null | 'generic' | 'notHandedOver' | 'unknown' | 'unknownStill' | string;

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
    /** A refusal code, or one of the row's own outcomes — the copy is chosen at render. */
    const [failure, setFailure] = useState<Failure>(null);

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

    /** Did it happen? The list is the answer: a farm no longer listed was handed over. */
    const settleUnknown = async (name: string) => {
        setFailure('unknown');
        const next = await fetchSoleOwnerFarms();
        if (next.status !== 'ready') {
            setFailure('unknownStill');
            return;
        }
        if (next.farms.some((f) => f.tenantSlug === farm.tenantSlug)) {
            setFailure('notHandedOver');
            return;
        }
        setFailure(null);
        onHandedOver(name);
    };

    const handOver = async () => {
        if (!picked) return;
        const name = picked.name ?? picked.email;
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
                await settleUnknown(name);
                return;
            }
            if (res.ok) {
                onHandedOver(name);
                return;
            }
            const code = await errorCodeOf(res);
            if (res.status === 401 || res.status >= 500 || code === 'FARM_NOT_OWNED') {
                await settleUnknown(name);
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
                            <Link href={codePageHref(farm.tenantSlug)} className="text-content-link underline">
                                {t('enterCode')}
                            </Link>
                        </p>
                    ) : options.length === 0 ? (
                        <p className="text-xs text-content-muted">{t('nobodyEligible', { farm: farm.farmName })}</p>
                    ) : null}
                    {options.length > 0 ? (
                        <div className="flex flex-wrap items-end gap-compact">
                            <FormField label={t('picker')}>
                                <Combobox
                                    id={`handover-${farm.tenantSlug}`}
                                    options={options}
                                    selected={options.find((o) => o.value === pickedId) ?? null}
                                    setSelected={(opt) => setPickedId(opt?.value ?? null)}
                                    placeholder={t('picker')}
                                    matchTriggerWidth
                                />
                            </FormField>
                            <Button
                                variant="secondary"
                                onClick={() => setConfirming(true)}
                                disabled={locked || busy || !picked || failure === 'unknown'}
                            >
                                {t('handOver')}
                            </Button>
                        </div>
                    ) : null}
                    {failureText ? (
                        <p
                            role="status"
                            className={
                                failure === 'unknown' || failure === 'unknownStill'
                                    ? 'text-xs text-content-warning'
                                    : 'text-xs text-content-error'
                            }
                        >
                            {failureText}
                        </p>
                    ) : null}
                    {failure === 'unknownStill' && picked ? (
                        <Button variant="ghost" onClick={() => void settleUnknown(picked.name ?? picked.email)}>
                            {t('checkAgain')}
                        </Button>
                    ) : null}
                    {farm.excludedMechanisators > 0 ? (
                        <p className="text-xs text-content-muted">{t('mechanisatorNote')}</p>
                    ) : null}
                    {allowSkip ? (
                        <Button
                            variant="ghost"
                            onClick={onSkip}
                            disabled={locked || busy || failure === 'unknown'}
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
