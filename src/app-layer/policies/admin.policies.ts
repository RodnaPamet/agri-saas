/**
 * Admin Policies — Capability Boundaries for Tenant Administration
 *
 * Single source of truth for all admin action authorization.
 * All admin actions require the ADMIN role via ctx.permissions.canAdmin.
 *
 * @module policies/admin
 */
import type { Role } from '@prisma/client';
import { RequestContext } from '../types';
import { assertCanAdmin } from './common';
import { codedForbidden, forbidden } from '@/lib/errors/types';
import { permissionsExceeding, type PermissionSet } from '@/lib/permissions';

/**
 * Asserts the user can manage tenant members (invite, deactivate, remove).
 */
export function assertCanManageMembers(ctx: RequestContext): void {
    assertCanAdmin(ctx);
}

/**
 * Asserts the user can change roles for tenant members.
 */
export function assertCanChangeRoles(ctx: RequestContext): void {
    assertCanAdmin(ctx);
}

/**
 * Asserts the user can view tenant admin settings.
 */
export function assertCanViewAdminSettings(ctx: RequestContext): void {
    assertCanAdmin(ctx);
}

/**
 * Asserts the user can configure SSO identity providers.
 */
export function assertCanConfigureSSO(ctx: RequestContext): void {
    assertCanAdmin(ctx);
}

/**
 * Asserts the user can manage SCIM provisioning tokens.
 */
export function assertCanManageSCIM(ctx: RequestContext): void {
    assertCanAdmin(ctx);
}

// ─── Grants ───

/**
 * What the caller would be handing out that they do not hold themselves.
 *
 * `current` is what the recipient already has: keeping it is not a grant, so
 * a change that only NARROWS somebody is never refused for a key the caller
 * happens to lack.
 */
export function permissionsBeyondGrantor(
    ctx: RequestContext,
    granted: PermissionSet,
    current?: PermissionSet,
): string[] {
    const over = permissionsExceeding(granted, ctx.appPermissions);
    if (!current || over.length === 0) return over;
    const widened = new Set(permissionsExceeding(granted, current));
    return over.filter((key) => widened.has(key));
}

/**
 * Nobody gives away what they do not have.
 *
 * ONE rule for every way this product hands permissions to somebody: writing
 * or assigning a custom role, clearing one (the member falls back to their
 * built-in role), setting a built-in role, inviting with one, and minting an
 * API key. `admin.members` and `admin.manage` gate those verbs, and a custom
 * role may carry them with everything else withheld — so without the bound,
 * holding either would amount to holding all of it.
 */
export function assertMayGrant(
    ctx: RequestContext,
    granted: PermissionSet,
    current?: PermissionSet,
): void {
    const over = permissionsBeyondGrantor(ctx, granted, current);
    if (over.length > 0) {
        const permissions = over.join(', ');
        throw codedForbidden(
            'GRANT_EXCEEDS_OWN_PERMISSIONS',
            `You cannot grant permissions you do not hold: ${permissions}`,
            { permissions },
        );
    }
}

/**
 * An OWNER's membership is another OWNER's to touch: demote, deactivate,
 * remove or restore. ADMIN is strictly inferior, so `admin.members` alone is
 * not enough. The database trigger only keeps the LAST owner in place; this is
 * what holds while there are two.
 */
export function mayTouchMembership(ctx: RequestContext, role: Role): boolean {
    return role !== 'OWNER' || ctx.appPermissions.admin.owner_management;
}

export function assertMayTouchMembership(ctx: RequestContext, role: Role): void {
    if (!mayTouchMembership(ctx, role)) {
        throw codedForbidden(
            'OWNER_MANAGEMENT_REQUIRED',
            'Only OWNERs can modify an OWNER membership.',
        );
    }
}

// ─── Safety Invariants ───

/**
 * Prevents an admin from demoting themselves below ADMIN,
 * which would lock them out of admin functions.
 */
export function assertNotSelfDemotion(ctx: RequestContext, targetUserId: string, newRole: string): void {
    if (ctx.userId === targetUserId && newRole !== 'ADMIN') {
        throw forbidden('Cannot demote yourself. Ask another admin to change your role.');
    }
}

/**
 * Prevents an admin from deactivating their own membership.
 */
export function assertNotSelfDeactivation(ctx: RequestContext, targetUserId: string): void {
    if (ctx.userId === targetUserId) {
        throw forbidden('Cannot deactivate your own membership. Ask another admin.');
    }
}
