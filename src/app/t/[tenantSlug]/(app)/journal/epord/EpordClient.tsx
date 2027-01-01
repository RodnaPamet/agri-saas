'use client';

/**
 * «Пчелари (ЕПОРД)» on the web (#3620, owner 2026-12-19/20).
 *
 * The phone opens ЕПОРД inside the app and «Попълни» types the values in; a
 * browser cannot reach into another site's page, so here each value of each
 * ФБ sits beside a copy button, in the order ЕПОРД's «Добавяне на
 * мероприятие» asks for it. The farmer pastes, presses «Запиши» in ЕПОРД
 * themselves, and ticks «Подадено в ЕПОРД» here. Agrent never posts to ЕПОРД
 * and never holds an ЕПОРД password.
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowUpRight, Plus } from '@/components/ui/icons/nucleo';
import { PageHeader } from '@/components/layout/PageHeader';
import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { cardVariants } from '@/components/ui/card-variants';
import { Checkbox } from '@/components/ui/checkbox';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { CopyButton } from '@/components/ui/copy-button';
import { DatePicker } from '@/components/ui/date-picker';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Heading } from '@/components/ui/typography';
import { useToastWithUndo } from '@/components/ui/hooks';
import { apiDelete, apiGet, apiPatch, apiPost } from '@/lib/api-client';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { EPORD_URL } from '@/lib/regulatory/epord';
import { dayKeyOf, epordInstant } from '@/lib/regulatory/epord-time';
import { cn } from '@/lib/cn';
import { FloweringNote } from '@/components/agro/FloweringNote';
import { useWriteKey } from '@/lib/hooks/use-write-key';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { startDay, startNumber, startText, type FormStartValues } from '@/lib/assistant/form-start';
import { useFormStart } from '@/lib/hooks/use-form-start';

export interface EpordProduct {
    productName: string;
    pppRegistrationNo?: string | null;
    dosePerDka: number;
    doseUnit?: string | null;
}

export interface EpordBlock {
    blockId: string;
    areaDka: number;
    crops: string[];
    parcels: Array<{ id: string; name: string }>;
    submittedAt?: string | null;
}

interface EpordWindow {
    state: 'open' | 'tooEarly' | 'tooLate';
    opensAt: string;
    closesAt: string;
}

export interface EpordNotice {
    id: string;
    startAt: string;
    endAt: string;
    window: EpordWindow;
    products: EpordProduct[];
    blocks: EpordBlock[];
    createdAt: string;
}

interface EpordPreview {
    window: EpordWindow;
    /** Part of the time is outside the hours for insecticides. */
    insecticideHours?: { sunset: string; unverified?: boolean } | null;
    timeProblem: string | null;
    blocks: EpordBlock[];
    unplaced: Array<{ id: string; name: string }>;
    /** Absent from a server older than this page. */
    outsideBlocks?: Array<{ id: string; name: string }>;
    blocksUnavailable: boolean;
    products: EpordProduct[];
}

/** ЕПОРД's own date-time format, «24.12.2026 07:00», on the farm's clock. */
export function epordDateTime(iso: string): string {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Sofia',
        hourCycle: 'h23',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    }).formatToParts(new Date(iso));
    const p = (type: string) => parts.find((x) => x.type === type)?.value ?? '';
    return `${p('day')}.${p('month')}.${p('year')} ${p('hour')}:${p('minute')}`;
}

/** A decare figure as ЕПОРД's number field takes it: a dot, ≤ 2 decimals. */
export function epordNumber(value: number): string {
    return String(Math.round(value * 100) / 100);
}

export function EpordClient({ initialNotices, canWrite }: { initialNotices: EpordNotice[]; canWrite: boolean }) {
    const t = useTranslations('journal.epord');
    const tj = useTranslations('journal');
    const apiUrl = useTenantApiUrl();
    const tenantHref = useTenantHref();
    const [notices, setNotices] = useState(initialNotices);
    const [creating, setCreating] = useState(false);
    const { start, done: forgetStart } = useFormStart('epord', canWrite);
    const closeNew = () => {
        setCreating(false);
        forgetStart();
    };
    const [error, setError] = useState<string | null>(null);
    const triggerUndoToast = useToastWithUndo();

    const reload = async () => {
        const body = await apiGet<{ notices: EpordNotice[] }>(apiUrl('/agro/epord-notices'));
        setNotices(body.notices);
    };

    const mark = async (notice: EpordNotice, block: EpordBlock, submitted: boolean) => {
        setError(null);
        try {
            const next = await apiPatch<EpordNotice>(
                apiUrl(`/agro/epord-notices/${notice.id}/blocks/${encodeURIComponent(block.blockId)}`),
                { submitted },
            );
            setNotices((list) => list.map((n) => (n.id === next.id ? next : n)));
        } catch (e) {
            setError(e instanceof Error ? e.message : t('saveFailed'));
        }
    };

    const remove = (notice: EpordNotice) => {
        const before = notices;
        setNotices((list) => list.filter((n) => n.id !== notice.id));
        triggerUndoToast({
            message: t('deleted'),
            undoMessage: t('undo'),
            action: async () => {
                await apiDelete(apiUrl(`/agro/epord-notices/${notice.id}`));
            },
            onUndo: () => setNotices(before),
            onError: () => {
                setNotices(before);
                setError(t('saveFailed'));
            },
        });
    };

    return (
        <>
            <PageHeader
                breadcrumbs={[
                    { label: tj('dashboard'), href: tenantHref('/dashboard') },
                    { label: tj('breadcrumb'), href: tenantHref('/journal') },
                    { label: t('title') },
                ]}
                title={t('title')}
                description={t('description')}
                actions={
                    <>
                        <a
                            href={EPORD_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={buttonVariants({ variant: 'secondary' })}
                            id="epord-open"
                        >
                            {t('openEpord')}
                            <ArrowUpRight className="size-4" aria-hidden="true" />
                        </a>
                        {canWrite ? (
                            <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)} id="epord-new">
                                {t('notice')}
                            </Button>
                        ) : null}
                    </>
                }
            />
            {error ? <p className="text-content-error">{error}</p> : null}
            {notices.length === 0 ? (
                <EmptyState title={t('noneTitle')} description={t('noneBody')} />
            ) : (
                notices.map((notice) => (
                    <NoticeCard
                        key={notice.id}
                        notice={notice}
                        canWrite={canWrite}
                        onMark={(block, on) => void mark(notice, block, on)}
                        onDelete={() => remove(notice)}
                    />
                ))
            )}
            {creating || start !== null ? (
                <NewNoticeModal
                    key={start ? 'filled' : 'empty'}
                    starting={start?.values}
                    onClose={closeNew}
                    onSaved={() => {
                        closeNew();
                        void reload();
                    }}
                />
            ) : null}
        </>
    );
}

function NoticeCard({
    notice,
    canWrite,
    onMark,
    onDelete,
}: {
    notice: EpordNotice;
    canWrite: boolean;
    onMark: (block: EpordBlock, on: boolean) => void;
    onDelete: () => void;
}) {
    const t = useTranslations('journal.epord');
    const { formatDate } = useDateFormat();
    const done = notice.blocks.filter((b) => b.submittedAt).length;
    return (
        <section className={cn(cardVariants(), 'space-y-default')} id={`epord-notice-${notice.id}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-compact">
                <Heading level={2}>
                    {epordDateTime(notice.startAt)} – {epordDateTime(notice.endAt).slice(-5)}
                </Heading>
                <span className="text-sm text-content-muted">
                    {t('submittedCount', { done, all: notice.blocks.length })}
                </span>
            </div>
            <WindowNote window={notice.window} formatDate={formatDate} />
            <div className="grid gap-default md:grid-cols-2">
                {notice.blocks.map((block) => (
                    <BlockFacts
                        key={block.blockId}
                        block={block}
                        startAt={notice.startAt}
                        endAt={notice.endAt}
                        products={notice.products}
                        footer={
                            <label className="flex items-center gap-compact pt-tight">
                                <Checkbox
                                    checked={Boolean(block.submittedAt)}
                                    disabled={!canWrite}
                                    onCheckedChange={(on) => onMark(block, on === true)}
                                    aria-label={t('submittedFor', { block: block.blockId })}
                                />
                                <span>{t('submitted')}</span>
                            </label>
                        }
                    />
                ))}
            </div>
            {canWrite ? (
                <div className="flex justify-end">
                    <Button variant="secondary" size="sm" onClick={onDelete}>
                        {t('deleteNotice')}
                    </Button>
                </div>
            ) : null}
        </section>
    );
}

function WindowNote({
    window,
    formatDate,
}: {
    window: EpordWindow;
    formatDate: (v: string | Date | null | undefined) => string;
}) {
    const t = useTranslations('journal.epord');
    if (window.state === 'tooEarly') {
        return <p className="text-sm text-content-warning">{t('opensAt', { date: formatDate(window.opensAt) })}</p>;
    }
    if (window.state === 'tooLate') {
        return <p className="text-sm text-content-error">{t('tooLate')}</p>;
    }
    return null;
}

/** One ФБ: ЕПОРД's fields in its order, each with a copy button. */
function BlockFacts({
    block,
    startAt,
    endAt,
    products,
    footer,
}: {
    block: EpordBlock;
    startAt: string;
    endAt: string;
    products: EpordProduct[];
    footer?: React.ReactNode;
}) {
    const t = useTranslations('journal.epord');
    const rows: Array<{ label: string; value: string }> = [
        { label: t('fieldBlock'), value: block.blockId },
        { label: t('fieldStart'), value: epordDateTime(startAt) },
        { label: t('fieldEnd'), value: epordDateTime(endAt) },
        { label: t('fieldArea'), value: epordNumber(block.areaDka) },
        { label: t('fieldCrop'), value: block.crops.join(', ') },
        ...products.flatMap((p, i) => [
            { label: t('fieldProduct', { n: i + 1 }), value: p.productName },
            { label: t('fieldDose', { n: i + 1, unit: p.doseUnit ?? '' }), value: epordNumber(p.dosePerDka) },
        ]),
    ];
    return (
        <div className="rounded-lg border border-border-subtle p-default space-y-tight" id={`epord-block-${block.blockId}`}>
            <dl className="space-y-tight">
                {rows.map((row) => (
                    <div key={row.label} className="flex items-center gap-compact">
                        <dt className="w-28 shrink-0 text-sm text-content-muted sm:w-36">{row.label}</dt>
                        <dd className="min-w-0 flex-1 truncate font-medium tabular-nums">{row.value || '—'}</dd>
                        {row.value ? (
                            <CopyButton
                                value={row.value}
                                label={t('copy', { field: row.label })}
                                successMessage={t('copied')}
                                size="sm"
                            />
                        ) : null}
                    </div>
                ))}
            </dl>
            <p className="text-xs text-content-subtle">
                {t('parcels', { names: block.parcels.map((p) => p.name).join(', ') })}
            </p>
            {footer}
        </div>
    );
}

interface CropTotal {
    cropType: string;
    parcelCount: number;
}

interface ByCropParcel {
    id: string;
    name: string;
    locationName?: string | null;
}

interface ProductDraft {
    name: string;
    dose: string;
    unit: string;
}

const HOURS: ComboboxOption[] = Array.from({ length: 25 }, (_, h) => ({
    value: String(h),
    label: `${String(h % 24).padStart(2, '0')}:00`,
}));

function NewNoticeModal({
    starting,
    onClose,
    onSaved,
}: {
    /** What the assistant prepared. The parcels are never in it: the person marks them. */
    starting?: FormStartValues;
    onClose: () => void;
    onSaved: () => void;
}) {
    const t = useTranslations('journal.epord');
    const tj = useTranslations('journal');
    const apiUrl = useTenantApiUrl();
    const writeKey = useWriteKey();
    const [day, setDay] = useState<Date | null>(() => {
        const said = startDay(starting, 'sprayDay');
        if (said) return said;
        const d = new Date();
        return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() + 4));
    });
    const [from, setFrom] = useState(startNumber(starting, 'fromHour') ?? 7);
    const [to, setTo] = useState(startNumber(starting, 'toHour') ?? 12);
    const [products, setProducts] = useState<ProductDraft[]>([
        {
            name: startText(starting, 'productName') ?? '',
            dose: startNumber(starting, 'dosePerDka')?.toString() ?? '',
            unit: startText(starting, 'doseUnit') ?? 'мл',
        },
    ]);
    const [crop, setCrop] = useState<string | null>(null);
    const [selected, setSelected] = useState<string[]>([]);
    const [preview, setPreview] = useState<EpordPreview | null>(null);
    const [working, setWorking] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const { data: cropData } = useTenantSWR<{ crops?: CropTotal[] }>('/parcels/by-crop');
    const { data: parcelData } = useTenantSWR<{ parcels?: ByCropParcel[] }>(
        crop ? `/parcels/by-crop?crop=${encodeURIComponent(crop)}` : null,
    );
    const cropOptions = useMemo(
        () => (cropData?.crops ?? []).map((c) => ({ value: c.cropType, label: c.cropType })),
        [cropData],
    );
    const parcels = parcelData?.parcels ?? [];

    const cleanProducts: EpordProduct[] = products.flatMap((p) => {
        const dose = Number(p.dose.replace(',', '.'));
        return p.name.trim() && dose > 0
            ? [{ productName: p.name.trim(), dosePerDka: dose, doseUnit: p.unit.trim() || null }]
            : [];
    });
    const input = day
        ? {
              startAt: epordInstant(dayKeyOf(day), from),
              endAt: epordInstant(dayKeyOf(day), to),
              parcelIds: selected,
              products: cleanProducts,
          }
        : null;
    const ready = Boolean(input) && to > from && cleanProducts.length > 0 && selected.length > 0;
    // МЗХ answered for only some of the fields: the cards are not all of them,
    // so the button asks МЗХ again instead of saving.
    const incomplete = preview?.blocksUnavailable === true;
    const refused =
        !preview || preview.timeProblem !== null || preview.window.state === 'tooLate' || preview.blocks.length === 0;

    const run = async (what: 'preview' | 'save') => {
        if (!input) return;
        setWorking(true);
        setError(null);
        try {
            if (what === 'preview') {
                setPreview(await apiPost<EpordPreview>(apiUrl('/agro/epord-notices/preview'), input));
            } else {
                await writeKey.post(apiUrl('/agro/epord-notices'), input);
                onSaved();
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : t('saveFailed'));
        } finally {
            setWorking(false);
        }
    };

    return (
        <Modal
            showModal
            setShowModal={(next) => {
                const open = typeof next === 'function' ? next(true) : next;
                if (!open && !working) onClose();
            }}
            size="lg"
            title={t('newTitle')}
            preventDefaultClose={working}
        >
            <Modal.Header title={t('newTitle')} description={t('newSubtitle')} />
            <Modal.Form
                id="epord-new-form"
                onSubmit={(e) => {
                    e.preventDefault();
                    void run(preview && !incomplete ? 'save' : 'preview');
                }}
            >
                {preview ? (
                    <div className="space-y-default" id="epord-preview">
                        {incomplete ? (
                            <p className="text-content-warning" role="alert">
                                {preview.blocks.length === 0 ? t('blocksUnavailable') : t('blocksIncomplete')}
                            </p>
                        ) : null}
                        {preview.timeProblem ? <p className="text-content-error">{t('timeProblem')}</p> : null}
                        {preview.window.state === 'tooLate' ? <p className="text-content-error">{t('tooLate')}</p> : null}
                        {preview.window.state === 'tooEarly' ? (
                            <p className="text-content-warning">
                                {t('opensAt', { date: epordDateTime(preview.window.opensAt).slice(0, 10) })}
                            </p>
                        ) : null}
                        <FloweringNote crops={preview.blocks.flatMap((block) => block.crops)} />
                        {preview.insecticideHours ? (
                            <p className="text-sm text-content-warning" data-testid="insecticide-note">
                                {tj(preview.insecticideHours.unverified ? 'insecticideHoursUnverified' : 'insecticideHoursNote', {
                                    sunset: preview.insecticideHours.sunset,
                                })}
                            </p>
                        ) : null}
                        {preview.blocks.map((block) => (
                            <BlockFacts
                                key={block.blockId}
                                block={block}
                                startAt={input!.startAt}
                                endAt={input!.endAt}
                                products={preview.products}
                            />
                        ))}
                        {preview.unplaced.length > 0 ? (
                            <p className="text-sm text-content-warning">
                                {t('unplaced', { names: preview.unplaced.map((p) => p.name).join(', ') })}
                            </p>
                        ) : null}
                        {preview.outsideBlocks?.length ? (
                            <p className="text-sm text-content-warning">
                                {t('outsideBlocks', { names: preview.outsideBlocks.map((p) => p.name).join(', ') })}
                            </p>
                        ) : null}
                    </div>
                ) : (
                    <div className="space-y-default">
                        <FilledByAssistant shown={starting !== undefined} />
                        <FormField label={t('day')} required>
                            <DatePicker
                                id="epord-day"
                                value={day}
                                onChange={(v) => setDay(v)}
                            />
                        </FormField>
                        <div className="grid grid-cols-2 gap-default">
                            <FormField label={t('from')} required>
                                <Combobox
                                    id="epord-from"
                                    options={HOURS.slice(0, 24)}
                                    selected={HOURS[from]}
                                    setSelected={(o) => o && setFrom(Number(o.value))}
                                />
                            </FormField>
                            <FormField label={t('to')} required>
                                <Combobox
                                    id="epord-to"
                                    options={HOURS.slice(1)}
                                    selected={HOURS[to]}
                                    setSelected={(o) => o && setTo(Number(o.value))}
                                />
                            </FormField>
                        </div>
                        {products.map((p, i) => (
                            <div key={i} className="grid grid-cols-[1fr_7rem_5rem] gap-compact">
                                <FormField label={t('product')} required={i === 0}>
                                    <Input
                                        id={`epord-product-${i}`}
                                        value={p.name}
                                        onChange={(e) =>
                                            setProducts((list) =>
                                                list.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)),
                                            )
                                        }
                                    />
                                </FormField>
                                <FormField label={t('dose')} required={i === 0}>
                                    <Input
                                        id={`epord-dose-${i}`}
                                        inputMode="decimal"
                                        value={p.dose}
                                        onChange={(e) =>
                                            setProducts((list) =>
                                                list.map((x, j) => (j === i ? { ...x, dose: e.target.value } : x)),
                                            )
                                        }
                                    />
                                </FormField>
                                <FormField label={t('unit')}>
                                    <Input
                                        id={`epord-unit-${i}`}
                                        value={p.unit}
                                        onChange={(e) =>
                                            setProducts((list) =>
                                                list.map((x, j) => (j === i ? { ...x, unit: e.target.value } : x)),
                                            )
                                        }
                                    />
                                </FormField>
                            </div>
                        ))}
                        <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            icon={<Plus />}
                            onClick={() => setProducts((list) => [...list, { name: '', dose: '', unit: 'мл' }])}
                        >
                            {t('product')}
                        </Button>
                        <FormField label={t('crop')} required>
                            <Combobox
                                id="epord-crop"
                                options={cropOptions}
                                selected={cropOptions.find((o) => o.value === crop) ?? null}
                                setSelected={(o) => {
                                    setCrop(o?.value ?? null);
                                    setSelected([]);
                                }}
                            />
                        </FormField>
                        {crop ? (
                            <div className="max-h-60 space-y-tight overflow-y-auto" id="epord-parcels">
                                {parcels.map((p) => (
                                    <label key={p.id} className="flex items-center gap-compact">
                                        <Checkbox
                                            checked={selected.includes(p.id)}
                                            onCheckedChange={(on) =>
                                                setSelected((prev) =>
                                                    on ? [...prev, p.id] : prev.filter((id) => id !== p.id),
                                                )
                                            }
                                        />
                                        <span>
                                            {p.name}
                                            {p.locationName ? (
                                                <span className="text-content-muted"> · {p.locationName}</span>
                                            ) : null}
                                        </span>
                                    </label>
                                ))}
                            </div>
                        ) : null}
                    </div>
                )}
                {error ? <p className="text-content-error">{error}</p> : null}
                <Modal.Footer>
                    {preview ? (
                        <Button variant="secondary" type="button" onClick={() => setPreview(null)}>
                            {t('back')}
                        </Button>
                    ) : null}
                    <Button variant="secondary" type="button" onClick={onClose}>
                        {t('cancel')}
                    </Button>
                    <Button
                        variant="primary"
                        type="submit"
                        disabled={working || (preview && !incomplete ? refused : !ready)}
                        id="epord-submit"
                    >
                        {incomplete ? t('retry') : preview ? t('save') : t('prepare')}
                    </Button>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}
