import type { Role, OrgRole } from '@prisma/client';
import type { PermissionSet, OrgPermissionSet } from '@/lib/permissions';

/**
 * A PERSON, with no tenant.
 *
 * The counterpart to `RequestContext` for surfaces that belong to a human
 * rather than to a farm: their own profile, their account settings, their
 * onboarding, the social graph. A request resolves to one or the other, never
 * both — the same rule `OrgContext` follows.
 *
 * What is ABSENT here is the whole point, so it is listed rather than left to
 * be noticed: no `tenantId`, no `role`, no `permissions`. A person-scoped
 * surface has no tenant to scope to and no role to derive rights from; the
 * only authority is "this row is yours". Adding a tenantId to this type would
 * re-introduce exactly the ambiguity P1.4's RLS policy resolves, where a row
 * with a NULL tenant is reachable by its OWNER and by nobody else.
 *
 * @see runInUserContext — the only sanctioned way to execute with one of these
 * @see getUserCtx — builds one, and refuses the three callers that must not get one
 */
export interface UserContext {
    /** Unique request identifier for log correlation. */
    requestId: string;

    /** The authenticated user ID. Sets `app.user_id` and nothing else. */
    userId: string;

    /** The user's email, for surfaces that display the signed-in identity. */
    email: string;

    /**
     * The Epic C.3 `UserSession.sessionId` of the session making this request,
     * when it has one — so a person-scoped surface can tell THIS device from
     * the caller's others (`GET /api/account/sessions`, #3271).
     *
     * Optional because a pre-C.3 session and the legacy-cookie path carry
     * none. A consumer must treat "unknown" as marking NO row rather than
     * guessing one.
     */
    userSessionId?: string;

    /**
     * Farms whose second factor this session still owes. `getUserCtx` does not
     * refuse on it, because a person's own pages stay open on the phone; an
     * act that would reach into those farms must
     * (`assertNoSecondFactorOwed`).
     */
    mfaPendingTenantIds?: string[];
}

export interface RequestContext {
    /** Unique request identifier for log correlation */
    requestId: string;

    /** The authenticated user ID */
    userId: string;

    /** The resolved tenant ID */
    tenantId: string;

    /** The resolved tenant slug (if available from route) */
    tenantSlug?: string;

    /** The effective role of the user within this tenant */
    role: Role;

    /**
     * The membership is a machine operator's, whatever `role` a custom role
     * gives it (`isOperatorMembership`). Absent for everybody else. The
     * assistant's tools read it; the lockdown itself has already been applied.
     */
    confinedOperator?: true;

    /** Effective permissions derived from the role */
    permissions: {
        canRead: boolean;
        canWrite: boolean;
        canAdmin: boolean;
        canAudit: boolean;
        canExport: boolean;
    };

    /**
     * The `UserSession.sessionId` behind this request, when it has one. Absent
     * for an API key, a job, or a session that predates session tracking, so a
     * consumer must treat "unknown" as unknown.
     */
    userSessionId?: string;

    /** Granular UI permission set — custom role–aware when customRoleId is present */
    appPermissions: PermissionSet;

    /** Present when the request was authenticated via API key (M2M) */
    apiKeyId?: string;

    /** Scopes granted to the API key (e.g. ["evidence:read", "tasks:write"]) */
    apiKeyScopes?: string[];
}

export interface PaginatedResult<T> {
    data: T[];
    metadata: {
        total: number;
        page: number;
        limit: number;
        hasMore: boolean;
    };
}

/**
 * Hub-and-spoke organization request context (Epic O-2).
 *
 * Resolved by `getOrgCtx({ orgSlug }, req)` for routes under
 * `/api/org/[orgSlug]/*`. Distinct from `RequestContext` (which is
 * tenant-scoped) — a single request resolves to ONE of the two,
 * never both. Drill-down from portfolio → tenant detail re-resolves
 * as `RequestContext` via the auto-provisioned AUDITOR membership,
 * where the existing per-tenant permission system takes over.
 *
 * `permissions` is derived from `orgRole` via `getOrgPermissions(...)`
 * at resolution time so callers can read flags directly without an
 * extra helper call. This mirrors how `RequestContext.permissions` /
 * `appPermissions` are pre-derived.
 */
export interface OrgContext {
    /** Unique request identifier for log correlation */
    requestId: string;

    /** The authenticated user ID */
    userId: string;

    /** The resolved organization ID */
    organizationId: string;

    /** The resolved organization slug (from the route) */
    orgSlug: string;

    /** The user's role within this organization */
    orgRole: OrgRole;

    /** Pre-derived org permission flags */
    permissions: OrgPermissionSet;
}
