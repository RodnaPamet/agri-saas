/**
 * The caller's own bottom-bar trial layout (ADR 0003).
 *
 * Self-service and account-level, mirroring `channel-digest.ts`: it acts on
 * the authenticated user id only. The column is on `User` because the web and
 * the phone must agree on which layout is under test.
 *
 * It never touches `bottomTabOrder`. That is the property that lets the
 * `nav.hub-trial` flag flip either way without losing anybody's saved
 * arrangement, so this module selects and writes one column and nothing else.
 */
import { prisma } from '@/lib/prisma';
import { z } from 'zod';
import { NAV_TRIAL_LAYOUTS, type NavTrialLayout } from '@/lib/nav/hub-trial';

/**
 * `{ layout: 'USAGE' | 'HUBS' }`, key REQUIRED — `channel-digest`'s reasoning:
 * a misspelled key must be a 400, never a 200 that writes nothing. Not strict,
 * so a newer client's extra field is ignored rather than refused.
 */
export const NavTrialLayoutSchema = z.object({
    layout: z.enum(NAV_TRIAL_LAYOUTS),
});

/** Persist the caller's own choice. */
export async function updateOwnNavTrialLayout(
    userId: string,
    layout: NavTrialLayout,
): Promise<{ layout: NavTrialLayout }> {
    const updated = await prisma.user.update({
        where: { id: userId },
        data: { navTrialLayout: layout },
        select: { navTrialLayout: true },
    });
    return { layout: updated.navTrialLayout ?? layout };
}
