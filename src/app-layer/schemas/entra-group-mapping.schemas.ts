/**
 * EI-2 — Zod schemas for `TenantEntraGroupMapping` (Entra security-group → IC
 * role).
 *
 * OWNER is intentionally NOT a mappable target: tenant ownership carries
 * `admin.tenant_lifecycle` + `admin.owner_management` and the last-OWNER guard,
 * so it must stay manually granted. ADMIN *is* permitted because a mapping is
 * deliberately configured by an existing admin (unlike SSO-JIT, which clamps to
 * READER|EDITOR because no human vets the assignment).
 */
// The EXTENDED zod — `schema-openapi-zod-import`, once #3080 registers these
// bodies. Same runtime zod; `.openapi()` is the only addition.
import { z } from '@/lib/openapi/zod';

/** The roles an Entra group may map to (every Role except OWNER). */
export const ENTRA_MAPPABLE_ROLES = ['ADMIN', 'EDITOR', 'READER', 'AUDITOR'] as const;
export type EntraMappableRole = (typeof ENTRA_MAPPABLE_ROLES)[number];

export const EntraGroupMappingCreateSchema = z
    .object({
        /** Entra security-group object id (GUID). */
        aadGroupId: z.string().uuid().openapi({
            description:
                "The Entra security group's object id. A GUID, not a display name — "
                + 'the name is cosmetic and may change in the directory without the '
                + 'mapping breaking.',
            example: '7f1a6c4e-9b2d-4e3a-8c51-2d0f4b7a9e13',
        }),
        /** Cached Graph display name — admin-UI cosmetics only. */
        aadGroupName: z.string().trim().min(1).max(256).optional().openapi({
            description:
                'Cached Graph display name, for the admin UI only. Nothing resolves a '
                + 'mapping by it, and it is not refreshed from the directory.',
        }),
        role: z.enum(ENTRA_MAPPABLE_ROLES).openapi({
            description:
                'The tenant role a member of this group receives. **OWNER and '
                + 'MECHANISATOR are deliberately absent**: ownership is not grantable '
                + 'by a group claim from somebody else\'s directory, and MECHANISATOR '
                + 'is a confined operator persona that is never an SSO-mappable target.',
        }),
        /** Higher wins when a user matches several mappings. */
        priority: z.number().int().min(0).max(1000).default(0).openapi({
            description:
                'Higher wins when a user belongs to several mapped groups. Defaults to '
                + '0, so adding a second mapping at the default leaves the tie to be '
                + 'broken by `createdAt` ascending.',
            example: 100,
        }),
    })
    .openapi('EntraGroupMappingCreateRequest');

export const EntraGroupMappingUpdateSchema = z
    .object({
        aadGroupName: z.string().trim().min(1).max(256).optional(),
        role: z.enum(ENTRA_MAPPABLE_ROLES).optional(),
        priority: z.number().int().min(0).max(1000).optional(),
    })
    .refine((v) => v.role !== undefined || v.priority !== undefined || v.aadGroupName !== undefined, {
        message: 'At least one field must be provided',
    })
    .openapi('EntraGroupMappingUpdateRequest', {
        description:
            'At least one of the three. `aadGroupId` is NOT updatable — a mapping '
            + 'names one directory group for its life; point at a different group by '
            + 'deleting this mapping and creating another.',
    });

export type EntraGroupMappingCreate = z.infer<typeof EntraGroupMappingCreateSchema>;
export type EntraGroupMappingUpdate = z.infer<typeof EntraGroupMappingUpdateSchema>;
