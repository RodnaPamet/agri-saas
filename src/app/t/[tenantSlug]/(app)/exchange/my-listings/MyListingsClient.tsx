'use client';

/**
 * "My listings" — the seller's management view. Each of the tenant's own
 * listings (any status) with its inquiries. Withdraw (undo-toast) / fulfill a
 * listing; accept / decline (Reject) each PENDING inquiry.
 *
 * Every mutation here can fail, and every failure has to be visible. The
 * accept / decline / fulfil handlers used to run `try/finally` with no
 * `catch`: a 400 from the state machine (`listing_terminal`,
 * `listing_not_active`, `inquiry_not_pending`) became an unhandled rejection,
 * the spinner stopped, and the row looked exactly as it had before — and when
 * the action was driven from the confirm dialog, the rejection propagated into
 * `Modal.Confirm`, which deliberately keeps the dialog OPEN on a throw "so the
 * caller can surface an error". No caller surfaced one, so the dialog simply
 * sat there. Each handler now catches, tells the user, and resolves — so the
 * dialog closes and the error is the thing that moved.
 */
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Heading } from '@/components/ui/typography';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/status-badge';
import { CopyText } from '@/components/ui/copy-text';
import { ErrorState } from '@/components/ui/error-state';
import { ConfirmDialog, type ConfirmTone } from '@/components/ui/confirm-dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { commodityLabel } from '@/lib/market/commodity-label';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';
import { apiPatch } from '@/lib/api-client';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { localizedRegionName } from '@/lib/geo/bulgaria-regions';
import { formatPricePerTonne } from '@/lib/exchange/currency';
import type {
    ExchangeListingEdit,
    ExchangePublicListing,
} from '@/lib/exchange/public-listing';
import { ExchangeNav } from '../ExchangeNav';
import { OfferModal } from '../CreateOfferModal';

interface MyInquiry {
    id: string;
    message: string;
    quantityTonnes: string | null;
    status: string;
    createdAt: string;
    /**
     * The BUYER's contact — computed by `toPublicInquiry`'s reveal gate, which
     * hands each viewer the OTHER side's details. Null until this seller
     * accepts, and null forever on a decline.
     */
    counterpartyContact: string | null;
    contactSharedAt: string | null;
}
/**
 * `edit` is the seller's own editable values AS STORED — a SECOND projection
 * alongside the public one, and the two disagree about `sellerDisplayName` on
 * purpose: the public field is resolved to the farm's verified name when
 * `publishAsFarm` is set, and feeding that into a full-replacement PUT would
 * write a verified name into the seller's typed-alias column as literal text.
 * So the form reads `edit`, never the row.
 */
type MyListing = ExchangePublicListing & {
    inquiries: MyInquiry[];
    edit: ExchangeListingEdit;
};

function statusVariant(status: string): 'success' | 'neutral' | 'info' | 'warning' {
    if (status === 'ACTIVE' || status === 'ACCEPTED') return 'success';
    if (status === 'PENDING') return 'warning';
    if (status === 'FULFILLED') return 'info';
    return 'neutral';
}

/** Listing lifecycle → i18n key. Unknown values fall back to the raw enum. */
const LISTING_STATUS_KEY: Record<string, string> = {
    ACTIVE: 'listingStatusActive',
    EXPIRED: 'listingStatusExpired',
    FULFILLED: 'listingStatusFulfilled',
    WITHDRAWN: 'listingStatusWithdrawn',
};

/** Inquiry status → i18n key. Unknown values fall back to the raw enum. */
const INQUIRY_STATUS_KEY: Record<string, string> = {
    PENDING: 'inquiryStatusPending',
    ACCEPTED: 'inquiryStatusAccepted',
    DECLINED: 'inquiryStatusDeclined',
};

interface MyListingsClientProps {
    /**
     * Whether this tenant still has the EXCHANGE module on. Resolved on the
     * server so the banner is right on first paint.
     *
     * This page is deliberately reachable with the module OFF — it is custody
     * of rows the tenant already published, and the only place they can be
     * withdrawn. What it must not do is stay silent about it: without the
     * banner the page reads like an ordinary marketplace view while every
     * offer on it is hidden from buyers.
     */
    exchangeEnabled?: boolean;
    /**
     * Whether `social.public-profile` is on FOR THIS VIEWER — P6.7 (#1929).
     *
     * REQUIRED, and forwarded unchanged to the edit form, whose own prop is
     * required for a reason that applies transitively: the switch it gates asks
     * for CONSENT to attribute a listing to the farm's public page, so a
     * default here would decide that for the form. `false` hides the control
     * from a farm entitled to it; `true` offers consent to a thing that cannot
     * happen. A default would also mean the edit form and the create form could
     * answer differently about the same farm on the same visit.
     */
    publicProfileEnabled: boolean;
}

export function MyListingsClient({
    exchangeEnabled = true,
    publicProfileEnabled,
}: MyListingsClientProps) {
    const { formatDateTime } = useDateFormat();
    const { formatDecimal, formatTonnes } = useNumberFormat();
    const t = useTranslations('exchange.myListings');
    const tCommodity = useTranslations('trends.commodities');
    const locale = useLocale();
    const tonne = t('unitTonne');
    const buildUrl = useTenantApiUrl();
    const tenantHref = useTenantHref();
    const toast = useToast();
    const triggerUndoToast = useToastWithUndo();
    const { data, isLoading, error, mutate } = useTenantSWR<MyListing[]>('/exchange/my-listings');
    const listings = data ?? [];
    // An alert about an interest names the offer in the fragment. The offers
    // arrive after the page has loaded, so the browser does not scroll to it.
    const loaded = data !== undefined;
    useEffect(() => {
        const id = window.location.hash.slice(1);
        if (loaded && id) document.getElementById(id)?.scrollIntoView({ block: 'start' });
    }, [loaded]);
    // Keyed by ACTION, not just by row. Accept and Reject on the same inquiry
    // both read `busy === iq.id`, so clicking one put a spinner on both and
    // the seller could not tell which answer was in flight — on the one pair
    // of buttons where the two outcomes are opposite.
    const [busy, setBusy] = useState<string | null>(null);
    const isBusy = (key: string) => busy === key;
    // A single confirm surface driven by the pending destructive action.
    /**
     * The listing whose edit form is open, or null. The ROW, not just an id,
     * because the form is seeded from `editing.edit` and a lookup by id would
     * go stale against the very refetch a save triggers.
     */
    const [editing, setEditing] = useState<MyListing | null>(null);

    const [confirm, setConfirm] = useState<
        { title: string; description: string; tone: ConfirmTone; confirmLabel: string; action: () => Promise<void> } | null
    >(null);

    const withdrawListing = (listing: MyListing) => {
        const previous = listings;
        // Optimistically flip status to WITHDRAWN.
        void mutate(
            listings.map((l) => (l.id === listing.id ? { ...l, status: 'WITHDRAWN' } : l)),
            { revalidate: false },
        );
        triggerUndoToast({
            message: t('withdrawnToast'),
            undoMessage: t('undo'),
            action: async () => {
                await apiPatch(buildUrl(`/exchange/listings/${listing.id}`), { action: 'WITHDRAWN' });
                await mutate();
            },
            undoAction: () => { void mutate(previous, { revalidate: false }); },
            // The reference shape for the two handlers below: roll the
            // optimistic change back, then say what happened. The rollback
            // alone was silent — the row un-withdrew itself and the seller was
            // left to notice.
            onError: (err) => {
                void mutate(previous, { revalidate: false });
                showActionError(err);
            },
        });
    };

    /**
     * One error surface for every mutation on this page. The API's message is
     * preferred when there is one — the listing state machine returns copy
     * that names the listing and the reason ("… has expired — withdraw it
     * instead of marking it fulfilled"), which beats any generic fallback.
     */
    function showActionError(err: unknown) {
        const message = err instanceof Error && err.message ? err.message : t('actionFailed');
        toast.error(message);
    }

    async function fulfillListing(id: string) {
        setBusy(id);
        try {
            await apiPatch(buildUrl(`/exchange/listings/${id}`), { action: 'FULFILLED' });
            await mutate();
        } catch (err) {
            // Caught, NOT re-thrown: the confirm dialog closes only when its
            // onConfirm resolves, and a wedged-open dialog with no explanation
            // is a worse failure than the one that caused it.
            showActionError(err);
        } finally {
            setBusy(null);
        }
    }

    async function respond(inquiryId: string, action: 'ACCEPTED' | 'DECLINED') {
        setBusy(`${inquiryId}:${action}`);
        try {
            await apiPatch(buildUrl(`/exchange/inquiries/${inquiryId}`), { action });
            await mutate();
        } catch (err) {
            showActionError(err);
        } finally {
            setBusy(null);
        }
    }

    return (
        <>
        <ListPageShell>
            <ListPageShell.Header>
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbDashboard'), href: tenantHref('/dashboard') },
                        { label: t('breadcrumbExchange'), href: tenantHref('/exchange') },
                        { label: t('breadcrumbCurrent') },
                    ]}
                    className="mb-1"
                />
                <Heading level={1}>{t('heading')}</Heading>
                <ExchangeNav />
            </ListPageShell.Header>
            <ListPageShell.Body>
                {/* The module is off: these offers are hidden from every buyer
                    (the browse feed now excludes listings whose seller opted
                    out) and the only action left on them is Withdraw. Say
                    that, rather than let the page look like business as
                    usual. */}
                {!exchangeEnabled && (
                    <div
                        role="status"
                        className="mb-default rounded-lg border border-border-emphasis bg-bg-subtle p-3 text-sm text-content-muted"
                    >
                        {t('moduleDisabledNotice')}
                    </div>
                )}
                <div className="min-h-0 flex-1 space-y-default overflow-y-auto pr-1">
                    {error ? (
                        <ErrorState
                            description={t('loadError')}
                            onRetry={() => { void mutate(); }}
                        />
                    ) : isLoading ? (
                        <div className="space-y-default" aria-busy="true">
                            {[0, 1, 2].map((i) => (
                                <Skeleton key={i} className="h-28 w-full rounded-lg" />
                            ))}
                        </div>
                    ) : listings.length === 0 ? (
                        <div className="rounded-lg border border-border-subtle p-4 text-sm text-content-muted">
                            {t('empty')}
                        </div>
                    ) : (
                    listings.map((l) => (
                        <div
                            key={l.id}
                            id={`listing-${l.id}`}
                            className="space-y-default rounded-lg border border-border-subtle p-4 scroll-mt-4"
                        >
                            <div className="flex flex-wrap items-center gap-compact">
                                <span className="font-medium text-content-emphasis">{commodityLabel(tCommodity, l.commodity)}</span>
                                <span className="text-xs text-content-muted">{l.side === 'SELL' ? t('selling') : t('buying')}</span>
                                <StatusBadge variant={statusVariant(l.status)}>
                                    {LISTING_STATUS_KEY[l.status] ? t(LISTING_STATUS_KEY[l.status]) : l.status}
                                </StatusBadge>
                                <span className="text-sm text-content-muted">
                                    {formatTonnes(l.quantityTonnes, tonne)}
                                    {l.pricePerTonne
                                        ? ` · ${formatPricePerTonne(formatDecimal(l.pricePerTonne), l.priceCurrency, tonne)}`
                                        : ''}
                                    {' · '}
                                    {localizedRegionName(l.regionCode, locale, l.regionName)}
                                </span>
                                {(l.status === 'ACTIVE' || l.status === 'EXPIRED') && (
                                    <span className="ml-auto flex gap-compact">
                                        {/* EXPIRED is not TERMINAL, and this row
                                            used to act as though it were.
                                            `TERMINAL_LISTING_STATUSES` is
                                            `[FULFILLED, WITHDRAWN]`, and the
                                            usecase says EXPIRED → WITHDRAWN is
                                            allowed on purpose — tidying up a
                                            lapsed listing. The controls were
                                            gated on ACTIVE alone, so a lapsed
                                            listing offered nothing at all and
                                            could not be tidied up from the one
                                            screen that exists for it. The phone
                                            has offered «Оттегли» on EXPIRED
                                            since its build 55.1; this is the web
                                            catching up, not a new affordance. */}
                                        {/* Fulfil needs the module: it is a claim
                                            about a sale in a market this tenant
                                            has left. Withdraw does not — it is
                                            how they clean up.

                                            It needs ACTIVE as well, and that is
                                            the half the widening above would
                                            otherwise have broken: the server
                                            refuses FULFILLED from any other
                                            status, so on an EXPIRED row this
                                            would be a button whose only possible
                                            outcome is a refusal telling the
                                            seller to withdraw instead. */}
                                        {exchangeEnabled && l.status === 'ACTIVE' && (
                                        <Button
                                            variant="secondary"
                                            size="sm"
                                            loading={isBusy(l.id)}
                                            onClick={() => setConfirm({
                                                title: t('fulfillTitle'),
                                                description: t('fulfillDescription'),
                                                tone: 'warning',
                                                confirmLabel: t('markFulfilled'),
                                                action: () => fulfillListing(l.id),
                                            })}
                                        >
                                            {t('markFulfilled')}
                                        </Button>
                                        )}
                                        {/* Edit needs the module for fulfil's
                                            reason, and the server agrees: PUT
                                            asserts EXCHANGE where withdraw is
                                            exempt, because the toggle governs
                                            participation in the marketplace
                                            rather than custody of rows already
                                            posted — and editing changes what is
                                            being offered.

                                            Absent rather than disabled. The page
                                            banner already says the Exchange is
                                            off and that withdrawing is what
                                            remains, so a greyed-out pencil would
                                            add a second explanation of the same
                                            state and invite a click that cannot
                                            succeed. */}
                                        {exchangeEnabled && (
                                            <Button variant="secondary" size="sm" onClick={() => setEditing(l)}>
                                                {t('edit')}
                                            </Button>
                                        )}
                                        <Button variant="secondary" size="sm" onClick={() => withdrawListing(l)}>
                                            {t('withdraw')}
                                        </Button>
                                    </span>
                                )}
                            </div>

                            {l.inquiries.length > 0 ? (
                                <ul className="space-y-tight border-t border-border-subtle pt-default">
                                    {l.inquiries.map((iq) => (
                                        <li key={iq.id} className="space-y-tight text-sm">
                                            <div className="flex flex-wrap items-center gap-compact">
                                                <StatusBadge variant={statusVariant(iq.status)}>
                                                    {INQUIRY_STATUS_KEY[iq.status] ? t(INQUIRY_STATUS_KEY[iq.status]) : iq.status}
                                                </StatusBadge>
                                                {iq.quantityTonnes && <span className="text-content-muted">{formatTonnes(iq.quantityTonnes, tonne)}</span>}
                                                {/* When it arrived. A seller could
                                                    not tell a two-hour-old inquiry
                                                    from a two-month-old one, which
                                                    is most of what decides how
                                                    urgently to answer it. */}
                                                <span className="text-xs text-content-muted">
                                                    {formatDateTime(iq.createdAt)}
                                                </span>
                                                <span className="text-content-muted">{iq.message}</span>
                                                {iq.status === 'PENDING' && (
                                                    <span className="ml-auto flex gap-compact">
                                                        <Button variant="secondary" size="sm" onClick={() => respond(iq.id, 'ACCEPTED')} loading={isBusy(`${iq.id}:ACCEPTED`)}>
                                                            {t('accept')}
                                                        </Button>
                                                        <Button
                                                            variant="ghost"
                                                            size="sm"
                                                            loading={isBusy(`${iq.id}:DECLINED`)}
                                                            onClick={() => setConfirm({
                                                                title: t('rejectTitle'),
                                                                description: t('rejectDescription'),
                                                                tone: 'danger',
                                                                confirmLabel: t('reject'),
                                                                action: () => respond(iq.id, 'DECLINED'),
                                                            })}
                                                        >
                                                            {t('reject')}
                                                        </Button>
                                                    </span>
                                                )}
                                            </div>

                                            {/* Accept is a consent action, so it says
                                                so before the click rather than after.
                                                Inline copy, not a confirm dialog: the
                                                seller already opted in by typing a
                                                contact into the listing, and a modal
                                                between them and a "yes" is friction
                                                pointed the wrong way. */}
                                            {iq.status === 'PENDING' && (
                                                <p className="text-xs text-content-muted">{t('acceptSharesContact')}</p>
                                            )}

                                            {/* The other half of the exchange: the
                                                buyer's contact, once this seller has
                                                accepted. Same gate, mirrored. */}
                                            {iq.contactSharedAt != null && (
                                                <div className="space-y-tight rounded-lg border border-border-emphasis bg-bg-subtle p-3">
                                                    <p className="text-sm font-medium text-content-emphasis">{t('contactHeading')}</p>
                                                    {iq.counterpartyContact ? (
                                                        <CopyText
                                                            value={iq.counterpartyContact}
                                                            label={t('contactCopyLabel')}
                                                            className="text-base font-medium text-content-emphasis"
                                                        >
                                                            {iq.counterpartyContact}
                                                        </CopyText>
                                                    ) : (
                                                        <p className="text-sm text-content-muted">{t('contactMissing')}</p>
                                                    )}
                                                </div>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                            ) : (
                                <p className="border-t border-border-subtle pt-default text-xs text-content-muted">{t('inquiriesEmpty')}</p>
                            )}
                        </div>
                    )))}
                </div>
            </ListPageShell.Body>
        </ListPageShell>
        {/* Keyed on the listing id, which is load-bearing rather than hygiene:
            `OfferModal` seeds its form state in `useState` initialisers, so a
            mounted-once modal reused for a second listing would show the
            first one's values. The key makes every open a fresh mount. */}
        {editing && (
            <OfferModal
                key={editing.id}
                open
                setOpen={() => setEditing(null)}
                publicProfileEnabled={publicProfileEnabled}
                mode={{
                    kind: 'edit',
                    listingId: editing.id,
                    initial: editing.edit,
                    onSaved: () => {
                        setEditing(null);
                        toast.success(t('editedToast'));
                        // REFETCH rather than patch the row in place. The
                        // response carries the listing, but a reactivation
                        // (EXPIRED → ACTIVE via a later expiresAt) changes
                        // `status`, and the server is the only thing that knows
                        // whether it fired — so splicing the response in would
                        // be re-deriving a decision it already made.
                        void mutate();
                    },
                }}
            />
        )}
        {confirm && (
            <ConfirmDialog
                showModal
                setShowModal={() => setConfirm(null)}
                tone={confirm.tone}
                title={confirm.title}
                description={confirm.description}
                confirmLabel={confirm.confirmLabel}
                onConfirm={async () => { await confirm.action(); setConfirm(null); }}
            />
        )}
        </>
    );
}
