/**
 * SCIM 2.0 User Lifecycle Usecases
 *
 * Maps SCIM user operations to local User + TenantMembership lifecycle.
 *
 * ═══════════════════════════════════════════════════════════════════════
 * LIFECYCLE MAPPING
 * ═══════════════════════════════════════════════════════════════════════
 *
 * SCIM create → create User + TenantMembership (ACTIVE, READER by default)
 * SCIM get/list → read User + membership for tenant
 * SCIM patch/put → update User fields + membership active/inactive
 * SCIM deactivate (active=false) → set membership status=DEACTIVATED
 * SCIM activate (active=true) → set membership status=ACTIVE
 * SCIM delete → set membership status=DEACTIVATED (soft-delete)
 *
 * ═══════════════════════════════════════════════════════════════════════
 * ROLE MAPPING POLICY
 * ═══════════════════════════════════════════════════════════════════════
 *
 * By default, SCIM provisions users with READER role.
 *
 * Allowed SCIM-to-local role mappings (explicit allow-list):
 *   - "reader"  → READER (default)
 *   - "editor"  → EDITOR
 *   - "auditor" → AUDITOR
 *   - "admin"   → BLOCKED (never via SCIM — requires manual admin action)
 *
 * IdPs can set role via:
 *   PATCH { op: "replace", path: "roles", value: [{ value: "editor" }] }
 *   POST  { ..., "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": { "department": "editor" } }
 *
 * ═══════════════════════════════════════════════════════════════════════
 * SAFETY INVARIANTS
 * ═══════════════════════════════════════════════════════════════════════
 *
 * 1. SCIM NEVER creates or promotes to ADMIN
 * 2. Deactivation is reversible (status=DEACTIVATED, not hard-delete)
 * 3. All operations are tenant-scoped via ScimContext.tenantId
 * 4. Historical records (audit, evidence, tasks) remain intact after deprovisioning
 * 5. All mutations emit structured audit events (SCIM_USER_*)
 * 6. An OWNER is out of SCIM's reach: no role change, no deactivation
 * 7. A REMOVED membership does not exist here: it is neither read nor revived
 * 8. Every transition to ACTIVE counts against the farm's seats
 */
import { ScimAuthError } from '@/lib/scim/auth';
import { reachesBeyondTenant } from '@/lib/auth/tenant-reach';
import { assertWithinLimit } from '@/lib/billing/entitlements';
import type { PrismaTx } from '@/lib/db-context';
import { AppError } from '@/lib/errors/types';
import prisma from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { hashForLookup, hashForLookupCandidates } from '@/lib/security/encryption';
import type { ScimContext } from '@/lib/scim/auth';
import { SCIM_SCHEMAS, type ScimUser } from '@/lib/scim/types';
import { appendAuditEntry } from '@/lib/audit/audit-writer';

// ─── Constants ───────────────────────────────────────────────────────

const SCIM_DEFAULT_ROLE = 'READER' as const;

/**
 * Explicit allow-list for SCIM role mapping.
 * ADMIN is intentionally excluded — SCIM can never grant ADMIN.
 */
const SCIM_ROLE_MAP: Record<string, 'READER' | 'EDITOR' | 'AUDITOR'> = {
    reader: 'READER',
    editor: 'EDITOR',
    auditor: 'AUDITOR',
    // "admin" deliberately not mapped — blocked by design
};

// ─── Audit Helper ────────────────────────────────────────────────────

/**
 * Emit a structured SCIM audit event to the immutable audit log.
 * Uses actorType='SCIM' since SCIM operations have no user session.
 */
/**
 * `details` names people by `entityId` only. The provisioned address and name
 * are encrypted on `User`; writing them here would keep a readable copy that
 * no erasure can reach. `changes` lists FIELD names for the same reason.
 */
async function emitScimAudit(
    tenantId: string,
    action: string,
    entityId: string,
    details: Record<string, unknown>
): Promise<void> {
    try {
        await appendAuditEntry({
            tenantId,
            userId: null,
            actorType: 'SCIM',
            entity: 'TenantMembership',
            entityId,
            action,
            detailsJson: {
                category: 'scim_provisioning',
                schemaVersion: 1,
                ...details,
            },
        });
    } catch (err) {
        // Audit failures must never block SCIM provisioning
        logger.error('SCIM audit event failed', {
            component: 'scim', action, entityId,
            error: err instanceof Error ? err : new Error(String(err)),
        });
    }
}

// ─── Role Resolution ─────────────────────────────────────────────────

/**
 * Safely resolve a SCIM role value to a local Role enum.
 *
 * If the value is not in the allow-list (or is "admin"), returns
 * the default READER role and a warning flag.
 */
export function resolveScimRole(
    scimRoleValue?: string
): { role: 'READER' | 'EDITOR' | 'AUDITOR'; blocked: boolean; requestedRole?: string } {
    if (!scimRoleValue) return { role: SCIM_DEFAULT_ROLE, blocked: false };

    const normalized = scimRoleValue.toLowerCase().trim();
    const mapped = SCIM_ROLE_MAP[normalized];

    if (mapped) return { role: mapped, blocked: false };

    // Attempted to set an unmapped role (e.g. "admin") — block silently
    return {
        role: SCIM_DEFAULT_ROLE,
        blocked: true,
        requestedRole: scimRoleValue,
    };
}

// ─── Helpers ─────────────────────────────────────────────────────────

/**
 * Map a User + TenantMembership to a SCIM User resource.
 */
export function toScimUser(
    user: { id: string; email: string; name: string | null; createdAt: Date; updatedAt: Date },
    membership: { status: string; role?: string } | null,
    baseUrl: string
): ScimUser {
    const nameParts = (user.name || '').split(' ');
    return {
        schemas: [SCIM_SCHEMAS.User],
        id: user.id,
        userName: user.email,
        name: {
            formatted: user.name || undefined,
            givenName: nameParts[0] || undefined,
            familyName: nameParts.slice(1).join(' ') || undefined,
        },
        displayName: user.name || user.email,
        emails: [
            { value: user.email, type: 'work', primary: true },
        ],
        active: membership?.status === 'ACTIVE',
        meta: {
            resourceType: 'User',
            created: user.createdAt.toISOString(),
            lastModified: user.updatedAt.toISOString(),
            location: `${baseUrl}/api/scim/v2/Users/${user.id}`,
        },
    };
}

// ─── Membership changes ──────────────────────────────────────────────

/** The only roles SCIM may move a member OUT of. An allow-list, so a role
 *  added above or beside these is out of reach until somebody decides. A
 *  MECHANISATOR is absent on purpose: moving them to EDITOR would lift the
 *  operator confinement. */
const SCIM_MANAGED_ROLES: readonly string[] = ['READER', 'EDITOR', 'AUDITOR'];

interface MembershipChange {
    status?: 'ACTIVE' | 'DEACTIVATED';
    role?: 'READER' | 'EDITOR' | 'AUDITOR';
}

/**
 * The one place SCIM writes an existing membership.
 *
 * The row is read and written under one lock, so a promotion to OWNER landing
 * between the two cannot be undone by a sync that read the old role.
 *
 * An OWNER is refused rather than skipped: a SCIM token is minted by an ADMIN,
 * and the web keeps every change to an OWNER for an OWNER. A silent skip would
 * leave the identity provider reporting a deactivation that did not happen.
 */
async function applyMembershipChange(
    ctx: ScimContext,
    membershipId: string,
    change: MembershipChange,
): Promise<void> {
    await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "TenantMembership" WHERE "id" = ${membershipId} FOR UPDATE`;
        const current = await tx.tenantMembership.findUnique({
            where: { id: membershipId, tenantId: ctx.tenantId, status: { not: 'REMOVED' } },
            select: { role: true, status: true },
        });
        if (!current) throw new ScimAuthError('User not found', 404, '');

        const status = change.status !== current.status ? change.status : undefined;
        const role = change.role !== current.role ? change.role : undefined;
        if (!status && !role) return;

        if (current.role === 'OWNER') {
            throw new ScimAuthError(
                'An owner of this tenant cannot be changed through SCIM. Use the members screen.',
                403,
                'mutability',
            );
        }

        if (status === 'ACTIVE') await assertSeatForScim(ctx, tx);

        const applyRole = role && SCIM_MANAGED_ROLES.includes(current.role) ? role : undefined;
        if (!status && !applyRole) return;
        await tx.tenantMembership.update({
            where: { id: membershipId },
            data: {
                ...(status
                    ? { status, deactivatedAt: status === 'DEACTIVATED' ? new Date() : null }
                    : {}),
                ...(applyRole ? { role: applyRole } : {}),
            },
        });
    });
}

/** The seat limit, answered in SCIM's own error shape. The route turns any
 *  other error into a 500, which a provisioning client retries for ever. */
async function assertSeatForScim(ctx: ScimContext, tx: PrismaTx): Promise<void> {
    try {
        await assertWithinLimit({ tenantId: ctx.tenantId }, 'user', tx);
    } catch (err) {
        if (err instanceof AppError && err.code === 'PLAN_LIMIT_EXCEEDED') {
            throw new ScimAuthError(err.message, 403, 'tooMany');
        }
        throw err;
    }
}

// ─── List Users ──────────────────────────────────────────────────────

export async function scimListUsers(
    ctx: ScimContext,
    baseUrl: string,
    options: { startIndex?: number; count?: number; filter?: string } = {}
) {
    const { startIndex = 1, count = 100, filter } = options;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const memberWhere: any = {
        tenantId: ctx.tenantId,
        status: { in: ['ACTIVE', 'DEACTIVATED', 'INVITED'] },
    };

    let emailFilter: string | undefined;
    if (filter) {
        const match = filter.match(/userName\s+eq\s+"([^"]+)"/i);
        if (match) emailFilter = match[1].toLowerCase();
    }

    const memberships = await prisma.tenantMembership.findMany({
        where: memberWhere,
        include: {
            user: {
                select: { id: true, email: true, name: true, createdAt: true, updatedAt: true },
            },
        },
        skip: startIndex - 1,
        take: Math.min(count, 200),
        orderBy: { createdAt: 'asc' },
    });

    const filtered = emailFilter
        ? memberships.filter(m => m.user.email.toLowerCase() === emailFilter)
        : memberships;

    const total = emailFilter
        ? filtered.length
        : await prisma.tenantMembership.count({ where: memberWhere });

    const resources = filtered.map(m => toScimUser(m.user, m, baseUrl));

    return { resources, total, startIndex };
}

// ─── Get User ────────────────────────────────────────────────────────

export async function scimGetUser(ctx: ScimContext, userId: string, baseUrl: string) {
    const membership = await prisma.tenantMembership.findFirst({
        // Not REMOVED, as on every write below: somebody who left is no longer
        // this farm's to read, and their name and address are current.
        where: { tenantId: ctx.tenantId, userId, status: { not: 'REMOVED' } },
        include: {
            user: {
                select: { id: true, email: true, name: true, createdAt: true, updatedAt: true },
            },
        },
    });

    if (!membership) return null;

    return toScimUser(membership.user, membership, baseUrl);
}

// ─── Create User ─────────────────────────────────────────────────────

export interface ScimCreateUserInput {
    userName: string;
    name?: { givenName?: string; familyName?: string; formatted?: string };
    displayName?: string;
    active?: boolean;
    externalId?: string;
    roles?: Array<{ value: string }>;
}

export async function scimCreateUser(
    ctx: ScimContext,
    input: ScimCreateUserInput,
    baseUrl: string
): Promise<{ user: ScimUser; created: boolean }> {
    const email = input.userName.toLowerCase();
    const displayName = input.displayName
        || input.name?.formatted
        || [input.name?.givenName, input.name?.familyName].filter(Boolean).join(' ')
        || email.split('@')[0];

    // Resolve role from SCIM input (safe allow-list)
    const roleInput = input.roles?.[0]?.value;
    const { role, blocked, requestedRole } = resolveScimRole(roleInput);

    if (blocked) {
        logger.warn('SCIM role mapping blocked', {
            component: 'scim', requestedRole, assignedRole: role, email,
        });
    }

    logger.info('SCIM create user', { component: 'scim', email, tenantId: ctx.tenantId, role });

    // Check if user already exists
    const existingUser = await prisma.user.findFirst({
        where: { emailHash: { in: hashForLookupCandidates(email) } },
        select: { id: true, email: true, name: true, createdAt: true, updatedAt: true },
    });

    if (existingUser) {
        const existingMembership = await prisma.tenantMembership.findUnique({
            where: { tenantId_userId: { tenantId: ctx.tenantId, userId: existingUser.id } },
        });

        // A REMOVED row is somebody who left this farm (or was removed from
        // it). Bringing them back is the same act as adding a stranger, so it
        // takes the same refusal below rather than a silent reactivation.
        if (existingMembership && existingMembership.status !== 'REMOVED') {
            // ── Idempotent: already exists ──
            if (existingMembership.status === 'DEACTIVATED') {
                // Reactivate
                await applyMembershipChange(ctx, existingMembership.id, { status: 'ACTIVE' });

                await emitScimAudit(ctx.tenantId, 'SCIM_USER_REACTIVATED', existingUser.id, {
                    previousStatus: existingMembership.status, role: existingMembership.role,
                    tokenLabel: ctx.tokenLabel,
                });

                logger.info('SCIM reactivated existing user', { component: 'scim', userId: existingUser.id });
            }
            // Already active — return as-is (idempotent)
            return {
                user: toScimUser(existingUser, { status: 'ACTIVE' }, baseUrl),
                created: false,
            };
        }

        // The person has an account and is not (or no longer) in this farm.
        //
        // This used to CREATE an ACTIVE membership for them: an existing
        // person — who may own other farms — was joined to whatever tenant
        // minted the SCIM token, without being asked or told (#3197). SCIM
        // tokens are minted by a tenant ADMIN, and every self-serve sign-up is
        // the OWNER of its own farm, so "a membership row" was a thing any
        // stranger could manufacture; combined with a tenant-controlled SSO IdP
        // it was a sign-in as that person (#3196).
        //
        // Joining an existing account to a farm is the person's decision, and
        // this repo already has the mechanism that asks them: an invite. RFC
        // 7644 §3.3 gives a provisioning client a defined answer for "this
        // userName is taken" — 409 with scimType `uniqueness` — which IdP
        // connectors surface to their operator rather than retrying.
        logger.warn('SCIM create refused for an existing account', {
            component: 'scim', tenantId: ctx.tenantId, reason: 'existing_account',
        });
        await emitScimAudit(ctx.tenantId, 'SCIM_USER_CREATE_REFUSED', existingUser.id, {
            reason: 'existing_account', tokenLabel: ctx.tokenLabel,
        });
        throw new ScimAuthError(
            'A user with this userName already exists outside this tenant. Invite them from the members screen instead.',
            409,
            'uniqueness',
        );
    }

    // Create new user + membership in transaction
    const result = await prisma.$transaction(async (tx) => {
        // SCIM provisioning counts against the seat limit too (#3183); it
        // created ACTIVE memberships with no check at all.
        if (input.active !== false) {
            await assertSeatForScim(ctx, tx);
        }
        const newUser = await tx.user.create({
            data: { email, emailHash: hashForLookup(email), name: displayName },
        });

        const membership = await tx.tenantMembership.create({
            data: {
                tenantId: ctx.tenantId,
                userId: newUser.id,
                role,
                status: input.active === false ? 'DEACTIVATED' : 'ACTIVE',
            },
        });

        return { user: newUser, membership };
    });

    await emitScimAudit(ctx.tenantId, 'SCIM_USER_CREATED', result.user.id, {
        role, existingUser: false, tokenLabel: ctx.tokenLabel,
    });

    logger.info('SCIM created new user', { component: 'scim', userId: result.user.id, role });

    return {
        user: toScimUser(
            { ...result.user, createdAt: result.user.createdAt, updatedAt: result.user.updatedAt },
            result.membership,
            baseUrl
        ),
        created: true,
    };
}

// ─── Patch User ──────────────────────────────────────────────────────

export interface ScimPatchOperation {
    op: 'add' | 'remove' | 'replace';
    path?: string;
    value?: unknown;
}

export async function scimPatchUser(
    ctx: ScimContext,
    userId: string,
    operations: ScimPatchOperation[],
    baseUrl: string
): Promise<ScimUser | null> {
    // Not REMOVED: a removed person is outside this farm, and `active: true`
    // here would otherwise rejoin them without asking (#3197).
    const membership = await prisma.tenantMembership.findFirst({
        where: { tenantId: ctx.tenantId, userId, status: { not: 'REMOVED' } },
        include: { user: true },
    });

    if (!membership) return null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userUpdates: Record<string, any> = {};
    let statusUpdate: MembershipChange['status'];
    let roleUpdate: MembershipChange['role'];
    const changes: string[] = [];

    for (const op of operations) {
        if (op.op === 'replace' || op.op === 'add') {
            const path = op.path?.toLowerCase();

            if (path === 'active') {
                statusUpdate = op.value === true || op.value === 'true' ? 'ACTIVE' : 'DEACTIVATED';
                changes.push(`active=${statusUpdate}`);
            } else if (path === 'displayname' || path === 'name.formatted') {
                userUpdates.name = String(op.value);
                changes.push('displayName');
            } else if (path === 'name.givenname') {
                const currentParts = (membership.user.name || '').split(' ');
                currentParts[0] = String(op.value);
                userUpdates.name = currentParts.join(' ');
                changes.push('givenName');
            } else if (path === 'name.familyname') {
                const currentParts = (membership.user.name || '').split(' ');
                if (currentParts.length > 1) {
                    currentParts[currentParts.length - 1] = String(op.value);
                } else {
                    currentParts.push(String(op.value));
                }
                userUpdates.name = currentParts.join(' ');
                changes.push('familyName');
            } else if (path === 'roles') {
                // Role mapping from SCIM — safe allow-list
                const roles = op.value as Array<{ value: string }>;
                if (Array.isArray(roles) && roles.length > 0) {
                    const { role, blocked, requestedRole } = resolveScimRole(roles[0].value);
                    if (blocked) {
                        logger.warn('SCIM role mapping blocked in PATCH', {
                            component: 'scim', requestedRole, userId,
                        });
                        changes.push(`role_blocked=${requestedRole}`);
                    } else {
                        roleUpdate = role;
                        changes.push(`role=${role}`);
                    }
                }
            } else if (!path) {
                // Root-level replace
                const val = op.value as Record<string, unknown> | undefined;
                if (val) {
                    if ('active' in val) {
                        statusUpdate = val.active === true || val.active === 'true' ? 'ACTIVE' : 'DEACTIVATED';
                        changes.push(`active=${statusUpdate}`);
                    }
                    if ('displayName' in val) {
                        userUpdates.name = String(val.displayName);
                        changes.push('displayName');
                    }
                    if ('name' in val && typeof val.name === 'object') {
                        const n = val.name as Record<string, string>;
                        userUpdates.name = [n.givenName, n.familyName].filter(Boolean).join(' ') || n.formatted;
                        changes.push('name');
                    }
                }
            }
        }
    }

    // First, because it can refuse: a refused request then changes nothing.
    await applyMembershipChange(ctx, membership.id, { status: statusUpdate, role: roleUpdate });

    // Apply user profile updates — only to a person this tenant wholly governs.
    // `User.name` is platform-wide: it is the name every other farm, channel
    // and conversation shows, so a SCIM token from one farm must not rename a
    // person who belongs to others (#3197).
    if (Object.keys(userUpdates).length > 0 && !(await reachesBeyondTenant(userId, ctx.tenantId))) {
        await prisma.user.update({
            where: { id: userId },
            data: userUpdates,
        });
    }

    // Determine audit event type
    const auditAction = statusUpdate === 'DEACTIVATED'
        ? 'SCIM_USER_DEACTIVATED'
        : 'SCIM_USER_UPDATED';

    await emitScimAudit(ctx.tenantId, auditAction, userId, {
        changes,
        previousStatus: membership.status,
        newStatus: statusUpdate || membership.status,
        tokenLabel: ctx.tokenLabel,
    });

    logger.info('SCIM patched user', {
        component: 'scim', userId, changes,
    });

    return scimGetUser(ctx, userId, baseUrl);
}

// ─── Put User (full replace) ─────────────────────────────────────────

export async function scimPutUser(
    ctx: ScimContext,
    userId: string,
    input: ScimCreateUserInput,
    baseUrl: string
): Promise<ScimUser | null> {
    const membership = await prisma.tenantMembership.findFirst({
        where: { tenantId: ctx.tenantId, userId, status: { not: 'REMOVED' } },
    });

    if (!membership) return null;

    const displayName = input.displayName
        || input.name?.formatted
        || [input.name?.givenName, input.name?.familyName].filter(Boolean).join(' ')
        || input.userName.split('@')[0];

    const newStatus = input.active === false ? 'DEACTIVATED' : 'ACTIVE';
    const requested = input.roles?.[0]?.value ? resolveScimRole(input.roles[0].value) : null;
    await applyMembershipChange(ctx, membership.id, {
        status: newStatus,
        role: requested && !requested.blocked ? requested.role : undefined,
    });

    // See the PATCH path: the platform-wide name is this tenant's to set only
    // when the person's access is wholly inside it (#3197).
    if (!(await reachesBeyondTenant(userId, ctx.tenantId))) {
        await prisma.user.update({
            where: { id: userId },
            data: { name: displayName },
        });
    }

    const auditAction = newStatus === 'DEACTIVATED' ? 'SCIM_USER_DEACTIVATED' : 'SCIM_USER_UPDATED';
    await emitScimAudit(ctx.tenantId, auditAction, userId, {
        active: input.active, previousStatus: membership.status,
        tokenLabel: ctx.tokenLabel,
    });

    return scimGetUser(ctx, userId, baseUrl);
}

// ─── Delete User (soft-delete via deactivation) ──────────────────────

export async function scimDeleteUser(ctx: ScimContext, userId: string): Promise<boolean> {
    const membership = await prisma.tenantMembership.findFirst({
        // Not REMOVED: writing DEACTIVATED over it would make a person who left
        // eligible for `active: true` again, without asking them (#3197).
        where: { tenantId: ctx.tenantId, userId, status: { not: 'REMOVED' } },
    });

    if (!membership) return false;

    await applyMembershipChange(ctx, membership.id, { status: 'DEACTIVATED' });

    await emitScimAudit(ctx.tenantId, 'SCIM_USER_DEACTIVATED', userId, {
        previousStatus: membership.status,
        method: 'DELETE',
        tokenLabel: ctx.tokenLabel,
    });

    logger.info('SCIM deactivated user', { component: 'scim', userId, tenantId: ctx.tenantId });
    return true;
}
