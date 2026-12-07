/**
 * Zod schemas for MFA & Session Security inputs.
 */
// The EXTENDED zod, required by `schema-openapi-zod-import` once anything in
// this file calls `.openapi()` — which #3080 does, to document the MFA request
// bodies. Same runtime zod; `.openapi()` is the only addition.
import { z } from '@/lib/openapi/zod';

// ─── MFA Policy ─────────────────────────────────────────────────────

export const MfaPolicyEnum = z.enum(['DISABLED', 'OPTIONAL', 'REQUIRED']);
export type MfaPolicyType = z.infer<typeof MfaPolicyEnum>;

export const UpdateMfaPolicyInput = z
    .object({
        mfaPolicy: MfaPolicyEnum.openapi({
            description:
                '`DISABLED` — nobody is challenged. `OPTIONAL` — a member may enrol '
                + 'and is challenged if they have. `REQUIRED` — every member must '
                + 'enrol, and `mfaRequired` on the status read goes true for those who '
                + 'have not.',
        }),
        sessionMaxAgeMinutes: z
            .number()
            .int()
            .min(5, 'Session max age must be at least 5 minutes')
            .max(43200, 'Session max age cannot exceed 30 days')
            .nullable()
            .optional()
            .openapi({
                description:
                    'Session cap in minutes, 5 to 43200 (30 days). `null` clears it. For '
                    + 'a NATIVE client this is an IDLE window rather than an absolute '
                    + 'age — a successful token refresh slides it — while the web path '
                    + 'takes `min(14 days, this)`, so lowering it still tightens both. '
                    + 'Omitting the field leaves the stored value alone; sending `null` '
                    + 'is not the same thing.',
                example: 43200,
            }),
    })
    .openapi('MfaPolicyUpdateRequest');
export type UpdateMfaPolicyInputType = z.infer<typeof UpdateMfaPolicyInput>;

// ─── MFA Enrollment ─────────────────────────────────────────────────

export const VerifyMfaInput = z
    .object({
        code: z
            .string()
            .length(6, 'TOTP code must be exactly 6 digits')
            .regex(/^\d{6}$/, 'TOTP code must be numeric')
            .openapi({
                description:
                    'The six-digit TOTP code from the authenticator. Exactly six ASCII '
                    + 'digits — not trimmed, and a leading zero is significant, so send '
                    + 'it as a string rather than a number.',
                example: '492018',
            }),
    })
    .openapi('MfaVerifyRequest');
export type VerifyMfaInputType = z.infer<typeof VerifyMfaInput>;

// ─── Session Revocation ─────────────────────────────────────────────

/**
 * `POST /t/{slug}/security/sessions/revoke-user` — #3419.
 *
 * REQUIRED, non-empty and `.strict()`, like its `RemoveMfaEnrollmentSchema`
 * sibling below and for the same reason — except that here the dangerous
 * behaviour the looseness described never actually happened.
 *
 * It read `targetUserId: z.string().cuid().optional()` with the comment "If
 * absent, revoke current user's sessions", and the published spec repeated
 * that in bold: "omitting it revokes YOUR OWN sessions … a client that fails
 * to send the field does not get an error". **Both were false.** The route
 * carried `if (!body.targetUserId) throw badRequest('targetUserId is
 * required')`, so an absent field was always a 400 — measured, not read.
 *
 * So the code was right and the contract was wrong, in the alarming direction:
 * a client author would defend against a hazard that does not exist. What was
 * genuinely fragile is that the promise lived in ONE hand-written line that no
 * test executed, with the schema and the spec both documenting its absence.
 *
 * Required moves the guarantee into the schema, where a client can see it.
 * `.min(1)` refuses the empty string specifically — without it `''` parses and
 * would mean "me" at any `??`. `.strict()` makes a case typo
 * (`targetUserid`) a 400 rather than a silently stripped key, which is exactly
 * what #3330 cost the MFA-enrollment sibling: it retargeted a CREDENTIAL
 * REMOVAL to the caller and answered `200 { removed: true }`.
 *
 * Narrowing a request property is breaking, so it carries an acknowledgement —
 * and the reason is that no working client can be relying on omission, because
 * omission has always been a 400.
 */
export const RevokeSessionsInput = z
    .object({
        targetUserId: z.string().min(1).cuid(),
    })
    .strict();
export type RevokeSessionsInputType = z.infer<typeof RevokeSessionsInput>;

/**
 * `DELETE /t/{slug}/security/mfa/enroll` — #3330.
 *
 * `.strict()` is the whole point rather than a default. The route used to read
 * the field by hand inside an empty `catch`, with the usecase resolving
 * `targetUserId || ctx.userId`, so a case typo (`targetUserid`), the wrong
 * field name (`userId`), an empty string, or unparseable JSON ALL silently
 * retargeted a credential removal to the CALLER and answered
 * `200 { removed: true }`.
 *
 * Strict makes every one of those a 400. `.min(1)` is what refuses the empty
 * string specifically — without it, `''` would parse and then mean "me" again
 * at the `??`.
 *
 * Optional, because an ABSENT body is the legitimate self-removal case. The
 * route distinguishes absent from unreadable before it gets here, which is the
 * distinction the old empty catch erased.
 */
export const RemoveMfaEnrollmentSchema = z
    .object({
        targetUserId: z.string().min(1).max(64).optional(),
    })
    .strict();

export type RemoveMfaEnrollmentInput = z.infer<typeof RemoveMfaEnrollmentSchema>;
