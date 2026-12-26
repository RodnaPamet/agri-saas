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
import { SPEAK_MAX_CHARACTERS } from '@/lib/speech/limits';
import { AI_VOICE_NAMES } from '@/lib/speech/voices';
import { ModuleKey } from '@prisma/client';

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

/** One part of an answer to be read aloud, spelled out as it is said. */
export const SpeakAnswerSchema = z.object({ text: z.string().trim().min(1).max(SPEAK_MAX_CHARACTERS) }).strict();

/** The farm's voice switches (#3902): `enabled` is dictation, `aiVoice` the spoken answers, `voice` whose voice. */
export const UpdateVoiceSettingsSchema = z
    .object({ enabled: z.boolean().optional(), aiVoice: z.boolean().optional(), voice: z.enum(AI_VOICE_NAMES).optional() })
    .strict()
    .refine((s) => Object.values(s).some((v) => v !== undefined), { message: 'Nothing to change.' });

export const UpdateModulesSchema = z
    .object({
        enabledModules: z
            /**
             * DERIVED from the Prisma enum, never hand-listed — #3339.
             *
             * This was a literal tuple of SEVEN keys while `ALL_MODULES` held
             * NINE, so `GRAIN` and `EXCHANGE` could not be expressed. Because
             * the write REPLACES the stored list, and because a farm with no
             * settings row has every module on by default, the admin page's
             * own default payload (nine values) was refused with a 400 — and
             * the only payload this accepted was one that switched those two
             * modules off, with no way to switch them back on. 38 gate sites
             * read `GRAIN` and 15 read `EXCHANGE`, so saving once took both
             * surfaces down irreversibly.
             *
             * Nobody had hit it because nobody had a customised row: measured
             * on production, 3 live tenants and 0 with customised
             * `TenantModuleSettings`. The feature had never been used
             * successfully, which is exactly what kept it invisible.
             *
             * `z.nativeEnum(ModuleKey)` cannot drift: the database enum IS the
             * vocabulary, so adding a module to the schema adds it here. A
             * second literal list is what created the gap, and
             * `tests/guards/module-write-accepts-every-module.test.ts` now
             * asserts this set equals `ALL_MODULES` in both directions.
             */
            .array(z.nativeEnum(ModuleKey))
            .openapi({
                description:
                    'The COMPLETE enabled set — this replaces the stored list rather '
                    + 'than merging into it, so **anything omitted is switched off**. '
                    + 'Send the full list you want enabled, not a delta.\n\n'
                    + 'Every module key the database defines is accepted, derived from '
                    + 'the enum itself. It was a hand-listed SEVEN of nine until '
                    + '#3339, which meant the admin screen\'s own default payload was '
                    + 'a 400 and the only saveable payload silently disabled the grain '
                    + 'and marketplace surfaces.\n\n'
                    + 'A farm with no settings row has ALL modules enabled — the '
                    + 'documented backward-compatible default — so a first save must '
                    + 'send everything it wants to keep.',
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
