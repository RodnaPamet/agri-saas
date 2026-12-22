import prisma from '@/lib/prisma';
import type { UserIdentityLink } from '@prisma/client';

/**
 * Repository for UserIdentityLink — maps external IdP identities to local users.
 */

/**
 * Find an existing identity link by provider + external subject.
 * This is the primary lookup during SSO callback.
 */
export async function findByProviderAndSubject(
    providerId: string,
    externalSubject: string
): Promise<UserIdentityLink | null> {
    return prisma.userIdentityLink.findUnique({
        where: {
            providerId_externalSubject: {
                providerId,
                externalSubject,
            },
        },
    });
}

/**
 * Find an existing identity link for a user on a specific provider.
 */
export async function findByUserAndProvider(
    userId: string,
    providerId: string
): Promise<UserIdentityLink | null> {
    return prisma.userIdentityLink.findUnique({
        where: {
            userId_providerId: {
                userId,
                providerId,
            },
        },
    });
}

/**
 * List a user's identity links in one tenant.
 */
export async function findByUserId(tenantId: string, userId: string): Promise<UserIdentityLink[]> {
    return prisma.userIdentityLink.findMany({
        where: { tenantId, userId },
        orderBy: { createdAt: 'asc' },
    });
}

/**
 * Create a new identity link between a local user and an external IdP identity.
 */
export async function linkIdentity(data: {
    userId: string;
    tenantId: string;
    providerId: string;
    externalSubject: string;
    emailAtLinkTime: string;
    /**
     * Deterministic HMAC of `emailAtLinkTime` (HKDF-derived). Required —
     * the schema's NOT NULL constraint depends on it. Callers compute
     * via `hashForLookup` from `@/lib/security/encryption`.
     */
    emailAtLinkTimeHash: string;
}): Promise<UserIdentityLink> {
    return prisma.userIdentityLink.create({
        data: {
            userId: data.userId,
            tenantId: data.tenantId,
            providerId: data.providerId,
            externalSubject: data.externalSubject,
            emailAtLinkTime: data.emailAtLinkTime,
            emailAtLinkTimeHash: data.emailAtLinkTimeHash,
            lastLoginAt: new Date(),
        },
    });
}

/**
 * Remove an identity link.
 */
export async function unlinkIdentity(tenantId: string, userId: string, providerId: string): Promise<void> {
    await prisma.userIdentityLink.deleteMany({
        where: { tenantId, userId, providerId },
    });
}

/**
 * Update the last login timestamp for an identity link.
 */
export async function updateLastLogin(id: string): Promise<void> {
    await prisma.userIdentityLink.update({
        where: { id },
        data: { lastLoginAt: new Date() },
    });
}
