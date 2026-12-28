'use client';

import { useMemo } from 'react';
import { useTranslations } from 'next-intl';

import { DataTable, createColumns } from '@/components/ui/table';
import { EmptyState } from '@/components/ui/empty-state';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import type { ClientUsage } from '@/app-layer/usecases/client-usage';
import type { UsageInsights } from '@/app-layer/usecases/usage-insights';

/**
 * The tables of «Използване». Client half of the #493 console.
 *
 * Split from the page for the ordinary reason: `DataTable` is a client
 * primitive and the gate is a server concern. The page decides WHO may see
 * this; this file decides what it looks like.
 */
export function UsageConsoleClient({ insights }: { insights: UsageInsights }) {
    const t = useTranslations('admin.usage');
    const { formatDateTime } = useDateFormat();

    const farmColumns = useMemo(
        () =>
            createColumns<UsageInsights['byFarm'][number]>([
                {
                    id: 'farm',
                    header: t('colFarm'),
                    cell: ({ row }) => (
                        <span className="text-sm text-content-default">{row.original.tenantName}</span>
                    ),
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'events',
                    header: t('colEvents'),
                    cell: ({ row }) => <span className="tabular-nums">{row.original.events}</span>,
                    meta: { mobileCard: { slot: 'meta' } },
                },
                {
                    id: 'people',
                    header: t('colPeople'),
                    cell: ({ row }) => <span className="tabular-nums">{row.original.distinctUsers}</span>,
                    meta: { mobileCard: { slot: 'meta' } },
                },
                {
                    id: 'lastSeen',
                    header: t('colLastSeen'),
                    cell: ({ row }) => formatDateTime(row.original.lastSeen),
                    meta: { mobileCard: { slot: 'meta' } },
                },
            ]),
        [t, formatDateTime],
    );

    const nameColumns = (label: string, showSurface: boolean) =>
        createColumns<UsageInsights['byScreen'][number]>([
            {
                id: 'name',
                header: label,
                cell: ({ row }) =>
                    showSurface ? (
                        <span className="text-sm text-content-default">{row.original.surface}</span>
                    ) : (
                        /*
                         * The event NAME as stored, monospaced and untranslated.
                         * These are the frozen vocabulary values the iOS enum also
                         * uses, so a superuser comparing this page against a client
                         * bug report needs the literal token, not a rendering of it.
                         */
                        <span className="font-mono text-xs text-content-default">{row.original.name}</span>
                    ),
                meta: { mobileCard: { slot: 'title' } },
            },
            {
                id: 'events',
                header: t('colEvents'),
                cell: ({ row }) => <span className="tabular-nums">{row.original.events}</span>,
                meta: { mobileCard: { slot: 'meta' } },
            },
            {
                id: 'people',
                header: t('colPeople'),
                cell: ({ row }) => <span className="tabular-nums">{row.original.distinctUsers}</span>,
                meta: { mobileCard: { slot: 'meta' } },
            },
        ]);

    if (insights.totalEvents === 0) {
        return (
            <EmptyState
                size="sm"
                variant="no-records"
                title={t('noData')}
                /*
                 * Two causes, one appearance, and they want different actions:
                 * the flag is off and nothing is recording, or the flag is on
                 * and nobody used the product in this window. A count cannot
                 * tell them apart, so the copy names BOTH rather than guessing —
                 * an "it's off" message on a live deployment would send an
                 * operator to flip a switch that is already flipped.
                 */
                description={`${t('noDataDescription')} ${t('flagOff')}`}
            />
        );
    }

    return (
        <div className="space-y-section">
            <p className="text-sm text-content-muted">
                {t('totalEvents', { count: insights.totalEvents })}
            </p>

            <section className="space-y-default">
                <Heading level={2}>{t('byFarm')}</Heading>
                <DataTable
                    mobileFallback="card"
                    data-testid="usage-by-farm"
                    data={insights.byFarm}
                    columns={farmColumns}
                    getRowId={(r: UsageInsights['byFarm'][number]) => r.tenantId}
                />
            </section>

            <section className="space-y-default">
                <Heading level={2}>{t('byScreen')}</Heading>
                <DataTable
                    mobileFallback="card"
                    data-testid="usage-by-screen"
                    data={insights.byScreen}
                    columns={nameColumns(t('colScreen'), true)}
                    getRowId={(r: UsageInsights['byScreen'][number]) => r.surface ?? r.name}
                />
            </section>

            <section className="space-y-default">
                <Heading level={2}>{t('byAction')}</Heading>
                <DataTable
                    mobileFallback="card"
                    data-testid="usage-by-action"
                    data={insights.byAction}
                    columns={nameColumns(t('colAction'), false)}
                    getRowId={(r: UsageInsights['byAction'][number]) => r.name}
                />
            </section>
        </div>
    );
}

/**
 * Requests per app version and device, and the busiest parts of the API (#3865).
 *
 * Its own component because it reads a different source: `UsageConsoleClient`
 * shows nothing at all while telemetry is off, and these counters run anyway.
 */
export function ClientUsageTables({ usage }: { usage: ClientUsage }) {
    const t = useTranslations('admin.usage');

    const clientColumns = useMemo(() => {
        const clientName = (client: string) =>
            client === 'unknown' ? t('clientUnknown') : client === 'other' ? t('clientOther') : null;
        const deviceName = (device: string) =>
            device === 'mobile'
                ? t('deviceMobile')
                : device === 'desktop'
                  ? t('deviceDesktop')
                  : t('deviceUnknown');
        return createColumns<ClientUsage['byClient'][number]>([
            {
                id: 'client',
                header: t('colClient'),
                cell: ({ row }) =>
                    clientName(row.original.client) ?? (
                        // The token as sent, so it can be matched to a build.
                        <span className="font-mono text-content-default">{row.original.client}</span>
                    ),
                meta: { mobileCard: { slot: 'title' } },
            },
            {
                id: 'device',
                header: t('colDevice'),
                cell: ({ row }) => deviceName(row.original.device),
                meta: { mobileCard: { slot: 'meta' } },
            },
            {
                id: 'requests',
                header: t('colRequests'),
                cell: ({ row }) => <span className="tabular-nums">{row.original.requests}</span>,
                meta: { mobileCard: { slot: 'meta' } },
            },
        ]);
    }, [t]);

    const routeColumns = useMemo(
        () =>
            createColumns<ClientUsage['topRoutes'][number]>([
                {
                    id: 'route',
                    header: t('colRoute'),
                    cell: ({ row }) => (
                        <span className="font-mono text-content-default">
                            {row.original.method} {row.original.route}
                        </span>
                    ),
                    meta: { mobileCard: { slot: 'title' } },
                },
                {
                    id: 'requests',
                    header: t('colRequests'),
                    cell: ({ row }) => <span className="tabular-nums">{row.original.requests}</span>,
                    meta: { mobileCard: { slot: 'meta' } },
                },
            ]),
        [t],
    );

    return (
        <>
            <section className="space-y-default">
                <Explained title={<Heading level={2}>{t('clientsTitle')}</Heading>} name={t('clientsTitle')}>
                    {t('clientsIntro')}
                </Explained>
                {!usage.available ? (
                    // Said apart from "none": a counter that cannot be read is
                    // not a product nobody uses.
                    <p className="text-sm text-content-muted">{t('clientsUnavailable')}</p>
                ) : usage.totalRequests === 0 ? (
                    <p className="text-sm text-content-muted">{t('clientsNone')}</p>
                ) : (
                    <>
                        <p className="text-sm text-content-muted">
                            {t('clientsTotal', { days: usage.days, count: usage.totalRequests })}
                        </p>
                        <DataTable
                            mobileFallback="card"
                            data-testid="usage-by-client"
                            data={usage.byClient}
                            columns={clientColumns}
                            getRowId={(r: ClientUsage['byClient'][number]) => `${r.client}|${r.device}`}
                        />
                    </>
                )}
            </section>
            {usage.topRoutes.length > 0 && (
                <section className="space-y-default">
                    <Explained title={<Heading level={2}>{t('routesTitle')}</Heading>} name={t('routesTitle')}>
                        {t('routesIntro')}
                    </Explained>
                    <DataTable
                        mobileFallback="card"
                        data-testid="usage-by-route"
                        data={usage.topRoutes}
                        columns={routeColumns}
                        getRowId={(r: ClientUsage['topRoutes'][number]) => `${r.method} ${r.route}`}
                    />
                </section>
            )}
        </>
    );
}
