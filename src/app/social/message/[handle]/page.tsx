/**
 * `/social/message/{handle}` — where «Пиши» on a farm's public page leads
 * (#3861).
 *
 * The public page is the same for everybody and reads no session, so it cannot
 * say who is looking, whether the farm is their own, or which of their farms
 * they would write from. This page can: it is signed-in only, and the
 * middleware sends a visitor through `/login?next=…` and back here.
 *
 * It opens NOTHING by itself. Arriving is a GET that a link preview or a
 * prefetch can make too; the conversation is opened by pressing «Пиши»
 * (`MessageFarmButton`).
 *
 * A farm that is not published gets the sentence the button gives for the same
 * refusal, so this page tells nobody more than the button does.
 */
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { ownFarmHandles } from '@/app-layer/usecases/direct-messages';
import { readPublicFarmProfile } from '@/app-layer/usecases/public-farm-profile';
import { auth } from '@/auth';
import { MessageFarmForm } from '@/components/messaging/MessageFarmForm';
import { Heading } from '@/components/ui/typography';
import { farmsHeldByEntraGate } from '@/lib/auth/entra-gate';
import { redirectIfSuspended } from '@/lib/auth/suspension-page';
import { isFeatureEnabled } from '@/lib/feature-flags';
import prisma from '@/lib/prisma';

export const dynamic = 'force-dynamic';

const LINK = 'inline-flex min-h-11 items-center text-sm text-content-muted underline underline-offset-2';

export default async function MessageFarmPage({ params }: { params: Promise<{ handle: string }> }) {
    const { handle } = await params;
    const session = await auth();
    if (!session?.user?.id) {
        redirect(`/login?next=${encodeURIComponent(`/social/message/${encodeURIComponent(handle)}`)}`);
    }
    const userId = session.user.id;
    await redirectIfSuspended(userId);

    if (!(await isFeatureEnabled('social.direct-messages', userId))) notFound();

    // The farms this person can write from. The machine-operator persona is
    // kept off the social surfaces, so a farm held only as one is not offered.
    const memberships = await prisma.tenantMembership.findMany({
        where: {
            userId,
            status: 'ACTIVE',
            role: { not: 'MECHANISATOR' },
            tenant: { deletedAt: null },
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
        select: {
            tenantId: true,
            role: true,
            entraGateDeniedAt: true,
            tenant: { select: { slug: true, name: true } },
        },
    });
    const held = await farmsHeldByEntraGate(memberships);
    const farms = memberships
        .filter((m) => !held.has(m.tenantId))
        .map((m) => ({ slug: m.tenant.slug, name: m.tenant.name || m.tenant.slug }));
    if (farms.length === 0) redirect('/no-tenant');

    const profile = await readPublicFarmProfile(handle);
    const own = profile !== null && (await ownFarmHandles(userId)).includes(profile.handle);

    const t = await getTranslations('messageFarm');
    return (
        <main className="flex min-h-screen items-center justify-center bg-bg-default p-4">
            <div className="w-full max-w-lg space-y-section">
                {profile === null ? (
                    <>
                        <Heading level={1}>{t('failed')}</Heading>
                        {/* No menu here, and the installed app has no browser bar. */}
                        <a href="/tenants" className={LINK}>
                            {(await getTranslations('pwa.share'))('back')}
                        </a>
                    </>
                ) : (
                    <>
                        <div className="space-y-tight">
                            <Heading level={1} className="break-words">
                                {own ? profile.displayName : t('writeTo', { farm: profile.displayName })}
                            </Heading>
                            <p className="text-content-muted">{own ? t('ownFarm') : t('explain')}</p>
                        </div>
                        {own ? null : <MessageFarmForm handle={profile.handle} farms={farms} />}
                        <a
                            href={`/f/${encodeURIComponent(profile.handle)}`}
                            className={LINK}
                        >
                            {t('backToFarm')}
                        </a>
                    </>
                )}
            </div>
        </main>
    );
}
