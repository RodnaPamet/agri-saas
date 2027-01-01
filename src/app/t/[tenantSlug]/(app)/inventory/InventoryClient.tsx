'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useQueryClient } from '@tanstack/react-query';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { startRecordId, startText } from '@/lib/assistant/form-start';
import { useDailyStart, useFillOnce, useFormStart } from '@/lib/hooks/use-form-start';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useWriteKey } from '@/lib/hooks/use-write-key';
import type { DailyValues } from '@/lib/assistant/daily-forms';
import { useTenantApiUrl, useTenantContext } from '@/lib/tenant-context-provider';
import { apiGet, apiPost, apiPatch } from '@/lib/api-client';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Explained } from '@/components/ui/explained';
import { DataTable, createColumns } from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { Eyebrow, Heading } from '@/components/ui/typography';
import { Modal } from '@/components/ui/modal';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { EmptyState } from '@/components/ui/empty-state';
import { Fab } from '@/components/ui/fab';
import { PullToRefresh } from '@/components/ui/hooks';
import { ScrollToTop } from '@/components/ui/scroll-to-top';
import { Plus } from '@/components/ui/icons/nucleo';
import { StatusBadge } from '@/components/ui/status-badge';
import { Combobox } from '@/components/ui/combobox';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { InlineNotice } from '@/components/ui/inline-notice';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useAppLocale, useNumberFormat } from '@/lib/i18n/use-number-format';
import { formatEuroPrice } from '@/lib/inventory/euro-price';
import { QrCode } from '@/components/ui/qr-code';
import { harvestsWithoutField } from '@/lib/inventory/trace-gaps';
import {
    lotCodesOf,
    seasonDoubtOf,
    type TraceDirectionCompleteness,
    type TraceLotNode,
    type TraceLotResult,
    type TraceLotWitness,
} from '@/lib/inventory/trace-contract';
import { LotDocuments } from './LotDocuments';
import { TraceUseGaps, useLinkLabel } from './trace-parts';
import { DomainCostEntriesPanel } from '@/components/agro/DomainCostEntriesPanel';
import { CountDialog, type CountRequest, type CountResult, type StockCount } from './CountDialog';
import { DeliveryDialog, type DeliveryReceipt, type DeliveryRequest } from './DeliveryDialog';
import { LotPriceBox } from './LotPriceBox';
import { saveErrorText } from './save-error';

interface Lot {
    id: string;
    lotCode: string;
    item: { id: string; name: string; category: string };
    unit: { id: string; symbol: string };
    location: { id: string; name: string } | null;
    quantityOnHand: number;
    /** Euro per unit of the lot. Null = nobody typed a price, which is not 0. */
    unitCostAmount: number | null;
    expiresAt: string | null;
    lowStock: boolean;
}

interface LedgerRow {
    id: string;
    type: string;
    quantityDelta: number;
    unitSymbol: string;
    occurredAt: string;
    reason: string | null;
    actor: { id: string; name: string | null } | null;
}
interface LotDetail extends Omit<Lot, 'item'> {
    item: { id: string; name: string; category: string };
    supplier: string | null;
    ledger: LedgerRow[];
    /** A recorded harvest made this lot. Absent from servers that predate it. */
    isHarvest?: boolean;
    /** When that harvest was withdrawn as a mistake. */
    withdrawnAt?: string | null;
}

interface ItemRow {
    id: string;
    name: string;
    category: string;
    defaultUnit: { id: string; key: string; symbol: string };
}
interface UnitRow {
    id: string;
    key: string;
    name: string;
    symbol: string;
    measure: string;
}

// Full editable item shape — GET /items/{itemId} (edit-product prefill).
interface ItemDetail {
    id: string;
    name: string;
    category: string;
    defaultUnitId: string;
    sku: string | null;
    reorderLevel: number | null;
    quarantinePeriodDays: number | null;
    activeIngredient: string | null;
    pppRegistrationNo: string | null;
}

// FLAG 5 — the inventory list/ledger endpoints return this envelope
// (`{ items, pageInfo }`), NOT the `{ rows, nextCursor }` shape the shared
// `useCursorPagination` hook consumes. The envelope is locked by an OpenAPI
// DTO + load tests, so we adapt on the client with the tiny accumulator
// below rather than reshaping the endpoint.
interface CursorPage<T> {
    items: T[];
    pageInfo: { nextCursor?: string | null; hasNextPage: boolean };
}

const CATEGORIES = ['SEED', 'PESTICIDE', 'FERTILIZER', 'AMENDMENT', 'FUEL', 'HARVESTED_PRODUCE', 'OTHER'] as const;

/**
 * Local cursor "load more" accumulator. `seed()` (re)sets page 1 — from an
 * SWR-owned first page (lot list, so delivery/movement `mutate()` reseeds it)
 * or a direct fetch (ledger). `loadMore()` fetches `buildPageUrl(cursor)`
 * and appends `items`, taking the next cursor + hasNextPage from `pageInfo`.
 * Mirrors `useCursorPagination`'s reseed/append contract for the `{ items,
 * pageInfo }` envelope. A page asked for before a reseed is dropped: it belongs
 * to the list, or the lot, that is no longer shown.
 */
function useInventoryCursor<T>(buildPageUrl: (cursor: string) => string) {
    const [rows, setRows] = useState<T[]>([]);
    const [nextCursor, setNextCursor] = useState<string | null>(null);
    const [hasMore, setHasMore] = useState(false);
    const [loading, setLoading] = useState(false);
    const generation = useRef(0);

    const seed = useCallback((items: T[], cursor: string | null, more: boolean) => {
        generation.current += 1;
        setRows(items);
        setNextCursor(cursor);
        setHasMore(more);
        setLoading(false);
    }, []);

    const loadMore = useCallback(async () => {
        if (loading || !nextCursor) return;
        setLoading(true);
        const asked = generation.current;
        try {
            const page = await apiGet<CursorPage<T>>(buildPageUrl(nextCursor));
            if (generation.current !== asked) return;
            setRows((prev) => [...prev, ...page.items]);
            setNextCursor(page.pageInfo.nextCursor ?? null);
            setHasMore(page.pageInfo.hasNextPage);
        } catch {
            // Leave hasMore set so the operator can retry the same page.
        } finally {
            if (generation.current === asked) setLoading(false);
        }
    }, [loading, nextCursor, buildPageUrl]);

    return { rows, hasMore, loading, seed, loadMore };
}

/** One empty list, so the dialog's memos hold while the units load. */
const NO_UNITS: UnitRow[] = [];
const NO_ITEMS: ItemRow[] = [];

interface StorageLocationRow {
    id: string;
    name: string;
    kind: string;
}

export function InventoryClient({
    tenantSlug,
    canCount = false,
}: {
    tenantSlug: string;
    /** «Преброяване» is on for this person, and they may write. */
    canCount?: boolean;
}) {
    const { formatDate } = useDateFormat();
    const { formatDecimal } = useNumberFormat();
    const locale = useAppLocale();
    const t = useTranslations('inventory');
    const tTables = useTranslations('tables');
    const buildUrl = useTenantApiUrl();
    const queryClient = useQueryClient();
    // «Разходи» belongs to the GRAIN module. No list = an older provider, and
    // the server decides either way.
    const { availableModules, permissions } = useTenantContext();
    const costsAvailable = availableModules?.includes('GRAIN') ?? true;
    // FLAG 5 — lot list: first page via SWR (so delivery / movement
    // `mutate()` reseeds it), deeper pages via the local cursor accumulator.
    // `?itemId`: one product's lots, as when the assistant opens it (#3927).
    const searchParams = useSearchParams();
    const onlyItemId = searchParams.get('itemId');
    const lotsPath = `/inventory/lots?limit=50${onlyItemId ? `&itemId=${encodeURIComponent(onlyItemId)}` : ''}`;
    const { data: lotPage, mutate, isLoading } = useTenantSWR<CursorPage<Lot>>(lotsPath);
    const buildLotPageUrl = useCallback(
        (cursor: string) => buildUrl(`${lotsPath}&cursor=${encodeURIComponent(cursor)}`),
        [buildUrl, lotsPath],
    );
    const {
        rows: lotRows,
        hasMore: lotsHasMore,
        loading: lotsLoadingMore,
        seed: seedLots,
        loadMore: loadMoreLots,
    } = useInventoryCursor<Lot>(buildLotPageUrl);
    useEffect(() => {
        if (lotPage) seedLots(lotPage.items, lotPage.pageInfo.nextCursor ?? null, lotPage.pageInfo.hasNextPage);
    }, [lotPage, seedLots]);
    const { data: items, mutate: mutateItems } = useTenantSWR<ItemRow[]>('/items');
    // Units are a slow-changing catalog — relax SWR revalidation.
    const { data: units } = useTenantSWR<UnitRow[]>('/units', {
        revalidateOnFocus: false,
        dedupingInterval: 60_000,
    });
    // Storage locations for the lot's position. `InventoryLot.locationId` is
    // what ties stock to a grain bin, so without this picker a bin can only
    // ever read as empty. Explicitly kind-filtered: a Location is a growing
    // FIELD or a storage row depending on `kind`, and produce stored against
    // a field would be invisible to every bin view.
    const { data: storageLocations } = useTenantSWR<StorageLocationRow[]>(
        '/locations?kind=BIN,STORAGE',
        { revalidateOnFocus: false, dedupingInterval: 60_000 },
    );

    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const writeKey = useWriteKey();
    // Its own, so a movement posted in between cannot take the key of a
    // delivery that is still unanswered.
    const deliveryKey = useWriteKey();
    // This opening of the form has already sent something.
    const deliverySent = useRef(false);
    // …and was told that an earlier press is already recorded.
    const deliveryRecorded = useRef(false);

    // Product modal — dual-mode (create when editItemId is null, edit otherwise).
    const [showProduct, setShowProduct] = useState(false);
    const [editItemId, setEditItemId] = useState<string | null>(null);
    const [pName, setPName] = useState('');
    const [pCategory, setPCategory] = useState<string>('PESTICIDE');
    const [pUnitId, setPUnitId] = useState<string>('');
    // Low-stock reorder threshold (in the default unit) — drives the Low badge
    // + the daily reorder notification.
    const [pReorderLevel, setPReorderLevel] = useState('');
    // БАБХ farm-record — product regulatory fields.
    const [pQuarantineDays, setPQuarantineDays] = useState('');
    const [pActiveIngredient, setPActiveIngredient] = useState('');
    const [pPppRegNo, setPPppRegNo] = useState('');

    /**
     * A PESTICIDE cannot be saved without its registration number and
     * quarantine period (#1078).
     *
     * The SERVER enforces this — `assertPesticideIsFilable` in `catalog.ts`,
     * on create and update alike — because the rule has to hold for every
     * client. This mirrors it so the first-party form does not send a request
     * it knows will be refused and then show the operator a server sentence;
     * it is a courtesy, not the guarantee, and deleting it changes nothing
     * about what can be stored.
     *
     * Both fields print in the ДНЕВНИК: the quarantine period fills column 8
     * and the earliest-harvest date in column 9.
     */
    const pesticideFieldsMissing =
        pCategory === 'PESTICIDE' && (!pPppRegNo.trim() || !pQuarantineDays.trim());

    // New delivery — its form lives in the dialog; the page keeps whether it is
    // open and what the last one did to the stock.
    const [showDelivery, setShowDelivery] = useState(false);
    const [deliveryNo, setDeliveryNo] = useState(0);
    const [delivered, setDelivered] = useState<DeliveryReceipt | null>(null);
    // The count — the same: what there is to count, and what the last one did.
    const { data: stockCount, mutate: mutateCount } = useTenantSWR<StockCount>(canCount ? '/inventory/count' : null);
    const [showCount, setShowCount] = useState(false);
    const [countNo, setCountNo] = useState(0);
    const [counted, setCounted] = useState<CountResult | null>(null);
    // Move practice on the lot detail. `null` means "not yet edited" so the
    // Combobox falls back to the lot's current location.
    const [moveLocationId, setMoveLocationId] = useState<string | null>(null);
    const [moving, setMoving] = useState(false);

    // Lot detail / movement modal
    const [activeLotId, setActiveLotId] = useState<string | null>(null);
    const [showTrace, setShowTrace] = useState(false);
    // Deep-link entry (QR codes on lots): `?lotId` opens that lot's detail
    // modal.
    const handledLotParam = useRef<string | null>(null);
    useEffect(() => {
        // #2036 — depends on `searchParams` rather than on mount, so a SECOND
        // scanned QR code opens its lot. The old `[]` meant only the first
        // one worked: a client-side navigation to another `?lotId` left the
        // component mounted and the effect never ran again, which is exactly
        // the sequence a warehouse user produces.
        //
        // NOT the same fix as the Assets deep link, though the two look
        // identical. That one strips the param, so wider deps are idempotent
        // on their own. This one keeps `?lotId` in the URL deliberately — a
        // refresh should reopen the scanned lot — so wider deps alone would
        // reopen the modal on ANY unrelated param change, including after the
        // user closed it. The marker makes the open happen once per DISTINCT
        // lot instead of once per `searchParams` identity.
        //
        // No `set-state-in-effect` directive needed, and that surprised me: I
        // added one and the new `inert eslint-disable` gate caught it as
        // suppressing nothing. Guarding the write behind the marker takes it
        // out of the rule's reach — the rule is about an unconditional
        // setState in an effect body, and this one is now conditional on state
        // the effect itself owns.
        const lotId = searchParams.get('lotId');
        if (lotId && handledLotParam.current !== lotId) {
            handledLotParam.current = lotId;
            setActiveLotId(lotId);
            setShowTrace(false);
        }
    }, [searchParams]);
    // This window stays mounted from one lot to the next, so the hook's default
    // of keeping the last answer showed ONE lot's name, stock and genealogy
    // under ANOTHER while it loaded, and for good when it failed to.
    const { data: lotDetail, mutate: mutateLot } = useTenantSWR<LotDetail>(
        activeLotId ? `/inventory/lots/${activeLotId}` : null,
        { keepPreviousData: false },
    );
    const [mvMode, setMvMode] = useState<'receive' | 'adjust'>('receive');
    const [mvQty, setMvQty] = useState('');
    const [mvReason, setMvReason] = useState('');

    // Withdrawing a harvest recorded by mistake.
    const [showWithdraw, setShowWithdraw] = useState(false);
    const [withdrawReason, setWithdrawReason] = useState('');
    const [withdrawError, setWithdrawError] = useState<string | null>(null);
    // The lot whose withdrawn harvest is still counted as yield.
    const [yieldKeptFor, setYieldKeptFor] = useState<string | null>(null);

    // FLAG 5 — lot ledger: sourced entirely from the cursor `/ledger`
    // endpoint (the inline `lotDetail.ledger` first page carries no cursor,
    // so we fetch page 1 here and page forward with "Load more"). `lotDetail`
    // still drives the header on-hand.
    const buildLedgerPageUrl = useCallback(
        (cursor: string) =>
            buildUrl(`/inventory/lots/${activeLotId}/ledger?limit=50&cursor=${encodeURIComponent(cursor)}`),
        [buildUrl, activeLotId],
    );
    const {
        rows: ledgerRows,
        hasMore: ledgerHasMore,
        loading: ledgerLoadingMore,
        seed: seedLedger,
        loadMore: loadMoreLedger,
    } = useInventoryCursor<LedgerRow>(buildLedgerPageUrl);
    // The lot whose ledger may be shown: an answer that arrives after the window
    // moved to another lot is dropped.
    const ledgerLotId = useRef<string | null>(null);
    const refreshLedger = useCallback(
        async (lotId: string) => {
            try {
                const page = await apiGet<CursorPage<LedgerRow>>(
                    buildUrl(`/inventory/lots/${lotId}/ledger?limit=50`),
                );
                if (ledgerLotId.current !== lotId) return;
                seedLedger(page.items, page.pageInfo.nextCursor ?? null, page.pageInfo.hasNextPage);
            } catch {
                if (ledgerLotId.current === lotId) seedLedger([], null, false);
            }
        },
        [buildUrl, seedLedger],
    );
    // Reset/refetch page 1 whenever the active lot changes. `activeLotId` is
    // the sole trigger — `refreshLedger` / `seedLedger` are stable (memoized
    // on a stable `buildUrl`), and listing them would re-run this effect on
    // any incidental identity churn of the URL builder, re-seeding an empty
    // page every render in a setState loop.
    useEffect(() => {
        ledgerLotId.current = activeLotId;
        seedLedger([], null, false);
        if (!activeLotId) return;
        void refreshLedger(activeLotId);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- activeLotId is the sole reactive trigger; refreshLedger/seedLedger are stable
    }, [activeLotId]);

    // Lot traceability (food-safety recall walk) — fetched lazily when the
    // operator opens the genealogy section for the active lot.
    const {
        data: trace,
        error: traceError,
        isLoading: traceLoading,
        mutate: mutateTrace,
    } = useTenantSWR<TraceLotResult>(showTrace && activeLotId ? `/inventory/lots/${activeLotId}/trace` : null, {
        keepPreviousData: false,
    });
    const fieldlessHarvests = useMemo(() => (trace ? harvestsWithoutField(trace) : []), [trace]);
    // Every lot a witness path names is a node of the same trace, so a path's
    // ids resolve to codes without another read.
    const traceLotCodes = useMemo(() => (trace ? lotCodesOf(trace) : new Map<string, string>()), [trace]);

    // FLAG 6 — humanize raw enums for the UI. Static `t()` calls (no
    // dynamic template-literal keys) so next-intl's key typing holds; the
    // helpers fall back to the raw value for any unmapped enum member.
    const stockTypeLabels = useMemo<Record<string, string>>(
        () => ({
            RECEIPT: t('stockType.RECEIPT'),
            CONSUMPTION: t('stockType.CONSUMPTION'),
            HARVEST_IN: t('stockType.HARVEST_IN'),
            TRANSFER: t('stockType.TRANSFER'),
            ADJUSTMENT: t('stockType.ADJUSTMENT'),
            SALE_OUT: t('stockType.SALE_OUT'),
            DISPOSAL: t('stockType.DISPOSAL'),
        }),
        [t],
    );
    // The reasons the app itself writes on a movement are codes
    // (`StockReversalReason`). Anything else is what the farmer typed.
    const stockReasonLabels = useMemo<Record<string, string>>(
        () => ({
            DIARY_RECORD_DELETED: t('stockReason.DIARY_RECORD_DELETED'),
            DIARY_PARCEL_REMOVED: t('stockReason.DIARY_PARCEL_REMOVED'),
            USE_CORRECTED: t('stockReason.USE_CORRECTED'),
            USE_UNMARKED: t('stockReason.USE_UNMARKED'),
            TASK_DELETED: t('stockReason.TASK_DELETED'),
            STOCK_COUNT: t('stockReason.STOCK_COUNT'),
            COUNT_STANDS: t('stockReason.COUNT_STANDS'),
            LOT_WITHDRAWN: t('stockReason.LOT_WITHDRAWN'),
        }),
        [t],
    );
    const categoryLabels = useMemo<Record<string, string>>(
        () => ({
            SEED: t('itemCategory.SEED'),
            PESTICIDE: t('itemCategory.PESTICIDE'),
            FERTILIZER: t('itemCategory.FERTILIZER'),
            AMENDMENT: t('itemCategory.AMENDMENT'),
            FUEL: t('itemCategory.FUEL'),
            HARVESTED_PRODUCE: t('itemCategory.HARVESTED_PRODUCE'),
            OTHER: t('itemCategory.OTHER'),
        }),
        [t],
    );
    const humanizeStockType = (type: string) => stockTypeLabels[type] ?? type;
    const humanizeCategory = (cat: string) => categoryLabels[cat] ?? cat;

    const locationOptions = useMemo(
        () => (storageLocations ?? []).map((l) => ({ value: l.id, label: l.name })),
        [storageLocations],
    );
    const unitOptions = useMemo(
        () => (units ?? []).map((u) => ({ label: `${u.name} (${u.symbol})`, value: u.id })),
        [units],
    );
    const categoryOptions = useMemo(
        () => CATEGORIES.map((c) => ({ label: humanizeCategory(c), value: c })),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- humanizeCategory closes over categoryLabels (memoized on t)
        [t],
    );

    const [productFilled, setProductFilled] = useState(false);
    const resetProductForm = () => {
        setProductFilled(false);
        setEditItemId(null);
        setPName('');
        setPCategory('PESTICIDE');
        setPUnitId('');
        setPReorderLevel('');
        setPQuarantineDays('');
        setPActiveIngredient('');
        setPPppRegNo('');
    };

    const openNewProduct = () => {
        resetProductForm();
        setError(null);
        setShowProduct(true);
    };

    // What the assistant left for this page: a new product (#3891). As for the
    // button that opens the same form, whether the person may add one is the
    // server's answer.
    const { start: productStart, done: forgetStart } = useFormStart('product', true);
    useFillOnce(
        productStart,
        true,
        (productStart) => {
            const said = productStart.values;
            setEditItemId(null);
            setPName(startText(said, 'name') ?? '');
            setPCategory(startText(said, 'category') ?? 'PESTICIDE');
            setPUnitId(startRecordId(said, 'chosenUnit') ?? '');
            setPReorderLevel(startText(said, 'reorderLevel') ?? '');
            setPQuarantineDays(startText(said, 'quarantinePeriodDays') ?? '');
            setPActiveIngredient(startText(said, 'activeIngredient') ?? '');
            setPPppRegNo(startText(said, 'pppRegistrationNo') ?? '');
            setError(null);
            setProductFilled(true);
            setShowProduct(true);
        },
        forgetStart,
    );

    // Open the product modal in edit mode, pre-filled with the item's
    // current values (fetched from GET /items/{itemId}).
    const openEditProduct = async (itemId: string) => {
        setError(null);
        try {
            const item = await apiGet<ItemDetail>(buildUrl(`/items/${itemId}`));
            setProductFilled(false);
            setEditItemId(item.id);
            setPName(item.name);
            setPCategory(item.category);
            setPUnitId(item.defaultUnitId);
            setPReorderLevel(item.reorderLevel != null ? String(item.reorderLevel) : '');
            setPQuarantineDays(item.quarantinePeriodDays != null ? String(item.quarantinePeriodDays) : '');
            setPActiveIngredient(item.activeIngredient ?? '');
            setPPppRegNo(item.pppRegistrationNo ?? '');
            setShowProduct(true);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to load product');
        }
    };

    const submitProduct = async (e: React.FormEvent) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
            const payload = {
                name: pName,
                category: pCategory,
                defaultUnitId: pUnitId,
                reorderLevel: pReorderLevel.trim() ? Number(pReorderLevel) : null,
                quarantinePeriodDays: pQuarantineDays.trim() ? Number(pQuarantineDays) : null,
                activeIngredient: pActiveIngredient.trim() || null,
                pppRegistrationNo: pPppRegNo.trim() || null,
            };
            if (editItemId) {
                await apiPatch(buildUrl(`/items/${editItemId}`), payload);
            } else {
                await apiPost(buildUrl('/items'), payload);
            }
            setShowProduct(false);
            resetProductForm();
            await mutateItems();
            // On edit the item's name / reorder level feed the lots table, the
            // low-stock badge, and any open lot-detail header — refresh them.
            if (editItemId) await Promise.all([mutate(), lotDetail ? mutateLot() : Promise.resolve()]);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to save product');
        } finally {
            setBusy(false);
        }
    };

    /**
     * Reassign an open lot's storage location. A position change, so it PATCHes
     * the lot row — it is NOT ledger activity and must not alter quantity.
     */
    const moveLot = async (lotId: string, locationId: string | null) => {
        setMoving(true);
        setError(null);
        try {
            await apiPatch(buildUrl(`/inventory/lots/${lotId}`), { locationId });
            setMoveLocationId(null);
            // Refresh the lot's own detail and the lot list. Bin fill is
            // server-rendered on the bins page, so it picks the move up on
            // navigation rather than needing a cross-page invalidation.
            await Promise.all([mutateLot(), mutate()]);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to move lot');
        } finally {
            setMoving(false);
        }
    };

    /** A stock write that a second press after a lost answer cannot repeat. */
    const postOnce = async <T,>(url: string, body: unknown): Promise<T> => {
        const answer = await apiPost<T>(url, body, undefined, {
            headers: { 'Idempotency-Key': writeKey.keyFor(url, body) },
        });
        writeKey.done();
        return answer;
    };

    // A delivery the assistant prepared (#3903): a form of its own, like one
    // opened by the button. `deliveryStart` stays until that form closes.
    const { start: waitingDelivery, done: takeDelivery } = useDailyStart('stock_receipt', true);
    const [deliveryStart, setDeliveryStart] = useState<DailyValues<'stock_receipt'> | null>(null);
    useFillOnce(
        waitingDelivery,
        true,
        (said) => {
            openDelivery();
            setDeliveryStart(said);
        },
        takeDelivery,
    );

    const openDelivery = () => {
        setDeliveryStart(null);
        setDelivered(null);
        setCounted(null);
        setDeliveryNo((n) => n + 1);
        deliverySent.current = false;
        if (deliveryRecorded.current) deliveryKey.done();
        deliveryRecorded.current = false;
        setShowDelivery(true);
    };

    /**
     * Rejects when it was not saved; the dialog keeps the form and says why.
     *
     * One opening of the form is one delivery with one key, whatever is
     * corrected between two presses. After a lost answer nobody can tell
     * whether the first press was recorded, and a corrected body with a key of
     * its own would be a second delivery.
     */
    const saveDelivery = async (body: DeliveryRequest) => {
        const url = buildUrl('/inventory/receipts');
        const key = deliveryKey.keyFor(url, body, deliverySent.current);
        deliverySent.current = true;
        let receipt: DeliveryReceipt;
        try {
            receipt = await apiPost<DeliveryReceipt>(url, body, undefined, { headers: { 'Idempotency-Key': key } });
        } catch (err) {
            // Told that it IS recorded, the person starts over on purpose. The
            // form still open keeps the key.
            if ((err as { code?: unknown } | null)?.code === 'IDEMPOTENCY_KEY_REUSED') deliveryRecorded.current = true;
            // It may have been recorded after all, and the lists show it.
            void Promise.allSettled([mutate(), mutateItems()]);
            throw err;
        }
        deliveryKey.done();
        setShowDelivery(false);
        setDelivered(receipt);
        // The purchase is a row of another page, whose list would otherwise
        // read as fresh for half a minute.
        if (receipt.costEntryId) {
            void queryClient.invalidateQueries({ queryKey: ['grain-costs', tenantSlug] });
        }
        // Not awaited into the result: the delivery IS saved, and a failed
        // re-read must not say otherwise.
        void Promise.allSettled([mutate(), mutateItems()]);
    };

    const openCount = () => {
        setDelivered(null);
        setCounted(null);
        setCountNo((n) => n + 1);
        setShowCount(true);
    };

    /**
     * Rejects when it was not saved. No key: a count is a state, so sending it
     * again after a lost answer changes nothing.
     */
    const saveCount = async (body: CountRequest) => {
        try {
            const result = await apiPost<CountResult>(buildUrl('/inventory/count'), body);
            setShowCount(false);
            setCounted(result);
        } finally {
            void Promise.allSettled([mutateCount(), mutate(), mutateItems()]);
        }
    };

    /**
     * Add, correct or take away what a lot cost. Like a move, it changes the
     * lot and not the ledger: stock that already went out keeps its cost.
     */
    const priceLot = async (lotId: string, unitCostAmount: number | null): Promise<boolean> => {
        setError(null);
        try {
            await apiPatch(buildUrl(`/inventory/lots/${lotId}`), { unitCostAmount });
            await Promise.all([mutateLot(), mutate()]);
            return true;
        } catch (err) {
            setError(
                saveErrorText(err, {
                    offline: t('priceOffline'),
                    noAnswer: t('priceNoAnswer'),
                    failed: t('priceFailed'),
                }),
            );
            return false;
        }
    };

    const postMovement = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!activeLotId) return;
        setBusy(true);
        setError(null);
        try {
            if (mvMode === 'receive') {
                await postOnce(buildUrl(`/inventory/lots/${activeLotId}/receive`), {
                    quantity: Number(mvQty),
                });
            } else {
                await postOnce(buildUrl(`/inventory/lots/${activeLotId}/adjust`), {
                    delta: Number(mvQty),
                    reason: mvReason,
                });
            }
            setMvQty('');
            setMvReason('');
            await Promise.all([mutate(), mutateLot()]);
            await refreshLedger(activeLotId);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to post movement');
        } finally {
            setBusy(false);
        }
    };

    const withdrawHarvest = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!activeLotId) return;
        setBusy(true);
        setWithdrawError(null);
        try {
            const res = await apiPost<{ yieldRecordId: string | null }>(
                buildUrl(`/inventory/lots/${activeLotId}/withdraw`),
                { reason: withdrawReason },
            );
            setYieldKeptFor(res.yieldRecordId ? activeLotId : null);
            setShowWithdraw(false);
            setWithdrawReason('');
            await Promise.all([mutate(), mutateLot(), mutateTrace()]);
            await refreshLedger(activeLotId);
        } catch (err) {
            setWithdrawError(err instanceof Error ? err.message : t('withdrawHarvestFailed'));
        } finally {
            setBusy(false);
        }
    };

    const columns = useMemo(
        () =>
            createColumns<Lot>([
                {
                    accessorKey: 'lotCode',
                    header: t('colLot'),
                    cell: ({ row }) => <span className="font-medium">{row.original.lotCode}</span>,
                    // Mobile (<sm) card heading.
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'product',
                    header: t('colProduct'),
                    cell: ({ row }) => row.original.item.name,
                    // Mobile card secondary line — the product the lot is a batch of.
                    meta: { mobileCard: { slot: 'subtitle' } },
                },
                {
                    id: 'onHand',
                    header: t('colOnHand'),
                    cell: ({ row }) => (
                        <span className="flex items-center gap-tight">
                            {formatDecimal(row.original.quantityOnHand, 4)} {row.original.unit.symbol}
                            {row.original.lowStock && <StatusBadge variant="warning">{t('low')}</StatusBadge>}
                        </span>
                    ),
                    // Mobile card key/value row — on-hand qty (carries the Low pill).
                    meta: { mobileCard: { slot: 'meta', label: t('colOnHand') } },
                },
                {
                    id: 'price',
                    header: t('colPrice'),
                    cell: ({ row }) => {
                        const { unitCostAmount, unit } = row.original;
                        return unitCostAmount == null ? (
                            <span className="text-content-subtle">{t('noPrice')}</span>
                        ) : (
                            <span className="tabular-nums">{`${formatEuroPrice(unitCostAmount, locale)}/${unit.symbol}`}</span>
                        );
                    },
                    // Mobile card key/value row — what a unit of the lot cost.
                    meta: { mobileCard: { slot: 'meta', label: t('colPrice') } },
                },
                {
                    id: 'expires',
                    header: t('colExpires'),
                    cell: ({ row }) => (row.original.expiresAt ? formatDate(row.original.expiresAt) : '—'),
                    // Mobile card key/value row — expiry date.
                    meta: { mobileCard: { slot: 'meta', label: t('colExpires') } },
                },
                {
                    id: 'location',
                    header: t('colLocation'),
                    cell: ({ row }) => row.original.location?.name ?? '—',
                    // Mobile card key/value row — storage location.
                    meta: { mobileCard: { slot: 'meta', label: t('colLocation') } },
                },
            ]),
        [t, formatDate, formatDecimal, locale],
    );

    const rows = lotRows;

    return (
        <ListPageShell className="gap-section">
            <ListPageShell.Header>
                <div className="flex items-center justify-between">
                    <div>
                        <PageBreadcrumbs
                            items={[{ label: t('breadcrumbDashboard'), href: `/t/${tenantSlug}/dashboard` }, { label: t('breadcrumbInventory') }]}
                            className="mb-1"
                        />
                        <Explained title={<Heading level={1}>{t('title')}</Heading>} name={t('title')}>
                            {t('subtitle')}
                        </Explained>
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-compact">
                        {stockCount && (
                            <Button variant="secondary" size="sm" onClick={openCount}>{t('count')}</Button>
                        )}
                        {permissions.canWrite && (
                            <Link href={`/t/${tenantSlug}/tables`} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>{tTables('title')}</Link>
                        )}
                        <Button variant="secondary" size="sm" onClick={openNewProduct}>{t('newProduct')}</Button>
                        <Button variant="primary" size="sm" onClick={openDelivery}>{t('newDelivery')}</Button>
                    </div>
                </div>
                {/* In the header, not the body: the table measures the body to fit
                    whole rows, and would lose the last one behind this. */}
                {delivered && (
                    <InlineNotice
                        variant="success"
                        className="mt-default"
                        data-testid="delivery-saved"
                        title={delivered.item.name}
                        onDismiss={() => setDelivered(null)}
                        dismissLabel={t('close')}
                    >
                        {t('deliverySaved', {
                            before: formatDecimal(delivered.onHandBefore, 3),
                            after: formatDecimal(delivered.onHandAfter, 3),
                            unit: delivered.item.unit.symbol,
                            code: delivered.lot.lotCode,
                        })}
                        {delivered.settledUses
                            ? ` ${t('usesSettled', {
                                  count: delivered.settledUses.count,
                                  quantity: formatDecimal(delivered.settledUses.quantity, 3),
                                  unit: delivered.item.unit.symbol,
                              })}`
                            : ''}
                        {delivered.costEntryId ? ` ${t('purchaseRecorded')}` : ''}
                    </InlineNotice>
                )}
                {counted ? (
                    <InlineNotice
                        variant="success"
                        className="mt-default"
                        data-testid="count-saved"
                        title={t('countSaved', { count: counted.products.length })}
                        onDismiss={() => setCounted(null)}
                        dismissLabel={t('close')}
                    >
                        {t('usesDeductFrom', { date: formatDate(counted.stockUseFrom) })}
                        {counted.settledUses > 0 ? ` ${t('countUsesSettled', { count: counted.settledUses })}` : ''}
                    </InlineNotice>
                ) : stockCount?.stockUseFrom === null ? (
                    <InlineNotice variant="info" className="mt-default" data-testid="count-needed" title={t('countNeeded')}>
                        {t('countNeededHint')}
                    </InlineNotice>
                ) : stockCount ? (
                    <p className="mt-default text-sm text-content-muted">
                        {t('usesDeductFrom', { date: formatDate(stockCount.stockUseFrom) })}
                    </p>
                ) : null}
                {onlyItemId && (
                    <p className="mt-default text-sm" data-testid="inventory-one-product">
                        {t('onlyProduct', { name: items?.find((i) => i.id === onlyItemId)?.name ?? '…' })}{' '}
                        <Link className="underline" href={`/t/${tenantSlug}/inventory`}>{t('allProducts')}</Link>
                    </p>
                )}
            </ListPageShell.Header>
            <ListPageShell.Body>
                <DataTable
                    fillBody
                    mobileFallback="card"
                    data-testid="inventory-lots-table"
                    data={rows}
                    columns={columns}
                    loading={isLoading && !lotPage}
                    getRowId={(l) => l.id}
                    onRowClick={(l) => {
                        setActiveLotId(l.id);
                        setError(null);
                        setMvMode('receive');
                        setShowTrace(false);
                    }}
                    emptyState={
                        <EmptyState
                            size="sm"
                            variant="no-records"
                            title={t('emptyTitle')}
                            description={t('emptyDescription')}
                            primaryAction={{ label: t('newDelivery'), onClick: openDelivery }}
                        />
                    }
                />
            </ListPageShell.Body>
            <ListPageShell.Footer>
                {lotsHasMore && (
                    <div className="flex justify-center pt-default">
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void loadMoreLots()}
                            loading={lotsLoadingMore}
                        >
                            {t('loadMore')}
                        </Button>
                    </div>
                )}
            </ListPageShell.Footer>

            {/* Product — dual-mode (new / edit) */}
            <Modal
                showModal={showProduct}
                setShowModal={setShowProduct}
                size="md"
                title={editItemId ? t('editProductModalTitle') : t('productModalTitle')}
                description={t('productModalDescription')}
            >
                <Modal.Header
                    title={editItemId ? t('editProductModalTitle') : t('productModalTitle')}
                    description={editItemId ? t('editProductModalHeaderDescription') : undefined}
                />
                <Modal.Form id="new-product-form" onSubmit={submitProduct}>
                    <Modal.Body>
                        <FilledByAssistant shown={productFilled} />
                        {error && showProduct && (
                            <div role="alert" className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error">{error}</div>
                        )}
                        <div className="space-y-default">
                            {!editItemId && <Explained>{t('productModalHeaderDescription')}</Explained>}
                            <FormField label={t('name')} required>
                                <Input value={pName} onChange={(e) => setPName(e.target.value)} placeholder={t('namePlaceholder')} />
                            </FormField>
                            <FormField label={t('category')} required>
                                <Combobox
                                    options={categoryOptions}
                                    selected={categoryOptions.find((o) => o.value === pCategory) ?? null}
                                    setSelected={(o) => setPCategory(o?.value ?? 'PESTICIDE')}
                                    placeholder={t('categoryPlaceholder')}
                                />
                            </FormField>
                            <FormField label={t('defaultUnit')} required>
                                <Combobox
                                    options={unitOptions}
                                    selected={unitOptions.find((o) => o.value === pUnitId) ?? null}
                                    setSelected={(o) => setPUnitId(o?.value ?? '')}
                                    placeholder={t('unitPlaceholder')}
                                />
                            </FormField>
                            <FormField label={t('reorderLevel')} hint={t('reorderLevelHint')}>
                                <Input
                                    inputMode="decimal"
                                    value={pReorderLevel}
                                    onChange={(e) =>
                                        setPReorderLevel(
                                            e.target.value.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1'),
                                        )
                                    }
                                    placeholder={t('reorderLevelPlaceholder')}
                                />
                            </FormField>
                            {/* БАБХ farm-record — regulatory fields (optional). */}
                            <FormField label={t('quarantineDays')} explains={t('quarantineDaysHint')}>
                                <Input
                                    inputMode="numeric"
                                    pattern="[0-9]*"
                                    value={pQuarantineDays}
                                    onChange={(e) =>
                                        setPQuarantineDays(e.target.value.replace(/[^0-9]/g, ''))
                                    }
                                    placeholder={t('quarantineDaysPlaceholder')}
                                />
                            </FormField>
                            <FormField label={t('activeIngredient')}>
                                <Input
                                    value={pActiveIngredient}
                                    onChange={(e) => setPActiveIngredient(e.target.value)}
                                    placeholder={t('activeIngredientPlaceholder')}
                                />
                            </FormField>
                            <FormField label={t('pppRegNo')}>
                                <Input
                                    value={pPppRegNo}
                                    onChange={(e) => setPPppRegNo(e.target.value)}
                                />
                            </FormField>
                        </div>

                        {/* What this product has cost — read-only, and only
                            when an EXISTING product is open. A brand-new one
                            has no id to filter by, and rendering the panel
                            before there is anything to show would fetch on
                            every "add product" click. Costs are entered on
                            /grain/costs; this reflects them. */}
                        {editItemId ? (
                            <DomainCostEntriesPanel
                                link="itemId"
                                id={editItemId}
                                titleKey="itemPanelTitle"
                                emptyKey="itemPanelEmpty"
                                noteKey="itemPanelNote"
                                registerHref={`/grain/costs?itemId=${encodeURIComponent(editItemId)}`}
                            />
                        ) : null}
                    </Modal.Body>
                    <Modal.Actions>
                        <Button variant="secondary" size="sm" type="button" onClick={() => setShowProduct(false)}>{t('cancel')}</Button>
                        <Button variant="primary" size="sm" type="submit" loading={busy} disabled={!pName || !pUnitId || pesticideFieldsMissing || busy}>{editItemId ? t('saveProduct') : t('createProduct')}</Button>
                    </Modal.Actions>
                </Modal.Form>
            </Modal>

            {/* The one way stock comes in. A new key per opening = a new form. */}
            <DeliveryDialog
                key={`delivery-${deliveryNo}`}
                open={showDelivery}
                setOpen={setShowDelivery}
                products={items}
                units={units ?? NO_UNITS}
                categoryOptions={categoryOptions}
                locationOptions={locationOptions}
                costsAvailable={costsAvailable}
                start={deliveryStart}
                onSave={saveDelivery}
            />

            {stockCount && (
                <CountDialog
                    key={`count-${countNo}`}
                    open={showCount}
                    setOpen={setShowCount}
                    count={stockCount}
                    allProducts={items ?? NO_ITEMS}
                    onSave={saveCount}
                />
            )}

            {/* Lot detail + movement */}
            <Modal showModal={!!activeLotId} setShowModal={(v) => !v && setActiveLotId(null)} size="lg" title={t('lotTitle')} description={t('lotDescriptionTop')}>
                <Modal.Header
                    title={lotDetail ? `${lotDetail.item.name} — ${lotDetail.lotCode}` : t('lotTitle')}
                    description={lotDetail ? t('onHandLabel', { qty: formatDecimal(lotDetail.quantityOnHand, 4), unit: lotDetail.unit.symbol }) : undefined}
                />
                <Modal.Body>
                    {error && activeLotId && (
                        <div role="alert" className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error">{error}</div>
                    )}
                    {lotDetail && (
                        <div className="mb-default flex items-center justify-between gap-compact">
                            <span className="text-sm text-content-muted">{lotDetail.item.name}</span>
                            <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                onClick={() => openEditProduct(lotDetail.item.id)}
                            >
                                {t('editProduct')}
                            </Button>
                        </div>
                    )}
                    {lotDetail && (
                        <div className="mb-default rounded-lg border border-border-subtle p-3">
                            <FormField label={t('storageLocation')} hint={t('storageLocationMoveHint')}>
                                <div className="flex items-end gap-compact">
                                    <div className="flex-1">
                                        <Combobox
                                            options={locationOptions}
                                            selected={
                                                locationOptions.find(
                                                    (o) =>
                                                        o.value ===
                                                        (moveLocationId ?? lotDetail.location?.id ?? ''),
                                                ) ?? null
                                            }
                                            setSelected={(o) => setMoveLocationId(o?.value ?? '')}
                                            placeholder={t('storageLocationPlaceholder')}
                                        />
                                    </div>
                                    <Button
                                        variant="secondary"
                                        size="sm"
                                        type="button"
                                        loading={moving}
                                        disabled={
                                            moving ||
                                            moveLocationId === null ||
                                            moveLocationId === (lotDetail.location?.id ?? '')
                                        }
                                        onClick={() => moveLot(lotDetail.id, moveLocationId || null)}
                                    >
                                        {t('moveLot')}
                                    </Button>
                                </div>
                            </FormField>
                        </div>
                    )}
                    {lotDetail && (
                        <LotPriceBox
                            key={lotDetail.id}
                            unitSymbol={lotDetail.unit.symbol}
                            price={lotDetail.unitCostAmount}
                            supplier={lotDetail.supplier}
                            onSave={(price) => priceLot(lotDetail.id, price)}
                        />
                    )}
                    {activeLotId && typeof window !== 'undefined' && (
                        <div className="mb-default flex items-center gap-default rounded-lg border border-border-subtle p-3">
                            <QrCode
                                value={`${window.location.origin}/t/${tenantSlug}/inventory?lotId=${activeLotId}`}
                                size={84}
                                title={t('qrTitle', { code: lotDetail?.lotCode ?? '' })}
                                className="shrink-0 rounded-md bg-white p-1"
                            />
                            <Explained>{t('qrHint')}</Explained>
                        </div>
                    )}
                    {lotDetail?.withdrawnAt ? (
                        <div
                            role="note"
                            id="lot-withdrawn-note"
                            className="mb-default space-y-tight rounded-lg border border-border-subtle p-3 text-sm text-content-muted"
                        >
                            <p>{t('harvestWithdrawnOn', { date: formatDate(lotDetail.withdrawnAt) })}</p>
                            {yieldKeptFor === lotDetail.id && <p>{t('withdrawHarvestYieldKept')}</p>}
                        </div>
                    ) : (
                    <form id="movement-form" onSubmit={postMovement} className="space-y-default border-b border-border-subtle pb-default">
                        <ToggleGroup
                            ariaLabel={t('movementTypeAria')}
                            options={[
                                { value: 'receive', label: t('receive') },
                                { value: 'adjust', label: t('adjust') },
                            ]}
                            selected={mvMode}
                            selectAction={(v) => setMvMode(v as 'receive' | 'adjust')}
                        />
                        <div className="flex items-end gap-compact">
                            <FormField label={mvMode === 'receive' ? t('quantityIn') : t('signedDelta')} className="flex-1">
                                <Input inputMode="decimal" value={mvQty} onChange={(e) => setMvQty(e.target.value)} placeholder={mvMode === 'receive' ? '0' : t('deltaPlaceholder')} />
                            </FormField>
                            <Button variant="primary" size="sm" type="submit" loading={busy} disabled={!mvQty || (mvMode === 'adjust' && !mvReason) || (mvMode === 'receive' && !(Number(mvQty) > 0)) || busy}>
                                {t('post')}
                            </Button>
                        </div>
                        {mvMode === 'adjust' && (
                            <FormField label={t('reason')} required>
                                <Input value={mvReason} onChange={(e) => setMvReason(e.target.value)} placeholder={t('reasonPlaceholder')} />
                            </FormField>
                        )}
                    </form>
                    )}

                    <div className="mt-default">
                        <Heading level={3}>{t('ledger')}</Heading>
                        {ledgerRows.length ? (
                            <ul className="mt-2 space-y-tight text-sm">
                                {ledgerRows.map((entry) => (
                                    <li key={entry.id} className="flex items-center justify-between border-b border-border-subtle py-1.5">
                                        <span className="flex items-center gap-compact">
                                            <StatusBadge variant={entry.quantityDelta < 0 ? 'error' : 'success'}>{humanizeStockType(entry.type)}</StatusBadge>
                                            <span className="text-content-muted">{formatDate(entry.occurredAt)}</span>
                                            {entry.reason && <span className="text-content-subtle">· {stockReasonLabels[entry.reason] ?? entry.reason}</span>}
                                        </span>
                                        <span className={entry.quantityDelta < 0 ? 'text-content-error' : 'text-content-success'}>
                                            {entry.quantityDelta > 0 ? '+' : ''}
                                            {formatDecimal(entry.quantityDelta, 4)} {entry.unitSymbol}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <p className="mt-2 text-sm text-content-subtle">{t('movementsEmpty')}</p>
                        )}
                        {ledgerHasMore && (
                            <div className="mt-default flex justify-center">
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    type="button"
                                    onClick={() => void loadMoreLedger()}
                                    loading={ledgerLoadingMore}
                                >
                                    {t('loadMore')}
                                </Button>
                            </div>
                        )}
                    </div>

                    {activeLotId && (
                        <LotDocuments key={`documents-${activeLotId}`} lotId={activeLotId} farmSlug={tenantSlug} onChanged={() => void mutateTrace()} />
                    )}

                    {/* Traceability — lot genealogy both ways (recall query). */}
                    <div className="mt-default border-t border-border-subtle pt-default">
                        <div className="flex flex-wrap items-center justify-between gap-compact">
                            <Heading level={3}>{t('traceability')}</Heading>
                            <div className="flex flex-wrap items-center justify-end gap-compact">
                                {/* The same trace as a page of its own, read-only and
                                    linkable, with every partial-evidence label stated
                                    (A3) — the form a recall is worked from. */}
                                <Link
                                    id="lot-open-full-trace"
                                    href={`/t/${tenantSlug}/inventory/lots/${activeLotId}/trace`}
                                    className="text-sm font-medium text-content-emphasis underline underline-offset-2 hover:text-content-default"
                                >
                                    {t('openFullTrace')}
                                </Link>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    type="button"
                                    onClick={() => setShowTrace((v) => !v)}
                                    aria-expanded={showTrace}
                                >
                                    {showTrace ? t('hideGenealogy') : t('showGenealogy')}
                                </Button>
                            </div>
                        </div>
                        {showTrace && (
                            <div className="mt-default space-y-default">
                                {/* A failed read is not an empty genealogy: in a recall that is a false all-clear. */}
                                {!trace && traceError ? (
                                    <div role="alert" id="lot-trace-error" className="flex flex-wrap items-center gap-compact">
                                        <p className="text-sm text-content-error">{t('traceEvidenceLoadError')}</p>
                                        <Button
                                            variant="secondary"
                                            size="sm"
                                            type="button"
                                            loading={traceLoading}
                                            onClick={() => void mutateTrace()}
                                        >
                                            {t('traceRetry')}
                                        </Button>
                                    </div>
                                ) : !trace ? (
                                    <p className="text-sm text-content-subtle">{t('loadingGenealogy')}</p>
                                ) : (
                                    trace.ancestors.length === 0 && trace.descendants.length === 0 ? (
                                        <div className="space-y-tight">
                                            <p className="text-sm text-content-subtle">{t('genealogyEmpty')}</p>
                                            <TraceCutNote direction="upstream" completeness={trace.completeness?.upstream} />
                                            <TraceCutNote direction="downstream" completeness={trace.completeness?.downstream} />
                                        </div>
                                    ) : (
                                        <div className="space-y-default">
                                            <TraceGroup title={t('derivedFrom')} tone="muted" nodes={trace.ancestors} lotCodeById={traceLotCodes} />
                                            <TraceCutNote direction="upstream" completeness={trace.completeness?.upstream} />
                                            <TraceGroup title={t('thisLot')} tone="emphasis" nodes={[trace.root]} lotCodeById={traceLotCodes} />
                                            <TraceGroup title={t('produced')} tone="muted" nodes={trace.descendants} lotCodeById={traceLotCodes} />
                                            <TraceCutNote direction="downstream" completeness={trace.completeness?.downstream} />
                                            {trace.fieldsTruncated && (
                                                <p role="note" id="trace-fields-cut" className="text-sm text-content-warning">{t('traceFieldsCut')}</p>
                                            )}
                                        </div>
                                    )
                                )}
                                {fieldlessHarvests.length > 0 && (
                                    <p role="note" id="lot-harvest-without-field" className="text-sm text-content-warning">
                                        {t('traceHarvestWithoutField', { codes: fieldlessHarvests.join(', ') })}
                                    </p>
                                )}
                                {trace && <TraceUseGaps trace={trace} idPrefix="lot" max={5} />}
                            </div>
                        )}
                    </div>

                    {/* A harvest recorded by mistake is withdrawn, not deleted. */}
                    {lotDetail?.isHarvest && !lotDetail.withdrawnAt && (
                        <div className="mt-default border-t border-border-subtle pt-default">
                            <Button
                                id="lot-withdraw-harvest"
                                variant="secondary"
                                size="sm"
                                type="button"
                                onClick={() => {
                                    setWithdrawError(null);
                                    setShowWithdraw(true);
                                }}
                            >
                                {t('withdrawHarvest')}
                            </Button>
                        </div>
                    )}
                </Modal.Body>
                <Modal.Actions>
                    <Button variant="secondary" size="sm" type="button" onClick={() => setActiveLotId(null)}>{t('close')}</Button>
                </Modal.Actions>
            </Modal>

            {/* Withdraw a harvest recorded by mistake */}
            <Modal
                showModal={showWithdraw && !!activeLotId}
                setShowModal={(v) => !v && setShowWithdraw(false)}
                size="md"
                title={t('withdrawHarvestTitle')}
                description={t('withdrawHarvestBody')}
                preventDefaultClose={busy}
            >
                <Modal.Header title={t('withdrawHarvestTitle')} description={t('withdrawHarvestBody')} />
                <Modal.Form id="withdraw-harvest-form" onSubmit={withdrawHarvest}>
                    <Modal.Body>
                        {withdrawError && (
                            <div role="alert" className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error">{withdrawError}</div>
                        )}
                        <FormField label={t('reason')} required>
                            <Input
                                id="withdraw-harvest-reason"
                                value={withdrawReason}
                                maxLength={500}
                                onChange={(e) => setWithdrawReason(e.target.value)}
                                placeholder={t('withdrawHarvestReasonPlaceholder')}
                            />
                        </FormField>
                    </Modal.Body>
                    <Modal.Actions>
                        <Button variant="secondary" size="sm" type="button" onClick={() => setShowWithdraw(false)}>{t('cancel')}</Button>
                        <Button variant="destructive" size="sm" type="submit" loading={busy} disabled={!withdrawReason.trim() || busy}>
                            {t('withdrawHarvest')}
                        </Button>
                    </Modal.Actions>
                </Modal.Form>
            </Modal>

            {/* Mobile-only FAB — the primary create action in the thumb zone
                (md:hidden; the header buttons are the desktop affordance).
                Opens «Нова доставка», like the header and the empty state: it
                adds the product too when the farm does not have it yet. */}
            <PullToRefresh onRefresh={() => mutate()} />
            <ScrollToTop />
            <Fab
                onClick={openDelivery}
                label={t('newDelivery')}
                icon={<Plus aria-hidden className="h-6 w-6" />}
            />
        </ListPageShell>
    );
}

/**
 * Says that one direction of the trace was cut and by which bound, or that the
 * server did not say. A cut trace is a partial recall: presenting it like a
 * whole one is the failure this note exists to prevent, and silence about an
 * older server's answer would present it just so. Renders nothing only when the
 * direction is complete.
 */
function TraceCutNote({
    direction,
    completeness,
}: {
    direction: 'upstream' | 'downstream';
    completeness: TraceDirectionCompleteness | undefined;
}) {
    const t = useTranslations('inventory');
    const up = direction === 'upstream';
    if (!completeness) {
        return (
            <p role="note" className="text-sm text-content-warning">
                {up ? t('traceStatusUpstreamUnknown') : t('traceStatusDownstreamUnknown')}
            </p>
        );
    }
    if (completeness.status !== 'TRUNCATED') return null;
    return (
        <p role="note" className="text-sm text-content-warning">
            {up ? t('traceIncompleteUpstream') : t('traceIncompleteDownstream')}
            {completeness.reasons.includes('DEPTH') ? ` ${t('traceCutDepth')}` : ''}
            {completeness.reasons.includes('WIDTH') ? ` ${t('traceCutWidth')}` : ''}
            {completeness.reasons.includes('DERIVATION') ? ` ${t('traceCutDerivation')}` : ''}
            {completeness.reasons.includes('MISSING_LOT') ? ` ${t('traceCutMissingLot')}` : ''}
        </p>
    );
}

/**
 * One genealogy group (Derived from / This lot / Produced) — renders each
 * lot node with its product, category, on-hand quantity, and the parcels it
 * touched. `tone="emphasis"` marks the root lot apart from up/downstream lots.
 */
function TraceGroup({
    title,
    tone,
    nodes,
    lotCodeById,
}: {
    title: string;
    tone: 'muted' | 'emphasis';
    nodes: TraceLotNode[];
    lotCodeById: Map<string, string>;
}) {
    const t = useTranslations('inventory');
    const { formatDecimal } = useNumberFormat();
    const [openPaths, setOpenPaths] = useState<Set<string>>(() => new Set());
    const togglePath = (id: string) =>
        setOpenPaths((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    // FLAG 6 — own category label map (this sub-component has its own `t`).
    const categoryLabels = useMemo<Record<string, string>>(
        () => ({
            SEED: t('itemCategory.SEED'),
            PESTICIDE: t('itemCategory.PESTICIDE'),
            FERTILIZER: t('itemCategory.FERTILIZER'),
            AMENDMENT: t('itemCategory.AMENDMENT'),
            FUEL: t('itemCategory.FUEL'),
            HARVESTED_PRODUCE: t('itemCategory.HARVESTED_PRODUCE'),
            OTHER: t('itemCategory.OTHER'),
        }),
        [t],
    );
    const humanizeCategory = (cat: string) => categoryLabels[cat] ?? cat;
    return (
        <section className="space-y-tight">
            <Eyebrow>{title}</Eyebrow>
            {nodes.length === 0 ? (
                <p className="text-sm text-content-subtle">{t('groupNone')}</p>
            ) : (
                <ul className="space-y-tight">
                    {nodes.map((n) => (
                        <li
                            key={n.id}
                            className={`rounded-lg border px-3 py-2 ${tone === 'emphasis' ? 'border-border-emphasis bg-bg-muted' : 'border-border-subtle'}`}
                        >
                            <div className="flex items-center justify-between gap-compact">
                                {/* Wraps: with two badges a phone has no room left for the quantity. */}
                                <span className="flex flex-wrap items-center gap-compact">
                                    <span className="font-medium text-content-emphasis">{n.lotCode}</span>
                                    <StatusBadge variant="neutral">{humanizeCategory(n.item.category)}</StatusBadge>
                                    {n.withdrawnAt && <StatusBadge variant="warning">{t('traceWithdrawnLabel')}</StatusBadge>}
                                </span>
                                <span className="text-sm text-content-muted">
                                    {formatDecimal(n.quantityOnHand, 4)} {n.unitSymbol}
                                </span>
                            </div>
                            <p className="mt-1 text-sm text-content-muted">{n.item.name}</p>
                            {n.fields.length > 0 && (
                                <p className="mt-1 text-xs text-content-subtle">
                                    {t('fields', { fields: n.fields.map((f) => f.name).join(', ') })}
                                </p>
                            )}
                            {n.witness && n.witness.steps.length > 0 && (
                                <div className="mt-1">
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        type="button"
                                        onClick={() => togglePath(n.id)}
                                        aria-expanded={openPaths.has(n.id)}
                                        aria-controls={`trace-path-${n.id}`}
                                    >
                                        {openPaths.has(n.id) ? t('traceHidePath') : t('traceShowPath')}
                                    </Button>
                                    {openPaths.has(n.id) && (
                                        <WitnessPath
                                            id={`trace-path-${n.id}`}
                                            lotCode={n.lotCode}
                                            witness={n.witness}
                                            lotCodeById={lotCodeById}
                                        />
                                    )}
                                </div>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}

/**
 * One witness path — how the trace reached a lot, from the traced lot to it:
 * each lot's code, and between two lots the kind of link that joins them. It
 * is ONE path, not every path (`edges` holds those). A DERIVATION step that is
 * not vouched for as an input of its harvest's own season gets a note saying
 * why: no earlier harvest on record, left outside by a correction, or a harvest
 * recorded before the rule.
 */
function WitnessPath({
    id,
    lotCode,
    witness,
    lotCodeById,
}: {
    id: string;
    lotCode: string;
    witness: TraceLotWitness;
    lotCodeById: Map<string, string>;
}) {
    const t = useTranslations('inventory');
    const linkLabel = useLinkLabel();
    const codeOf = (lotId: string) => lotCodeById.get(lotId) ?? t('traceLotNotFound');
    const doubts = witness.steps.flatMap((s) => {
        const doubt = seasonDoubtOf(s);
        const code = codeOf(s.childLotId);
        if (doubt === 'NO_EARLIER_HARVEST') return [{ id: s.linkId, text: t('traceNoEarlierHarvest', { code }) }];
        if (doubt === 'OUTSIDE_SEASON') return [{ id: s.linkId, text: t('traceOutsideSeason', { code }) }];
        return doubt === 'NOT_BOUNDED' ? [{ id: s.linkId, text: t('traceNotSeasonBounded', { code }) }] : [];
    });
    return (
        <div id={id} className="mt-1 space-y-tight rounded-lg border border-border-subtle px-3 py-2">
            <ol aria-label={t('tracePathLabel', { code: lotCode })} className="space-y-tight text-sm">
                {witness.lotIds.map((lotId, i) => {
                    const step = i > 0 ? witness.steps[i - 1] : null;
                    return (
                        <li key={`${lotId}-${i}`} className="space-y-tight">
                            {step && (
                                <p className="text-xs text-content-subtle">
                                    <span aria-hidden>{step.parentLotId === lotId ? '↑ ' : '↓ '}</span>
                                    {linkLabel(step)}
                                </p>
                            )}
                            <p className="font-medium text-content-emphasis">{codeOf(lotId)}</p>
                        </li>
                    );
                })}
            </ol>
            {doubts.map((d) => (
                <p key={d.id} role="note" className="text-xs text-content-warning">
                    {d.text}
                </p>
            ))}
        </div>
    );
}
