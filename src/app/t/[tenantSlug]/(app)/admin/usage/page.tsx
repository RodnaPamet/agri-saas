import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';

import { getTenantCtx } from '@/app-layer/context';
import { isPlatformTenant } from '@/lib/auth/platform-support';
import { getClientUsage } from '@/app-layer/usecases/client-usage';
import { getUsageInsights } from '@/app-layer/usecases/usage-insights';
import { USAGE_EVENT_RETENTION_DAYS } from '@/app-layer/telemetry/usage-events';
import { getDsaRecipientSummary } from '@/app-layer/usecases/dsa-recipients';
import { Heading } from '@/components/ui/typography';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Explained } from '@/components/ui/explained';
import { ClientUsageTables, UsageConsoleClient } from './UsageConsoleClient';

/**
 * Platform-support console — «Използване», the #493 usage view.
 *
 * Owner, 2026-11-01: *"our server, per account"*, with a view per farm and per
 * screen. This is it.
 *
 * `notFound()` rather than a forbidden page, matching `admin/market-prices` and
 * `admin/promotions`: from any other tenant's perspective this console does not
 * exist, and an "access denied" screen would confirm there is a surface worth
 * going to look for — one that reports on every farm.
 *
 * ## It counts; it does not reconstruct
 *
 * Aggregates and nothing else. No per-user timeline, no event list, no
 * way to ask what a named person did on Tuesday. `distinctUsers` is a COUNT,
 * never a list of ids. The same table could answer that question and this page
 * deliberately cannot — a per-farm usage report is an operational tool, and a
 * per-person activity log is surveillance. That restraint is the product
 * decision, not an incompleteness to be filled in later.
 *
 * ## No API route
 *
 * Nothing else needs this data, and an endpoint would be a second surface to
 * gate. The page is the consumer; the client half below only renders.
 */
export default async function UsageAdminPage({
    params,
    searchParams,
}: {
    params: Promise<{ tenantSlug: string }>;
    searchParams: Promise<{ days?: string }>;
}) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });

    if (!isPlatformTenant(tenantSlug) || !ctx.permissions.canAdmin) notFound();

    const { days: rawDays } = await searchParams;
    const t = await getTranslations('admin.usage');
    const [insights, dsa, clientUsage] = await Promise.all([
        getUsageInsights({ days: Number(rawDays ?? 30) }),
        getDsaRecipientSummary(),
        getClientUsage(),
    ]);

    return (
        <div className="space-y-section">
            <PageBreadcrumbs
                items={[
                    { label: t('breadcrumbDashboard'), href: `/t/${tenantSlug}/dashboard` },
                    { label: t('breadcrumbAdmin'), href: `/t/${tenantSlug}/admin` },
                    { label: t('breadcrumbUsage') },
                ]}
            />
            <header className="space-y-tight">
                <Explained title={<Heading level={1}>{t('title')}</Heading>} name={t('title')}>
                    {t('windowNote', { retention: USAGE_EVENT_RETENTION_DAYS })}
                </Explained>
                <p className="text-sm text-content-muted">{t('subtitle', { days: insights.days })}</p>
            </header>
            <UsageConsoleClient insights={insights} />
            <ClientUsageTables usage={clientUsage} />
            {/* DSA Art 24(3) (#3703): the recorded monthly figures and, once six
                exist, their average — the number to give a Digital Services
                Coordinator who asks. Counts only, like the rest of the page. */}
            <section className="space-y-default" aria-labelledby="dsa-recipients-heading">
                <Explained
                    title={<Heading level={2} id="dsa-recipients-heading">{t('dsaTitle')}</Heading>}
                    name={t('dsaTitle')}
                >
                    {t('dsaIntro')}
                </Explained>
                {dsa.average !== null ? (
                    <p className="font-[560]">{t('dsaAverage', { average: dsa.average })}</p>
                ) : (
                    <p className="text-sm text-content-muted">
                        {t('dsaMissing', { have: dsa.months.length, need: dsa.monthsRequired })}
                    </p>
                )}
                {dsa.months.length === 0 ? (
                    <p className="text-sm text-content-muted">{t('dsaNone')}</p>
                ) : (
                    <ul className="space-y-tight text-sm">
                        {dsa.months.map((m) => (
                            <li key={m.month}>{t('dsaMonthRow', { month: m.month, count: m.activeRecipients })}</li>
                        ))}
                    </ul>
                )}
            </section>
        </div>
    );
}
