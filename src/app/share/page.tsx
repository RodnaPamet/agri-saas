/**
 * `/share` — where Android's share sheet lands (P11.5, #1202).
 *
 * `public/sw.js` answers the manifest's `share_target` POST on the device and
 * 303s here. A share arrives with NO farm — Android knows nothing about farms
 * — and every destination needs one (a channel post is
 * made AS a farm), so this page's only job
 * is choosing one:
 *
 *   - signed out → the middleware sends the person to `/login?next=/share`;
 *     the share waits in the worker's stash and is still there afterwards;
 *   - one farm   → straight on to `/t/{slug}/share`;
 *   - several    → pick one. It is not read here: it stays in the stash
 *     until the farm's page takes it.
 *
 * Behind `pwa.app-integration`, resolved for this person. Off, it renders
 * `<ShareUnavailable>` — «Тази функция още не е налична» and a way back —
 * rather than a 404, because the manifest is static and the share sheet lists
 * Agrent for everybody (owner ruling 2026-12-21). The flag gates where a share
 * LANDS.
 *
 * The farm list comes from the database, not the JWT, for the `/tenants`
 * reason: the JWT list is capped, and a farm missing here could not be chosen.
 */
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { auth } from '@/auth';
import { ShareUnavailable } from '@/components/pwa/ShareUnavailable';
import { Heading } from '@/components/ui/typography';
import { farmsHeldByEntraGate } from '@/lib/auth/entra-gate';
import { redirectIfSuspended } from '@/lib/auth/suspension-page';
import { isFeatureEnabled } from '@/lib/feature-flags';
import prisma from '@/lib/prisma';

export const dynamic = 'force-dynamic';

/** The landing states the worker and the fallback route can report. */
const STATES = new Set(['empty', 'failed', 'lost', 'unsupported']);

export default async function SharePage({
    searchParams,
}: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    const session = await auth();
    if (!session?.user?.id) redirect('/login?next=%2Fshare');
    if (session.user.accessPending === true) redirect('/access-key?next=%2Fshare');
    await redirectIfSuspended(session.user.id);

    // Off for this person: a polite page with a way back, not a 404 — Android
    // lists Agrent in its share sheet whatever the flag says (owner, 2026-12-21).
    if (!(await isFeatureEnabled('pwa.app-integration', session.user.id))) {
        return <ShareUnavailable backHref="/tenants" />;
    }

    const sp = await searchParams;
    const state = typeof sp.state === 'string' && STATES.has(sp.state) ? sp.state : null;
    const suffix = state ? `?state=${state}` : '';

    const memberships = await prisma.tenantMembership.findMany({
        where: { userId: session.user.id, status: 'ACTIVE', tenant: { deletedAt: null } },
        orderBy: { createdAt: 'asc' },
        take: 100,
        select: {
            tenantId: true,
            role: true,
            entraGateDeniedAt: true,
            tenant: { select: { slug: true, name: true } },
        },
    });
    // A farm whose Entra group gate holds this person out cannot take a share.
    const held = await farmsHeldByEntraGate(memberships);
    const rows = memberships.filter((m) => !held.has(m.tenantId));

    if (rows.length === 0) redirect('/no-tenant');
    if (rows.length === 1) redirect(`/t/${rows[0].tenant.slug}/share${suffix}`);

    const t = await getTranslations('pwa.share');
    return (
        <main className="min-h-screen bg-bg-default flex items-center justify-center p-4">
            <div className="max-w-lg w-full space-y-section">
                <div className="text-center space-y-tight">
                    <Heading level={1}>{t('pickFarmTitle')}</Heading>
                    <p className="text-content-muted">{t('pickFarmSubtitle')}</p>
                </div>
                <ul className="flex flex-col gap-compact" id="share-farm-list">
                    {rows.map(({ tenant }) => (
                        <li key={tenant.slug}>
                            <a
                                href={`/t/${tenant.slug}/share${suffix}`}
                                className="flex items-center justify-between rounded-lg border border-border-subtle bg-bg-default px-5 py-4 hover:bg-bg-muted/50 transition-colors"
                            >
                                <span className="font-medium text-content-default">
                                    {tenant.name || tenant.slug}
                                </span>
                            </a>
                        </li>
                    ))}
                </ul>
            </div>
        </main>
    );
}
