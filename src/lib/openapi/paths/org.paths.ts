/**
 * The ORGANIZATION layer — a holding company over several farms (#3080).
 *
 * Fifteen paths, twenty-four operations: org creation and membership, the
 * invite flow, the cross-tenant portfolio, the configurable dashboard, and
 * the org-scoped audit ledger.
 *
 * This surface is a SECOND tenancy dimension and is easy to confuse with the
 * farm-level one. An `Organization` owns `Tenant`s; `OrgMembership` is a
 * separate table from `TenantMembership`, with its own two-value role enum
 * (`ORG_ADMIN` / `ORG_READER`) that is NOT one of the six farm roles. Nothing
 * here is reached through `/api/t/{tenantSlug}`, and no org role grants a farm
 * permission directly — see the fan-out below for how access actually arrives.
 *
 * ── ORG ADMIN ACCESS TO A FARM IS A ROW, FAN-OUT, NOT AN INHERITANCE ──
 *
 * This is the thing to understand before reading anything else. An ORG_ADMIN
 * does not implicitly see the org's farms. Instead, becoming one WRITES an
 * `AUDITOR` `TenantMembership` into every existing farm, and losing the role
 * deletes those rows again. So:
 *
 *   · ACCEPTING an `ORG_ADMIN` invite → fans AUDITOR rows OUT
 *   · `PUT /members` reader→admin     → fans OUT;  admin→reader fans IN
 *   · `DELETE /members` of an admin   → fans IN
 *   · `POST /tenants`                 → fans the OTHER admins into the new farm
 *
 * Each of the operations here that moves farm access therefore reports a `provisioned` and/or
 * `deprovisioned` object, and they are not telemetry: they are the only
 * statement of which farms the person can now read. `created + skipped ===
 * totalConsidered`; `skipped` is a membership that already existed, which is
 * why a re-run is safe.
 *
 * The fan-IN deletes ONLY rows tagged as auto-provisioned by this org. A
 * membership somebody granted by hand inside a farm survives, which is
 * correct and means `deprovisioned.deleted` can be lower than the number of
 * farms the person can still reach.
 *
 * ── `GET /portfolio` RETURNS FOUR DIFFERENT SHAPES ON ONE 200 ──
 *
 * The `view` query parameter selects the response body, and the four are not
 * variations of one envelope — two are wrapped and two are bare:
 *
 *   | `view`     | 200 body                                  |
 *   |------------|-------------------------------------------|
 *   | `summary`  | a `PortfolioSummary` **bare**             |
 *   | `trends`   | a `PortfolioTrend` **bare**               |
 *   | `health`   | `{ rows: TenantHealthRow[] }`             |
 *   | `evidence` | `{ rows: OverdueEvidenceRow[], nextCursor }` |
 *
 * A client that assumes `rows` is always there breaks on two of the four, and
 * one that assumes the payload is always bare breaks on the other two. The
 * document declares the union; the `view` you send decides which member you
 * get.
 *
 * **`view=practices` is refused with a 400.** It was a real fifth view and
 * went with the `Practice` model in the GRC teardown — the route's own header
 * still advertised it until #3080. `view` is REQUIRED; omitting it is a 400
 * rather than a default, so there is no implicit view to fall back on.
 *
 * ── THE SAME MEMBER ID ARRIVES THREE DIFFERENT WAYS ──
 *
 *   | operation | where the member is named |
 *   |---|---|
 *   | `POST /members` | `userEmail` in the body — an EMAIL; it issues an INVITE and adds nobody |
 *   | `PUT /members` | `userId` in the body |
 *   | `DELETE /members` | `userId` in the QUERY STRING |
 *
 * Documented as it is. POST taking an email is deliberate (you invite a
 * person you know by address, not by id); DELETE taking a query parameter
 * where its sibling PUT takes a body is not a design, and a client written
 * against one of the two writes the id into the wrong place.
 *
 * **There is no `GET /members`.** The member list is server-rendered through
 * the usecase, so a client that needs it has no endpoint — the closest read is
 * `GET /api/org/{orgSlug}`, which returns only a COUNT.
 *
 * ── THE INVITE FLOW IS FOUR PATHS AND THREE OF THEM ARE EDGE-PUBLIC ──
 *
 * Measured by CALLING `isPublicPath`, not by reading the prefix list — a
 * regex over `PUBLIC_PATH_PREFIXES` is a known way to get this wrong:
 *
 *   PUBLIC   /api/org/invite/{token}
 *   PUBLIC   /api/org/invite/{token}/start-signin
 *   PUBLIC   /api/org/invite/{token}/accept-redirect
 *   private  everything else on this surface
 *
 * They must be: an invitee follows an emailed link before they have a session.
 * Each then authenticates itself in the handler — `GET` on the token proceeds
 * anonymously and returns a preview, `POST` refuses without a session, and
 * `accept-redirect` redirects to `/login` with a `callbackUrl`. That is the
 * C.1a/b/c contract, and the only correct arrangement for a link in an email.
 *
 * **Every "not redeemable" state collapses into one 410.** Expired, revoked,
 * already accepted and never-existed are indistinguishable on the preview, so
 * the token is not an oracle. A client cannot tell the invitee WHY, and that
 * is the point.
 *
 * ── `accept-redirect` ANSWERS A REDIRECT EVEN WHEN IT FAILS ──
 *
 * It is a browser surface, so every outcome is a 3xx and the failure rides in
 * a query parameter rather than a status: success → `303 /org/{slug}`,
 * suspended → `303 /invite/org/{token}?error=ACCOUNT_SUSPENDED`, any other
 * failure → `303 /invite/org/{token}?error=<CODE>`, no session → `307
 * /login?callbackUrl=…`. A client MUST NOT read a 303 here as success.
 *
 * **POST redeems; GET does not, since #3347.** A GET 303s to the invite page,
 * where the accept control lives. Both methods were the same handler with the
 * same redeeming effect, so a browser prefetching the URL on a signed-in
 * machine burned the token with nobody clicking — redemption needs the
 * invitee's own session cookie, so no third party could ever trigger it, which
 * is what kept this hygiene rather than a vulnerability.
 *
 * **The `error` parameter is a closed set of CODES, since #3348** — it carried
 * `err.message`, English developer prose the invite page printed verbatim to a
 * reader whose profile is Bulgarian four times in five. Anything outside the
 * set collapses to `INVITE_REDEMPTION_FAILED`, so what can reach a URL,
 * browser history and an access log is bounded by construction.
 *
 * ── `start-signin` IS A COOKIE, NOT AN ANSWER ──
 *
 * It sets `inflect_org_invite_token` (HttpOnly, SameSite=Lax, 10 min) and
 * redirects to `/login`. The NextAuth `signIn` callback reads that cookie
 * afterwards and redeems. So the operation's whole effect is a header a
 * client cannot read, which is why it is documented as a 307 with no body —
 * and why a non-browser client should call `POST /api/org/invite/{token}`
 * instead, which does the same work and answers JSON.
 *
 * The cookie name deliberately differs from the tenant-invite one so a person
 * holding both kinds of invite does not have one overwrite the other.
 *
 * ── WHAT THE PERMISSION FLAGS ACTUALLY GATE ──
 *
 * `GET /api/org/{orgSlug}` hands back all six flags so a client can render
 * navigation without re-deriving them. They resolve from the role alone:
 *
 *   | flag | ORG_ADMIN | ORG_READER | gates |
 *   |---|---|---|---|
 *   | `canViewPortfolio` | ✔ | ✔ | every `/portfolio` view, and the widget reads |
 *   | `canExportReports` | ✔ | ✔ | `/portfolio/export` |
 *   | `canDrillDown` | ✔ | ✘ | `view=evidence`, and the export's evidence SECTION |
 *   | `canManageMembers` | ✔ | ✘ | all of `/members`, all of `/invites`, and `/audit-log` |
 *   | `canManageTenants` | ✔ | ✘ | `/tenants` write + remove |
 *   | `canConfigureDashboard` | ✔ | ✘ | widget write + delete |
 *
 * Two consequences worth stating. `/audit-log` is gated on
 * `canManageMembers` rather than a reading flag, deliberately — the ledger is
 * a privilege-mutation history, and an ORG_READER may not see who gained
 * access to what. And `canDrillDown` does not fail the EXPORT: an ORG_READER
 * gets the same 200 CSV with the evidence section simply absent, which is a
 * partial answer by design and not an error to retry.
 *
 * ── THE EXPORT IS CSV, AND ITS SHAPE IS NOT A TABLE ──
 *
 * One `text/csv` body holding several sections separated by blank rows and
 * `# Section` banner rows, so the column count varies down the file. It is
 * built for a spreadsheet, not for a parser; a client that reads it as a
 * single rectangular table will misread it. PDF is deliberately not offered.
 *
 * ── EVERY PRIVATE ORG ROUTE SHARES TWO REFUSALS FROM `getOrgCtx` ──
 *
 * Both are easy to mistake for something else, and neither is per-operation:
 *
 * **403 `MFA_REQUIRED` (#3198).** A session that still owes a second factor to
 * ANY farm is refused on EVERY route here — including the read-only ones. The
 * organization layer has no MFA policy of its own, and it acts across all of
 * its farms (a portfolio export reads every one; adding a member writes into
 * every one), so it takes the conservative reading of the per-farm policies
 * rather than the weakest. A client that has satisfied MFA for the farm it was
 * looking at can still be refused here, and the remedy is to complete the
 * outstanding factor — not to retry.
 *
 * **404 `ORG_NOT_FOUND_OR_FORBIDDEN`.** One code and one message for BOTH "no
 * such organization" and "you are not a member", deliberately: a 403 would
 * confirm that an organization with that slug exists. So a 404 on this surface
 * is not evidence the slug is wrong, and a client must not tell the user it is.
 * The real reason is in the server log, never in the response.
 *
 * Neither applies to `POST`/`GET /api/org` (no slug to resolve) or to the four
 * invite paths (which resolve a token instead).
 *
 * ── ORG CREATION IS OPEN TO ANY SIGNED-IN USER ──
 *
 * `POST /api/org` is not platform-gated: anybody with a session may create an
 * organization and becomes its ORG_ADMIN. That grants no power over anyone
 * else's farms — a new org has no tenants, so the fan-out considers zero —
 * and the mutation rate limit is the only cap. A duplicate slug is a 409.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import {
    AddOrgMemberInput,
    ChangeOrgMemberRoleInput,
    CreateOrganizationInput,
    CreateOrgInviteInput,
    CreateOrgTenantInput,
} from '@/app-layer/schemas/organization.schemas';
import {
    CreateOrgDashboardWidgetInput,
    UpdateOrgDashboardWidgetInput,
} from '@/app-layer/schemas/org-dashboard-widget.schemas';

import { codedErrorResponses, op, CSV_IN_READERS_LANGUAGE } from './helpers';

const TAGS = ['Organizations'];

// Shared by every `{orgSlug}` operation, because `getOrgCtx` raises them before
// any handler-specific check runs. Spread FIRST so an operation's own 403 text
// replaces the generic one — each of those repeats the MFA clause, since a
// caller reading one operation should not have to find the module note.
const MFA_CLAUSE =
    'Also `MFA_REQUIRED`: a session owing a second factor to ANY of this '
    + "organization's farms is refused on every route here, read-only ones "
    + 'included (#3198).';

const ORG_CTX_REFUSALS = {
    403: { description: MFA_CLAUSE },
    404: {
        description:
            'Code `ORG_NOT_FOUND_OR_FORBIDDEN`. The SAME answer for "no such '
            + 'organization" and "you are not a member" — a 403 would confirm the slug '
            + 'exists. Do not report it to the user as a bad slug.',
    },
} as const;

const MANAGE_MEMBERS_403 =
    '`canManageMembers` is required — ORG_ADMIN only. An ORG_READER who is a '
    + 'legitimate member of this organization still gets a 403. '
    + MFA_CLAUSE;
const MANAGE_TENANTS_403 =
    '`canManageTenants` is required — ORG_ADMIN only. ' + MFA_CLAUSE;
const CONFIGURE_DASHBOARD_403 =
    '`canConfigureDashboard` is required — ORG_ADMIN only. ' + MFA_CLAUSE;

// ── Shared parameter objects ──────────────────────────────────────────

const OrgParams = z.object({
    orgSlug: z.string().openapi({
        description:
            'The organization, by slug. A slug the caller is not a member of is a 404, '
            + 'not a 403 — membership is what makes the org visible at all.',
    }),
});

const TokenParams = z.object({
    token: z.string().openapi({
        description:
            'The invite token, from the emailed link. It is in the PATH, so it reaches '
            + 'access logs and browser history; it is single-use and burned on the first '
            + 'successful redemption.',
    }),
});

// ── Shared response pieces ────────────────────────────────────────────

const OrgRole = z.enum(['ORG_ADMIN', 'ORG_READER']).openapi('OrgRole', {
    description:
        'The organization role. NOT one of the six farm roles — an org role is a '
        + 'statement about this organization only, and farm access arrives as a '
        + 'fanned-out AUDITOR membership rather than from this value.',
});

const OrgPermissions = z
    .object({
        canViewPortfolio: z.boolean(),
        canDrillDown: z.boolean().openapi({
            description:
                'False for ORG_READER. Gates `view=evidence` with a 403, and silently '
                + 'omits the evidence SECTION from the CSV export rather than failing it.',
        }),
        canExportReports: z.boolean(),
        canManageTenants: z.boolean(),
        canManageMembers: z.boolean().openapi({
            description:
                'Also what gates `/audit-log` — the ledger is privilege history, so a '
                + 'reader may not see it.',
        }),
        canConfigureDashboard: z.boolean(),
    })
    .openapi('OrgPermissions', {
        description:
            'Resolved from the role alone, so it is derivable — returned anyway so a '
            + 'client renders navigation without reimplementing the mapping.',
    });

const ProvisionResult = z
    .object({
        created: z.number().int().openapi({
            description: 'Farms where a new AUDITOR membership was written.',
        }),
        skipped: z.number().int().openapi({
            description:
                'Farms where the person already had a membership. Not a failure — this '
                + 'is what makes the fan-out safe to re-run.',
        }),
        totalConsidered: z.number().int().openapi({
            description: 'Always `created + skipped`.',
        }),
    })
    .openapi('OrgProvisionResult', {
        description:
            'The farm access this operation GRANTED. Null when the operation did not '
            + 'change anybody to ORG_ADMIN.',
    });

const DeprovisionResult = z
    .object({
        deleted: z.number().int().openapi({
            description:
                'Auto-provisioned memberships removed. Counts ONLY rows this '
                + 'organization created — a membership granted by hand inside a farm '
                + 'survives, so the person may still reach farms this number omits.',
        }),
        tenantIds: z.array(z.string()),
    })
    .openapi('OrgDeprovisionResult', {
        description:
            'The farm access this operation REVOKED. Null when the operation did not '
            + 'remove an ORG_ADMIN.',
    });

const OrgMembershipRow = z
    .object({
        id: z.string(),
        organizationId: z.string(),
        userId: z.string(),
        role: OrgRole,
    })
    .openapi('OrgMembership');

const OrgSummary = z
    .object({
        id: z.string(),
        slug: z.string(),
        name: z.string(),
        createdAt: z.string().datetime(),
    })
    .openapi('OrgSummary');

const OrgInviteRow = z
    .object({
        id: z.string(),
        email: z.string(),
        role: OrgRole,
        expiresAt: z.string().datetime(),
        createdAt: z.string().datetime(),
    })
    .openapi('OrgInvite');

// ── Portfolio response members ────────────────────────────────────────
//
// Declared here rather than annotated on `@/app-layer/schemas/portfolio`,
// which already holds Zod schemas for all four. That file is imported by four
// CLIENT components (measured), and annotating it means swapping its `z`
// import to `@/lib/openapi/zod`, which would pull `zod-to-openapi` into the
// org dashboard's browser bundle to document a server contract. The request
// BODIES above are imported rather than restated, which is where
// `request-body-declared-once` applies; a response shape is not covered by it.

const NonNegInt = z.number().int().nonnegative();

const PortfolioSummary = z
    .object({
        organizationId: z.string(),
        organizationSlug: z.string(),
        generatedAt: z.string().datetime(),
        tenants: z.object({
            total: NonNegInt,
            snapshotted: NonNegInt.openapi({
                description: 'Farms with at least one compliance snapshot in window.',
            }),
            pending: NonNegInt.openapi({
                description: 'Farms with NO snapshot yet — new, or never run.',
            }),
        }),
        evidence: z.object({ overdue: NonNegInt, dueSoon7d: NonNegInt }),
        tasks: z.object({ overdue: NonNegInt }),
        rag: z.object({
            green: NonNegInt,
            amber: NonNegInt,
            red: NonNegInt,
            pending: NonNegInt.openapi({
                description:
                    'Farms with no snapshot, so no RAG could be computed. Counted '
                    + 'separately rather than as green.',
            }),
        }),
    })
    .openapi('PortfolioSummary', {
        description: 'Returned BARE by `view=summary` — not wrapped in `rows`.',
    });

const TenantHealthRow = z
    .object({
        tenantId: z.string(),
        slug: z.string(),
        name: z.string(),
        drillDownUrl: z.string().openapi({
            description:
                'Where the UI navigates on click. A URL string only — no authorization '
                + 'happens here, and reaching it depends on the fanned-out AUDITOR row.',
        }),
        hasSnapshot: z.boolean(),
        snapshotDate: z.string().nullable(),
        overdueEvidence: NonNegInt.nullable().openapi({
            description: 'Null when the farm has no snapshot — absent, not zero.',
        }),
        rag: z.enum(['GREEN', 'AMBER', 'RED']).nullable(),
    })
    .openapi('TenantHealthRow');

const PortfolioTrend = z
    .object({
        organizationId: z.string(),
        daysRequested: z.number().int().positive(),
        daysAvailable: NonNegInt.openapi({
            description:
                'May be lower than `daysRequested` — the window is clamped to the '
                + 'snapshots that exist, so ask for 365 and get what there is.',
        }),
        rangeStart: z.string(),
        rangeEnd: z.string(),
        tenantsAggregated: NonNegInt.openapi({
            description:
                'How many farms contributed. Read it as an "as of N farms" caveat when '
                + 'one joined mid-window.',
        }),
        dataPoints: z.array(
            z.object({
                date: z.string(),
                evidenceOverdue: NonNegInt,
                evidenceDueSoon7d: NonNegInt,
                evidenceCurrent: NonNegInt,
                tasksOpen: NonNegInt,
                tasksOverdue: NonNegInt,
            }),
        ),
    })
    .openapi('PortfolioTrend', {
        description: 'Returned BARE by `view=trends` — not wrapped in `rows`.',
    });

const OverdueEvidenceRow = z
    .object({
        evidenceId: z.string(),
        tenantId: z.string(),
        tenantSlug: z.string(),
        tenantName: z.string(),
        title: z.string(),
        nextReviewDate: z.string(),
        daysOverdue: z.number().int().positive(),
        status: z.enum(['DRAFT', 'SUBMITTED', 'REJECTED']).openapi({
            description:
                '`APPROVED` is deliberately absent — approved evidence is current '
                + 'whatever its review date, so it is never overdue.',
        }),
        drillDownUrl: z.string(),
    })
    .openapi('OverdueEvidenceRow');

const OrgDashboardWidget = z
    .object({
        id: z.string(),
        organizationId: z.string(),
        type: z.string(),
        chartType: z.string(),
        title: z.string().nullable(),
        config: z.unknown().openapi({
            description:
                'Validated on write against the per-(type, chartType) schema, and handed '
                + 'back as stored. Not an arbitrary blob, but its shape depends on the '
                + 'pair above.',
        }),
        position: z.unknown(),
        size: z.unknown(),
        enabled: z.boolean(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
    })
    .openapi('OrgDashboardWidget');

const OrgAuditRow = z
    .object({
        id: z.string(),
        occurredAt: z.string().datetime(),
        action: z.enum([
            'ORG_MEMBER_ADDED',
            'ORG_MEMBER_REMOVED',
            'ORG_MEMBER_ROLE_CHANGED',
            'ORG_ADMIN_PROVISIONED_TO_TENANTS',
            'ORG_ADMIN_DEPROVISIONED_FROM_TENANTS',
        ]),
        actorType: z.string(),
        actor: z
            .object({ id: z.string(), email: z.string().nullable(), name: z.string().nullable() })
            .nullable(),
        target: z
            .object({ id: z.string(), email: z.string().nullable(), name: z.string().nullable() })
            .nullable(),
        detailsJson: z.unknown(),
        requestId: z.string().nullable(),
        entryHash: z.string().openapi({
            description:
                "This entry's hash in the chain. The ledger is append-only and "
                + 'hash-chained, so a client can verify continuity itself.',
        }),
        previousHash: z.string().nullable().openapi({
            description: 'Null on the first entry of the chain only.',
        }),
        version: z.number().int(),
    })
    .openapi('OrgAuditRow');

export function registerOrgPaths(registry: OpenAPIRegistry): void {
    // ── Org collection ───────────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/org',
        operationId: 'createOrganization',
        summary: 'Create an organization',
        description:
            'Open to any signed-in user; the creator becomes its ORG_ADMIN. That grants '
            + 'no access to anybody else\'s farms — a new organization has no tenants, so '
            + 'the AUDITOR fan-out considers zero and no `provisioned` object is '
            + 'reported.\n\n'
            + 'Also seeds the default dashboard (five widgets) inside the same '
            + 'transaction, so a new organization is born with a usable overview rather '
            + 'than an empty screen.\n\n'
            + 'The slug is lowercased and trimmed before use, so `  ACME ` and `acme` '
            + 'collide — and a collision is a 409.',
        tags: TAGS,
        body: CreateOrganizationInput,
        success: {
            status: 201,
            description: 'Created. The caller is now its ORG_ADMIN.',
            schema: z.object({
                organization: z.object({ id: z.string(), name: z.string(), slug: z.string() }),
                role: z.literal('ORG_ADMIN'),
            }),
        },
        extraResponses: {
            409: {
                description:
                    'Code `CONFLICT`. An organization already holds this slug. Global, not '
                    + 'per-user: the refusal tells you the slug is taken somewhere, which is '
                    + 'unavoidable for a namespace that appears in URLs.\n\n'
                    + '**This is the duplicate family, not `STALE_DATA`** — retrying the '
                    + 'same body never succeeds, so the remedy is a different slug and never '
                    + 'a retry. Note `CONFLICT` is the generic code every duplicate on this '
                    + 'API raises, so it does not say WHICH field collided; on this '
                    + 'operation there is only one candidate.',
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/org',
        operationId: 'listMyOrganizations',
        summary: 'Organizations the caller belongs to',
        description:
            'Every organization the caller has an `OrgMembership` in, with their role in '
            + 'each. Unpaginated — a person belongs to a handful.\n\n'
            + '**Ordered by when the CALLER JOINED, oldest membership first — not by the '
            + '`createdAt` each row carries**, which is the ORGANIZATION\'s. The two differ '
            + 'whenever somebody joins an organization older than one they founded, so a '
            + 'client that re-sorts on the returned field will reorder the list.\n\n'
            + 'Returns `[]` rather than a 404 for a user who belongs to none, which is '
            + 'the normal state for a farm operator: the organization layer is opt-in.',
        tags: TAGS,
        success: {
            status: 200,
            description: 'The caller\'s organizations.',
            schema: z.object({
                organizations: z.array(OrgSummary.extend({ role: OrgRole })),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/org/{orgSlug}',
        operationId: 'getOrganization',
        summary: 'One organization, with counts and the caller\'s permissions',
        description:
            'Any member may read this, whatever their role. It is the only endpoint that '
            + 'reports the caller\'s six permission flags, so it is what a client calls '
            + 'to decide which of the operations below to offer.\n\n'
            + 'The counts are the whole member and farm inventory — there is no '
            + '`GET /members`, so `counts.members` is as close as a client gets to a '
            + 'member list.\n\n'
            + '`counts.tenants` is the number of farms `GET /tenants` lists for the same '
            + 'caller.',
        tags: TAGS,
        params: OrgParams,
        success: {
            status: 200,
            description: 'The organization.',
            schema: z.object({
                organization: OrgSummary.extend({ updatedAt: z.string().datetime() })
                    .nullable()
                    .openapi({
                        description:
                            'Nullable in practice only through a race — the organization is '
                            + 'resolved before this read, so a null means it was deleted in '
                            + 'between. Treat it as a 404 rather than an empty org.',
                    }),
                counts: z.object({ tenants: z.number().int(), members: z.number().int() }),
                role: OrgRole,
                permissions: OrgPermissions,
            }),
        },
        extraResponses: { ...ORG_CTX_REFUSALS },
    });

    // ── Members ──────────────────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/org/{orgSlug}/members',
        operationId: 'addOrgMember',
        summary: 'Invite a member (same act as POST /invites)',
        description:
            'Issues the same email-bound invite as `POST /api/org/{orgSlug}/invites`, and '
            + 'answers with the same body. **It adds nobody**: no membership and no user '
            + 'row exists until the person accepts, and an ORG_ADMIN\'s AUDITOR access to '
            + 'the farms is written at that moment too.\n\n'
            + 'The response is the same whether or not the address has an account. To '
            + 'change the role of somebody who already joined, use PUT.',
        tags: TAGS,
        params: OrgParams,
        body: AddOrgMemberInput,
        success: {
            status: 201,
            description: 'Invite created. Check `emailSent`.',
            schema: z.object({
                invite: OrgInviteRow,
                url: z.string().openapi({
                    description: 'Relative acceptance path, for when `emailSent` is false.',
                }),
                emailSent: z.boolean(),
            }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS,
            400: { description: 'Invalid body, or the person is already a member.' },
            403: { description: MANAGE_MEMBERS_403 },
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/org/{orgSlug}/members',
        operationId: 'changeOrgMemberRole',
        summary: 'Change a member\'s role',
        description:
            'One atomic transition, replacing the remove-and-re-add workaround that left '
            + 'a window with no access at all. Takes `userId` in the BODY — its sibling '
            + 'DELETE takes the same id in the query string.\n\n'
            + '`transition` says what actually happened and is the field to read: '
            + '`reader_to_admin` fans farm access out, `admin_to_reader` fans it in, and '
            + '`noop` means the member already held the requested role — a success with '
            + 'no side effects, not an error.\n\n'
            + '**Demoting the last ORG_ADMIN is refused**, so an organization cannot be '
            + 'left with nobody able to administer it.',
        tags: TAGS,
        params: OrgParams,
        body: ChangeOrgMemberRoleInput,
        success: {
            status: 200,
            description: 'The membership, and what the change did.',
            schema: z.object({
                membership: OrgMembershipRow,
                transition: z.enum(['noop', 'reader_to_admin', 'admin_to_reader']),
                provisioned: ProvisionResult.nullable(),
                deprovisioned: DeprovisionResult.nullable(),
            }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS,
            400: {
                description:
                    'Includes the last-ORG_ADMIN refusal — demoting the only remaining '
                    + 'administrator.',
            },
            403: { description: MANAGE_MEMBERS_403 },
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/org/{orgSlug}/members',
        operationId: 'removeOrgMember',
        summary: 'Remove a member',
        description:
            'The member is named by a **`userId` QUERY parameter** — unlike PUT next '
            + 'door, which takes it in the body. A missing one is a 400.\n\n'
            + 'Removing an ORG_ADMIN fans in the AUDITOR memberships this organization '
            + 'created, and `deprovisioned.deleted` counts only those: a membership '
            + 'granted by hand inside a farm is preserved, so removal from the '
            + 'organization does not guarantee the person has lost farm access.\n\n'
            + '**Removing the last ORG_ADMIN is refused.**',
        tags: TAGS,
        params: OrgParams,
        query: z.object({
            userId: z.string().openapi({
                description: 'Required. The member to remove. Absent is a 400.',
            }),
        }),
        success: {
            status: 200,
            description: 'Member removed.',
            schema: z.object({
                deleted: z.literal(true),
                wasOrgAdmin: z.boolean().openapi({
                    description:
                        'Whether the fan-in ran at all. False means the member was a reader '
                        + 'and held no fanned-out farm access.',
                }),
                deprovisioned: DeprovisionResult.nullable(),
            }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS,
            400: {
                description:
                    'Missing `userId`, or the last-ORG_ADMIN refusal.',
            },
            403: { description: MANAGE_MEMBERS_403 },
        },
    });

    // ── Invite administration ────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/org/{orgSlug}/invites',
        operationId: 'createOrgInvite',
        summary: 'Invite somebody to the organization',
        description:
            'Creates or refreshes an invite and emails the link. **The email is '
            + 'best-effort**: the invite is committed first, so a mailer failure still '
            + 'returns 201 with `emailSent: false` — and `url` is the copy-paste '
            + 'fallback for exactly that case. Read `emailSent` before telling an '
            + 'administrator the invitation was sent.\n\n'
            + 'The message is written in the INVITER\'s language, not the invitee\'s: an '
            + 'invitee has no user row, so there is no recipient preference to read and '
            + 'any answer picks a proxy.\n\n'
            + '`url` is a path, not an absolute URL — join it to your own origin.',
        tags: TAGS,
        params: OrgParams,
        body: CreateOrgInviteInput,
        success: {
            status: 201,
            description: 'Invite created. Check `emailSent`.',
            schema: z.object({
                invite: OrgInviteRow,
                url: z.string().openapi({
                    description:
                        'Relative acceptance path. Offer it to the administrator whenever '
                        + '`emailSent` is false.',
                }),
                emailSent: z.boolean(),
            }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS, 403: { description: MANAGE_MEMBERS_403 } },
    });

    op(registry, {
        method: 'get',
        path: '/api/org/{orgSlug}/invites',
        operationId: 'listOrgInvites',
        summary: 'Pending invites',
        description:
            'PENDING — non-expired, non-revoked, non-accepted — **plus every invite a '
            + 'mismatched redemption REFUSED** (#3490). An invite that was accepted or '
            + 'has lapsed still simply stops appearing, so this list cannot be used to '
            + 'audit invitation history; `/audit-log` is where membership changes are '
            + 'recorded.\n\n'
            + 'That asymmetry is deliberate. An expired invite merely ran out of time '
            + 'and nothing was taken from anybody; a refusal means a real person '
            + 'followed a real link and was turned away, and the invite is BURNT, so an '
            + 'administrator has something to do about it. Before #3490 that row '
            + 'vanished from both this endpoint and the members screen — the inviter saw '
            + 'no pending invite and no new member, and nothing anywhere said why.',
        tags: TAGS,
        params: OrgParams,
        success: {
            status: 200,
            description: 'Pending invites, plus the ones a mismatched redemption BURNT.',
            schema: z.object({
                invites: z.array(
                    OrgInviteRow.extend({
                        invitedBy: z
                            .object({
                                id: z.string(),
                                name: z.string().nullable(),
                                email: z.string().nullable(),
                            })
                            .nullable(),
                        status: z.enum(['PENDING', 'REFUSED']).openapi({
                            description:
                                'Whether this invite can still be redeemed (#3490). `REFUSED` '
                                + 'means somebody opened the link while signed in with a '
                                + 'DIFFERENT address: `redeemOrgInvite` claims the invite in '
                                + 'Step 1 before Step 3 checks the address, so the attempt '
                                + 'BURNT it — the row is terminal and an administrator must '
                                + 'send a new one. **Derived server-side on purpose**: do not '
                                + 'infer it from `refusedAt`, because two consumers read this '
                                + 'list and an inference duplicated in both is how they come '
                                + 'to disagree about what a row means.',
                        }),
                        refusedAt: z.string().datetime().nullable().openapi({
                            description:
                                'When the refusal happened, or `null` for a pending invite.',
                        }),
                        refusedReason: z.string().nullable().openapi({
                            description:
                                'Why it was refused. `EMAIL_MISMATCH` is the only value today '
                                + 'and the set is CLOSED and ours — a string rather than an '
                                + 'enum so a second reason costs a catalogue entry rather '
                                + 'than a migration, which `invite-refusal-reasons-are-mapped` '
                                + 'enforces. **Never an email address**: the copy a client '
                                + 'shows is keyed on this token, and naming either mailbox '
                                + 'here would put two people’s addresses in a response an '
                                + 'administrative screen logs.',
                        }),
                        inviteDelivery: z.string().nullable().openapi({
                            description:
                                '#1769’s delivery outcome, mapped to this API’s '
                                + 'vocabulary: `BOUNCED`, `COMPLAINED`, or `UNKNOWN` for a '
                                + 'provider event we cannot name. `null` means nothing has '
                                + 'come back — materially different from `UNKNOWN`, because '
                                + 'rendering an unrecognised event as "still pending" is the '
                                + 'bug the field exists to fix. Recorded for org invites '
                                + 'since #1769 and served by this endpoint only since #3490.',
                        }),
                        inviteDeliveryAt: z.string().datetime().nullable().openapi({
                            description:
                                'When the failure was learned, not when the invite was sent.',
                        }),
                    }),
                ),
            }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS, 403: { description: MANAGE_MEMBERS_403 } },
    });

    op(registry, {
        method: 'delete',
        path: '/api/org/{orgSlug}/invites/{inviteId}',
        operationId: 'revokeOrgInvite',
        summary: 'Revoke a pending invite',
        description:
            'A missing invite and one already accepted or revoked are both a 404 — the '
            + 'operation is idempotent in effect, so a second call is a 404 rather than a '
            + 'second success.',
        tags: TAGS,
        params: OrgParams.extend({
            inviteId: z.string().openapi({ description: 'The invite to revoke.' }),
        }),
        success: {
            status: 200,
            description: 'Revoked.',
            schema: z.object({ revoked: z.literal(true) }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS, 403: { description: MANAGE_MEMBERS_403 } },
    });

    // ── The invitee-facing flow ──────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/org/invite/{token}',
        operationId: 'previewOrgInvite',
        summary: 'Preview an invite',
        description:
            'Anonymous-friendly: this is what the invite landing page calls before the '
            + 'invitee has signed in. Edge-public, and it authenticates nothing.\n\n'
            + '**Every unusable state is the same 410** — expired, revoked, already '
            + 'accepted, and never-existed are indistinguishable, so the token is not an '
            + 'enumeration oracle.\n\n'
            + 'With a session, `matchesSession` says whether the signed-in address is the '
            + 'invited one, which is what lets the page warn before the redeem fails. '
            + 'Deliberately proceeds for a SUSPENDED account: previewing discloses '
            + 'nothing and refusing here would strand them on an unexplained error.',
        tags: TAGS,
        params: TokenParams,
        success: {
            status: 200,
            description: 'The invite is redeemable.',
            schema: z.object({
                organizationName: z.string(),
                organizationSlug: z.string(),
                role: OrgRole,
                expiresAt: z.string().datetime(),
                matchesSession: z.boolean().openapi({
                    description:
                        'Whether the current session\'s email is the invited one. False with '
                        + 'no session at all, so it is not a sign-in check.',
                }),
            }),
        },
        extraResponses: {
            410: {
                description:
                    'Not redeemable, and deliberately not saying which of the four reasons '
                    + 'applies. Code `GONE`.',
            },
            429: {
                description:
                    'Rate limited per IP — the preview shares the redeem budget, so a '
                    + 'brute-force over tokens is bounded.',
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/org/invite/{token}',
        operationId: 'redeemOrgInvite',
        summary: 'Redeem an invite',
        description:
            'The JSON way in, and what a non-browser client should use. Requires a '
            + 'session; the signed-in email must be the invited one.\n\n'
            + 'Accepting an ORG_ADMIN invite fans AUDITOR memberships into every farm the '
            + 'organization already holds, reported in `provisioned` — so the response '
            + 'states the farm access the invitee just gained. An ORG_READER invite '
            + 'reports null.\n\n'
            + '**Refused for a suspended account**, before the token is touched, so the '
            + 'invite stays pending for after a reinstatement.\n\n'
            + 'The token is burned on success: a second call is a refusal, not a second '
            + 'membership.',
        tags: TAGS,
        params: TokenParams,
        success: {
            status: 200,
            description: 'Redeemed. The caller is now a member.',
            schema: z.object({
                organizationId: z.string(),
                slug: z.string(),
                role: OrgRole,
                provisioned: ProvisionResult.nullable(),
            }),
        },
        extraResponses: {
            ...codedErrorResponses({
                403:
                    'Code `ACCOUNT_SUSPENDED`. Refused BEFORE the token is touched, so the '
                    + 'invite stays pending and can be redeemed after a reinstatement.',
            }),
            429: { description: 'Rate limited per IP.' },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/org/invite/{token}/start-signin',
        operationId: 'startOrgInviteSignin',
        summary: 'Stash the invite token in a cookie, then send the user to sign in',
        description:
            'A BROWSER step, not an API call. It sets `inflect_org_invite_token` '
            + '(HttpOnly, SameSite=Lax, Secure in production, 10 minutes) and redirects '
            + 'to `/login`; NextAuth\'s sign-in callback reads that cookie afterwards and '
            + 'redeems the invite, which is how an invitee who has no account yet ends up '
            + 'a member.\n\n'
            + 'So the entire effect is a `Set-Cookie` a scripted client cannot act on. '
            + '**Use `POST /api/org/invite/{token}` instead** if you are not a browser.\n\n'
            + 'The cookie name differs from the tenant-invite one on purpose, so somebody '
            + 'holding both kinds of invite does not lose one to the other.\n\n'
            + 'The 4xx and 5xx below come from the shared error envelope; this operation '
            + 'has no refusal of its own — it does not even read the token.',
        tags: TAGS,
        params: TokenParams,
        success: {
            status: 307,
            description:
                'Redirect to `/login`, carrying the invite cookie. No body.',
        },
    });

    for (const method of ['get', 'post'] as const) {
        op(registry, {
            method,
            path: '/api/org/invite/{token}/accept-redirect',
            operationId:
                method === 'get' ? 'acceptOrgInviteRedirect' : 'acceptOrgInvitePost',
            summary: method === 'get'
                ? 'Send an invite link to the page that can accept it'
                : 'Redeem an invite and redirect into the organization',
            description: method === 'get'
                ? 'A `303` to `/invite/org/{token}`, and NOTHING else — it does not '
                    + 'redeem, since #3347. Both methods were the same handler with the '
                    + 'same redeeming effect, so a browser prefetching or prerendering '
                    + 'this URL on a signed-in machine burned the token with nobody '
                    + 'clicking, and the person then met the error page for an invite '
                    + 'they had just accepted. POST is the redeemer; the page it '
                    + 'redirects to carries the control that sends it.\n\n'
                    + 'It is a 303 rather than a 307 deliberately: a 307 preserves the '
                    + 'method, which for a prefetched GET is the navigation being '
                    + 'redirected away from.'
                : 'The form-submit target for the invite page, and the only redeemer '
                    + '(#3347).\n\n'
                    + '**Every outcome is a redirect, including failure**, because a '
                    + 'browser is what lands here and a JSON 403 would be rendered as '
                    + 'JSON:\n\n'
                    + '  · success → `303` to `/invite/accepted?org={slug}`, which refreshes '
                    + 'the session cookie and then opens `/org/{slug}`\n'
                    + '  · suspended → `303` to '
                    + '`/invite/org/{token}?error=ACCOUNT_SUSPENDED`, and the invite is '
                    + 'left pending\n'
                    + '  · any other failure → `303` to '
                    + '`/invite/org/{token}?error=<CODE>`\n'
                    + '  · no session → `307` to `/login?callbackUrl=…`\n\n'
                    + 'A client MUST NOT read a 3xx here as success — read the '
                    + '`Location`.\n\n'
                    + 'The `error` parameter is a CLOSED SET since #3348: '
                    + '`INVITE_NOT_FOUND`, `INVITE_REVOKED`, `INVITE_EXPIRED`, '
                    + '`INVITE_ALREADY_ACCEPTED`, `INVITE_EMAIL_MISMATCH`, '
                    + '`ACCOUNT_SUSPENDED`, and `INVITE_REDEMPTION_FAILED` for anything '
                    + 'else. It carried `err.message` — English developer prose the '
                    + 'page printed verbatim — and a code is what lets the page hold the '
                    + 'copy in both catalogues.\n\n'
                    + 'These codes do NOT widen disclosure. The preview endpoint '
                    + 'collapses every unusable state into one 410 so the token is not '
                    + 'an oracle, and that still holds: reaching this refusal needs a '
                    + 'valid session AND the token, so telling that caller their invite '
                    + 'expired rather than "this link does not work" discloses nothing '
                    + 'they could not already infer.',
            tags: TAGS,
            params: TokenParams,
            success: {
                status: 303,
                description: method === 'get'
                    ? 'Redirect to `/invite/org/{token}`. No body, and no state change.'
                    : 'Redirect. The `Location` says whether it worked — '
                        + '`/invite/accepted?org={slug}` on success, `/invite/org/{token}?error=<CODE>` on failure. No '
                        + 'body.',
            },
            extraResponses: {
                307: {
                    description:
                        'No session: redirect to `/login` with a `callbackUrl` back here.',
                },
                429: { description: 'Rate limited per IP.' },
            },
        });
    }

    // ── Farms under the organization ─────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/org/{orgSlug}/tenants',
        operationId: 'createOrgTenant',
        summary: 'Create a farm inside the organization',
        description:
            'The creator becomes OWNER of the new farm. `provisionedAdmins` then counts '
            + 'the OTHER ORG_ADMINs fanned in as AUDITORs — the creator is excluded '
            + 'because their OWNER row already exists and the unique constraint keeps it.\n\n'
            + 'So a `provisionedAdmins` of 0 in a one-admin organization is correct and '
            + 'not a failed fan-out.\n\n'
            + 'Follows the runtime flag `social.farm-registration`, exactly as '
            + '`POST /api/me/farms` does: while it is off for the caller this answers 404.',
        tags: TAGS,
        params: OrgParams,
        body: CreateOrgTenantInput,
        success: {
            status: 201,
            description: 'Farm created, and the other administrators fanned in.',
            schema: z.object({
                tenant: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
                provisionedAdmins: z.number().int().openapi({
                    description:
                        'Other ORG_ADMINs given AUDITOR access. Excludes the creator, who is '
                        + 'OWNER.',
                }),
            }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS,
            403: {
                description:
                    MANAGE_TENANTS_403
                    + ' Or code `FARM_LIMIT_REACHED`: the caller becomes OWNER of the new farm, '
                    + 'and already owns the maximum number of farms, given in `params.max`.',
            },
            409: {
                description:
                    'Code `CONFLICT`, raised on the unique-constraint violation. The farm '
                    + 'slug is taken — and the namespace is GLOBAL, not per-organization, '
                    + 'so a slug another organization is using collides here too.\n\n'
                    + '**Duplicate family, not `STALE_DATA`**: retrying the same body '
                    + 'never succeeds. Send a different slug.',
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/org/{orgSlug}/tenants',
        operationId: 'listOrgTenants',
        summary: 'Farms under the organization',
        description:
            'Any member may read this, whatever their role — and note that reading the '
            + 'LIST is not access to the farms on it. Oldest first, unpaginated.\n\n'
            + 'Soft-deleted farms are excluded. `counts.tenants` on '
            + '`GET /api/org/{orgSlug}` is the length of this list. A farm whose own access rules '
            + 'currently hold the caller out is left out too, so the list is per person.',
        tags: TAGS,
        params: OrgParams,
        success: {
            status: 200,
            description: 'The organization\'s farms.',
            schema: z.object({
                tenants: z.array(
                    z.object({
                        id: z.string(),
                        slug: z.string(),
                        name: z.string(),
                        industry: z.string().nullable(),
                        createdAt: z.string().datetime(),
                    }),
                ),
            }),
        },
        extraResponses: { ...ORG_CTX_REFUSALS },
    });

    op(registry, {
        method: 'delete',
        path: '/api/org/{orgSlug}/tenants/{tenantId}',
        operationId: 'removeOrgTenant',
        summary: 'Remove a farm from the organization',
        description:
            '**A SOFT delete, and the word "remove" is the honest one.** The farm is '
            + 'marked deleted — filtered out of tenant resolution and every listing, so '
            + 'nobody can reach it — but no data is purged. This is not an erasure and '
            + 'must not be offered to a user as one. Its public page and its ACTIVE exchange '
            + 'listings are withdrawn with it, and restoring the farm does not bring them back.\n\n'
            + 'Organization-scoped: a farm id belonging to another organization is a 404, '
            + 'so the endpoint cannot be used to probe for farms elsewhere.',
        tags: TAGS,
        params: OrgParams.extend({
            tenantId: z.string().openapi({
                description: 'The farm to remove. One outside this organization is a 404.',
            }),
        }),
        success: {
            status: 200,
            description: 'The farm, as it was when marked deleted.',
            schema: z.object({
                tenant: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
            }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS, 403: { description: MANAGE_TENANTS_403 } },
    });

    // ── Portfolio ────────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/org/{orgSlug}/portfolio',
        operationId: 'getOrgPortfolio',
        summary: 'The cross-farm portfolio, in one of four views',
        description:
            '**`view` is REQUIRED and decides the response SHAPE, not just its '
            + 'contents** — there are four bodies behind this one 200, and two of them '
            + 'are not wrapped:\n\n'
            + '  · `summary` → a `PortfolioSummary`, **bare**\n'
            + '  · `trends` → a `PortfolioTrend`, **bare**\n'
            + '  · `health` → `{ rows: TenantHealthRow[] }`\n'
            + '  · `evidence` → `{ rows: OverdueEvidenceRow[], nextCursor }`\n\n'
            + 'Omitting `view` is a 400 — there is no default. An unsupported value is a '
            + '400 naming the four, and that includes **`practices`**, which was a real '
            + 'fifth view until the `Practice` model was removed.\n\n'
            + '`evidence` additionally requires `canDrillDown`, so an ORG_READER gets a '
            + '403 rather than an empty list, which would read as "no '
            + 'overdue evidence".\n\n'
            + '`days` applies to `trends` only (default 90); `cursor` and `limit` to '
            + '`evidence` only. An invalid `days` is a 400, but an invalid `cursor` or '
            + '`limit` silently resets to the first page at the default size — lenient on '
            + 'read, because a cursor is opaque to the client that holds it.',
        tags: TAGS,
        params: OrgParams,
        query: z.object({
            view: z.enum(['summary', 'health', 'trends', 'evidence']).openapi({
                description: 'Required. Selects which of the four response bodies you get.',
            }),
            days: z.coerce.number().int().positive().optional().openapi({
                description:
                    '`view=trends` only. Defaults to 90. Clamped by the data that exists — '
                    + 'compare `daysAvailable` with `daysRequested`. Zero or negative is a 400.',
            }),
            cursor: z.string().optional().openapi({
                description:
                    '`view=evidence` only. Opaque — pass back what the previous response '
                    + 'returned in `nextCursor`. An unparseable one resets to page one '
                    + 'rather than failing.',
            }),
            limit: z.coerce.number().int().optional().openapi({
                description:
                    '`view=evidence` only. Defaults to 50, clamped to 200. A non-positive '
                    + 'value is ignored rather than refused.',
            }),
        }),
        success: {
            status: 200,
            description:
                'One of four bodies, selected by `view`. Two are bare and two are wrapped '
                + 'in `rows` — see the description.',
            schema: z.union([
                PortfolioSummary,
                PortfolioTrend,
                z.object({ rows: z.array(TenantHealthRow) }),
                z.object({
                    rows: z.array(OverdueEvidenceRow),
                    nextCursor: z.string().nullable().openapi({
                        description: 'Null on the last page.',
                    }),
                }),
            ]),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS,
            400: {
                description:
                    'Missing `view`, an unsupported `view` (`practices` included), or an '
                    + 'invalid `days`.',
            },
            403: {
                description:
                    '`canViewPortfolio` is required for every view, and `canDrillDown` '
                    + 'additionally for `view=evidence`. '
                    + MFA_CLAUSE,
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/org/{orgSlug}/portfolio/export',
        operationId: 'exportOrgPortfolio',
        summary: 'Download the portfolio as CSV',
        description:
            '**Not a table.** One `text/csv` body holding several sections — portfolio '
            + 'summary, tenant health, and overdue evidence — separated by blank rows and '
            + '`# Section` banner rows, so the column count varies down the file. Built '
            + 'for a spreadsheet; a parser that assumes one rectangular table will '
            + 'misread it.\n\n'
            + '**An ORG_READER gets a 200 with the evidence section ABSENT**, not a 403. '
            + 'Partial export by role is the intent: a reader may legitimately export the '
            + 'summary, and failing the whole download would deny them that. So a client '
            + 'must not treat a missing section as a truncated response.\n\n'
            + 'Only `canExportReports` gates the call itself, and both roles have it.\n\n'
            + '`Content-Disposition` carries a generated filename of '
            + '`{orgSlug}_portfolio_{YYYY-MM-DD}.csv`, and the response is `no-store`. '
            + 'PDF is deliberately not offered.'
            + CSV_IN_READERS_LANGUAGE,
        tags: TAGS,
        params: OrgParams,
        success: {
            status: 200,
            description: 'The multi-section CSV.',
            content: { 'text/csv': z.string() },
            headers: {
                'Content-Disposition': {
                    description:
                        'Attachment, with a dated filename derived from the organization slug.',
                    schema: { type: 'string' },
                },
            },
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS,
            403: {
                description: '`canExportReports` is required. ' + MFA_CLAUSE,
            },
        },
    });

    // ── Dashboard widgets ────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/org/{orgSlug}/dashboard/widgets',
        operationId: 'listOrgDashboardWidgets',
        summary: 'The organization dashboard\'s widgets',
        description:
            'Every widget, oldest first. That order is only a tiebreak: the layout lives '
            + 'in each widget\'s `position`, which is what the drag-to-reorder surface '
            + 'writes.\n\n'
            + 'A newly created organization already has five — the default preset is '
            + 'seeded in the creation transaction — so an empty array means somebody '
            + 'deleted them, not that the dashboard was never set up.\n\n'
            + 'Gated on `canViewPortfolio`, so both roles may read.',
        tags: TAGS,
        params: OrgParams,
        success: {
            status: 200,
            description: 'The widgets.',
            schema: z.object({ widgets: z.array(OrgDashboardWidget) }),
        },
        extraResponses: { ...ORG_CTX_REFUSALS },
    });

    op(registry, {
        method: 'post',
        path: '/api/org/{orgSlug}/dashboard/widgets',
        operationId: 'createOrgDashboardWidget',
        summary: 'Add a widget',
        description:
            'The body is validated per `(type, chartType)` pair, so `config` is a '
            + 'constrained shape rather than an arbitrary blob — a mismatched pair is a '
            + '400, not a stored widget that renders nothing.\n\n'
            + 'Gated on `canConfigureDashboard` — ORG_ADMIN only.',
        tags: TAGS,
        params: OrgParams,
        body: CreateOrgDashboardWidgetInput,
        success: {
            status: 201,
            description: 'The created widget.',
            schema: z.object({ widget: OrgDashboardWidget }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS,
            403: {
                description:
                    CONFIGURE_DASHBOARD_403
                    + ' Or code `ORG_WIDGET_LIMIT_REACHED`: the dashboard already holds the most '
                    + 'widgets allowed, given in `params.max`. Remove one first.',
            },
        },
    });

    op(registry, {
        method: 'patch',
        path: '/api/org/{orgSlug}/dashboard/widgets/{widgetId}',
        operationId: 'updateOrgDashboardWidget',
        summary: 'Update a widget',
        description:
            'Scoped to the `(organization, widget)` pair, so a widget id from another '
            + 'organization is a 404 and never a 403 — the id discloses nothing.\n\n'
            + 'Gated on `canConfigureDashboard`.',
        tags: TAGS,
        params: OrgParams.extend({
            widgetId: z.string().openapi({
                description: 'The widget. One owned by another organization is a 404.',
            }),
        }),
        body: UpdateOrgDashboardWidgetInput,
        success: {
            status: 200,
            description: 'The updated widget.',
            schema: z.object({ widget: OrgDashboardWidget }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS,
            403: { description: CONFIGURE_DASHBOARD_403 },
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/org/{orgSlug}/dashboard/widgets/{widgetId}',
        operationId: 'deleteOrgDashboardWidget',
        summary: 'Delete a widget',
        description:
            'A real delete — the row is removed. Scoped to the `(organization, widget)` '
            + 'pair, and a widget that matched nothing is a **404 rather than a 200 with '
            + 'a zero count**, so "already gone" is distinguishable from "deleted".\n\n'
            + 'Deleting every widget leaves an empty dashboard; the five-widget default '
            + 'is seeded at organization creation only and is not restored.',
        tags: TAGS,
        params: OrgParams.extend({
            widgetId: z.string().openapi({
                description: 'The widget. One owned by another organization is a 404.',
            }),
        }),
        success: {
            status: 200,
            description: 'Deleted.',
            schema: z.object({ deleted: z.literal(true), id: z.string() }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS,
            403: { description: CONFIGURE_DASHBOARD_403 },
        },
    });

    // ── Audit ────────────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/org/{orgSlug}/audit-log',
        operationId: 'listOrgAuditLog',
        summary: 'The organization\'s audit ledger',
        description:
            'The immutable, hash-chained `OrgAuditLog` for this organization — newest '
            + 'first, cursor-paginated.\n\n'
            + '**Gated on `canManageMembers`, not on a reading flag.** Every action it '
            + 'records is a privilege change, so an ORG_READER may not see who gained '
            + 'access to what. That is parity with `/members` rather than an oversight.\n\n'
            + 'Each row carries `entryHash` and `previousHash`, so a client can verify '
            + 'chain continuity itself. `previousHash` is null on the first entry only — '
            + 'a null anywhere else is a broken chain.\n\n'
            + 'The five `action` values are the whole enum; an unrecognised filter value '
            + 'is a 400 listing them, rather than an empty page.',
        tags: TAGS,
        params: OrgParams,
        query: z.object({
            cursor: z.string().optional().openapi({
                description: 'Opaque — the previous response\'s `nextCursor`.',
            }),
            limit: z.coerce.number().int().positive().optional().openapi({
                description: 'Defaults to 20, capped at 100. Zero or negative is a 400.',
            }),
            action: z
                .enum([
                    'ORG_MEMBER_ADDED',
                    'ORG_MEMBER_REMOVED',
                    'ORG_MEMBER_ROLE_CHANGED',
                    'ORG_ADMIN_PROVISIONED_TO_TENANTS',
                    'ORG_ADMIN_DEPROVISIONED_FROM_TENANTS',
                ])
                .optional()
                .openapi({ description: 'Optional filter. An unknown value is a 400.' }),
        }),
        success: {
            status: 200,
            description: 'A page of the ledger, newest first.',
            schema: z.object({
                rows: z.array(OrgAuditRow),
                nextCursor: z.string().nullable().openapi({
                    description: 'Null on the last page.',
                }),
            }),
        },
        extraResponses: {
            ...ORG_CTX_REFUSALS, 403: { description: MANAGE_MEMBERS_403 } },
    });
}
