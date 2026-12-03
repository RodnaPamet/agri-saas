/**
 * Guardrail: a member-management surface must ACCEPT an OWNER role value,
 * and the custom-role surfaces must refuse one.
 *
 * Rationale: OWNER was added in Epic 1 PR 1. A Zod schema still enumerating
 * `['ADMIN', 'EDITOR', 'AUDITOR', 'READER']` on an invite/role endpoint
 * silently rejects OWNER with a 400 instead of honouring a legitimate OWNER
 * promotion — a bug the type system cannot catch, because Zod enums are
 * runtime-only.
 *
 * ## Why half of this stopped reading the file, and what that fixed
 *
 * The member-management half used to grep each ROUTE FILE for
 * `z.enum([… 'ADMIN' …])` and assert `'OWNER'` appeared inside it. That is a
 * PROXY for the real property, and it only held while the enum lived in the
 * route. #1555 moved those bodies into shared schemas in
 * `src/lib/schemas/index.ts`, and the grep went red on two files whose
 * behaviour had not changed at all — the literal had moved, not the contract.
 *
 * So that half now PARSES. `InviteMemberSchema.safeParse({role: 'OWNER'})`
 * asserts the thing the rationale above is actually about, and it cannot be
 * fooled by where the enum is declared, by a `const` indirection, or by a
 * second enum in the same file matching the pattern first.
 *
 * It is also strictly stronger: a file could contain the right literal in a
 * schema the route never parses, and the old check would have passed. The
 * rejection control below pins the other direction, so "accepts OWNER" cannot
 * be satisfied by a schema that accepts everything.
 *
 * ## The exemption half PARSES TOO, since #3080
 *
 * It used to read those two route files for the same literal, with a note
 * saying: "If they are ever converted, move them across the same way rather
 * than widening the regex — the regex is the part that broke." #3080's
 * tenant-config chunk converted them — `request-body-declared-once` required
 * the bodies to move into `src/app-layer/schemas/tenant-config.schemas.ts` so
 * the spec could reference them — and the regex went red on two files whose
 * behaviour had not changed at all. Exactly the failure that note predicted,
 * for the second time in this file.
 *
 * So both halves now assert on BEHAVIOUR. `CreateCustomRoleSchema.safeParse`
 * refusing `baseRole: 'OWNER'` is the property the rationale is about, and it
 * cannot be fooled by where the enum is declared, by a `const` indirection,
 * or by a second enum in the file matching the pattern first.
 *
 * `ROLE_ENUM_PATTERN` and the `fs`/`path` reads are gone with it — nothing in
 * this file greps a route any more.
 *
 * Keep this in lockstep with the Prisma `Role` enum shape.
 */


import { InviteMemberSchema, UpdateAdminMemberSchema } from '@/lib/schemas';
import {
    CreateCustomRoleSchema,
    UpdateCustomRoleSchema,
} from '@/app-layer/schemas/tenant-config.schemas';

/**
 * The member-management bodies, as the SCHEMAS their routes parse — not as
 * file paths. Each entry carries a minimal otherwise-valid payload so the
 * assertion isolates the role field.
 */
const MEMBER_MGMT_SCHEMAS: Array<{
    label: string;
    schema: { safeParse: (v: unknown) => { success: boolean } };
    valid: Record<string, unknown>;
}> = [
    {
        label: 'POST /admin/members (InviteMemberSchema)',
        schema: InviteMemberSchema,
        valid: { email: 'new.member@example.com' },
    },
    {
        label: 'PATCH /admin/members/{membershipId} (UpdateAdminMemberSchema)',
        schema: UpdateAdminMemberSchema,
        valid: {},
    },
];

/**
 * The custom-role bodies, as the SCHEMAS their routes parse.
 *
 * A custom role may not anchor to OWNER — that tier is reserved for the
 * built-in role and is not grantable by configuration — nor to MECHANISATOR,
 * whose confinement is the middleware lockdown rather than a permission set,
 * so basing a role on it would widen it.
 */
const CUSTOM_ROLE_SCHEMAS: Array<{
    label: string;
    schema: { safeParse: (v: unknown) => { success: boolean } };
    valid: Record<string, unknown>;
}> = [
    {
        label: 'POST /admin/roles (CreateCustomRoleSchema)',
        schema: CreateCustomRoleSchema,
        valid: { name: 'Field supervisor', permissionsJson: {} },
    },
    {
        label: 'PATCH /admin/roles/{roleId} (UpdateCustomRoleSchema)',
        schema: UpdateCustomRoleSchema,
        valid: {},
    },
];

describe('Role Zod enums include OWNER where member-management relevant', () => {
    describe.each(MEMBER_MGMT_SCHEMAS.map((s) => [s.label, s] as const))('%s', (_label, entry) => {
        it('ACCEPTS role OWNER', () => {
            expect(entry.schema.safeParse({ ...entry.valid, role: 'OWNER' }).success).toBe(true);
        });

        it('accepts the other built-in roles too — not an OWNER-only schema', () => {
            for (const role of ['ADMIN', 'EDITOR', 'AUDITOR', 'READER', 'MECHANISATOR']) {
                expect(entry.schema.safeParse({ ...entry.valid, role }).success).toBe(true);
            }
        });

        it('REFUSES a role that is not a built-in — the control', () => {
            // Without this, "accepts OWNER" is satisfied by a schema that
            // accepts any string, which is the opposite defect and just as
            // invisible.
            expect(entry.schema.safeParse({ ...entry.valid, role: 'SUPREME_LEADER' }).success).toBe(
                false,
            );
        });
    });

    describe.each(CUSTOM_ROLE_SCHEMAS.map((e) => [e.label, e] as const))(
        '%s',
        (_label, entry) => {
            it('REFUSES baseRole OWNER', () => {
                expect(
                    entry.schema.safeParse({ ...entry.valid, baseRole: 'OWNER' }).success,
                ).toBe(false);
            });

            it('REFUSES baseRole MECHANISATOR', () => {
                expect(
                    entry.schema.safeParse({ ...entry.valid, baseRole: 'MECHANISATOR' })
                        .success,
                ).toBe(false);
            });

            it('ACCEPTS the four anchorable roles — the control', () => {
                // Without this, "refuses OWNER" is satisfied by a schema that
                // refuses every baseRole, which is the opposite defect and just
                // as invisible. The member-management half carries the mirror
                // of this control.
                for (const baseRole of ['ADMIN', 'EDITOR', 'AUDITOR', 'READER']) {
                    expect(
                        entry.schema.safeParse({ ...entry.valid, baseRole }).success,
                    ).toBe(true);
                }
            });
        },
    );
});
