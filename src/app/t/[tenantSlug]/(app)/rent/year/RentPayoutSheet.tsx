'use client';

/**
 * One person's rent for a season (#3636; owner decisions, 2026-12-22): what
 * their парцели earn, what they were paid, with a «Разписка» for each payout,
 * and the form that records the next one.
 *
 * A payout settles the person's WHOLE season, so the figures here never follow
 * the page's contract, местност or category filter. Rent in kind may be paid
 * in money: the kg are entered, and the EUR shown is a preview of what the
 * server works out at the season's typed price.
 */
import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { UpgradeGate } from '@/components/UpgradeGate';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker/date-picker';
import { parseYMD, toYMD } from '@/components/ui/date-picker/date-utils';
import { FormField } from '@/components/ui/form-field';
import { useDownloadFanfare, useToastWithUndo, useUnsavedChanges } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { Sheet } from '@/components/ui/sheet';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { Heading } from '@/components/ui/typography';
import { RENT_UNIT_EUR } from '@/lib/agro/rent-units';
import { useRentFormat } from '@/lib/agro/use-rent-format';
import { apiDelete, apiPost } from '@/lib/api-client';
import { money } from '@/lib/arenda/rent-season';
import { farmToday } from '@/lib/calendar-day-key';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { usePermissions, useTenantApiUrl } from '@/lib/tenant-context-provider';
import { refusalMessage } from '@/lib/errors/refusal-message';
import type { OwnerRentRollData, OwnerRentRow } from './rent-roll-data';

export interface RentPayoutRow {
    id: string;
    number: number;
    amountEur: number;
    amountKg: number;
    convertedKg: number;
    convertedEur: number;
    method: 'CASH' | 'BANK' | null;
    paidAt: string;
    receivedBy: string | null;
    note: string | null;
}

/** What was typed, as a number: '' is nothing, null is not an amount. */
function readAmount(typed: string, decimals: number): number | null {
    const text = typed.replace(/\s/g, '').replace(',', '.');
    if (text === '') return 0;
    if (!/^\d+(\.\d+)?$/.test(text) || (text.split('.')[1] ?? '').length > decimals) return null;
    return Number(text);
}

/**
 * Could the payout be on record although no answer said so? Then it is not
 * called unrecorded. Only a refusal says it is not: a connection dropped after
 * sending, or an answer cut short, looks like any other failure from here.
 */
function mayHaveLanded(err: unknown): boolean {
    const status = typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
    return !(typeof status === 'number' && status >= 400 && status < 500);
}

/** Names one payment, so sending it again cannot record it twice. */
function newPaymentKey(): string {
    try {
        if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
    } catch {
        // Only a secure page has it.
    }
    return `rp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function RentPayoutSheet({
    person: { ownerId, fullName },
    year,
    canWrite,
    removed,
    onRemoved,
    onRestored,
    removeFailed,
    onRemoveFailed,
    onOpenPerson,
    onClose,
    onChanged,
}: {
    /** Who; every figure is read over the whole season, not from the page's filtered row. */
    person: { ownerId: string; fullName: string };
    year: number;
    canWrite: boolean;
    /** Payouts removed on this page, hidden before the server is told. */
    removed: ReadonlySet<string>;
    onRemoved: (payoutId: string) => void;
    onRestored: (payoutId: string) => void;
    /** What to say about this person's last removal, when it did not go through. */
    removeFailed: string | null;
    onRemoveFailed: (message: string) => void;
    onOpenPerson: (person: { ownerId: string; fullName: string }) => void;
    onClose: () => void;
    onChanged: () => void;
}) {
    const t = useTranslations('ag.rentYear');
    const { num, moneyAndKg } = useRentFormat();
    const apiUrl = useTenantApiUrl();
    const canExport = usePermissions().reports.export;
    const { formatDate } = useDateFormat();
    const fanfare = useDownloadFanfare();
    const triggerUndoToast = useToastWithUndo();
    const seasonQ = useTenantSWR<OwnerRentRollData>(`/arenda/rent?year=${year}`);
    // While a payout is being saved the sheet stays: closed, it would take the
    // server's refusal with it.
    const [saving, setSaving] = useState(false);
    const payoutsQ = useTenantSWR<{ payouts: RentPayoutRow[] }>(
        `/arenda/rent/payouts?year=${year}&ownerId=${encodeURIComponent(ownerId)}`,
    );
    // Absent for somebody whose rent has passed to their heirs: only their
    // payouts are left to show.
    const person = seasonQ.data?.owners.find((o) => o.ownerId === ownerId);
    const payouts = (payoutsQ.data?.payouts ?? []).filter((p) => !removed.has(p.id));

    const stale = (seasonQ.error && seasonQ.data) || (payoutsQ.error && payoutsQ.data);

    const refresh = () => {
        void payoutsQ.mutate();
        void seasonQ.mutate();
        onChanged();
    };

    const remove = (payout: RentPayoutRow) => {
        onRemoved(payout.id);
        const restore = () => onRestored(payout.id);
        triggerUndoToast({
            action: () => apiDelete(apiUrl(`/arenda/rent/payouts/${payout.id}`)),
            undoAction: restore,
            onCommit: refresh,
            onError: (err) => {
                restore();
                onRemoveFailed(refusalMessage(err) ?? t('payoutRemoveFailed', { number: payout.number, name: fullName }));
                // It may have been removed all the same.
                refresh();
            },
            message: t('payoutRemoved', { number: payout.number }),
            undoMessage: t('undo'),
        });
    };

    return (
        <Sheet open onOpenChange={(open) => { if (!open && !saving) onClose(); }} title={fullName} size="md">
            <Sheet.Header title={fullName} description={t('sheetSubtitle', { year: String(year) })} />
            <Sheet.Body className="space-y-section">
                {!seasonQ.data ? (
                    seasonQ.error ? (
                        <p role="alert" className="text-sm text-content-error">{t('loadFailed')}</p>
                    ) : (
                        <p className="text-sm text-content-muted">{t('figuresLoading')}</p>
                    )
                ) : null}
                {stale ? <p role="alert" className="text-sm text-content-error">{t('figuresStale')}</p> : null}
                {removeFailed ? <p role="alert" className="text-sm text-content-error">{removeFailed}</p> : null}
                {person ? <Figures person={person} onOpenPerson={(p) => { if (!saving) onOpenPerson(p); }} /> : null}

                <section className="space-y-tight">
                    <Heading level={3}>{t('payouts')}</Heading>
                    {payoutsQ.error && !payoutsQ.data ? (
                        <p role="alert" className="text-sm text-content-error">{t('payoutsFailed')}</p>
                    ) : !payoutsQ.data ? (
                        <p className="text-sm text-content-muted">{t('payoutsLoading')}</p>
                    ) : payouts.length === 0 ? (
                        <p className="text-sm text-content-muted">{t('noPayouts')}</p>
                    ) : (
                        <ul className="divide-y divide-border-subtle text-sm" id="rent-payout-list">
                            {payouts.map((p) => (
                                <li key={p.id} className="space-y-tight py-2">
                                    <div className="flex flex-wrap justify-between gap-x-default">
                                        <span className="font-medium tabular-nums">
                                            {moneyAndKg(p.amountEur + p.convertedEur, p.amountKg)}
                                        </span>
                                        <span className="text-content-muted">
                                            № {p.number} · {formatDate(p.paidAt)}
                                            {p.method ? ` · ${p.method === 'BANK' ? t('methodBank') : t('methodCash')}` : ''}
                                        </span>
                                    </div>
                                    {p.convertedKg > 0 ? (
                                        <p className="text-content-muted">{t('convertedLine', { eur: num(p.convertedEur), kg: num(p.convertedKg) })}</p>
                                    ) : null}
                                    {p.receivedBy ? <p className="text-content-muted">{t('receivedByLine', { name: p.receivedBy })}</p> : null}
                                    {p.note ? <p className="whitespace-pre-wrap text-content-muted">{p.note}</p> : null}
                                    <div className="flex items-center gap-default">
                                        {canExport ? (
                                            <UpgradeGate feature="PDF_EXPORTS">
                                                <a
                                                    href={apiUrl(`/arenda/rent/payouts/${p.id}/receipt`)}
                                                    onClick={fanfare}
                                                    className="text-content-link hover:underline"
                                                    aria-label={t('receiptOf', { number: p.number })}
                                                >
                                                    {t('receipt')}
                                                </a>
                                            </UpgradeGate>
                                        ) : null}
                                        {canWrite ? (
                                            <button
                                                type="button"
                                                className="text-content-error hover:underline"
                                                onClick={() => remove(p)}
                                                aria-label={t('removePayoutOf', { number: p.number })}
                                            >
                                                {t('removePayout')}
                                            </button>
                                        ) : null}
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>

                {canWrite && seasonQ.data && person && (person.rentEur > 0 || person.rentKg > 0) ? (
                    <PayoutForm
                        person={person}
                        year={year}
                        pricePerTonneEur={seasonQ.data.producePricePerTonneEur}
                        saving={saving}
                        setSaving={setSaving}
                        onRecorded={refresh}
                    />
                ) : null}
            </Sheet.Body>
        </Sheet>
    );
}

/** The season's figures and what each парцел earns. */
function Figures({
    person,
    onOpenPerson,
}: {
    person: OwnerRentRow;
    onOpenPerson: (person: { ownerId: string; fullName: string }) => void;
}) {
    const t = useTranslations('ag.rentYear');
    const { num, moneyAndKg, totalUnit } = useRentFormat();
    return (
        <>
            <dl className="grid grid-cols-3 gap-default text-sm" id="rent-payout-figures">
                <div>
                    <dt className="text-content-muted">{t('colRent')}</dt>
                    <dd className="font-medium tabular-nums">{moneyAndKg(person.rentEur, person.rentKg)}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{t('colPaid')}</dt>
                    <dd className="font-medium tabular-nums">{moneyAndKg(person.paidEur, person.paidKg)}</dd>
                </div>
                <div>
                    <dt className="text-content-muted">{t('colDue')}</dt>
                    <dd className="font-medium tabular-nums">{moneyAndKg(person.dueEur, person.dueKg)}</dd>
                </div>
            </dl>
            {person.paidToDeceased.filter((d) => d.eur > 0 || d.kg > 0).map((d) => (
                <p key={d.ownerId} className="text-sm text-content-muted">
                    {t('paidToDeceased', { paid: moneyAndKg(d.eur, d.kg), name: d.fullName })}{' '}
                    <button type="button" className="text-content-link hover:underline" onClick={() => onOpenPerson(d)}>
                        {t('seePayouts')}
                    </button>
                </p>
            ))}
            {person.lines.length > 0 ? (
                <section className="space-y-tight">
                    <Heading level={3}>{t('colParcels')}</Heading>
                    <ul className="space-y-tight text-sm" id="rent-payout-lines">
                        {person.lines.map((l) => (
                            <li key={`${l.leaseId}-${l.cadastralId}`} className="flex flex-wrap justify-between gap-x-default">
                                <span>
                                    {l.cadastralId}
                                    <span className="text-content-muted"> · {t('lineShare', { share: `${l.numerator}/${l.denominator}`, area: num(l.areaDca) })}</span>
                                </span>
                                <span className="tabular-nums">{num(l.rent)} {l.unit === RENT_UNIT_EUR ? 'EUR' : totalUnit(l.unit)}</span>
                            </li>
                        ))}
                    </ul>
                </section>
            ) : null}
        </>
    );
}

function PayoutForm({
    person,
    year,
    pricePerTonneEur,
    saving,
    setSaving,
    onRecorded,
}: {
    person: OwnerRentRow;
    year: number;
    pricePerTonneEur: number | null;
    saving: boolean;
    setSaving: (saving: boolean) => void;
    onRecorded: () => void;
}) {
    const t = useTranslations('ag.rentYear');
    const { num, moneyAndKg } = useRentFormat();
    const apiUrl = useTenantApiUrl();
    // null until typed in: the field then offers what is due, and follows it.
    // Emptied after a save, not back to null: until the season is read again
    // what is due still holds the sum just paid, and would be offered twice.
    const [typedEur, setTypedEur] = useState<string | null>(null);
    const [typedKg, setTypedKg] = useState('');
    const [typedConverted, setTypedConverted] = useState('');
    const [method, setMethod] = useState<'CASH' | 'BANK'>('CASH');
    const [paidAt, setPaidAt] = useState<Date | null>(() => parseYMD(farmToday()));
    const [receivedBy, setReceivedBy] = useState('');
    const [note, setNote] = useState('');
    const [error, setError] = useState<string | null>(null);
    // The sum offered, what is due, is not something typed.
    useUnsavedChanges([typedEur ?? '', typedKg, typedConverted, receivedBy, note].some((typed) => typed.trim() !== ''));
    // The last payment sent and not confirmed. The same one sent again keeps
    // its key; anything changed in it is another payment.
    const attempt = useRef<{ payment: string; key: string; mayBeRecorded: boolean } | null>(null);

    const eurText = typedEur ?? (person.dueEur > 0 ? String(person.dueEur).replace('.', ',') : '');
    const amountEur = person.rentEur > 0 ? readAmount(eurText, 2) : 0;
    const amountKg = person.rentKg > 0 ? readAmount(typedKg, 1) : 0;
    const convertedKg = person.rentKg > 0 && pricePerTonneEur != null ? readAmount(typedConverted, 1) : 0;
    const convertedEur = pricePerTonneEur != null && convertedKg ? money((convertedKg / 1000) * pricePerTonneEur) : 0;
    const readable = amountEur !== null && amountKg !== null && convertedKg !== null;
    const inMoney = (amountEur ?? 0) + convertedEur;
    const day = toYMD(paidAt);
    const something = readable && amountEur + amountKg + convertedKg > 0;

    const record = async () => {
        if (!something || !day) return;
        setSaving(true);
        setError(null);
        const body = {
            ownerId: person.ownerId,
            seasonYear: year,
            amountEur,
            amountKg,
            convertedKg,
            // What the sum above was shown at: the server refuses another.
            pricePerTonneEur: convertedKg > 0 ? pricePerTonneEur : null,
            method: amountEur + convertedKg > 0 ? method : null,
            paidAt: day,
            receivedBy: receivedBy.trim() || null,
            note: note.trim() || null,
        };
        const payment = JSON.stringify(body);
        const sent = attempt.current?.payment === payment
            ? attempt.current
            : { payment, key: newPaymentKey(), mayBeRecorded: false };
        attempt.current = sent;
        // Asked before sending: with no network nothing leaves the page.
        const offline = navigator.onLine === false;
        try {
            await apiPost(apiUrl('/arenda/rent/payouts'), body, undefined, {
                headers: { 'Idempotency-Key': sent.key },
            });
            attempt.current = null;
            setTypedEur('');
            setTypedKg('');
            setTypedConverted('');
            setReceivedBy('');
            setNote('');
            onRecorded();
        } catch (err) {
            // Once it may be on record, trying again without a network does
            // not make it unrecorded.
            if (!offline && mayHaveLanded(err)) sent.mayBeRecorded = true;
            // The sum offered follows what is due, and would change under a
            // payment that is to be sent again as it was.
            if (sent.mayBeRecorded) setTypedEur(eurText);
            setError(refusalMessage(err) ?? t(sent.mayBeRecorded ? 'payoutUncertain' : 'payoutFailed'));
            // It may have landed, or been refused over a price that has moved.
            onRecorded();
        } finally {
            setSaving(false);
        }
    };

    return (
        <form
            className="space-y-default"
            id="rent-payout-form"
            onSubmit={(e) => {
                e.preventDefault();
                void record();
            }}
        >
            <Heading level={3}>{t('newPayout')}</Heading>
            {person.rentEur > 0 ? (
                <FormField label={t('amountEur')} error={amountEur === null ? t('amountEurInvalid') : undefined}>
                    <Input id="rent-payout-eur" inputMode="decimal" value={eurText} onChange={(e) => setTypedEur(e.target.value)} />
                </FormField>
            ) : null}
            {person.rentKg > 0 ? (
                <>
                    <FormField label={t('amountKg')} error={amountKg === null ? t('amountKgInvalid') : undefined}>
                        <Input id="rent-payout-kg" inputMode="decimal" value={typedKg} onChange={(e) => setTypedKg(e.target.value)} />
                    </FormField>
                    <FormField
                        label={t('convertedKg')}
                        description={
                            pricePerTonneEur == null
                                ? t('convertedNoPrice')
                                : t('convertedHint', { price: num(pricePerTonneEur), eur: num(convertedEur) })
                        }
                        error={convertedKg === null ? t('amountKgInvalid') : undefined}
                    >
                        <Input
                            id="rent-payout-converted"
                            inputMode="decimal"
                            value={typedConverted}
                            disabled={pricePerTonneEur == null}
                            onChange={(e) => setTypedConverted(e.target.value)}
                        />
                    </FormField>
                </>
            ) : null}
            {inMoney > 0 ? (
                <FormField label={t('method')}>
                    <ToggleGroup
                        size="sm"
                        ariaLabel={t('method')}
                        selected={method}
                        selectAction={(v) => setMethod(v as 'CASH' | 'BANK')}
                        options={[
                            { value: 'CASH', label: t('methodCash') },
                            { value: 'BANK', label: t('methodBank') },
                        ]}
                    />
                </FormField>
            ) : null}
            <FormField label={t('paidAt')}>
                <DatePicker id="rent-payout-date" className="w-full" align="start" value={paidAt} onChange={(d) => setPaidAt(d ?? null)} />
            </FormField>
            <FormField label={t('receivedBy')} description={t('receivedByHint')}>
                <Input id="rent-payout-received-by" value={receivedBy} maxLength={200} onChange={(e) => setReceivedBy(e.target.value)} />
            </FormField>
            <FormField label={t('note')}>
                <Input id="rent-payout-note" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
            </FormField>
            {error ? <p role="alert" className="text-sm text-content-error">{error}</p> : null}
            {/* Money and produce are recorded together, so say both before saving. */}
            {something ? (
                <p className="text-sm text-content-muted" id="rent-payout-summary">
                    {t('willRecord', { what: moneyAndKg(inMoney, amountKg) })}
                </p>
            ) : null}
            <Button type="submit" variant="primary" size="sm" loading={saving} disabled={saving || !something || !day} id="rent-payout-save">
                {t('savePayout')}
            </Button>
        </form>
    );
}
