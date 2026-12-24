'use client';

/**
 * «Преброяване» — what is on the shelf becomes what is in the books, and from
 * the chosen day the diary deducts.
 *
 * One field per product, empty until somebody counts it: a field filled in with
 * the book balance would save the old number as a count nobody made. An empty
 * field is a product left as it is, so half a store can be counted today.
 *
 * The day decides what the number means. Somebody who has already sprayed today
 * counts what is left, and that count starts tomorrow; the dialog opens on
 * whichever of the two the diary says.
 *
 * The parent mounts a fresh copy per opening, once the products have loaded.
 */
import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { parseTypedNumber } from '@/lib/inventory/typed-number';
import { saveErrorText } from './save-error';

interface CountProduct {
    itemId: string;
    name: string;
    unit: { id: string; symbol: string };
    onHand: number;
    /** Without one, a counted quantity can carry the price it was bought at. */
    hasLots: boolean;
}

/** What `GET /inventory/count` answers. */
export interface StockCount {
    /** `YYYY-MM-DD`; null until the first count. */
    stockUseFrom: string | null;
    /** The days this count can start from: today and tomorrow, or fewer. */
    days: string[];
    usedToday: boolean;
    products: CountProduct[];
}

/** What `POST /inventory/count` takes. */
export interface CountRequest {
    from: string;
    lines: Array<{ itemId: string; quantity: number; unitCostAmount?: number }>;
}

export interface CountResult {
    stockUseFrom: string;
    products: Array<{ itemId: string }>;
    settledUses: number;
}

export function CountDialog({
    open,
    setOpen,
    count,
    allProducts,
    onSave,
}: {
    open: boolean;
    setOpen: Dispatch<SetStateAction<boolean>>;
    count: StockCount;
    /** The whole catalogue, for a product with nothing in the store. */
    allProducts: Array<{ id: string; name: string; category: string; defaultUnit: { id: string; symbol: string } }>;
    /** Sends it; rejects when it was not saved. The parent closes the dialog. */
    onSave: (body: CountRequest) => Promise<void>;
}) {
    const t = useTranslations('inventory');
    const { formatDate } = useDateFormat();
    const { formatDecimal } = useNumberFormat();

    // Both as they were when the form opened: the list is read again while it is
    // open, and a field somebody typed in must not move or change its meaning.
    // Tomorrow is always there and always last; today is missing once a count
    // has started tomorrow.
    const [listed] = useState(count.products);
    const [days] = useState(count.days);
    const [from, setFrom] = useState(() => (count.usedToday ? count.days.at(-1) : count.days[0]) ?? '');
    const [added, setAdded] = useState<CountProduct[]>([]);
    const [typed, setTyped] = useState<Record<string, { quantity?: string; price?: string }>>({});
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const products = [...listed, ...added];
    const type = (itemId: string, field: 'quantity' | 'price', value: string) =>
        setTyped((all) => ({ ...all, [itemId]: { ...all[itemId], [field]: value } }));

    const rows = products.map((product) => {
        const quantity = parseTypedNumber(typed[product.itemId]?.quantity ?? '');
        const asksPrice = !product.hasLots && quantity !== null && quantity > 0;
        const price = asksPrice ? parseTypedNumber(typed[product.itemId]?.price ?? '') : null;
        return { product, quantity, asksPrice, price };
    });
    const counted = rows.filter((r) => r.quantity !== null);
    const invalid = rows.some((r) => Number.isNaN(r.quantity) || Number.isNaN(r.price));
    const ready = from !== '' && counted.length > 0 && !invalid;

    const others = useMemo(() => {
        const here = new Set([...listed, ...added].map((p) => p.itemId));
        return allProducts
            .filter((p) => !here.has(p.id) && p.category !== 'HARVESTED_PRODUCE')
            .map((p) => ({ value: p.id, label: p.name }));
    }, [allProducts, listed, added]);
    const add = (itemId: string | undefined) => {
        const product = allProducts.find((p) => p.id === itemId);
        if (!product) return;
        setAdded((all) => [
            ...all,
            { itemId: product.id, name: product.name, unit: product.defaultUnit, onHand: 0, hasLots: false },
        ]);
    };

    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!ready || busy) return;
        setBusy(true);
        setError(null);
        try {
            await onSave({
                from,
                lines: counted.map((r) => ({
                    itemId: r.product.itemId,
                    quantity: r.quantity!,
                    ...(r.price === null ? {} : { unitCostAmount: r.price }),
                })),
            });
        } catch (err) {
            setError(
                saveErrorText(err, {
                    offline: t('countOffline'),
                    noAnswer: t('countNoAnswer'),
                    failed: t('countFailed'),
                }),
            );
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal
            showModal={open}
            setShowModal={setOpen}
            size="md"
            title={t('count')}
            description={t('countDescription')}
            isDirty={counted.length > 0}
        >
            <Modal.Header title={t('count')} description={t('countDescription')} />
            <Modal.Form id="count-form" onSubmit={submit}>
                <Modal.Body>
                    {error && (
                        <div role="alert" className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error">{error}</div>
                    )}
                    <div className="space-y-default">
                        <div className="space-y-tight">
                            <p className="text-sm font-medium text-content-emphasis">{t('countFrom')}</p>
                            {days.length > 1 ? (
                                <ToggleGroup
                                    ariaLabel={t('countFrom')}
                                    optionClassName="normal-case"
                                    options={days.map((day, i) => ({
                                        value: day,
                                        label: t(i === 0 ? 'countToday' : 'countTomorrow'),
                                    }))}
                                    selected={from}
                                    selectAction={setFrom}
                                />
                            ) : (
                                <p className="text-sm text-content-default">{from && formatDate(from)}</p>
                            )}
                            <p aria-live="polite" className="text-sm text-content-muted">
                                {t(from === days.at(-1) ? 'countAfterWork' : 'countBeforeWork')}
                            </p>
                        </div>

                        {rows.map(({ product, quantity, asksPrice, price }) => (
                            <div key={product.itemId} className="grid grid-cols-2 gap-default">
                                <FormField
                                    className={asksPrice ? undefined : 'col-span-2'}
                                    label={`${product.name} (${product.unit.symbol})`}
                                    description={t('countInStore', {
                                        quantity: formatDecimal(product.onHand, 3),
                                        unit: product.unit.symbol,
                                    })}
                                    error={Number.isNaN(quantity) ? t('numberInvalid') : undefined}
                                >
                                    <Input
                                        inputMode="decimal"
                                        value={typed[product.itemId]?.quantity ?? ''}
                                        onChange={(e) => type(product.itemId, 'quantity', e.target.value)}
                                    />
                                </FormField>
                                {asksPrice && (
                                    <FormField
                                        label={t('lotPrice', { unit: product.unit.symbol })}
                                        description={t('priceOptional')}
                                        error={Number.isNaN(price) ? t('numberInvalid') : undefined}
                                    >
                                        <Input
                                            inputMode="decimal"
                                            value={typed[product.itemId]?.price ?? ''}
                                            onChange={(e) => type(product.itemId, 'price', e.target.value)}
                                            placeholder={t('noPrice')}
                                        />
                                    </FormField>
                                )}
                            </div>
                        ))}

                        {others.length > 0 && (
                            <FormField label={t('countAnother')}>
                                <Combobox
                                    options={others}
                                    selected={null}
                                    setSelected={(o) => add(o?.value)}
                                    placeholder={t('productPlaceholder')}
                                    searchPlaceholder={t('productSearch')}
                                    emptyState={t('productNotFound')}
                                    matchTriggerWidth
                                    buttonProps={{ className: 'w-full' }}
                                />
                            </FormField>
                        )}
                    </div>
                </Modal.Body>
                <Modal.Actions>
                    <Button variant="secondary" size="sm" type="button" onClick={() => setOpen(false)}>{t('cancel')}</Button>
                    <Button variant="primary" size="sm" type="submit" loading={busy} disabled={!ready || busy}>{t('saveCount')}</Button>
                </Modal.Actions>
            </Modal.Form>
        </Modal>
    );
}
