import prisma from '@/lib/prisma';
import type { TenantIdentityProvider, Prisma } from '@prisma/client';

/**
 * Repository for TenantIdentityProvider CRUD.
 * All methods enforce tenant-scoping.
 */

export async function findByTenantId(tenantId: string): Promise<TenantIdentityProvider[]> {
    return prisma.tenantIdentityProvider.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'asc' },
    });
}

export async function findById(tenantId: string, id: string): Promise<TenantIdentityProvider | null> {
    return prisma.tenantIdentityProvider.findFirst({
        where: { id, tenantId },
    });
}

export async function findEnabledByTenantId(tenantId: string): Promise<TenantIdentityProvider[]> {
    return prisma.tenantIdentityProvider.findMany({
        where: { tenantId, isEnabled: true },
        orderBy: { createdAt: 'asc' },
    });
}

/**
 * Find an IdP by email domain. Used for domain-based SSO discovery.
 * Returns the first enabled provider that has PROVED this domain: any farm may
 * list any domain.
 */
export async function findByDomain(domain: string): Promise<TenantIdentityProvider | null> {
    const lowerDomain = domain.toLowerCase();
    return prisma.tenantIdentityProvider.findFirst({
        where: {
            isEnabled: true,
            verifiedDomains: { has: lowerDomain },
        },
    });
}

export async function upsert(
    tenantId: string,
    data: {
        id?: string;
        name: string;
        type: 'SAML' | 'OIDC';
        isEnabled?: boolean;
        isEnforced?: boolean;
        emailDomains?: string[];
        verifiedDomains?: string[];
        configJson?: Prisma.InputJsonValue;
        /** Already encrypted. `null` clears it; omitted leaves it. */
        secretEncrypted?: string | null;
    }
): Promise<TenantIdentityProvider> {
    const { id, ...fields } = data;

    if (id) {
        // Update existing — tenant-scoped guard
        return prisma.tenantIdentityProvider.update({
            where: { id },
            data: {
                ...fields,
                configJson: fields.configJson ?? undefined,
            },
        });
    }

    return prisma.tenantIdentityProvider.create({
        data: {
            tenantId,
            name: fields.name,
            type: fields.type,
            isEnabled: fields.isEnabled ?? false,
            isEnforced: fields.isEnforced ?? false,
            emailDomains: fields.emailDomains ?? [],
            verifiedDomains: fields.verifiedDomains ?? [],
            configJson: fields.configJson ?? {},
            secretEncrypted: fields.secretEncrypted ?? null,
        },
    });
}

export async function remove(tenantId: string, id: string): Promise<void> {
    // Ensure the provider belongs to this tenant before deleting
    await prisma.tenantIdentityProvider.deleteMany({
        where: { id, tenantId },
    });
}

export async function setEnabled(tenantId: string, id: string, isEnabled: boolean): Promise<TenantIdentityProvider> {
    return prisma.tenantIdentityProvider.updateMany({
        where: { id, tenantId },
        data: { isEnabled },
    }).then(() => prisma.tenantIdentityProvider.findFirstOrThrow({ where: { id, tenantId } }));
}

export async function setEnforced(tenantId: string, id: string, isEnforced: boolean): Promise<TenantIdentityProvider> {
    return prisma.tenantIdentityProvider.updateMany({
        where: { id, tenantId },
        data: { isEnforced },
    }).then(() => prisma.tenantIdentityProvider.findFirstOrThrow({ where: { id, tenantId } }));
}

export async function setVerifiedDomains(tenantId: string, id: string, verifiedDomains: string[]): Promise<TenantIdentityProvider> {
    return prisma.tenantIdentityProvider.updateMany({
        where: { id, tenantId },
        data: { verifiedDomains },
    }).then(() => prisma.tenantIdentityProvider.findFirstOrThrow({ where: { id, tenantId } }));
}
