'use client';

/**
 * «Нова доставка» — the one way stock comes in.
 *
 * The farmer has a delivery note in hand: what came, how much, what it cost,
 * from whom. So that is the whole form. It used to take two dialogs (first the
 * product, then a lot with a hand-typed code), never asked for the price, and
 * left every lot unpriced and every cost of a crop short of its materials.
 *
 * One request records all of it, in one transaction on the server: the product
 * when it is new, the lot, the stock, and the purchase in «Разходи». The body
 * carries only what was typed; a blank price is left OUT, because 0 would say
 * the goods were free.
 *
 * The parent mounts a fresh copy per opening, so the form always starts empty
 * without an effect that clears it after the first paint.
 */
import { useId, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'next-intl';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Combobox } from '@/components/ui/combobox';
import { DatePicker } from '@/components/ui/date-picker';
import { parseYMD } from '@/components/ui/date-picker/date-utils';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { ToggleGroup } from '@/components/ui/toggle-group';
import type { DailyValues } from '@/lib/assistant/daily-forms';
import { useFillOnce } from '@/lib/hooks/use-form-start';
import { useAppLocale } from '@/lib/i18n/use-number-format';
import { formatEuroPrice } from '@/lib/inventory/euro-price';
import { sameProductName, similarProducts } from '@/lib/inventory/similar-products';
import { parseTypedNumber } from '@/lib/inventory/typed-number';
import { canConvert } from '@/lib/units/unit-conversion';
import { saveErrorText } from './save-error';

export interface DeliveryProduct {
    id: string;
    name: string;
    defaultUnit: { id: string; key: string; symbol: string };
}
export interface DeliveryUnit {
    id: string;
    key: string;
    symbol: string;
    measure: string;
}
interface Option {
    value: string;
    label: string;
}

/** The body of POST /inventory/receipts. */
export interface DeliveryRequest {
    itemId?: string;
    newItem?: {
        name: string;
        category: string;
        defaultUnitId: string;
        pppRegistrationNo?: string;
        quarantinePeriodDays?: number;
    };
    quantity: number;
    unitId: string;
    unitCostAmount?: number;
    totalCostAmount?: number;
    receivedAt?: string;
    expiresAt?: string;
    lotCode?: string;
    locationId?: string;
    supplier?: string;
    recordPurchase?: true;
}

/** Its answer, in the product's own unit. */
export interface DeliveryReceipt {
    item: { id: string; name: string; unit: { symbol: string } };
    lot: { id: string; lotCode: string };
    onHandBefore: number;
    onHandAfter: number;
    /** Earlier uses that came off this delivery. */
    settledUses: { count: number; quantity: number } | null;
    costEntryId: string | null;
}

/** Nothing is stocked by a dose rate or a percentage. */
const NOT_STOCK_MEASURES = ['RATE', 'OTHER'];

/** The start is forgotten when the form closes, not when it is filled. */
const NOTHING = () => {};

/** Today on this person's clock, as the UTC-midnight day the DatePicker holds. */
function today(): Date {
    const now = new Date();
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

export function DeliveryDialog({
    open,
    setOpen,
    products,
    units,
    categoryOptions,
    locationOptions,
    costsAvailable,
    start = null,
    onSave,
}: {
    open: boolean;
    setOpen: Dispatch<SetStateAction<boolean>>;
    /** Undefined while they load. */
    products: DeliveryProduct[] | undefined;
    units: DeliveryUnit[];
    categoryOptions: Option[];
    locationOptions: Option[];
    /** Does this farm have «Разходи» at all? */
    costsAvailable: boolean;
    /** What the assistant prepared (#3903). */
    start?: DailyValues<'stock_receipt'> | null;
    /** Sends it; rejects when it was not saved. The parent closes the dialog. */
    onSave: (body: DeliveryRequest) => Promise<void>;
}) {
    const t = useTranslations('inventory');
    const locale = useAppLocale();
    const moreId = useId();
    const similarId = useId();

    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    // Null until somebody chooses: a farm with no products starts on a new one.
    const [chosenMode, setChosenMode] = useState<'existing' | 'new' | null>(null);
    // Asked once, of the first list that loads. The list is read again while the
    // form is open, and a product appearing in it must not take away the fields
    // somebody is filling in.
    const [startsNew, setStartsNew] = useState<boolean | null>(null);
    if (startsNew === null && products) setStartsNew(products.length === 0);
    const mode = chosenMode ?? (startsNew ? 'new' : 'existing');
    const [itemId, setItemId] = useState('');
    const [name, setName] = useState('');
    // The new product already sent from this form. When the answer is lost it may
    // well be in the list by now, put there by this very delivery.
    const [sentName, setSentName] = useState<string | null>(null);
    const [category, setCategory] = useState('');
    const [pppRegNo, setPppRegNo] = useState('');
    const [quarantineDays, setQuarantineDays] = useState('');

    const [quantityText, setQuantityText] = useState('');
    // Null follows the product's own unit.
    const [unitId, setUnitId] = useState<string | null>(null);
    const [priceText, setPriceText] = useState('');
    const [pricePer, setPricePer] = useState<'unit' | 'total'>('unit');
    const [supplier, setSupplier] = useState('');
    const [receivedOn, setReceivedOn] = useState<Date | null>(today);
    const [recordPurchase, setRecordPurchase] = useState(true);

    const [showMore, setShowMore] = useState(false);
    const [lotCode, setLotCode] = useState('');
    const [expiresOn, setExpiresOn] = useState<Date | null>(null);
    const [locationId, setLocationId] = useState('');

    // ── Product ──
    const product = mode === 'existing' ? products?.find((p) => p.id === itemId) : undefined;
    const productOptions = useMemo(
        () => products?.map((p) => ({ value: p.id, label: p.name })),
        [products],
    );
    // What the typed name is compared with. Without the product this form sent:
    // sending the same thing again is how a lost answer is recovered, and being
    // told to choose that product instead would record the delivery twice.
    const others = useMemo(
        () => (products ?? []).filter((p) => sentName === null || !sameProductName(p.name, sentName)),
        [products, sentName],
    );
    const similar = useMemo(() => (mode === 'new' ? similarProducts(name, others) : []), [mode, name, others]);
    const alreadyThere = mode === 'new' && others.some((p) => sameProductName(p.name, name));
    const isPesticide = category === 'PESTICIDE';

    const takeExisting = (id: string) => {
        setChosenMode('existing');
        setItemId(id);
        setUnitId(null);
    };
    const startNew = (typed: string) => {
        // The exact name of a product they have is a choice, not a new product.
        const same = products?.find((p) => sameProductName(p.name, typed));
        if (same) return takeExisting(same.id);
        setChosenMode('new');
        setName(typed.trim());
        setUnitId(null);
    };

    // What the assistant heard.
    const [unitLeft, setUnitLeft] = useState<string[]>([]);
    // At once, and not with the products: by then the person may have typed.
    useFillOnce(
        start,
        true,
        (said) => {
            setQuantityText(String(said.quantity ?? ''));
            setPriceText(String(said.totalCostAmount ?? said.unitCostAmount ?? ''));
            setPricePer(said.totalCostAmount === undefined ? 'unit' : 'total');
            setSupplier(said.supplier ?? '');
            if (said.receivedAt) setReceivedOn(parseYMD(said.receivedAt));
            // Ticked again by the person if these are two purchases after all.
            if (said.inCosts) setRecordPurchase(false);
        },
        NOTHING,
    );
    useFillOnce(
        start,
        products !== undefined && units.length > 0,
        (said) => {
            if (said.productName) startNew(said.productName);
            if (said.category) setCategory(said.category);
            const known = products?.find((p) => sameProductName(p.name, said.productName ?? ''));
            const heard = units.find((u) => u.key === said.unitLabel);
            if (heard && (known === undefined || canConvert(heard.key, known.defaultUnit.key))) setUnitId(heard.id);
            else if (said.unitLabel) setUnitLeft([heard?.symbol ?? said.unitLabel]);
        },
        NOTHING,
    );

    // ── Unit ── only what the server can turn into the product's own unit.
    const unitOptions = useMemo(
        () =>
            units
                .filter((u) =>
                    mode === 'new'
                        ? !NOT_STOCK_MEASURES.includes(u.measure)
                        : product !== undefined && canConvert(u.key, product.defaultUnit.key),
                )
                .map((u) => ({ value: u.id, label: u.symbol })),
        [units, mode, product],
    );
    const unit = units.find((u) => u.id === (unitId ?? product?.defaultUnit.id));

    // ── Numbers ──
    const quantity = parseTypedNumber(quantityText);
    const quantityInvalid = quantity !== null && !(quantity > 0);
    const price = parseTypedNumber(priceText);
    const priceInvalid = Number.isNaN(price);
    const paid = price !== null && price > 0;
    const offerPurchase = costsAvailable && paid;

    // The other side of the price, so a total typed as a price per unit shows.
    const priceNote = () => {
        if (price === null || priceInvalid) return t('priceOptional');
        if (quantity === null || quantityInvalid || !unit) return undefined;
        return pricePer === 'unit'
            ? t('priceTotalIs', { amount: formatEuroPrice(price * quantity, locale) })
            : t('priceUnitIs', { amount: formatEuroPrice(price / quantity, locale), unit: unit.symbol });
    };

    const productReady =
        mode === 'existing'
            ? product !== undefined
            : name.trim() !== '' &&
              category !== '' &&
              !alreadyThere &&
              // The diary prints both, and the server refuses the product without them.
              (!isPesticide || (pppRegNo.trim() !== '' && quarantineDays !== ''));
    const ready = productReady && unit !== undefined && quantity !== null && !quantityInvalid && !priceInvalid;

    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!ready || busy) return;
        const body: DeliveryRequest = {
            ...(mode === 'existing'
                ? { itemId }
                : {
                      newItem: {
                          name: name.trim(),
                          category,
                          defaultUnitId: unit.id,
                          ...(isPesticide
                              ? { pppRegistrationNo: pppRegNo.trim(), quarantinePeriodDays: Number(quarantineDays) }
                              : {}),
                      },
                  }),
            quantity,
            unitId: unit.id,
            ...(price === null
                ? {}
                : pricePer === 'unit'
                  ? { unitCostAmount: price }
                  : { totalCostAmount: price }),
            // Today is the server's default and keeps the hour; another day is a day.
            ...(receivedOn && receivedOn.getTime() !== today().getTime()
                ? { receivedAt: receivedOn.toISOString() }
                : {}),
            ...(expiresOn ? { expiresAt: expiresOn.toISOString() } : {}),
            ...(lotCode.trim() ? { lotCode: lotCode.trim() } : {}),
            ...(locationId ? { locationId } : {}),
            ...(supplier.trim() ? { supplier: supplier.trim() } : {}),
            ...(offerPurchase && recordPurchase ? { recordPurchase: true } : {}),
        };
        setBusy(true);
        setError(null);
        // Before the send: the list can be read again while it is on its way.
        if (body.newItem) setSentName(body.newItem.name);
        try {
            await onSave(body);
        } catch (err) {
            const code = (err as { code?: unknown } | null)?.code;
            // An answer after all: the product is somebody else's, so the form
            // may say that it is there.
            if (code === 'ITEM_NAME_ALREADY_EXISTS') setSentName(null);
            setError(
                // The server knows only that the key was used; here it means
                // that an earlier press of this form was recorded.
                code === 'IDEMPOTENCY_KEY_REUSED'
                    ? t('deliveryAlreadyRecorded')
                    : saveErrorText(err, {
                          offline: t('deliveryOffline'),
                          noAnswer: t('deliveryNoAnswer'),
                          failed: t('deliveryFailed'),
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
            title={t('newDelivery')}
            description={t('deliveryDescription')}
            isDirty={[itemId, name, quantityText, priceText, supplier, lotCode, locationId].some(
                (value) => value.trim() !== '',
            )}
        >
            <Modal.Header title={t('newDelivery')} description={t('deliveryDescription')} />
            <Modal.Form id="delivery-form" onSubmit={submit}>
                <Modal.Body>
                    <FilledByAssistant shown={start !== null} left={unitLeft} />
                    {error && (
                        <div role="alert" className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error">{error}</div>
                    )}
                    <div className="space-y-default">
                        {mode === 'existing' ? (
                            <FormField label={t('product')} required>
                                <Combobox
                                    options={productOptions}
                                    selected={productOptions?.find((o) => o.value === itemId) ?? null}
                                    setSelected={(o) => takeExisting(o?.value ?? '')}
                                    placeholder={t('productPlaceholder')}
                                    searchPlaceholder={t('productSearch')}
                                    emptyState={t('productNotFound')}
                                    // Full width, like the fields beside it: the list is as
                                    // wide as this button, and a product name needs the room.
                                    matchTriggerWidth
                                    buttonProps={{ className: 'w-full' }}
                                    onCreate={async (typed) => {
                                        startNew(typed);
                                        return true;
                                    }}
                                    createLabel={(typed) =>
                                        typed.trim() ? t('newProductNamed', { product: typed.trim() }) : t('newProduct')
                                    }
                                />
                            </FormField>
                        ) : (
                            <div className="space-y-default rounded-lg border border-border-subtle p-3">
                                <div className="flex items-center justify-between gap-compact">
                                    <span className="text-sm font-medium text-content-emphasis">{t('newProduct')}</span>
                                    {!!products?.length && (
                                        <Button variant="secondary" size="sm" type="button" onClick={() => takeExisting('')}>
                                            {t('chooseFromList')}
                                        </Button>
                                    )}
                                </div>
                                <FormField
                                    label={t('name')}
                                    required
                                    error={alreadyThere ? t('productExists') : undefined}
                                >
                                    <Input
                                        // The picker that had the focus is gone.
                                        autoFocus={chosenMode === 'new'}
                                        value={name}
                                        onChange={(e) => setName(e.target.value)}
                                        placeholder={t('namePlaceholder')}
                                        maxLength={200}
                                    />
                                </FormField>
                                {/* Always in the page: a live region added together
                                    with its text is not read out. */}
                                <div aria-live="polite">
                                    {similar.length > 0 && (
                                        <div role="group" aria-labelledby={similarId} className="space-y-tight">
                                            <p id={similarId} className="text-sm text-content-muted">
                                                {t('similarProducts')}
                                            </p>
                                            <div className="flex flex-wrap gap-tight">
                                                {similar.map((p) => (
                                                    <Button
                                                        key={p.id}
                                                        variant="secondary"
                                                        size="sm"
                                                        type="button"
                                                        onClick={() => takeExisting(p.id)}
                                                    >
                                                        {p.name}
                                                    </Button>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>
                                <FormField label={t('category')} required>
                                    <Combobox
                                        options={categoryOptions}
                                        selected={categoryOptions.find((o) => o.value === category) ?? null}
                                        setSelected={(o) => setCategory(o?.value ?? '')}
                                        placeholder={t('categoryPlaceholder')}
                                        matchTriggerWidth
                                        buttonProps={{ className: 'w-full' }}
                                    />
                                </FormField>
                                {isPesticide && (
                                    <div className="grid grid-cols-1 gap-default md:grid-cols-2">
                                        <FormField label={t('pppRegNo')} required>
                                            <Input value={pppRegNo} onChange={(e) => setPppRegNo(e.target.value)} maxLength={120} />
                                        </FormField>
                                        <FormField label={t('quarantineDays')} required>
                                            <Input
                                                inputMode="numeric"
                                                value={quarantineDays}
                                                onChange={(e) => setQuarantineDays(e.target.value.replace(/[^0-9]/g, ''))}
                                                placeholder={t('quarantineDaysPlaceholder')}
                                                maxLength={3}
                                            />
                                        </FormField>
                                    </div>
                                )}
                            </div>
                        )}

                        <div className="grid grid-cols-2 gap-default">
                            <FormField
                                label={t('quantity')}
                                required
                                error={quantityInvalid ? t('quantityInvalid') : undefined}
                            >
                                <Input
                                    inputMode="decimal"
                                    value={quantityText}
                                    onChange={(e) => setQuantityText(e.target.value)}
                                    placeholder="0"
                                />
                            </FormField>
                            <FormField
                                label={t('unit')}
                                required
                                description={mode === 'new' ? t('unitOfNewProduct') : undefined}
                            >
                                <Combobox
                                    options={unitOptions}
                                    selected={unitOptions.find((o) => o.value === unit?.id) ?? null}
                                    setSelected={(o) => setUnitId(o?.value ?? null)}
                                    placeholder={t('unitPlaceholder')}
                                    disabled={mode === 'existing' && !product}
                                    hideSearch={unitOptions.length < 8}
                                    matchTriggerWidth
                                    buttonProps={{ className: 'w-full' }}
                                />
                            </FormField>
                        </div>

                        <div className="space-y-tight">
                            <FormField
                                label={t('price')}
                                error={priceInvalid ? t('numberInvalid') : undefined}
                                description={priceNote()}
                            >
                                <Input
                                    inputMode="decimal"
                                    value={priceText}
                                    onChange={(e) => setPriceText(e.target.value)}
                                    placeholder={t('noPrice')}
                                />
                            </FormField>
                            <ToggleGroup
                                ariaLabel={t('pricePerAria')}
                                // The group capitalizes every word, and a unit is «kg», not «Kg».
                                optionClassName="normal-case"
                                options={[
                                    { value: 'unit', label: unit ? t('pricePerUnitOf', { unit: unit.symbol }) : t('pricePerUnit') },
                                    { value: 'total', label: t('priceForAll') },
                                ]}
                                selected={pricePer}
                                selectAction={(v) => setPricePer(v as 'unit' | 'total')}
                            />
                        </div>

                        {offerPurchase && (
                            <label className="flex items-center gap-compact text-sm text-content-default">
                                <Checkbox
                                    checked={recordPurchase}
                                    onCheckedChange={(v) => setRecordPurchase(v === true)}
                                    aria-label={t('recordPurchase')}
                                />
                                <span>{t('recordPurchase')}</span>
                            </label>
                        )}
                        {offerPurchase && start?.inCosts && (
                            <InlineNotice variant="info">{t('purchaseAlreadyRecorded')}</InlineNotice>
                        )}

                        <div className="grid grid-cols-1 gap-default md:grid-cols-2">
                            <FormField label={t('supplier')}>
                                <Input value={supplier} onChange={(e) => setSupplier(e.target.value)} maxLength={200} />
                            </FormField>
                            <FormField label={t('receivedOn')}>
                                <DatePicker
                                    className="w-full"
                                    value={receivedOn}
                                    onChange={setReceivedOn}
                                    placeholder={t('datePlaceholder')}
                                    disabledDays={{ after: new Date() }}
                                />
                            </FormField>
                        </div>

                        <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            aria-expanded={showMore}
                            aria-controls={moreId}
                            onClick={() => setShowMore((v) => !v)}
                        >
                            {t('more')}
                        </Button>
                        <div id={moreId} hidden={!showMore}>
                            {showMore && (
                                <div className="space-y-default">
                                    <FormField label={t('batchNumber')} description={t('batchNumberHint')}>
                                        <Input value={lotCode} onChange={(e) => setLotCode(e.target.value)} maxLength={120} />
                                    </FormField>
                                    <FormField label={t('expires')}>
                                        <DatePicker
                                            className="w-full"
                                            value={expiresOn}
                                            onChange={setExpiresOn}
                                            clearable
                                            placeholder={t('datePlaceholder')}
                                        />
                                    </FormField>
                                    <FormField label={t('storageLocation')}>
                                        <Combobox
                                            options={locationOptions}
                                            selected={locationOptions.find((o) => o.value === locationId) ?? null}
                                            setSelected={(o) => setLocationId(o?.value ?? '')}
                                            placeholder={t('storageLocationPlaceholder')}
                                            matchTriggerWidth
                                            buttonProps={{ className: 'w-full' }}
                                        />
                                    </FormField>
                                </div>
                            )}
                        </div>
                    </div>
                </Modal.Body>
                <Modal.Actions>
                    <Button variant="secondary" size="sm" type="button" onClick={() => setOpen(false)}>{t('cancel')}</Button>
                    <Button variant="primary" size="sm" type="submit" loading={busy} disabled={!ready || busy}>{t('saveDelivery')}</Button>
                </Modal.Actions>
            </Modal.Form>
        </Modal>
    );
}
