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
 * An organisation the person is the only administrator of is the same row with
 * its own words and its own route (#3797). There the person keeps their role:
 * a colleague is made an administrator beside them.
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
    /** Absent for an organisation: its other members all have the same one. */
    role?: string;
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

export interface OrgLeftWithoutAdmin {
    orgSlug: string;
    orgName: string;
    otherMembers: number;
    needsSecondFactor: boolean;
    candidates: Candidate[];
}

/** One farm or organisation, as its row reads it. */
interface Item {
    kind: 'farm' | 'org';
    slug: string;
    name: string;
    others: number;
    excludedMechanisators: number;
    needsSecondFactor: boolean;
    candidates: Candidate[];
}

const farmItem = (f: FarmLeftWithoutOwner): Item => ({
    kind: 'farm', slug: f.tenantSlug, name: f.farmName, others: f.otherActiveMembers,
    excludedMechanisators: f.excludedMechanisators, needsSecondFactor: f.needsSecondFactor, candidates: f.candidates,
});
const orgItem = (o: OrgLeftWithoutAdmin): Item => ({
    kind: 'org', slug: o.orgSlug, name: o.orgName, others: o.otherMembers,
    excludedMechanisators: 0, needsSecondFactor: o.needsSecondFactor, candidates: o.candidates,
});
const itemKey = (i: Item): string => `${i.kind}:${i.slug}`;

export type FarmsState =
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'ready'; farms: FarmLeftWithoutOwner[]; organizations: OrgLeftWithoutAdmin[] }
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
        const data = (await res.json()) as { farms: FarmLeftWithoutOwner[]; organizations?: OrgLeftWithoutAdmin[] };
        return { status: 'ready', farms: data.farms, organizations: data.organizations ?? [] };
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
 * The rows. `onAllResolvedChange` reports whether every farm and organisation
 * that needs a decision has one; one with nobody else needs none. Mount it with a
 * new `key` to start over.
 */
export function SoleOwnerFarmList({
    farms,
    organizations,
    allowSkip,
    deletionPending = false,
    locked,
    onAllResolvedChange,
}: {
    farms: FarmLeftWithoutOwner[];
    organizations: OrgLeftWithoutAdmin[];
    allowSkip: boolean;
    /** While the deletion is pending, a role change is frozen: say to cancel first. */
    deletionPending?: boolean;
    locked: boolean;
    onAllResolvedChange?: (allResolved: boolean) => void;
}) {
    const farmCopy = useTranslations('account.security.deletion.farms');
    const orgCopy = useTranslations('account.security.deletion.organizations');
    const [resolved, setResolved] = useState<Record<string, Resolution>>({});

    const groups = [
        { t: farmCopy, items: farms.map(farmItem) },
        { t: orgCopy, items: organizations.map(orgItem) },
    ].filter((g) => g.items.length > 0);
    const allResolved = groups.flatMap((g) => g.items).filter((i) => i.others > 0).every((i) => resolved[itemKey(i)]);
    useEffect(() => {
        onAllResolvedChange?.(allResolved);
    }, [allResolved, onAllResolvedChange]);

    if (groups.length === 0) return null;
    return (
        <div className="space-y-section">
            {groups.map(({ t, items }) => (
                <div key={items[0].kind} className="space-y-default">
                    <p className="text-xs font-[560] text-content-emphasis">{t('title')}</p>
                    <p className="text-xs text-content-muted">{t('explanation')}</p>
                    <ul className="space-y-default">
                        {items.map((item) => (
                            <HandoverRow
                                key={itemKey(item)}
                                item={item}
                                resolution={resolved[itemKey(item)]}
                                locked={locked}
                                allowSkip={allowSkip}
                                deletionPending={deletionPending}
                                onHandedOver={(name) =>
                                    setResolved((r) => ({
                                        ...r,
                                        [itemKey(item)]: name === null ? { kind: 'ownerUnknown' } : { kind: 'handedOver', name },
                                    }))
                                }
                                onSkip={() => setResolved((r) => ({ ...r, [itemKey(item)]: { kind: 'skipped' } }))}
                            />
                        ))}
                    </ul>
                </div>
            ))}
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

function HandoverRow({
    item,
    resolution,
    locked,
    allowSkip,
    deletionPending,
    onHandedOver,
    onSkip,
}: {
    item: Item;
    resolution: Resolution | undefined;
    locked: boolean;
    allowSkip: boolean;
    deletionPending: boolean;
    /** Null: it needs nothing any more, and this tab cannot name who has it. */
    onHandedOver: (name: string | null) => void;
    onSkip: () => void;
}) {
    const isOrg = item.kind === 'org';
    const t = useTranslations(isOrg ? 'account.security.deletion.organizations' : 'account.security.deletion.farms');
    // The few words that are the same in both.
    const common = useTranslations('account.security.deletion.farms');
    const named: Record<string, string> = isOrg ? { org: item.name } : { farm: item.name };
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

    const names = candidateNames(item.candidates, common('unnamedMember'));
    const options: ComboboxOption[] = item.candidates.map((c) => ({
        value: c.userId,
        label: c.role ? `${names.get(c.userId)} — ${roles(c.role)}` : (names.get(c.userId) ?? c.email),
    }));
    const picked = item.candidates.find((c) => c.userId === pickedId) ?? null;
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
        const listed = isOrg ? next.organizations.map(orgItem) : next.farms.map(farmItem);
        if (listed.some((i) => i.slug === item.slug)) {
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
                res = await fetch(isOrg ? '/api/account/deletion/org-handover' : '/api/account/deletion/handover', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(
                        isOrg
                            ? { orgSlug: item.slug, newAdminUserId: picked.userId }
                            : { tenantSlug: item.slug, newOwnerUserId: picked.userId },
                    ),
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
            if (code === 'FARM_NOT_OWNED' || code === 'ORG_NOT_ADMINISTERED') {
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
                return t('handoverUnknown', named);
            case 'unknownStill':
                return t('handoverUnknownStill', named);
            case 'signedOut':
                return t('handoverSignedOut', named);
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
                {t('row', { ...named, count: item.others })}
            </p>

            {item.others === 0 ? (
                <p className="text-xs text-content-muted">{t('alone', named)}</p>
            ) : resolution?.kind === 'handedOver' ? (
                <p ref={outcomeRef} tabIndex={-1} role="status" className="text-xs text-content-success outline-none">
                    {t('done', { name: resolution.name, ...named })}
                </p>
            ) : resolution?.kind === 'ownerUnknown' ? (
                <p ref={outcomeRef} tabIndex={-1} role="status" className="text-xs text-content-muted outline-none">
                    {t('ownerUnknown')}
                </p>
            ) : resolution?.kind === 'skipped' ? (
                <p ref={outcomeRef} tabIndex={-1} role="status" className="text-xs text-content-warning outline-none">
                    {t('skipWarning', named)}
                </p>
            ) : (
                <div className="space-y-compact">
                    {item.needsSecondFactor ? (
                        // A list with no candidates here does NOT mean nobody can
                        // take over: the server withholds them until the farm's
                        // code is presented, and a handover would answer
                        // MFA_REQUIRED. Skipping stays possible below.
                        <p className="text-xs text-content-muted">
                            {t('needsSecondFactor', named)}
                            {/* An organisation wants the code of whichever farm is
                                owed, which this answer does not name. */}
                            {isOrg ? null : (
                                <>
                                    {' '}
                                    <Link href={codePageHref(item.slug, currentPagePath('#delete-account'))} className="text-content-link underline">
                                        {t('enterCode')}
                                    </Link>
                                </>
                            )}
                        </p>
                    ) : options.length === 0 ? (
                        <p className="text-xs text-content-muted">{t('nobodyEligible', named)}</p>
                    ) : null}
                    {options.length > 0 ? (
                        <div className="flex flex-wrap items-end gap-compact">
                            {/* A long «Име (имейл) — роля» must ellipsise at phone width
                                rather than be cut: the field may shrink, and the trigger
                                fills it so its own truncation applies. */}
                            <FormField label={t('picker')} className="w-full min-w-0">
                                <Combobox
                                    id={isOrg ? `handover-org-${item.slug}` : `handover-${item.slug}`}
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
                            {common('checkAgain')}
                        </Button>
                    ) : null}
                    {item.excludedMechanisators > 0 ? (
                        <p className="text-xs text-content-muted">
                            {common(deletionPending ? 'mechanisatorNotePending' : 'mechanisatorNote')}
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
                    title={t('confirmTitle', { name: pickedName, ...named })}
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
