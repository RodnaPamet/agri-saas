/**
 * EI-3 — Entra group → IC-role enforcement at sign-in.
 *
 * EI-1 puts the user's AAD groups on the token; EI-2 stores the per-tenant
 * group → role mappings. EI-3 is where they meet: at every `microsoft-entra-id`
 * sign-in we resolve the user's groups against the mappings of EVERY farm they
 * belong to and
 *   1. **sync** the role of their EXISTING active membership to the mapped role
 *      (an UPDATE — never a join; membership creation stays on the Epic 1 paths
 *      so the no-auto-join invariant is untouched), and
 *   2. **record the group gate's verdict** — when `enforceGroupGate` is on and
 *      the user matches no mapped group, `TenantMembership.entraGateDeniedAt` is
 *      set, and cleared again once they match. `entra-gate.ts` enforces it for
 *      that farm alone, however the person signs in.
 *
 * OWNER is immune to both: a misconfigured mapping must never demote or lock out
 * a tenant owner (ownership is manually managed, and the last-OWNER guard would
 * reject a demotion anyway). Group sync only ever *raises/sets* a role to a
 * matched mapping — it never demotes a user who matches nothing (use the gate to
 * deny access, or remove the membership manually).
 *
 * A sync that LOWERS the role also clears the custom role: permissions come from
 * the custom role when there is one, so leaving it would change the label and
 * nothing else.
 *
 * Runs inside the NextAuth `jwt` callback, which uses the privileged Prisma
 * client (RLS `superuser_bypass`), so reads/writes go direct — consistent with
 * `applyMembershipClaims`, which runs after it and reads the result. Every query still filters by `tenantId` explicitly.
 */
import type { Role } from '@prisma/client';
import prisma from '@/lib/prisma';
import { appendAuditEntry } from '@/lib/audit';
import { edgeLogger } from '@/lib/observability/edge-logger';
import { recordEntraRoleSync } from '@/lib/observability/metrics';
import { resolveRoleFromGroups } from './entra-role-mapping';
import { ROLE_ORDER } from '@/lib/tenant-context';
import { parseEntraConfig } from '@/app-layer/schemas/entra-provider.schemas';

export interface EntraRoleSyncResult {
    /** The role the active-tenant membership should carry after sync (or null). */
    effectiveRole: Role | null;
    /** True when an actual role UPDATE was written. */
    changed: boolean;
    /** True when `enforceGroupGate` denied access (no mapped group matched). */
    gateDenied: boolean;
}

const NO_OP: EntraRoleSyncResult = { effectiveRole: null, changed: false, gateDenied: false };

/** Minimal Prisma surface used here — lets tests inject a mock. */
export interface EntraSyncDb {
    tenantIdentityProvider: { findFirst: (args: unknown) => Promise<{ configJson: unknown } | null> };
    tenantEntraGroupMapping: {
        findMany: (args: unknown) => Promise<Array<{ aadGroupId: string; role: Role; priority: number }>>;
    };
    tenantMembership: {
        findFirst: (args: unknown) => Promise<{
            id: string;
            role: Role;
            customRoleId: string | null;
            entraGateDeniedAt: Date | null;
        } | null>;
        update: (args: unknown) => Promise<unknown>;
    };
}

/**
 * Resolve + apply the user's Entra-group-driven role for one tenant. Pure of
 * NextAuth — takes ids + the resolved group list, returns the decision. Records
 * exactly one `auth.entra.role_sync` metric.
 */
export async function syncEntraMembershipRole(
    input: { userId: string; tenantId: string; aadGroups: readonly string[] },
    deps: { db?: EntraSyncDb } = {},
): Promise<EntraRoleSyncResult> {
    const db = (deps.db ?? prisma) as EntraSyncDb;
    const { userId, tenantId, aadGroups } = input;

    const mappings = await db.tenantEntraGroupMapping.findMany({
        where: { tenantId },
        select: { aadGroupId: true, role: true, priority: true },
    });
    if (mappings.length === 0) {
        recordEntraRoleSync({ outcome: 'no_mappings' });
        return NO_OP;
    }

    const membership = await db.tenantMembership.findFirst({
        where: { userId, tenantId, status: 'ACTIVE' },
        select: { id: true, role: true, customRoleId: true, entraGateDeniedAt: true },
    });

    // OWNER is immune — never demoted, never gate-locked-out.
    if (membership?.role === 'OWNER') {
        recordEntraRoleSync({ outcome: 'owner_immune' });
        return { effectiveRole: 'OWNER', changed: false, gateDenied: false };
    }

    const { role: mappedRole, matchedGroupIds } = resolveRoleFromGroups(aadGroups, mappings);

    // Gate: enforceGroupGate on + no mapped group matched → deny access.
    const provider = await db.tenantIdentityProvider.findFirst({
        where: { tenantId, type: 'ENTRA_ID' },
        select: { configJson: true },
    });
    const config = parseEntraConfig(provider?.configJson);
    if (config?.enforceGroupGate && matchedGroupIds.length === 0) {
        recordEntraRoleSync({ outcome: 'gate_denied' });
        edgeLogger.warn('Entra group gate denied sign-in', {
            component: 'entra',
            tenantId,
            reason: 'no_mapped_group',
        });
        if (membership) {
            await db.tenantMembership.update({
                where: { id: membership.id },
                data: { entraGateDeniedAt: new Date() },
            });
        }
        return { effectiveRole: null, changed: false, gateDenied: true };
    }

    // Matched, or the farm has no gate: an earlier refusal is over.
    if (membership?.entraGateDeniedAt) {
        await db.tenantMembership.update({
            where: { id: membership.id },
            data: { entraGateDeniedAt: null },
        });
    }

    if (!mappedRole) {
        recordEntraRoleSync({ outcome: 'no_match' });
        return NO_OP;
    }
    if (!membership) {
        // A role mapped, but there's no membership to sync. Membership creation
        // deliberately stays on the Epic 1 paths (invite / SSO-JIT / SCIM).
        recordEntraRoleSync({ outcome: 'no_membership' });
        return { effectiveRole: mappedRole, changed: false, gateDenied: false };
    }
    if (membership.role === mappedRole) {
        recordEntraRoleSync({ outcome: 'unchanged' });
        return { effectiveRole: mappedRole, changed: false, gateDenied: false };
    }

    const clearsCustomRole =
        membership.customRoleId !== null && ROLE_ORDER[mappedRole] < ROLE_ORDER[membership.role];
    await db.tenantMembership.update({
        where: { id: membership.id },
        data: { role: mappedRole, ...(clearsCustomRole ? { customRoleId: null } : {}) },
    });
    recordEntraRoleSync({ outcome: 'synced' });

    try {
        await appendAuditEntry({
            tenantId,
            userId,
            actorType: 'SYSTEM',
            entity: 'TenantMembership',
            entityId: membership.id,
            action: 'MEMBER_ROLE_CHANGED',
            details: `Entra group sync: role ${membership.role} → ${mappedRole}`,
            detailsJson: {
                category: 'access',
                summary: 'Membership role synced from Entra group mapping',
                targetUserId: userId,
                before: { role: membership.role, customRoleId: membership.customRoleId },
                after: {
                    role: mappedRole,
                    customRoleId: clearsCustomRole ? null : membership.customRoleId,
                },
                source: 'entra_group_sync',
                matchedGroupIds,
            },
        });
    } catch (err) {
        // Audit failure must never block sign-in — the role change is committed.
        edgeLogger.error('Entra role-sync audit failed', {
            component: 'entra',
            tenantId,
            error: err instanceof Error ? err.message : String(err),
        });
    }

    return { effectiveRole: mappedRole, changed: true, gateDenied: false };
}

/**
 * Run the sync for every farm the person belongs to that maps Entra groups.
 *
 * Each farm on its own: one farm's failure must not decide another's, and a
 * farm that could not be checked keeps the verdict it had. Never throws, because
 * a sync problem must not stop a sign-in.
 */
export async function syncEntraMembershipsAtSignIn(input: {
    userId: string;
    aadGroups: readonly string[];
}): Promise<void> {
    try {
        const farms = await prisma.tenantMembership.findMany({
            where: {
                userId: input.userId,
                status: 'ACTIVE',
                tenant: { deletedAt: null, entraGroupMappings: { some: {} } },
            },
            select: { tenantId: true },
        });
        for (const { tenantId } of farms) {
            try {
                await syncEntraMembershipRole({ ...input, tenantId });
            } catch (err) {
                reportSyncFailure(err, tenantId);
            }
        }
    } catch (err) {
        reportSyncFailure(err);
    }
}

function reportSyncFailure(err: unknown, tenantId?: string): void {
    edgeLogger.error('Entra group role-sync failed', {
        component: 'entra',
        tenantId,
        error: err instanceof Error ? err.message : String(err),
    });
}
