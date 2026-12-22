/**
 * Who platform staff ARE: the ACTIVE OWNERs and ADMINs of the platform tenant
 * (`PLATFORM_TENANT_SLUG`).
 *
 * One spelling, shared by every job that mails staff: the referral-lead alert
 * (P10.5) and the launch rollback (P11.8). Owner ruling 2026-12-21: the
 * rollback goes to "the same recipients as the referral-lead alert", and two
 * copies of a recipient query are how they stop being the same.
 *
 * `null` when no platform tenant is configured, so a caller can say so in its
 * log rather than silently mailing nobody.
 */
import { env } from '@/env';
import prisma from '@/lib/prisma';

/** A platform tenant has a handful of staff; this bounds a misconfiguration. */
export const MAX_PLATFORM_STAFF = 20;

export async function platformStaff() {
    const slug = env.PLATFORM_TENANT_SLUG?.trim();
    if (!slug) return null;
    const staff = await prisma.tenantMembership.findMany({
        where: {
            status: 'ACTIVE',
            role: { in: ['OWNER', 'ADMIN'] },
            tenant: { slug, deletedAt: null },
            // Never an erased account (its sole-owner row stays ACTIVE).
            user: { pseudonymisedAt: null },
        },
        take: MAX_PLATFORM_STAFF,
        select: { tenantId: true, userId: true, user: { select: { email: true, uiLanguage: true } } },
    });
    return { slug, staff };
}
