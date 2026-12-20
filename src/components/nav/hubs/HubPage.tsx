import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { getTenantCtx } from '@/app-layer/context';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { prisma } from '@/lib/prisma';
import { effectiveTrialLayout, type HubId } from '@/lib/nav/hub-trial';
import { Heading } from '@/components/ui/typography';
import { NavTrialCard } from '@/components/nav/NavTrialCard';
import { HubLauncher } from './HubLauncher';

/**
 * One Layout-B hub page (ADR 0003) — a LAUNCHER: large links to the screens
 * the hub holds, filtered against the caller's gated nav. It embeds none of
 * them; the trial compares where things live, not new screens.
 *
 * `notFound()` when `nav.hub-trial` is off for the caller, matching the API's
 * `assertFeatureEnabled`, so a hub URL in a browser history cannot outlive the
 * trial as a half-surface. The tenant context is resolved to authenticate and
 * to resolve the flag per person.
 */
export async function HubPage({ tenantSlug, hub }: { tenantSlug: string; hub: HubId }) {
    const ctx = await getTenantCtx({ tenantSlug });
    if (!(await isFeatureEnabled('nav.hub-trial', ctx.userId))) notFound();

    const t = await getTranslations('hubNav');

    // Профил carries the layout switch, so a cohort member can swap layouts
    // from inside Layout B without hunting for a setting.
    const layout =
        hub === 'profile'
            ? effectiveTrialLayout(
                  (
                      await prisma.user.findUnique({
                          where: { id: ctx.userId },
                          select: { navTrialLayout: true },
                      })
                  )?.navTrialLayout,
              )
            : null;

    const introKey = `${hub}Intro` as const;

    return (
        <div className="w-full max-w-xl space-y-section">
            <div className="space-y-1">
                <Heading level={1}>{t(hub)}</Heading>
                <p className="text-sm text-content-muted">{t(introKey)}</p>
            </div>
            <HubLauncher hub={hub} />
            {layout && <NavTrialCard initialLayout={layout} />}
        </div>
    );
}
