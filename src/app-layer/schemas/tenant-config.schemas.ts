/**
 * Request bodies for tenant configuration — module gating and custom roles
 * (#3080).
 *
 * Moved here from the three routes that declared them inline, which
 * `request-body-declared-once` requires: it caps dual declarations at ZERO,
 * so a schema cannot live in a route and be referenced from the spec at once.
 *
 * The EXTENDED zod per `schema-openapi-zod-import`, since everything here
 * calls `.openapi()`.
 */
import { z } from '@/lib/openapi/zod';

/**
 * The four roles a custom role may be BASED on.
 *
 * **OWNER and MECHANISATOR are absent, and both absences are deliberate** —
 * the same pair the Entra group mappings exclude, for the same two reasons:
 * ownership is not grantable by configuration, and MECHANISATOR is a confined
 * operator persona whose real confinement is the middleware lockdown rather
 * than a permission set, so basing a custom role on it would widen it.
 */
const BaseRole = z.enum(['ADMIN', 'EDITOR', 'AUDITOR', 'READER']);

/**
 * A nested permission map, `{ area: { action: boolean } }`.
 *
 * Deliberately NOT an exhaustive shape. The areas and actions are the
 * `PermissionSet` vocabulary, validated by the usecase so an unknown key is a
 * 400 that NAMES it; declaring them here would be a second copy of that
 * vocabulary and the two would drift.
 */
const PermissionsJson = z.record(z.string(), z.record(z.string(), z.boolean()));

export const UpdateModulesSchema = z
    .object({
        enabledModules: z
            .array(
                z.enum([
                    'JOURNAL',
                    'INVENTORY',
                    'PLANNING',
                    'CERTIFICATION',
                    'AUTOMATION',
                    'PROCESSES',
                    'AI',
                ]),
            )
            .openapi({
                description:
                    'The COMPLETE enabled set — this replaces the stored list rather '
                    + 'than merging into it, so anything omitted is switched off.\n\n'
                    + '**This enum is SEVEN values and `ALL_MODULES` is NINE: `GRAIN` '
                    + 'and `EXCHANGE` cannot be expressed here (#3339).** Because the '
                    + 'write replaces, and because a farm with no settings row has '
                    + 'ALL modules on by default, the admin page\'s own default '
                    + 'payload is refused with a 400 — and the only payload this '
                    + 'accepts is one that switches both of those modules off, with '
                    + 'no way to switch them back on. Do not call this route until '
                    + '#3339 is fixed.',
            }),
    })
    .strip()
    .openapi('TenantModulesUpdateRequest');

export const CreateCustomRoleSchema = z
    .object({
        name: z.string().min(1).max(100).openapi({
            description: 'Unique within the farm. A collision is a 400, not a 409.',
        }),
        description: z.string().max(500).optional().nullable(),
        baseRole: BaseRole.openapi({
            description:
                'The enum role this custom role starts from, and the role a member '
                + 'falls back to if it is ever deleted. OWNER and MECHANISATOR are '
                + 'not available — see the module docblock.',
        }),
        permissionsJson: PermissionsJson.openapi({
            description:
                'Overrides on top of `baseRole`. **You cannot grant a permission you '
                + 'do not hold** — the usecase compares against the caller\'s '
                + 'EFFECTIVE set (`ctx.appPermissions`), so the limit holds '
                + 'transitively and a role granted through a custom role cannot be '
                + 'used to mint a stronger one. Exceeding it is a 403 naming the '
                + 'permissions.',
        }),
    })
    .openapi('CustomRoleCreateRequest');

export const UpdateCustomRoleSchema = z
    .object({
        name: z.string().min(1).max(100).optional(),
        description: z.string().max(500).optional().nullable(),
        baseRole: BaseRole.optional(),
        permissionsJson: PermissionsJson.optional(),
    })
    .openapi('CustomRoleUpdateRequest', {
        description:
            'A partial update. **An empty body is a 400** ("No fields to update") '
            + 'rather than a 200 that changed nothing.',
    });

export const BulkDeleteCustomRoleSchema = z
    .object({
        roleIds: z.array(z.string().min(1)).min(1).max(100).openapi({
            description:
                'Between 1 and 100 role ids. Ids that are already deleted or belong '
                + 'to another farm are SKIPPED rather than refused — the response '
                + 'counts only what was actually deleted.',
        }),
    })
    .openapi('CustomRoleBulkDeleteRequest');
