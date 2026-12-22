'use client';

/**
 * «Изтриване на профила» — the web half of the deletion flow (owner decision
 * 2026-12-22). The privacy notice said a person could ask "from the settings"
 * and there was no such screen; this is it.
 *
 * Four stages, and only one goes forward without a deliberate act:
 *
 *   idle      → what goes and what stays, in the privacy notice's OWN words
 *               (`privacy.delete*`), so the screen and the notice cannot drift.
 *   review    → every farm the person is the only owner of, each of which must
 *               be RESOLVED — handed over, or explicitly left — before the
 *               confirm step opens. A farm with nobody else on it is only
 *               mentioned.
 *   confirm   → type a word. Not the password: accounts made through Google,
 *               Apple, Entra or SSO have none, and a password field they cannot
 *               fill would leave them no way to leave.
 *   pending   → the date, and «Отмени изтриването». A request revokes every
 *               session, so after it the person is signed out; when they sign
 *               back in during the 30 days they land on this same state. The
 *               cancel is `DELETE /api/account/deletion`, which the freeze and
 *               a suspension both leave open.
 *
 * State holds discriminants, never rendered copy — `DeviceList` records why: a
 * translator in a callback's dependency list refetches in a loop.
 */
import { useCallback, useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Heading } from '@/components/ui/typography';
import { signOutAndPurge } from '@/lib/auth/sign-out';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export interface DeletionState {
    requestedAt: string;
    erasesAt: string;
}

interface Candidate {
    userId: string;
    name: string | null;
    role: string;
}

interface FarmLeftWithoutOwner {
    tenantSlug: string;
    farmName: string;
    otherActiveMembers: number;
    candidates: Candidate[];
}

type Stage = 'idle' | 'review' | 'confirm';
type Failure = 'load' | 'handover' | 'request' | 'cancel' | null;
/** Per farm: still open, handed to someone (their display name), or left. */
type Resolution = { kind: 'handedOver'; name: string } | { kind: 'skipped' };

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
    const [farms, setFarms] = useState<FarmLeftWithoutOwner[] | null>(null);
    const [picked, setPicked] = useState<Record<string, string>>({});
    const [resolved, setResolved] = useState<Record<string, Resolution>>({});
    const [word, setWord] = useState('');
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<Failure>(null);

    const start = useCallback(async () => {
        setBusy(true);
        try {
            const res = await fetch('/api/account/deletion/farms', { cache: 'no-store' });
            if (!res.ok) throw new Error('load');
            const data = (await res.json()) as { farms: FarmLeftWithoutOwner[] };
            setFarms(data.farms);
            setResolved({});
            setFailure(null);
            setStage('review');
        } catch {
            setFailure('load');
        } finally {
            setBusy(false);
        }
    }, []);

    const handOver = async (farm: FarmLeftWithoutOwner) => {
        const newOwnerUserId = picked[farm.tenantSlug];
        if (!newOwnerUserId) return;
        setBusy(true);
        try {
            const res = await fetch('/api/account/deletion/handover', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tenantSlug: farm.tenantSlug, newOwnerUserId }),
            });
            if (!res.ok) throw new Error('handover');
            const candidate = farm.candidates.find((c) => c.userId === newOwnerUserId);
            setResolved((r) => ({
                ...r,
                [farm.tenantSlug]: { kind: 'handedOver', name: candidate?.name ?? '' },
            }));
            setFailure(null);
        } catch {
            setFailure('handover');
        } finally {
            setBusy(false);
        }
    };

    const request = async () => {
        setBusy(true);
        try {
            const res = await fetch('/api/account/deletion', { method: 'POST' });
            if (!res.ok) throw new Error('request');
            // Every session is revoked by the request, this one included, so
            // the next navigation would bounce anyway. Signing out says so
            // instead of leaving a page that fails on its next click — and
            // purges what this device cached, like every other sign-out.
            await signOutAndPurge({ callbackUrl: '/login' });
        } catch {
            setFailure('request');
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
            setFailure(null);
        } catch {
            setFailure('cancel');
        } finally {
            setBusy(false);
        }
    };

    // A farm with nobody else on it needs no decision; every other one does.
    const needsDecision = (farms ?? []).filter((f) => f.otherActiveMembers > 0);
    const allResolved = needsDecision.every((f) => resolved[f.tenantSlug]);
    const wordMatches =
        word.trim().toLocaleUpperCase() === t('confirmWord').toLocaleUpperCase();

    return (
        <section className="space-y-default" aria-labelledby="account-deletion" id="delete-account">
            <Heading level={3} id="account-deletion">
                {notice('deleteTitle')}
            </Heading>

            {failure ? (
                <p role="status" aria-live="polite" className="text-xs text-content-error">
                    {t(`failed.${failure}`)}
                </p>
            ) : null}

            {deletion ? (
                <div className="space-y-default rounded-lg border border-border-default p-3">
                    <p className="text-sm text-content-emphasis">
                        {t('pendingTitle', { date: formatDate(deletion.erasesAt) })}
                    </p>
                    <p className="text-xs text-content-muted">{t('pendingBody')}</p>
                    <Button variant="primary" onClick={cancel} disabled={busy} id="cancel-account-deletion">
                        {t('cancel')}
                    </Button>
                </div>
            ) : (
                <>
                    {(['deleteRequest', 'deleteWhatHappens', 'deleteFiles', 'deleteIncomplete'] as const).map(
                        (line) => (
                            <p key={line} className="text-xs text-content-muted">
                                {notice(line, { graceDays })}
                            </p>
                        ),
                    )}

                    {stage === 'idle' ? (
                        <Button variant="secondary" onClick={start} disabled={busy} id="start-account-deletion">
                            {t('start')}
                        </Button>
                    ) : null}

                    {stage !== 'idle' && farms && farms.length > 0 ? (
                        <div className="space-y-default">
                            <p className="text-xs font-[560] text-content-emphasis">{t('farms.title')}</p>
                            <p className="text-xs text-content-muted">{t('farms.explanation')}</p>
                            <ul className="space-y-default">
                                {farms.map((farm) => (
                                    <FarmRow
                                        key={farm.tenantSlug}
                                        farm={farm}
                                        resolution={resolved[farm.tenantSlug]}
                                        pickedId={picked[farm.tenantSlug] ?? null}
                                        busy={busy || stage === 'confirm'}
                                        onPick={(id) => setPicked((p) => ({ ...p, [farm.tenantSlug]: id }))}
                                        onHandOver={() => handOver(farm)}
                                        onSkip={() =>
                                            setResolved((r) => ({ ...r, [farm.tenantSlug]: { kind: 'skipped' } }))
                                        }
                                    />
                                ))}
                            </ul>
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
                        <div className="space-y-default rounded-lg border border-border-emphasis p-3">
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
                        </div>
                    ) : null}
                </>
            )}
        </section>
    );
}

function FarmRow({
    farm,
    resolution,
    pickedId,
    busy,
    onPick,
    onHandOver,
    onSkip,
}: {
    farm: FarmLeftWithoutOwner;
    resolution: Resolution | undefined;
    pickedId: string | null;
    busy: boolean;
    onPick: (userId: string) => void;
    onHandOver: () => void;
    onSkip: () => void;
}) {
    const t = useTranslations('account.security.deletion.farms');
    const options: ComboboxOption[] = farm.candidates.map((c) => ({
        value: c.userId,
        label: c.name ?? t('unnamedMember'),
    }));
    // Somebody is on the farm and cannot be chosen. Of the four exclusions the
    // one a person can FIX is the МЕХАНИЗАТОР, so that is the note shown.
    const someoneExcluded = farm.candidates.length < farm.otherActiveMembers;

    return (
        <li className="space-y-compact rounded-lg border border-border-subtle p-3">
            <p className="text-xs font-[560] text-content-emphasis">
                {t('row', { farm: farm.farmName, count: farm.otherActiveMembers })}
            </p>

            {farm.otherActiveMembers === 0 ? (
                <p className="text-xs text-content-muted">{t('alone', { farm: farm.farmName })}</p>
            ) : resolution?.kind === 'handedOver' ? (
                <p role="status" className="text-xs text-content-success">
                    {t('done', { name: resolution.name || t('unnamedMember'), farm: farm.farmName })}
                </p>
            ) : resolution?.kind === 'skipped' ? (
                <p role="status" className="text-xs text-content-warning">
                    {t('skipWarning', { farm: farm.farmName })}
                </p>
            ) : (
                <div className="space-y-compact">
                    {options.length > 0 ? (
                        <div className="flex flex-wrap items-end gap-compact">
                            <FormField label={t('picker')}>
                                <Combobox
                                    id={`handover-${farm.tenantSlug}`}
                                    options={options}
                                    selected={options.find((o) => o.value === pickedId) ?? null}
                                    setSelected={(opt) => onPick(opt?.value ?? '')}
                                    placeholder={t('picker')}
                                    matchTriggerWidth
                                />
                            </FormField>
                            <Button variant="primary" onClick={onHandOver} disabled={busy || !pickedId}>
                                {t('handOver')}
                            </Button>
                        </div>
                    ) : null}
                    {someoneExcluded ? (
                        <p className="text-xs text-content-muted">{t('mechanisatorNote')}</p>
                    ) : null}
                    <Button variant="ghost" onClick={onSkip} disabled={busy}>
                        {t('skip')}
                    </Button>
                </div>
            )}
        </li>
    );
}
