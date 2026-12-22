/**
 * Tenant configuration — module gating, the admin overview, and custom roles
 * (#3080).
 *
 * Five paths, eight operations, all at `admin.manage`. Three things here are
 * contract and one is a defect documented rather than hidden.
 *
 * ── `PUT /admin/modules` IS BROKEN, and the spec says so (#3339) ──
 *
 * Its enum admits SEVEN module keys; `ALL_MODULES` has NINE. `GRAIN` and
 * `EXCHANGE` cannot be expressed. The write REPLACES the stored list, and a
 * farm with no settings row has every module on by default — so the admin
 * page's own default payload is a 400, and the only payload the route accepts
 * is one that switches the grain surface (38 gate sites) and the marketplace
 * (15) off, with no way to switch them back on.
 *
 * Measured on production: zero `TenantModuleSettings` rows, so no farm is
 * affected today. The operation is documented with the refusal described,
 * because a client reading a spec that promised nine values would write code
 * that 400s.
 *
 * ── Three of the seven keys gate nothing ──
 *
 * `AUTOMATION`, `PROCESSES` and `AI` have zero `assertModuleEnabled` /
 * `isModuleAvailable` / `availableModules` sites. Turning `AI` off does not
 * stop the assistant answering or spending against the tenant's token cap.
 * Also #3339.
 *
 * ── A custom role cannot exceed the person who made it ──
 *
 * `assertWithinGrantorPermissions` compares the requested permissions against
 * `ctx.appPermissions` — the caller's EFFECTIVE set, not their enum role — so
 * the limit holds transitively: a role granted through a custom role cannot
 * be used to mint a stronger one. That is the privilege-escalation guard on
 * this surface, and it answers 403 naming the permissions it refused.
 *
 * ── Deleting a role silently re-permissions its holders ──
 *
 * Both delete paths clear `customRoleId` on every affected membership, so
 * everybody holding the role falls back to their enum role — which may be
 * narrower OR wider than the custom role was. The two paths report it
 * differently: the single delete returns `membersCleared`, while the bulk
 * route returns only a count of ROLES and leaves the number of affected
 * people in the audit trail alone.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import {
    UpdateModulesSchema,
    CreateCustomRoleSchema,
    UpdateCustomRoleSchema,
    BulkDeleteCustomRoleSchema,
} from '@/app-layer/schemas/tenant-config.schemas';
import { codedErrorResponses, op } from './helpers';

const TAGS = ['Admin'];

const MANAGE_403 =
    '`admin.manage` is required; denials also write an `AUTHZ_DENIED` audit '
    + 'row (Epic C.1).';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm being configured.' }),
});

const RoleParams = TenantParams.extend({
    roleId: z.string().openapi({ description: 'The custom-role id.' }),
});

const ModuleKey = z.enum([
    'JOURNAL',
    'INVENTORY',
    'PLANNING',
    'CERTIFICATION',
    'AI',
    'GRAIN',
    'EXCHANGE',
]);

const ModuleSettingsSchema = z
    .object({
        enabledModules: z.array(ModuleKey).openapi({
            description:
                'The farm\'s effective set. With no stored row this is ALL nine — the '
                + 'documented backward-compatible default, so an empty-ish farm reads '
                + 'as fully enabled rather than fully disabled.',
        }),
        customized: z.boolean().openapi({
            description:
                'Whether a `TenantModuleSettings` row exists at all. `false` means '
                + '`enabledModules` is the default rather than a choice — which is the '
                + 'only way to tell "everything on because nobody chose" from '
                + '"everything on because somebody chose it".',
        }),
        allModules: z.array(ModuleKey).openapi({
            description:
                'The full nine-value vocabulary, echoed so a client can render the '
                + 'switches without hardcoding it. **Note it is wider than what the '
                + 'PUT accepts** (#3339) — sending everything you read back here is a '
                + '400.',
        }),
    })
    .openapi('TenantModuleSettings');

const CustomRoleSchema = z
    .object({
        id: z.string(),
        tenantId: z.string(),
        name: z.string(),
        description: z.string().nullable(),
        baseRole: z.enum(['ADMIN', 'EDITOR', 'AUDITOR', 'READER']),
        permissionsJson: z.record(z.string(), z.record(z.string(), z.boolean())).openapi({
            description: 'Overrides on top of `baseRole`, as `{ area: { action: boolean } }`.',
        }),
        isActive: z.boolean().optional().openapi({
            description:
                'Deletion is a soft delete, so a deleted role may still be present '
                + 'with this false rather than absent.',
        }),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
        _count: z
            .object({ memberships: z.number().int() })
            .optional()
            .openapi({
                description:
                    'How many memberships hold this role — present on the LIST read '
                    + 'only. This is the number of people who silently fall back to '
                    + 'their enum role if the role is deleted, so it is the figure to '
                    + 'show in a delete confirmation.',
            }),
    })
    .openapi('CustomRole');

export function registerTenantConfigPaths(registry: OpenAPIRegistry): void {
    // ─── Modules ───────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/modules',
        operationId: 'getTenantModules',
        summary: "Which modules the farm has enabled",
        description:
            'Returns the effective set, whether it is a stored choice, and the full '
            + 'vocabulary.\n\n'
            + 'A farm with no stored row has **every** module enabled — read '
            + '`customized` to tell a default from a decision.\n\n'
            + 'Three of the keys gate nothing: `AUTOMATION`, `PROCESSES` and `AI` '
            + 'have no enforcement sites at all, so their presence or absence here '
            + 'changes no behaviour (#3339).',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: "The farm's module settings.",
            schema: ModuleSettingsSchema,
        },
        extraResponses: codedErrorResponses({ 403: MANAGE_403 }),
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/admin/modules',
        operationId: 'setTenantModules',
        summary: 'Replace the enabled-module set',
        description:
            '**This operation is defective; see #3339 before calling it.**\n\n'
            + 'It REPLACES the stored list — anything omitted is switched off — and '
            + 'its enum admits only SEVEN of the nine keys the GET returns. `GRAIN` '
            + 'and `EXCHANGE` cannot be sent.\n\n'
            + 'Because a farm with no row has all nine on, the admin page sends all '
            + 'nine and receives a **400**. The only payload this route accepts is '
            + 'one omitting those two, which switches off the grain surface and the '
            + 'marketplace — 38 and 15 enforcement sites respectively — and there is '
            + 'then no way to switch them back on through this API.\n\n'
            + 'No farm is affected today: production holds zero '
            + '`TenantModuleSettings` rows, so every farm is still on the '
            + 'all-modules default.\n\n'
            + 'The usecase additionally drops unknown keys and dedupes as '
            + 'defence-in-depth for non-HTTP callers, and audits '
            + '`TENANT_MODULES_UPDATED`.',
        tags: TAGS,
        params: TenantParams,
        body: UpdateModulesSchema,
        success: {
            status: 200,
            description: 'The stored set, after replacement.',
            schema: z
                .object({ enabledModules: z.array(ModuleKey) })
                .openapi('TenantModulesUpdated'),
        },
        extraResponses: codedErrorResponses({
            400:
                '`enabledModules` contains a value outside the seven this route '
                + 'accepts — which includes `GRAIN` and `EXCHANGE`, i.e. the default '
                + 'state of every farm (#3339).',
            403: MANAGE_403,
        }),
    });

    // ─── The admin overview ────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/settings',
        operationId: 'getTenantAdminSettings',
        summary: 'Admin overview of the farm',
        description:
            'One read backing the admin landing screen: the farm\'s identity, '
            + 'membership counts by status, how many invites are outstanding, the '
            + 'configured identity providers, and the security policy.\n\n'
            + '**READ-ONLY — there is no PUT on this path.** The things it reports '
            + 'are written elsewhere: the MFA policy at '
            + '`/security/mfa/policy`, modules at `/admin/modules`, providers at '
            + '`/sso/entra`. A client must not treat this as a settings form.\n\n'
            + '`security` falls back to `{ mfaPolicy: "DISABLED", '
            + 'sessionMaxAgeMinutes: null }` when the farm has no security row, so '
            + '"never configured" and "deliberately disabled" read alike — the same '
            + 'ambiguity the policy route has.\n\n'
            + '`members` counts only the three statuses it names; a status outside '
            + 'them would be in `total` and in none of the others.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The overview.',
            schema: z
                .object({
                    tenant: z
                        .object({
                            id: z.string(),
                            name: z.string(),
                            slug: z.string(),
                            industry: z.string().nullable(),
                            createdAt: z.string().datetime(),
                        })
                        .nullable()
                        .openapi({
                            description:
                                'Nullable because the lookup is a `findUnique` that is '
                                + 'not asserted — in practice the tenant resolver has '
                                + 'already proved it exists.',
                        }),
                    members: z
                        .object({
                            active: z.number().int(),
                            invited: z.number().int(),
                            deactivated: z.number().int(),
                            total: z.number().int().openapi({
                                description:
                                    'Every membership row, so it may exceed the three '
                                    + 'named counts combined.',
                            }),
                        })
                        .openapi({ description: 'Membership counts by status.' }),
                    pendingInvites: z.number().int().openapi({
                        description:
                            'Invites neither accepted, revoked, nor expired — so an '
                            + 'expired invite is not counted and not surfaced here.',
                    }),
                    identityProviders: z.array(z.unknown()).openapi({
                        description:
                            'The farm\'s `TenantIdentityProvider` rows. Note that the '
                            + 'SAML and OIDC surfaces are dormant behind '
                            + '`auth.tenant-sso`, so a provider listed here may be '
                            + 'unusable; Entra is not behind that flag.',
                    }),
                    security: z
                        .object({
                            mfaPolicy: z.enum(['DISABLED', 'OPTIONAL', 'REQUIRED']),
                            sessionMaxAgeMinutes: z.number().int().nullable(),
                        })
                        .openapi({ description: 'Defaults when no row exists — see above.' }),
                })
                .openapi('TenantAdminSettings'),
        },
        extraResponses: codedErrorResponses({ 403: MANAGE_403 }),
    });

    // ─── Custom roles ──────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/roles',
        operationId: 'listCustomRoles',
        summary: "The farm's custom roles",
        description:
            'Each row carries `_count.memberships` — how many people hold it. That '
            + 'is the number who silently fall back to their enum role if it is '
            + 'deleted, so it belongs in a delete confirmation.\n\n'
            + 'This read is the only one that includes that count; it is absent from '
            + 'the create, update and delete responses.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'The custom roles, with holder counts.',
            schema: z.array(CustomRoleSchema),
        },
        extraResponses: codedErrorResponses({ 403: MANAGE_403 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/roles',
        operationId: 'createCustomRole',
        summary: 'Create a custom role',
        description:
            '**You cannot grant a permission you do not hold.** The requested '
            + '`permissionsJson` is compared against `ctx.appPermissions` — the '
            + 'caller\'s EFFECTIVE set rather than their enum role — so the limit '
            + 'holds transitively and a role granted through a custom role cannot be '
            + 'used to mint a stronger one. Exceeding it is a **403** that names the '
            + 'permissions refused.\n\n'
            + '`baseRole` is the four-value set: OWNER and MECHANISATOR are '
            + 'deliberately not available, ownership not being grantable by '
            + 'configuration and MECHANISATOR being confined by middleware rather '
            + 'than by a permission set.\n\n'
            + '**A duplicate name is a 400, not a 409** — unusual for this API, and '
            + 'stated because a client switching on 409 to mean "collision" will '
            + 'miss it.',
        tags: TAGS,
        params: TenantParams,
        body: CreateCustomRoleSchema,
        success: {
            status: 201,
            description: 'The created role.',
            schema: CustomRoleSchema,
        },
        extraResponses: codedErrorResponses({
            400:
                'A blank or over-long name, a name already used on this farm, an '
                + 'invalid `baseRole`, or permission keys outside the vocabulary — '
                + 'the message names them.',
            403:
                `${MANAGE_403} Also \`GRANT_EXCEEDS_OWN_PERMISSIONS\` when the role would `
                + 'grant more than the caller holds; `params.permissions` names what.',
        }),
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/admin/roles/{roleId}',
        operationId: 'updateCustomRole',
        summary: 'Change a custom role',
        description:
            'A partial update; **an empty body is a 400** ("No fields to update") '
            + 'rather than a 200 that changed nothing.\n\n'
            + 'The grantor limit applies to `permissionsJson` and `baseRole` here exactly as on '
            + 'create, so an admin cannot widen an existing role past their own '
            + 'permissions.\n\n'
            + 'Changing `baseRole` changes what holders fall back to if the role is '
            + 'later deleted, and changing `permissionsJson` re-permissions every '
            + 'holder immediately — `appPermissions` is resolved per request from '
            + 'the role, not cached on the session.',
        tags: TAGS,
        params: RoleParams,
        body: UpdateCustomRoleSchema,
        success: {
            status: 200,
            description: 'The updated role.',
            schema: CustomRoleSchema,
        },
        extraResponses: codedErrorResponses({
            400:
                'No fields supplied, a name that collides, an invalid `baseRole`, or '
                + 'permission keys outside the vocabulary.',
            403: `${MANAGE_403} Also the grantor limit, as on create.`,
            404: 'No such custom role on this farm.',
        }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/admin/roles/{roleId}',
        operationId: 'deleteCustomRole',
        summary: 'Delete a custom role',
        description:
            'A SOFT delete, and **it re-permissions people.** Every membership '
            + 'holding the role has its `customRoleId` cleared, so each holder falls '
            + 'back to their enum role on their next request — which may be narrower '
            + 'or wider than the custom role was. Where it would give them more than '
            + 'the caller holds, the delete is refused with '
            + '`GRANT_EXCEEDS_OWN_PERMISSIONS`.\n\n'
            + '**The response tells you how many** — `membersCleared` — which the '
            + 'BULK route deliberately does not, so prefer this path when the count '
            + 'matters. `_count.memberships` on the list read is the same figure '
            + 'before the fact, for a confirmation dialog.\n\n'
            + 'Soft delete means the row survives with `isActive: false` rather than '
            + 'disappearing, and `deleted` below is that row.',
        tags: TAGS,
        params: RoleParams,
        success: {
            status: 200,
            description: 'The soft-deleted role and the number of holders reassigned.',
            schema: z
                .object({
                    deleted: CustomRoleSchema.openapi({
                        description: 'The row, now `isActive: false`.',
                    }),
                    membersCleared: z.number().int().openapi({
                        description:
                            'Memberships whose `customRoleId` was cleared, i.e. people '
                            + 'who just fell back to their enum role. May be 0.',
                    }),
                })
                .openapi('CustomRoleDeleted'),
        },
        extraResponses: codedErrorResponses({
            403: MANAGE_403,
            404: 'No such custom role on this farm.',
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/roles/bulk/delete',
        operationId: 'bulkDeleteCustomRoles',
        summary: 'Delete up to 100 custom roles',
        description:
            'A POST rather than a DELETE because it carries a body, matching the '
            + 'other `bulk/delete` routes on this API.\n\n'
            + '**Tolerant:** an id already deleted or belonging to another farm is '
            + 'skipped, not refused, and so is a role the single DELETE would refuse '
            + 'under the grantor limit. `{ "deleted": 0 }` is a success meaning none of '
            + 'them needed deleting, and is indistinguishable from none of them '
            + 'being real.\n\n'
            + '`deleted` counts ROLES, not the people affected — and unlike the '
            + 'single-role DELETE, which returns `membersCleared`, this route does '
            + 'not report how many holders were re-permissioned. Each role audits '
            + 'its own reassigned-member count, so that number exists only in the '
            + 'audit trail. If it matters to the operator, delete one at a time.',
        tags: TAGS,
        params: TenantParams,
        body: BulkDeleteCustomRoleSchema,
        success: {
            status: 200,
            description: 'How many roles were deleted by this call.',
            schema: z
                .object({ deleted: z.number().int() })
                .openapi('CustomRoleBulkDeleteResult'),
        },
        extraResponses: codedErrorResponses({
            400: 'Fewer than 1 or more than 100 ids, or an empty id in the array.',
            403: MANAGE_403,
        }),
    });
}
