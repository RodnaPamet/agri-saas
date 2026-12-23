'use client';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useTranslations } from 'next-intl';
import { useMemo } from 'react';
import { Activity, CreditCard, AlertTriangle, CheckCircle, XCircle } from 'lucide-react';
import { DataTable, createColumns } from '@/components/ui/table';

/**
 * Renders a list of recent billing events with icons and human-readable labels.
 * Receives pre-formatted events from the server component.
 */

const EVENT_CONFIG: Record<string, { labelKey: string; icon: typeof Activity; color: string }> = {
    'checkout.session.completed': { labelKey: 'checkoutCompleted', icon: CreditCard, color: 'text-content-success' },
    'customer.subscription.created': { labelKey: 'subscriptionCreated', icon: CheckCircle, color: 'text-[var(--brand-default)]' },
    'customer.subscription.updated': { labelKey: 'subscriptionUpdated', icon: Activity, color: 'text-content-info' },
    'customer.subscription.deleted': { labelKey: 'subscriptionCanceled', icon: XCircle, color: 'text-content-error' },
    'invoice.payment_failed': { labelKey: 'paymentFailed', icon: AlertTriangle, color: 'text-content-error' },
    'invoice.payment_succeeded': { labelKey: 'paymentSucceeded', icon: CheckCircle, color: 'text-content-success' },
};

interface BillingEvent {
    id: string;
    type: string;
    stripeEventId: string;
    createdAt: string;
}

export function BillingEventLog({ events }: { events: BillingEvent[] }) {
    const { formatDateTime } = useDateFormat();
    const t = useTranslations('admin.billing.events');
    const columns = useMemo(() => createColumns<BillingEvent>([
        {
            id: 'event',
            header: t('colEvent'),
            accessorKey: 'type',
            cell: ({ row }) => {
                const config = EVENT_CONFIG[row.original.type];
                const Icon = config?.icon ?? Activity;
                return (
                    <div className="flex items-center gap-tight">
                        <Icon className={`w-4 h-4 ${config?.color ?? 'text-content-muted'}`} />
                        <span className="text-sm text-content-emphasis">{config ? t(config.labelKey) : row.original.type}</span>
                    </div>
                );
            },
        },
        {
            id: 'time',
            header: t('colTime'),
            accessorKey: 'createdAt',
            cell: ({ getValue }) => (
                <span className="text-content-muted whitespace-nowrap">
                    {formatDateTime(getValue() as string)}
                </span>
            ),
        },
        {
            id: 'stripeId',
            header: t('colStripeId'),
            accessorKey: 'stripeEventId',
            cell: ({ getValue }) => (
                <span className="text-content-subtle font-mono">
                    {(getValue() as string).slice(0, 20)}…
                </span>
            ),
        },
    ]), [formatDateTime, t]);

    return (
        <DataTable
            data={events}
            columns={columns}
            getRowId={(e) => e.id}
            emptyState={t('empty')}
            resourceName={(p) => p ? t('plural') : t('singular')}
            data-testid="billing-event-log"
        />
    );
}
