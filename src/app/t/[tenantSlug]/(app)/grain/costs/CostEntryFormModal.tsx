'use client';

/**
 * Create / edit a cost entry (enterprise-grain, GRAIN module).
 *
 * Dual-purpose modal mounted inside the Costs list:
 *   - no `record` prop  → POST  /grain/costs        (create)
 *   - `record` provided → PATCH /grain/costs/{id}   (edit)
 *
 * ── Why attribution is a TYPE selector plus one picker ──────────────
 *
 * A cost entry may link to AT MOST ONE of planting / season / location /
 * parcel / lease / product — a row claiming two homes is rendered on two domain
 * pages and summed twice by anything grouping per domain. The usecase
 * enforces that (`assertSingleDomainLink`), but a form with six
 * independent pickers invites the farmer to fill in two and then rejects
 * them, which is a worse experience than not offering it. Choosing the
 * KIND first makes one-link-only structural here rather than a 400.
 *
 * `Lease` appears only for a RENT entry, matching the narrower half of
 * the same rule: a diesel invoice filed against a lease would surface on
 * the rent page, where it reads as rent.
 *
 * ── Attribution and ALLOCATION are two different questions ──────────
 *
 * The link above says which page a cost appears on. The BASIS says which
 * land carries it in the calculator, and they are deliberately separate
 * controls: a payroll cost filed under a season still has to spread over
 * something, and a cost spread over the whole holding is filed under
 * nothing in particular.
 *
 * The default is TARGET, which is exactly what this form did before the
 * control existed — a farmer who ignores it gets the behaviour they
 * already had, and every cost written before it keeps its meaning.
 *
 * The two controls can still contradict each other, so the form removes
 * the contradictions rather than offering them and rejecting the result:
 * a non-TARGET basis drops the three attribution kinds that name a PLACE
 * (planting, field, parcel), because the basis has already answered that.
 *
 * `description` is NOT broadcast on the list (commercial free text,
 * encrypted at rest) — it is fetched on demand for the record being
 * edited, same shape as `PayrollFormModal`.
 */

import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { useTranslations } from 'next-intl';
import { z } from 'zod';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { DatePicker } from '@/components/ui/date-picker';
import { parseYMD } from '@/components/ui/date-picker/date-utils';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { refusalSentence } from '@/lib/errors/refusal-sentence';
import { isStoredAsEuro } from '@/lib/grain/currencies';
import type { DailyValues } from '@/lib/assistant/daily-forms';
import { useWriteKey } from '@/lib/hooks/use-write-key';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { COST_CATEGORY_VALUES } from './filter-defs';
import { CROP_PICKER_VALUES, cropPickerValueFor } from '@/lib/grain/crop-picker';
import type { CostRow } from './CostsClient';

/**
 * Mirrors `COST_ALLOCATION_BASES` in `grain.schemas.ts`, spelled out here
 * for the same reason `COST_CATEGORY_VALUES` is: that module imports
 * `@prisma/client`, and pulling the Prisma client into a browser bundle to
 * read four string literals is not a trade worth making.
 *
 * `tests/guards/allocation-bases-agree.test.ts` holds this against the enum
 * and the wire validator, and against both label keys in both locales — it
 * was written for #1530's fourth value precisely so the value could not land
 * in three of the places and not the fourth.
 */
const ALLOCATION_BASES = ['TARGET', 'HOLDING', 'PARCEL_SUBSET', 'CROP'] as const;
type AllocationBasis = (typeof ALLOCATION_BASES)[number];

interface PlantingOption {
    id: string;
    successionNumber: number;
    variety?: { id: string; name: string } | null;
    location?: { id: string; name: string } | null;
    cropPlan?: { id: string; name: string } | null;
    sowDate?: string | null;
}
interface NamedOption {
    id: string;
    name: string;
}
interface LeaseOption {
    id: string;
    parcel?: { id: string; name: string } | null;
    landlordName?: string | null;
}
interface ParcelOption {
    id: string;
    name: string;
    locationName?: string | null;
}

/** Mirrors the server bound in grain.schemas.ts (`Decimal(14, 2)`), so the
 *  form refuses what the API would refuse instead of letting a 400 be the
 *  first feedback. */
const MAX_AMOUNT = 999_999_999_999;

/** The attribution kinds, mapped to their CostEntry column. */
const LINK_KINDS = ['none', 'planting', 'season', 'location', 'parcel', 'lease', 'item'] as const;
type LinkKind = (typeof LINK_KINDS)[number];

/**
 * The kinds that name a PLACE. A basis other than TARGET has already
 * chosen the land, so offering these too would let the farmer state two
 * answers to one question and see only one of them honoured.
 */
const SPATIAL_LINK_KINDS: readonly LinkKind[] = ['planting', 'location', 'parcel'];

const LINK_COLUMN: Record<Exclude<LinkKind, 'none'>, string> = {
    planting: 'plantingId',
    season: 'seasonId',
    location: 'locationId',
    parcel: 'parcelId',
    lease: 'leaseId',
    item: 'itemId',
};

function isoToDate(v: string | null | undefined): Date | null {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
}

/** Which kind a persisted row already uses, for the edit case. */
function linkKindOf(record: CostRow | null | undefined): LinkKind {
    if (!record) return 'none';
    if (record.plantingId) return 'planting';
    if (record.seasonId) return 'season';
    if (record.locationId) return 'location';
    if (record.parcelId) return 'parcel';
    if (record.leaseId) return 'lease';
    if (record.itemId) return 'item';
    return 'none';
}

function linkIdOf(record: CostRow | null | undefined): string {
    if (!record) return '';
    return (
        record.plantingId ??
        record.seasonId ??
        record.locationId ??
        record.parcelId ??
        record.leaseId ??
        record.itemId ??
        ''
    );
}

type FormValues = {
    category: string;
    amount: string;
    incurredOn: Date | null;
    supplier?: string;
    description?: string;
    linkKind: LinkKind;
    linkId?: string;
    allocationBasis: AllocationBasis;
    allocationParcelIds: string[];
    /** The PICKED crop (`Wheat`), not the canonical slug — the wire normalises. */
    commodityCrop: string;
};

const DEFAULT_VALUES: FormValues = {
    category: '',
    amount: '',
    incurredOn: null,
    supplier: '',
    description: '',
    linkKind: 'none',
    linkId: '',
    // The behaviour this form has always had. Changing this default would
    // silently re-spread every cost a farmer records from now on.
    allocationBasis: 'TARGET',
    allocationParcelIds: [],
    commodityCrop: '',
};

/** What the assistant heard, over an empty form. The crop is the one it spreads over. */
function valuesFrom(start: DailyValues<'cost'>): FormValues {
    const crop = cropPickerValueFor(start.commodityCanonical ?? null);
    return {
        ...DEFAULT_VALUES,
        category: start.category ?? '',
        amount: start.amount === undefined ? '' : String(start.amount),
        incurredOn: parseYMD(start.incurredOn),
        supplier: start.supplier ?? '',
        description: start.description ?? '',
        ...(crop ? { allocationBasis: 'CROP' as const, commodityCrop: crop } : {}),
    };
}

export interface CostEntryFormModalProps {
    open: boolean;
    setOpen: Dispatch<SetStateAction<boolean>>;
    tenantSlug: string;
    /** When set, the modal edits this record (PATCH); else it creates. */
    record?: CostRow | null;
    /** A new entry the assistant prepared (#3903). */
    start?: DailyValues<'cost'> | null;
    onSaved?: () => void;
}

export function CostEntryFormModal({
    open,
    setOpen,
    tenantSlug,
    record,
    start = null,
    onSaved,
}: CostEntryFormModalProps) {
    const { formatDate } = useDateFormat();
    const t = useTranslations('grain.costs.form');
    const tEnums = useTranslations('grainEnums');
    // `journalEnums`, not `grainEnums`, and deliberately: the six crop labels
    // already live there for the journal's «Култура» filter, and translating
    // the same nouns a second time under a grain key is how «Борса» and
    // «Пазар» became two names for one destination. The namespace name is a
    // misnomer now that two features read it — the alternative was renaming a
    // namespace and every key in it, which is a bigger change than this
    // comment. `crop-picker-resolves` pins the single source.
    const tCrop = useTranslations('journalEnums');
    const apiUrl = useTenantApiUrl();
    const queryClient = useQueryClient();
    const isEdit = Boolean(record);
    // The market knows more crops than this form's picker has.
    const tMarketCrop = useTranslations('trends.commodities');
    const cropLeft =
        start?.commodityCanonical && !cropPickerValueFor(start.commodityCanonical)
            ? [tMarketCrop(start.commodityCanonical)]
            : [];

    // The chosen invoice, held OUTSIDE react-hook-form: a File is not a
    // serialisable form value, and the upload is a second request that
    // only makes sense once the entry has an id.
    const [invoice, setInvoice] = useState<File | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const writeKey = useWriteKey();
    /** The new entry, once it is saved and only its invoice was refused. */
    const [savedId, setSavedId] = useState<string | null>(null);

    // Built here rather than at module scope so the messages are localised.
    const formSchema = useMemo(
        () =>
            z.object({
                category: z.string().min(1, t('errRequired')),
                amount: z
                    .string()
                    .min(1, t('errRequired'))
                    .refine((v) => !Number.isNaN(Number(v)), t('errNotANumber'))
                    .refine((v) => Number.isNaN(Number(v)) || Number(v) > 0, t('errNotPositive'))
                    .refine(
                        (v) => Number.isNaN(Number(v)) || Number(v) <= MAX_AMOUNT,
                        t('errTooLarge'),
                    ),
                incurredOn: z
                    .date()
                    .nullable()
                    .refine((d): d is Date => d != null, t('errRequired')),
                supplier: z.string().optional(),
                description: z.string().optional(),
                linkKind: z.enum(LINK_KINDS),
                linkId: z.string().optional(),
                allocationBasis: z.enum(ALLOCATION_BASES),
                allocationParcelIds: z.array(z.string()),
                commodityCrop: z.string(),
            })
            .superRefine((v, ctx) => {
                // A subset of one is a parcel link with extra steps, and a
                // subset of none has no denominator at all — the server
                // refuses both, and being refused after typing a whole
                // cost is a worse experience than not being offered it.
                if (v.allocationBasis === 'PARCEL_SUBSET' && v.allocationParcelIds.length < 2) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ['allocationParcelIds'],
                        message: t('errSubsetTooSmall'),
                    });
                }
                // Same reasoning as the subset rule above: the server refuses
                // a CROP entry with no crop, and being refused after typing a
                // whole cost is a worse experience than not being offered it.
                if (v.allocationBasis === 'CROP' && !v.commodityCrop) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ['commodityCrop'],
                        message: t('errRequired'),
                    });
                }
            }),
        [t],
    );

    const {
        register,
        handleSubmit,
        control,
        reset,
        setError: setFormError,
        setFocus,
        getValues,
        setValue,
        formState: { errors, isSubmitting },
    } = useForm<FormValues>({
        resolver: zodResolver(formSchema),
        defaultValues: DEFAULT_VALUES,
        mode: 'onTouched',
    });

    const watchedCategory = useWatch({ control, name: 'category' });
    const watchedLinkKind = useWatch({ control, name: 'linkKind' });
    const watchedBasis = useWatch({ control, name: 'allocationBasis' });

    // Option sources — fetched lazily, and only the one the chosen kind
    // needs. Loading five pickers to show one is five requests a farmer on
    // rural LTE pays for and never sees.
    const plantingsQuery = useQuery<PlantingOption[]>({
        queryKey: ['grain', tenantSlug, 'plantings'],
        queryFn: async () => {
            const res = await fetch(apiUrl('/planning/plantings'));
            if (!res.ok) throw new Error('Failed to load plantings');
            return res.json();
        },
        enabled: open && watchedLinkKind === 'planting',
        staleTime: 60_000,
    });
    const seasonsQuery = useQuery<NamedOption[]>({
        queryKey: ['grain', tenantSlug, 'seasons'],
        queryFn: async () => {
            const res = await fetch(apiUrl('/planning/seasons'));
            if (!res.ok) throw new Error('Failed to load seasons');
            return res.json();
        },
        enabled: open && watchedLinkKind === 'season',
        staleTime: 60_000,
    });
    const locationsQuery = useQuery<NamedOption[]>({
        queryKey: ['grain', tenantSlug, 'locations'],
        queryFn: async () => {
            const res = await fetch(apiUrl('/locations'));
            if (!res.ok) throw new Error('Failed to load locations');
            const data = await res.json();
            return Array.isArray(data) ? data : (data.rows ?? []);
        },
        enabled: open && watchedLinkKind === 'location',
        staleTime: 60_000,
    });
    // Parcels serve two controls — the `parcel` attribution kind and the
    // PARCEL_SUBSET picker — so one query, enabled for either. The kind
    // used to be fed the LOCATIONS list, which submitted a location id
    // against `parcelId` and was rejected as a foreign key.
    const parcelsQuery = useQuery<ParcelOption[]>({
        queryKey: ['grain', tenantSlug, 'parcel-options'],
        queryFn: async () => {
            const res = await fetch(apiUrl('/leases/parcel-options'));
            if (!res.ok) throw new Error('Failed to load parcels');
            const data = await res.json();
            return Array.isArray(data) ? data : (data.rows ?? []);
        },
        enabled: open && (watchedLinkKind === 'parcel' || watchedBasis === 'PARCEL_SUBSET'),
        staleTime: 60_000,
    });
    const itemsQuery = useQuery<NamedOption[]>({
        queryKey: ['grain', tenantSlug, 'items'],
        queryFn: async () => {
            const res = await fetch(apiUrl('/items'));
            if (!res.ok) throw new Error('Failed to load items');
            const data = await res.json();
            return Array.isArray(data) ? data : (data.rows ?? []);
        },
        enabled: open && watchedLinkKind === 'item',
        staleTime: 60_000,
    });
    const leasesQuery = useQuery<LeaseOption[]>({
        queryKey: ['grain', tenantSlug, 'leases'],
        queryFn: async () => {
            const res = await fetch(apiUrl('/leases'));
            if (!res.ok) throw new Error('Failed to load leases');
            const data = await res.json();
            return Array.isArray(data) ? data : (data.rows ?? []);
        },
        enabled: open && watchedLinkKind === 'lease',
        staleTime: 60_000,
    });
    // `description` is not on the list row — commercial free text,
    // encrypted at rest. Fetch it for the one record being edited.
    const detailQuery = useQuery<{ description?: string | null }>({
        queryKey: ['grain', tenantSlug, 'cost-entry', record?.id],
        queryFn: async () => {
            const res = await fetch(apiUrl(`/grain/costs/${record!.id}`));
            if (!res.ok) throw new Error('Failed to load cost entry');
            return res.json();
        },
        enabled: open && Boolean(record?.id),
        staleTime: 0,
    });

    const categoryOptions: ComboboxOption[] = useMemo(
        () =>
            COST_CATEGORY_VALUES.map((value) => ({
                value,
                label: tEnums(`costCategory.${value}`),
            })),
        [tEnums],
    );

    const cropOptions: ComboboxOption[] = useMemo(
        () => CROP_PICKER_VALUES.map((v) => ({ value: v, label: tCrop(`crop.${v}`) })),
        [tCrop],
    );

    const allocationBasisOptions: ComboboxOption[] = useMemo(
        () =>
            ALLOCATION_BASES.map((value) => ({
                value,
                label: t(`allocationBasis.${value}`),
            })),
        [t],
    );

    const parcelOptions: ComboboxOption[] = useMemo(
        () =>
            (parcelsQuery.data ?? []).map((p) => ({
                value: p.id,
                label: [p.name, p.locationName].filter(Boolean).join(' · '),
            })),
        [parcelsQuery.data],
    );

    // `lease` is offered ONLY on a RENT entry — the same rule the usecase
    // enforces, applied where the farmer can still change their mind. The
    // three PLACE kinds drop out entirely once a basis has chosen the
    // land, for the same reason: the server refuses the combination, and
    // an offer that ends in a 400 is worse than no offer.
    const linkKindOptions: ComboboxOption[] = useMemo(
        () =>
            LINK_KINDS.filter((k) => k !== 'lease' || watchedCategory === 'RENT')
                .filter((k) => watchedBasis === 'TARGET' || !SPATIAL_LINK_KINDS.includes(k))
                .map((k) => ({
                    value: k,
                    label: t(`linkKind.${k}`),
                })),
        [t, watchedCategory, watchedBasis],
    );

    const linkOptions: ComboboxOption[] = useMemo(() => {
        switch (watchedLinkKind) {
            case 'planting':
                return (plantingsQuery.data ?? []).map((p) => ({
                    value: p.id,
                    label: [
                        t('successionLabel', { n: p.successionNumber }),
                        p.variety?.name,
                        p.location?.name,
                        p.sowDate ? formatDate(p.sowDate) : null,
                    ]
                        .filter(Boolean)
                        .join(' · '),
                }));
            case 'season':
                return (seasonsQuery.data ?? []).map((s) => ({ value: s.id, label: s.name }));
            case 'location':
                return (locationsQuery.data ?? []).map((l) => ({ value: l.id, label: l.name }));
            case 'parcel':
                return parcelOptions;
            case 'item':
                return (itemsQuery.data ?? []).map((i) => ({ value: i.id, label: i.name }));
            case 'lease':
                return (leasesQuery.data ?? []).map((l) => ({
                    value: l.id,
                    label: [l.parcel?.name, l.landlordName].filter(Boolean).join(' · ') || l.id,
                }));
            default:
                return [];
        }
    }, [watchedLinkKind, plantingsQuery.data, seasonsQuery.data, locationsQuery.data, itemsQuery.data, leasesQuery.data, parcelOptions, t, formatDate]);

    /**
     * Costs are euro-only (#2398), so there is nothing to pick. What remains is
     * one question: does this row already hold euro, or is it a legacy row
     * whose currency must not be touched?
     *
     * `isStoredAsEuro` and NOT `allResolveToEur`. The two now agree — #2793
     * removed the peg, so the rollup refuses a BGN row rather than converting
     * it — and the reason is kept because it is why this line reads the way it
     * does: while the peg existed the latter answered `true` for BGN, so using
     * it here would have made the one production BGN row editable, pinned its
     * field to EUR, and relabelled 1.00 BGN as 1.00 EUR on the next save — a
     * 1.95583x overstatement, which is the exact trap #2398 exists to close.
     */
    const isLegacyCurrency = record != null && !isStoredAsEuro(record.currency);
    const shownCurrency = isLegacyCurrency ? (record?.currency ?? '') : 'EUR';

    useEffect(() => {
        if (!open) return;
        if (record) {
            reset({
                category: record.category,
                amount: String(record.amount),
                incurredOn: isoToDate(record.incurredOn),
                supplier: record.supplier ?? '',
                linkKind: linkKindOf(record),
                linkId: linkIdOf(record),
                // A row written before the column reads as TARGET, which is
                // what it has always meant.
                allocationBasis: (record.allocationBasis as AllocationBasis) ?? 'TARGET',
                allocationParcelIds: record.allocationParcelIds ?? [],
                // Round-trips the CANONICAL slug into the picker, which is
                // keyed by raw values — resolved below rather than assumed to
                // match, because `rapeseed` is not `Canola`.
                commodityCrop: cropPickerValueFor(record.commodityCanonical),
                // Filled in by the effect below once the detail read lands.
                description: '',
            });
        } else {
            reset(start ? valuesFrom(start) : DEFAULT_VALUES);
        }
        setSavedId(null);
        setInvoice(null);
        if (fileInputRef.current) fileInputRef.current.value = '';
        const focusTimer = setTimeout(() => setFocus('amount'), 60);
        return () => clearTimeout(focusTimer);
    }, [open, record, start, reset, setFocus]);

    // Seed the description when the detail read lands. Guarded on the field
    // still being untouched so a slow response cannot overwrite typing.
    useEffect(() => {
        if (!open || !record?.id) return;
        const fetched = detailQuery.data?.description;
        if (fetched == null) return;
        if ((getValues('description') ?? '') !== '') return;
        setValue('description', fetched);
    }, [open, record?.id, detailQuery.data, getValues, setValue]);

    // The three pickers below retire what no longer agrees with a new choice.
    // They run in the picker's own handler and NOT in an effect on the watched
    // value: an effect also runs on the open that loads an entry, still seeing
    // the empty form, and cleared the planting, lease or crop just loaded. A
    // farmer who opened a cost to fix its amount saved it without its link.

    // An id from the previous kind would be submitted against the new column
    // and rejected as a foreign key from another table.
    const changeLinkKind = (kind: LinkKind) => {
        if (kind === getValues('linkKind')) return;
        setValue('linkKind', kind);
        setValue('linkId', '');
    };

    // Leaving RENT with a lease link selected would submit a leaseId on a
    // non-RENT entry, which the usecase rejects. Drop back to none.
    const changeCategory = (category: string) => {
        setValue('category', category, { shouldValidate: true });
        if (category !== 'RENT' && getValues('linkKind') === 'lease') changeLinkKind('none');
    };

    // Choosing a basis retires whichever answer the two controls no longer
    // agree on. Left in place, a stale spatial link would be submitted
    // and refused, and a stale subset would sit invisible in the row —
    // ready to become the denominator again the moment someone switched
    // back to PARCEL_SUBSET.
    const changeBasis = (basis: AllocationBasis) => {
        setValue('allocationBasis', basis);
        if (basis !== 'TARGET' && SPATIAL_LINK_KINDS.includes(getValues('linkKind'))) {
            changeLinkKind('none');
        }
        if (basis !== 'PARCEL_SUBSET') {
            setValue('allocationParcelIds', []);
        }
        // Same stale-instruction hazard as the subset above: a crop left on a
        // row whose basis moved away from CROP is invisible on every screen
        // and load-bearing again the instant somebody switches back, at which
        // point a crop nobody chose starts carrying the cost.
        if (basis !== 'CROP') {
            setValue('commodityCrop', '');
        }
    };

    const onSubmit = async (values: FormValues) => {
        try {
            // Every link column, the unused ones as null: the server keeps a
            // column it is not sent. Left out of this list, a product survived
            // the farmer picking «none», and blocked any other link as a second
            // one.
            const links: Record<string, string | null> = {
                plantingId: null,
                seasonId: null,
                locationId: null,
                parcelId: null,
                leaseId: null,
                itemId: null,
            };
            if (values.linkKind !== 'none' && values.linkId) {
                links[LINK_COLUMN[values.linkKind]] = values.linkId;
            }

            const body = {
                category: values.category,
                amount: Number(values.amount),
                // CREATE is always euro. An EDIT omits the field entirely, so
                // a legacy row keeps its own code and nothing is relabelled —
                // `currency` is optional on the update schema precisely so
                // omission is the no-op. The server refuses a change anyway
                // (COST_ENTRY_LEGACY_CURRENCY_LOCKED); this is the client half,
                // not the constraint.
                ...(isEdit ? {} : { currency: 'EUR' }),
                // The invoice this line was read from (#3898), unless the
                // person attaches another.
                ...(!isEdit && !invoice && start?.invoiceFileId ? { invoiceFileId: start.invoiceFileId } : {}),
                incurredOn: values.incurredOn ? values.incurredOn.toISOString() : null,
                supplier: values.supplier?.trim() || null,
                description: values.description?.trim() || null,
                allocationBasis: values.allocationBasis,
                // Always sent, empty included: on an EDIT away from
                // PARCEL_SUBSET the empty array is the instruction that
                // clears the old denominator. Omitting it would leave the
                // rows behind, because the server treats `undefined` as
                // "not part of this patch".
                allocationParcelIds:
                    values.allocationBasis === 'PARCEL_SUBSET' ? values.allocationParcelIds : [],
                // Always sent, null included, for the same reason as the
                // array above: on an EDIT away from CROP the null is what
                // clears the old crop. The RAW picked value goes on the wire
                // and the server normalises it — `Canola` is stored as
                // `rapeseed`, so normalising here too would be a second
                // derivation that could disagree.
                commodityCanonical:
                    values.allocationBasis === 'CROP' ? values.commodityCrop : null,
                ...links,
            };
            // Pressed again after a refused invoice: that entry is corrected,
            // and a second one is not made.
            const id = record?.id ?? savedId;
            const url = id ? apiUrl(`/grain/costs/${id}`) : apiUrl('/grain/costs');
            const res = await fetch(url, {
                method: id ? 'PATCH' : 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(id ? {} : { 'Idempotency-Key': writeKey.keyFor(url, body) }),
                },
                body: JSON.stringify(body),
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                throw new Error(
                    refusalSentence(data) ?? `Failed to ${isEdit ? 'update' : 'create'} cost entry`,
                );
            }
            // The invoice is a SECOND request, and it needs the entry's id —
            // which on create only exists once the response lands. Doing it
            // after also means a rejected file (wrong type, too large)
            // cannot lose the cost the farmer just typed: the entry is
            // already saved, and the error names the upload alone.
            if (!id) writeKey.done();
            // Here and not at the end: the entry is there whatever comes of its invoice.
            queryClient.invalidateQueries({ queryKey: ['grain-costs', tenantSlug] });
            if (invoice) {
                const saved = (await res.json()) as { id: string };
                setSavedId(saved.id);
                const form = new FormData();
                form.append('file', invoice);
                const up = await fetch(apiUrl(`/grain/costs/${saved.id}/invoice`), {
                    method: 'POST',
                    body: form,
                });
                if (!up.ok) {
                    const data = await up.json().catch(() => ({}));
                    throw new Error(refusalSentence(data) ?? t('invoiceUploadFailed'));
                }
            }

            setOpen(false);
            onSaved?.();
        } catch (err) {
            setFormError('root.api', {
                type: 'api',
                message:
                    err instanceof Error
                        ? err.message
                        : `Failed to ${isEdit ? 'update' : 'create'} cost entry`,
            });
        }
    };

    const apiError = errors.root?.api?.message;
    const heading = isEdit ? t('editTitle') : t('newTitle');
    const description = isEdit ? t('editDescription') : t('newDescription');

    return (
        <Modal
            showModal={open}
            setShowModal={setOpen}
            size="lg"
            title={heading}
            description={description}
            preventDefaultClose={isSubmitting}
        >
            <Modal.Header title={heading} description={description} />
            <Modal.Form onSubmit={handleSubmit(onSubmit)}>
                <Modal.Body>
                    <FilledByAssistant shown={start !== null} left={cropLeft} />
                    {apiError && (
                        <div
                            className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error"
                            id="cost-form-error"
                            role="alert"
                        >
                            {apiError}
                        </div>
                    )}

                    <div className="space-y-default">
                        <FormField label={t('category')} error={errors.category?.message}>
                            <Controller
                                control={control}
                                name="category"
                                render={({ field }) => (
                                    <Combobox
                                        id="cost-category-input"
                                        options={categoryOptions}
                                        selected={categoryOptions.find((o) => o.value === field.value) ?? null}
                                        setSelected={(o) => changeCategory(o?.value ?? '')}
                                        placeholder={t('categoryPlaceholder')}
                                    />
                                )}
                            />
                        </FormField>

                        <div className="grid grid-cols-1 gap-default sm:grid-cols-2">
                            <FormField label={t('amount')} error={errors.amount?.message}>
                                <Input
                                    id="cost-amount-input"
                                    inputMode="decimal"
                                    placeholder={t('amountPlaceholder')}
                                    autoComplete="off"
                                    {...register('amount')}
                                />
                            </FormField>
                            <FormField
                                label={t('currency')}
                                hint={isLegacyCurrency ? t('currencyLocked') : t('currencyEurOnly')}
                            >
                                <Input
                                    id="cost-currency-input"
                                    value={shownCurrency}
                                    readOnly
                                    aria-readonly="true"
                                />
                            </FormField>
                        </div>

                        <div className="grid grid-cols-1 gap-default sm:grid-cols-2">
                            <FormField label={t('incurredOn')} error={errors.incurredOn?.message}>
                                <Controller
                                    control={control}
                                    name="incurredOn"
                                    render={({ field }) => (
                                        <DatePicker
                                            id="cost-incurred-input"
                                            value={field.value}
                                            onChange={field.onChange}
                                        />
                                    )}
                                />
                            </FormField>
                            <FormField label={t('supplier')} error={errors.supplier?.message}>
                                <Input
                                    id="cost-supplier-input"
                                    placeholder={t('supplierPlaceholder')}
                                    autoComplete="off"
                                    {...register('supplier')}
                                />
                            </FormField>
                        </div>

                        {/* Attribution — the KIND first, so a cost can never
                            claim two homes. */}
                        <div className="grid grid-cols-1 gap-default sm:grid-cols-2">
                            <FormField label={t('linkKindLabel')} hint={t('linkKindHint')}>
                                <Controller
                                    control={control}
                                    name="linkKind"
                                    render={({ field }) => (
                                        <Combobox
                                            id="cost-link-kind-input"
                                            options={linkKindOptions}
                                            selected={linkKindOptions.find((o) => o.value === field.value) ?? null}
                                            setSelected={(o) => changeLinkKind((o?.value ?? 'none') as LinkKind)}
                                        />
                                    )}
                                />
                            </FormField>
                            {watchedLinkKind !== 'none' && (
                                <FormField label={t('linkTargetLabel')}>
                                    <Controller
                                        control={control}
                                        name="linkId"
                                        render={({ field }) => (
                                            <Combobox
                                                id="cost-link-id-input"
                                                options={linkOptions}
                                                selected={linkOptions.find((o) => o.value === (field.value ?? '')) ?? null}
                                                setSelected={(o) => field.onChange(o?.value ?? '')}
                                                placeholder={t('linkTargetPlaceholder')}
                                            />
                                        )}
                                    />
                                </FormField>
                            )}
                        </div>

                        {/* Allocation — WHICH land carries this cost. A
                            separate question from the link above, and it
                            defaults to what the form always did. */}
                        <div className="grid grid-cols-1 gap-default sm:grid-cols-2">
                            <FormField
                                label={t('allocationBasisLabel')}
                                // `description`, not `hint`: FormField puts a
                                // hint behind an InfoTooltip, and on a phone
                                // — the operator's real device — that is a tap
                                // nobody makes. What each basis DOES is the
                                // whole decision, so it stays on the surface.
                                description={t(`allocationBasisHint.${watchedBasis}`)}
                            >
                                <Controller
                                    control={control}
                                    name="allocationBasis"
                                    render={({ field }) => (
                                        <Combobox
                                            id="cost-allocation-basis-input"
                                            options={allocationBasisOptions}
                                            selected={
                                                allocationBasisOptions.find(
                                                    (o) => o.value === field.value,
                                                ) ?? null
                                            }
                                            setSelected={(o) =>
                                                changeBasis((o?.value ?? 'TARGET') as AllocationBasis)
                                            }
                                        />
                                    )}
                                />
                            </FormField>
                            {watchedBasis === 'CROP' && (
                                <FormField
                                    label={t('allocationCropLabel')}
                                    error={errors.commodityCrop?.message}
                                >
                                    <Controller
                                        control={control}
                                        name="commodityCrop"
                                        render={({ field }) => (
                                            <Combobox
                                                id="cost-allocation-crop-input"
                                                options={cropOptions}
                                                selected={
                                                    cropOptions.find(
                                                        (o) => o.value === field.value,
                                                    ) ?? null
                                                }
                                                setSelected={(o) => field.onChange(o?.value ?? '')}
                                                placeholder={t('allocationCropPlaceholder')}
                                            />
                                        )}
                                    />
                                </FormField>
                            )}
                            {watchedBasis === 'PARCEL_SUBSET' && (
                                <FormField
                                    label={t('allocationParcelsLabel')}
                                    error={errors.allocationParcelIds?.message}
                                >
                                    <Controller
                                        control={control}
                                        name="allocationParcelIds"
                                        render={({ field }) => (
                                            <Combobox
                                                multiple
                                                id="cost-allocation-parcels-input"
                                                options={parcelOptions}
                                                selected={parcelOptions.filter((o) =>
                                                    (field.value ?? []).includes(o.value),
                                                )}
                                                setSelected={(opts) =>
                                                    field.onChange(opts.map((o) => o.value))
                                                }
                                                placeholder={t('allocationParcelsPlaceholder')}
                                            />
                                        )}
                                    />
                                </FormField>
                            )}
                        </div>

                        <FormField label={t('description')} error={errors.description?.message}>
                            <Textarea
                                id="cost-description-input"
                                rows={3}
                                placeholder={t('descriptionPlaceholder')}
                                {...register('description')}
                            />
                        </FormField>

                        <FormField label={t('invoice')} hint={t('invoiceHint')}>
                          <div>
                            {/* A plain file input: the repo has no upload
                                primitive, and inventing one here would be a
                                shared-component decision smuggled into a
                                feature. `accept` is a HINT to the picker —
                                the server re-checks the declared type AND
                                the actual byte signature, and the signature
                                wins. */}
                            <input
                                ref={fileInputRef}
                                id="cost-invoice-input"
                                type="file"
                                accept="application/pdf,image/*"
                                className="block w-full text-xs text-content-muted file:mr-3 file:rounded-md file:border file:border-border-subtle file:bg-bg-muted file:px-3 file:py-1.5 file:text-xs file:text-content-default"
                                onChange={(e) => setInvoice(e.target.files?.[0] ?? null)}
                            />
                            {isEdit && record?.invoiceFileId && !invoice && (
                                // An entry that already HAS an invoice says
                                // so, rather than showing an empty picker
                                // that reads as "none attached".
                                <p className="mt-1 text-xs text-content-muted">
                                    {t('invoiceAttached', {
                                        name: record.invoiceFile?.originalName ?? '',
                                    })}
                                </p>
                            )}
                          </div>
                        </FormField>
                    </div>
                </Modal.Body>
                <Modal.Footer>
                    <Button
                        type="button"
                        variant="secondary"
                        onClick={() => setOpen(false)}
                        disabled={isSubmitting}
                    >
                        {t('cancel')}
                    </Button>
                    <Button type="submit" variant="primary" loading={isSubmitting}>
                        {isEdit ? t('saveCost') : t('createCost')}
                    </Button>
                </Modal.Footer>
            </Modal.Form>
        </Modal>
    );
}
