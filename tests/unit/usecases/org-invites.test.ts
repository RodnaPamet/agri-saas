/* eslint-disable @typescript-eslint/no-explicit-any -- test mocks + fake DB. */
/**
 * Unit tests for `src/app-layer/usecases/org-invites.ts` — the
 * organization-invite lifecycle.
 *
 * Wave-6 / stage-3d branch coverage. The biggest remaining
 * untested usecase file (512 lines) and one of the THREE paths
 * that can write an `OrgMembership` row (per CLAUDE.md's Epic 1
 * section + `tests/guardrails/no-auto-join.test.ts`). A bug here
 * either lets a leaked token redeem successfully OR silently
 * fails to fire the provisioning fan-out for an ORG_ADMIN —
 * both compliance-critical.
 *
 * Branch matrix covered:
 *
 *   createOrgInviteToken:
 *     - empty email reject
 *     - invalid role reject
 *     - existing user → already-member reject
 *     - new email → no membership check, upsert create
 *     - audit-emit success + audit-emit failure (swallowed)
 *
 *   revokeOrgInvite:
 *     - not-found (or already accepted / revoked)
 *     - happy path + audit
 *     - audit failure swallowed
 *
 *   listPendingOrgInvites:
 *     - pending-OR-refused filter shape, revoked excluded at the top level
 *     - an explicit SELECT with no `token` (#1450's finding in the org twin)
 *     - a derived `status` and a MAPPED delivery token
 *
 *   previewOrgInviteByToken (5 outcome branches):
 *     - invite not found → null
 *     - revoked → null
 *     - accepted → null
 *     - expired → null
 *     - happy + matchesSession TRUE (case-insensitive)
 *     - happy + matchesSession FALSE (no session email)
 *
 *   redeemOrgInvite (the high-risk path):
 *     - atomic claim succeeds (count === 1)
 *     - claim fails + invite not found → notFound
 *     - claim fails + revoked → gone
 *     - claim fails + expired → gone
 *     - claim fails + already accepted → gone
 *     - claim fails + race (no specific reason) → internal
 *     - Step 2 invariant: re-fetch returns null → internal
 *     - Step 3 email mismatch → forbidden (token already burnt)
 *     - Step 3 records `refusedAt`/`refusedReason` and audits the DOMAIN only
 *     - Step 3 still refuses when that bookkeeping write fails
 *     - Step 4 organization missing → internal
 *     - Step 5 provision triggers for ORG_ADMIN (not ORG_READER)
 *     - Step 6 audits fire for INVITE_REDEEMED + MEMBER_ADDED
 *     - Step 6 PROVISIONED_TO_TENANTS only when provision.created > 0
 *     - safeOrgAudit swallows audit-emit failures
 */

const auditCalls: any[] = [];
const provisionCalls: any[] = [];

jest.mock('@/lib/audit/org-audit-writer', () => ({
    appendOrgAuditEntry: jest.fn(async (entry: any) => {
        auditCalls.push(entry);
    }),
}));

jest.mock('@/app-layer/usecases/org-provisioning', () => ({
    provisionOrgAdminToTenants: jest.fn(async (orgId: string, userId: string) => {
        provisionCalls.push({ orgId, userId });
        return { created: 1, tenantIds: ['t-1'] };
    }),
}));

jest.mock('@/lib/security/encryption', () => ({
    hashForLookup: jest.fn((s: string) => `hash(${s})`),
    hashForLookupCandidates: jest.fn((s: string) => [`hash(${s})`]),
}));

const mockPrisma: any = {
    // #1237: the email lookup is `findFirst` over the candidate list now. Both
    // names share ONE fn so a test's single `mockResolvedValue` drives the code
    // whichever method it calls.
    user: (() => {
        const find = jest.fn();
        return { findUnique: find, findFirst: find };
    })(),
    orgMembership: { findUnique: jest.fn(), upsert: jest.fn() },
    orgInvite: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
    },
    organization: { findUnique: jest.fn() },
    $transaction: jest.fn(async (cb: any) =>
        cb({
            // `lockUserRowForWrite` (#3839).
            $queryRaw: jest.fn(async () => [{ id: 'u-redeemer', pseudonymisedAt: null }]),
            orgMembership: { upsert: mockPrisma.orgMembership.upsert },
            organization: { findUnique: mockPrisma.organization.findUnique },
        }),
    ),
};
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    prisma: mockPrisma,
    default: mockPrisma,
}));

jest.mock('@/lib/observability/logger', () => ({
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));

import {
    createOrgInviteToken,
    revokeOrgInvite,
    listPendingOrgInvites,
    previewOrgInviteByToken,
    redeemOrgInvite,
} from '@/app-layer/usecases/org-invites';
import { appendOrgAuditEntry } from '@/lib/audit/org-audit-writer';
import { provisionOrgAdminToTenants } from '@/app-layer/usecases/org-provisioning';
import { storedInviteToken } from '@/lib/invites/invite-token';
import { tokenOf } from '../../helpers/invite-token';
import type { OrgContext } from '@/app-layer/types';

const orgCtx: OrgContext = {
    requestId: 'req-test',
    userId: 'user-actor',
    organizationId: 'org-1',
    orgSlug: 'acme',
    orgRole: 'ORG_ADMIN' as any,
    permissions: {} as any,
};

beforeEach(() => {
    auditCalls.length = 0;
    provisionCalls.length = 0;
    [
        mockPrisma.user.findUnique,
        mockPrisma.orgMembership.findUnique, mockPrisma.orgMembership.upsert,
        mockPrisma.orgInvite.findFirst, mockPrisma.orgInvite.findFirst,
        mockPrisma.orgInvite.findMany, mockPrisma.orgInvite.upsert,
        mockPrisma.orgInvite.update, mockPrisma.orgInvite.updateMany,
        mockPrisma.organization.findUnique,
        appendOrgAuditEntry as jest.Mock,
        provisionOrgAdminToTenants as jest.Mock,
    ].forEach((m: any) => m.mockReset && m.mockReset());
    // Re-arm default behaviours.
    (appendOrgAuditEntry as jest.Mock).mockImplementation(async (entry: any) => {
        auditCalls.push(entry);
    });
    (provisionOrgAdminToTenants as jest.Mock).mockImplementation(async (orgId: string, userId: string) => {
        provisionCalls.push({ orgId, userId });
        return { created: 1, tenantIds: ['t-1'] };
    });
});

// ──────────────────────────────────────────────────────────────────────
// createOrgInviteToken
// ──────────────────────────────────────────────────────────────────────
describe('createOrgInviteToken', () => {
    it('rejects empty email with badRequest', async () => {
        await expect(
            createOrgInviteToken(orgCtx, { email: '   ', role: 'ORG_READER' as any }),
        ).rejects.toThrow(/email is required/i);
    });

    it('rejects an invalid role with badRequest naming the value', async () => {
        await expect(
            createOrgInviteToken(orgCtx, { email: 'x@y.z', role: 'OWNER' as any }),
        ).rejects.toThrow(/invalid role 'owner'/i);
    });

    it('REJECTS when the user already has an OrgMembership in this org', async () => {
        // Compliance-critical guard: prevents an admin from "inviting"
        // a current member to a different role via the invite flow
        // (the proper path is `updateOrgMemberRole`).
        mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'u-existing' });
        mockPrisma.orgMembership.findUnique.mockResolvedValueOnce({ role: 'ORG_READER' });

        await expect(
            createOrgInviteToken(orgCtx, { email: 'bob@example.com', role: 'ORG_ADMIN' as any }),
        ).rejects.toThrow(/already a member.*ORG_READER/);
        expect(mockPrisma.orgInvite.upsert).not.toHaveBeenCalled();
    });

    it('creates a fresh invite when the email has no existing user', async () => {
        mockPrisma.user.findUnique.mockResolvedValueOnce(null);
        mockPrisma.orgInvite.upsert.mockResolvedValueOnce({
            id: 'inv-1', token: 'tok-abc', email: 'new@example.com',
        });

        const result = await createOrgInviteToken(orgCtx, {
            email: 'NEW@example.com',
            role: 'ORG_READER' as any,
        });

        // Email normalized to lowercase + trimmed; URL uses raw token.
        expect(mockPrisma.orgInvite.upsert.mock.calls[0][0].create.email).toBe('new@example.com');
        const token = tokenOf(result.url);
        expect(result.url).toBe(`/invite/org/${token}`);
        const write = mockPrisma.orgInvite.upsert.mock.calls[0][0];
        expect(write.create.token).toBe(storedInviteToken(token));
        expect(write.update.token).toBe(storedInviteToken(token));
        expect(result.invite).not.toHaveProperty('token');
        // Membership-lookup is skipped when the user doesn't exist.
        expect(mockPrisma.orgMembership.findUnique).not.toHaveBeenCalled();
    });

    it('re-issues an invite (upsert update branch) when the email already had a prior invite', async () => {
        // Re-invite after expiry / revocation: upsert.update clears
        // acceptedAt + revokedAt so the new token works cleanly.
        mockPrisma.user.findUnique.mockResolvedValueOnce(null);
        mockPrisma.orgInvite.upsert.mockResolvedValueOnce({
            id: 'inv-1', token: 'tok-new', email: 'reinvite@example.com',
        });

        await createOrgInviteToken(orgCtx, { email: 'reinvite@example.com', role: 'ORG_ADMIN' as any });

        const update = mockPrisma.orgInvite.upsert.mock.calls[0][0].update;
        expect(update.acceptedAt).toBeNull();
        expect(update.revokedAt).toBeNull();
        expect(update.role).toBe('ORG_ADMIN');
    });

    it('audit-emit failure does NOT fail the user-facing create', async () => {
        mockPrisma.user.findUnique.mockResolvedValueOnce(null);
        mockPrisma.orgInvite.upsert.mockResolvedValueOnce({
            id: 'inv-1', token: 'tok-1', email: 'x@y.z',
        });
        (appendOrgAuditEntry as jest.Mock).mockRejectedValueOnce(new Error('audit db down'));

        const result = await createOrgInviteToken(orgCtx, {
            email: 'x@y.z', role: 'ORG_READER' as any,
        });

        // Best-effort audit — the privilege change is durable in the
        // DB row, audit failure can't roll that back.
        expect(result.invite.id).toBe('inv-1');
    });
});

// ──────────────────────────────────────────────────────────────────────
// revokeOrgInvite
// ──────────────────────────────────────────────────────────────────────
describe('revokeOrgInvite', () => {
    it('throws notFound when the invite is missing OR already accepted/revoked', async () => {
        // The findFirst filter already excludes accepted/revoked rows,
        // so any null result is the not-found path — collapsing all
        // three states into one 404 keeps the API enumeration-safe.
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce(null);
        await expect(
            revokeOrgInvite(orgCtx, { inviteId: 'inv-missing' }),
        ).rejects.toThrow(/invite not found or already accepted\/revoked/i);
        expect(mockPrisma.orgInvite.update).not.toHaveBeenCalled();
    });

    it('stamps revokedAt + fires ORG_INVITE_REVOKED audit on happy path', async () => {
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1', email: 'bob@example.com', role: 'ORG_READER',
        });
        mockPrisma.orgInvite.update.mockResolvedValueOnce({ id: 'inv-1' });

        await revokeOrgInvite(orgCtx, { inviteId: 'inv-1' });

        expect(mockPrisma.orgInvite.update).toHaveBeenCalledWith({
            where: { id: 'inv-1' },
            data: { revokedAt: expect.any(Date) },
        });
        expect(auditCalls).toHaveLength(1);
        expect(auditCalls[0].action).toBe('ORG_INVITE_REVOKED');
    });

    it('SWALLOWS audit failure — the revoke still succeeds', async () => {
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1', email: 'x@y.z', role: 'ORG_READER',
        });
        mockPrisma.orgInvite.update.mockResolvedValueOnce({ id: 'inv-1' });
        (appendOrgAuditEntry as jest.Mock).mockRejectedValueOnce(new Error('audit db down'));

        // Should resolve cleanly (revoke is durable in the DB).
        await expect(revokeOrgInvite(orgCtx, { inviteId: 'inv-1' })).resolves.toBeUndefined();
    });
});

// ──────────────────────────────────────────────────────────────────────
// listPendingOrgInvites
// ──────────────────────────────────────────────────────────────────────
describe('listPendingOrgInvites', () => {
    it('queries pending OR refused, never revoked', async () => {
        // This asserted a FLAT `where` — `acceptedAt: null`, `revokedAt: null`,
        // `expiresAt: { gt }` — until #3490, and the flat shape WAS the defect
        // rather than a description of it: a refused invite is
        // `acceptedAt != null`, so it was filtered out and the row left the
        // members screen entirely. The inviter saw no pending invite and no new
        // member. The tenant twin's test pinned the identical bug (#3464).
        //
        // `organizationId` and `revokedAt: null` stay at the TOP level,
        // outside the `OR`. For the org id that is isolation and nothing may
        // move it; for `revokedAt` it is deliberate — a revoked invite is gone
        // whichever branch would otherwise match it, and putting it inside
        // would make a refused-then-revoked row come back.
        mockPrisma.orgInvite.findMany.mockResolvedValueOnce([]);
        await listPendingOrgInvites(orgCtx);

        const where = mockPrisma.orgInvite.findMany.mock.calls[0][0].where;
        expect(where.organizationId).toBe('org-1');
        expect(where.revokedAt).toBeNull();
        expect(where.OR).toHaveLength(2);
        // Branch 1: still pending — nobody has used it and it has not lapsed.
        expect(where.OR[0].acceptedAt).toBeNull();
        expect(where.OR[0].expiresAt).toEqual({ gt: expect.any(Date) });
        // Branch 2: refused. NO expiry clause — the invite is dead either way,
        // and hiding the refusal after seven days would take the explanation
        // away exactly when somebody asks why their colleague never got in.
        expect(where.OR[1]).toEqual({ refusedAt: { not: null } });
        // And the flat form must NOT come back: an `acceptedAt: null` beside
        // the `OR` would AND with both branches and re-hide every refusal,
        // which is the regression this whole change is about.
        expect(where.acceptedAt).toBeUndefined();
    });

    it('SELECTS rather than includes, and the token is not among the columns', async () => {
        // #1450's finding in the org twin, which that PR fixed for
        // `TenantInvite` and never reached here. A bare `include` returns every
        // scalar, and one of this model's scalars is `token` — the bearer
        // credential `/invite/org/[token]` accepts, live until `expiresAt`.
        //
        // Worse than the tenant case in the way that matters: `members/page.tsx`
        // does `JSON.parse(JSON.stringify(invites))` and hands the whole row to
        // a CLIENT component, so every pending invite's live token was
        // serialised into the RSC payload of a page. `PendingInviteRow` there
        // declares no `token`, which is what made it invisible — the type looks
        // like it prevents this, and the `JSON.parse` boundary is `any`.
        mockPrisma.orgInvite.findMany.mockResolvedValueOnce([]);
        await listPendingOrgInvites(orgCtx);

        const args = mockPrisma.orgInvite.findMany.mock.calls[0][0];
        expect(args.include).toBeUndefined();
        expect(args.select).toBeDefined();
        expect(args.select.token).toBeUndefined();
        // The refusal columns, or the derived status is a guess: dropping
        // either would make every row read as PENDING — green on the shape
        // assertion above, and the members screen back to showing nothing.
        expect(args.select.refusedAt).toBe(true);
        expect(args.select.refusedReason).toBe(true);
    });

    it('derives status and MAPS the delivery kind, never passing the provider token through', async () => {
        // Two things a client must not be made to infer. `status` is derived
        // here because two consumers read this list — the page and
        // `GET /api/org/{orgSlug}/invites` — and an inference duplicated in
        // both is how they come to disagree about what a row means.
        //
        // `deliveryFailureKind` holds Resend's vocabulary (`'email.bounced'`),
        // which is not this API's. The org members table used to derive the
        // token itself, in the browser, which was a second answer to "what
        // does an unrecognised provider event mean" — the question
        // `inviteDeliveryToken`'s UNKNOWN arm exists to settle once.
        mockPrisma.orgInvite.findMany.mockResolvedValueOnce([
            {
                id: 'inv-pending', email: 'a@b.c', role: 'ORG_READER',
                refusedAt: null, refusedReason: null,
                deliveryFailureKind: null, deliveryFailedAt: null,
            },
            {
                id: 'inv-refused', email: 'd@e.f', role: 'ORG_READER',
                refusedAt: new Date('2026-12-11T09:00:00Z'),
                refusedReason: 'EMAIL_MISMATCH',
                deliveryFailureKind: 'email.bounced',
                deliveryFailedAt: new Date('2026-12-10T09:00:00Z'),
            },
        ]);
        const rows = await listPendingOrgInvites(orgCtx);

        expect(rows.map((r) => r.status)).toEqual(['PENDING', 'REFUSED']);
        expect(rows[0].inviteDelivery).toBeNull();
        expect(rows[1].inviteDelivery).toBe('BOUNCED');
        expect(rows[1].refusedReason).toBe('EMAIL_MISMATCH');
        // The raw provider kind stays server-side, so a provider change is not
        // a client change.
        expect(rows[1]).not.toHaveProperty('deliveryFailureKind');
    });
});

// ──────────────────────────────────────────────────────────────────────
// previewOrgInviteByToken — five outcome branches
// ──────────────────────────────────────────────────────────────────────
describe('previewOrgInviteByToken', () => {
    it('returns null when no invite matches the token', async () => {
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce(null);
        const result = await previewOrgInviteByToken('bogus', 'user@x.y');
        expect(result).toBeNull();
    });

    it('returns null when the invite has been revoked', async () => {
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            email: 'x@y.z', revokedAt: new Date(), acceptedAt: null,
            expiresAt: new Date(Date.now() + 1_000_000),
            role: 'ORG_READER', organization: { name: 'X', slug: 'x' },
        });
        const result = await previewOrgInviteByToken('tok-revoked', null);
        expect(result).toBeNull();
    });

    it('returns null when the invite has already been accepted', async () => {
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            email: 'x@y.z', revokedAt: null, acceptedAt: new Date(),
            expiresAt: new Date(Date.now() + 1_000_000),
            role: 'ORG_READER', organization: { name: 'X', slug: 'x' },
        });
        const result = await previewOrgInviteByToken('tok-accepted', null);
        expect(result).toBeNull();
    });

    it('returns null when the invite has expired', async () => {
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            email: 'x@y.z', revokedAt: null, acceptedAt: null,
            expiresAt: new Date('2020-01-01'),
            role: 'ORG_READER', organization: { name: 'X', slug: 'x' },
        });
        const result = await previewOrgInviteByToken('tok-expired', null);
        expect(result).toBeNull();
    });

    it('matchesSession=true when sessionEmail equals invite.email (case-insensitive)', async () => {
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            email: 'bob@example.com', revokedAt: null, acceptedAt: null,
            expiresAt: new Date(Date.now() + 1_000_000),
            role: 'ORG_ADMIN',
            organization: { name: 'Acme', slug: 'acme' },
        });

        const result = await previewOrgInviteByToken('tok', '  BOB@example.com ');

        expect(result?.matchesSession).toBe(true);
        expect(result?.organizationName).toBe('Acme');
        expect(result?.role).toBe('ORG_ADMIN');
    });

    it('carries the invited DOMAIN and never the address (#3490)', async () => {
        // This page is PUBLIC — anyone holding the token sees it, and a token
        // gets forwarded — so the full address would tell a stranger who was
        // invited. The domain is enough for the reader to recognise which of
        // their own mailboxes was meant, and a leak discloses a provider
        // rather than a person.
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            email: 'Bob@Example.COM', revokedAt: null, acceptedAt: null,
            expiresAt: new Date(Date.now() + 1_000_000),
            role: 'ORG_READER',
            organization: { name: 'Acme', slug: 'acme' },
        });

        const result = await previewOrgInviteByToken('tok', null);

        expect(result?.invitedDomain).toBe('example.com');
        expect(JSON.stringify(result)).not.toContain('Bob');
    });

    it('invitedDomain is null for a malformed stored address, never a throw', async () => {
        // Not expected, and a preview must not throw on it: the page would 500
        // for a reader whose only fault is holding a valid link.
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            email: 'not-an-address', revokedAt: null, acceptedAt: null,
            expiresAt: new Date(Date.now() + 1_000_000),
            role: 'ORG_READER',
            organization: { name: 'Acme', slug: 'acme' },
        });

        const result = await previewOrgInviteByToken('tok', null);

        expect(result?.invitedDomain).toBeNull();
        expect(result?.organizationName).toBe('Acme');
    });

    it('matchesSession=false when sessionEmail is null', async () => {
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            email: 'bob@example.com', revokedAt: null, acceptedAt: null,
            expiresAt: new Date(Date.now() + 1_000_000),
            role: 'ORG_READER',
            organization: { name: 'Acme', slug: 'acme' },
        });
        const result = await previewOrgInviteByToken('tok', null);
        expect(result?.matchesSession).toBe(false);
    });

    it('matchesSession=false when sessionEmail differs', async () => {
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            email: 'bob@example.com', revokedAt: null, acceptedAt: null,
            expiresAt: new Date(Date.now() + 1_000_000),
            role: 'ORG_READER',
            organization: { name: 'Acme', slug: 'acme' },
        });
        const result = await previewOrgInviteByToken('tok', 'alice@example.com');
        expect(result?.matchesSession).toBe(false);
    });
});

// ──────────────────────────────────────────────────────────────────────
// redeemOrgInvite — the high-risk path
// ──────────────────────────────────────────────────────────────────────
describe('redeemOrgInvite', () => {
    const redeemInput = {
        token: 'tok-1',
        userId: 'u-redeemer',
        userEmail: 'bob@example.com',
        requestId: 'req-r',
    };

    it('atomic-claim-fails + invite missing → gone, the SAME status as revoked (#2016)', async () => {
        // The name used to say `notFound`, and that was the defect: an
        // unknown token answered 404 while revoked/expired/redeemed answered
        // 410, so the STATUS ALONE told a caller whether a token had ever
        // existed. The comment above the code claimed the opposite —
        // "callers don't get to distinguish" — which is a safety argument
        // that was never true.
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 0 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce(null);
        const unknown = await redeemOrgInvite(redeemInput).catch((e: unknown) => e);
        expect(unknown).toMatchObject({ status: 410 });

        // The point is the EQUALITY with a real terminal state, not the
        // number on its own. Asserting `410` alone would still pass if the
        // revoked branch were later changed to something else.
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 0 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            acceptedAt: null, revokedAt: new Date(), expiresAt: new Date(Date.now() + 1_000_000),
        });
        const revoked = await redeemOrgInvite(redeemInput).catch((e: unknown) => e);
        expect((unknown as { status: number }).status).toBe(
            (revoked as { status: number }).status,
        );
    });

    it('atomic-claim-fails + revoked → gone', async () => {
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 0 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            acceptedAt: null, revokedAt: new Date(), expiresAt: new Date(Date.now() + 1_000_000),
        });
        await expect(redeemOrgInvite(redeemInput)).rejects.toThrow(/revoked/i);
    });

    it('atomic-claim-fails + expired → gone', async () => {
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 0 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            acceptedAt: null, revokedAt: null, expiresAt: new Date('2020-01-01'),
        });
        await expect(redeemOrgInvite(redeemInput)).rejects.toThrow(/expired/i);
    });

    it('atomic-claim-fails + already accepted → gone', async () => {
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 0 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            acceptedAt: new Date(), revokedAt: null, expiresAt: new Date(Date.now() + 1_000_000),
        });
        await expect(redeemOrgInvite(redeemInput)).rejects.toThrow(/already been redeemed/i);
    });

    it('atomic-claim-fails + no specific reason → internal (race condition)', async () => {
        // The expiresAt re-check is the load-bearing branch here —
        // an invite that's not-yet-expired AND not-accepted AND
        // not-revoked but still failed the updateMany means a
        // concurrent claim raced.
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 0 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            acceptedAt: null, revokedAt: null,
            expiresAt: new Date(Date.now() + 1_000_000),
        });
        await expect(redeemOrgInvite(redeemInput)).rejects.toThrow(/race condition/i);
    });

    it('Step-2 invariant: refetch returns null → internal', async () => {
        // updateMany succeeded but the row vanished before re-fetch.
        // A non-recoverable state — but the surface is internal, not
        // notFound, because the burn has already committed.
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce(null);
        await expect(redeemOrgInvite(redeemInput)).rejects.toThrow(/disappeared/i);
    });

    it('Step-3 EMAIL MISMATCH: token is already burnt; mismatch → forbidden', async () => {
        // Compliance-critical: a leaked token reaches the burn step
        // (count=1) but the redeemer's session email differs. The
        // burn STILL committed — re-trying with the right session
        // is impossible (good!), and the response is forbidden, not
        // notFound, so the user gets a clear "wrong account" signal.
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1',
            organizationId: 'org-1',
            email: 'alice@example.com',
            role: 'ORG_READER',
            invitedById: 'u-admin',
        });

        await expect(
            redeemOrgInvite({ ...redeemInput, userEmail: 'bob@example.com' }),
        ).rejects.toThrow(/email does not match/i);
        // No membership write attempted on the email-mismatch branch.
        expect(mockPrisma.orgMembership.upsert).not.toHaveBeenCalled();
    });

    it('Step-3 EMAIL MISMATCH: records the refusal and audits it, naming the DOMAIN only', async () => {
        // #3490, and the reason the row had to be recorded at all: the burn
        // leaves the invite reading as accepted, so before this it left the
        // members screen entirely — the inviter saw no pending invite, no new
        // member, and nothing anywhere said why. The only durable trace was a
        // 403 in a response nobody keeps.
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1',
            organizationId: 'org-1',
            email: 'alice@icloud.com',
            role: 'ORG_READER',
            invitedById: 'u-admin',
        });

        await expect(
            redeemOrgInvite({ ...redeemInput, userEmail: 'bob@example.com' }),
        ).rejects.toThrow(/email does not match/i);

        expect(mockPrisma.orgInvite.update).toHaveBeenCalledWith({
            where: { id: 'inv-1' },
            data: { refusedAt: expect.any(Date), refusedReason: 'EMAIL_MISMATCH' },
        });

        const refusal = auditCalls.find((c) => c.action === 'ORG_INVITE_REFUSED');
        expect(refusal).toBeDefined();
        // The DOMAIN, and NEVER either address (owner ruling 2026-12-11). The
        // stream drops free-text `details` and ships the structured payload,
        // so naming a mailbox here would put two people's addresses into a
        // SIEM for a refusal. The domain is the part an admin needs to
        // diagnose the common case: an invite to one provider opened with an
        // account at another, or with Apple's «Hide My Email».
        expect(refusal.detailsJson).toEqual({
            reason: 'EMAIL_MISMATCH',
            expectedDomain: 'icloud.com',
        });
        const serialised = JSON.stringify(refusal);
        expect(serialised).not.toContain('alice@icloud.com');
        expect(serialised).not.toContain('bob@example.com');
    });

    it('Step-3 EMAIL MISMATCH: a failed bookkeeping write still refuses', async () => {
        // Best-effort on purpose: the refusal is the SECURITY outcome and must
        // not become conditional on recording it. A failed update logs and the
        // 403 still happens, which is the safe direction — the opposite would
        // let a database hiccup admit somebody holding the wrong account.
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1',
            organizationId: 'org-1',
            email: 'alice@example.com',
            role: 'ORG_READER',
            invitedById: 'u-admin',
        });
        mockPrisma.orgInvite.update.mockRejectedValueOnce(new Error('write failed'));

        await expect(
            redeemOrgInvite({ ...redeemInput, userEmail: 'bob@example.com' }),
        ).rejects.toThrow(/email does not match/i);
        expect(mockPrisma.orgMembership.upsert).not.toHaveBeenCalled();
    });

    it('Step-4 organization missing → internal (invariant violation)', async () => {
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1', organizationId: 'org-1', email: 'bob@example.com',
            role: 'ORG_READER', invitedById: 'u-admin',
        });
        mockPrisma.orgMembership.upsert.mockResolvedValueOnce({ id: 'mem-1' });
        mockPrisma.organization.findUnique.mockResolvedValueOnce(null);

        await expect(redeemOrgInvite(redeemInput)).rejects.toThrow(/organization disappeared/i);
    });

    it('ORG_READER happy path: upserts membership + emits 2 audit rows + NO provision call', async () => {
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1', organizationId: 'org-1', email: 'bob@example.com',
            role: 'ORG_READER', invitedById: 'u-admin',
        });
        mockPrisma.orgMembership.upsert.mockResolvedValueOnce({ id: 'mem-1' });
        mockPrisma.organization.findUnique.mockResolvedValueOnce({ slug: 'acme' });

        const result = await redeemOrgInvite(redeemInput);

        expect(result.role).toBe('ORG_READER');
        expect(result.organizationSlug).toBe('acme');
        expect(result.provision).toBeUndefined();
        expect(provisionCalls).toHaveLength(0);
        // 2 audits: INVITE_REDEEMED + MEMBER_ADDED (no PROVISIONED).
        expect(auditCalls).toHaveLength(2);
        expect(auditCalls[0].action).toBe('ORG_INVITE_REDEEMED');
        expect(auditCalls[1].action).toBe('ORG_MEMBER_ADDED');
    });

    it('ORG_ADMIN happy path: fires provisioning + 3 audit rows including PROVISIONED_TO_TENANTS', async () => {
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1', organizationId: 'org-1', email: 'bob@example.com',
            role: 'ORG_ADMIN', invitedById: 'u-admin',
        });
        mockPrisma.orgMembership.upsert.mockResolvedValueOnce({ id: 'mem-1' });
        mockPrisma.organization.findUnique.mockResolvedValueOnce({ slug: 'acme' });

        const result = await redeemOrgInvite(redeemInput);

        expect(result.role).toBe('ORG_ADMIN');
        expect(result.provision).toEqual({ created: 1, tenantIds: ['t-1'] });
        // Provisioning ran AFTER membership commit + BEFORE audits.
        expect(provisionCalls).toEqual([{ orgId: 'org-1', userId: 'u-redeemer' }]);
        // 3 audits: REDEEMED + MEMBER_ADDED + PROVISIONED_TO_TENANTS.
        expect(auditCalls).toHaveLength(3);
        const actions = auditCalls.map((a) => a.action);
        expect(actions).toContain('ORG_ADMIN_PROVISIONED_TO_TENANTS');
    });

    it('ORG_ADMIN with zero tenants provisioned: NO PROVISIONED_TO_TENANTS audit fires', async () => {
        // The PROVISIONED_TO_TENANTS audit is conditional on
        // provision.created > 0 — a fan-out that touched zero
        // tenants does not pollute the audit log.
        (provisionOrgAdminToTenants as jest.Mock).mockResolvedValueOnce({ created: 0, tenantIds: [] });

        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1', organizationId: 'org-1', email: 'bob@example.com',
            role: 'ORG_ADMIN', invitedById: 'u-admin',
        });
        mockPrisma.orgMembership.upsert.mockResolvedValueOnce({ id: 'mem-1' });
        mockPrisma.organization.findUnique.mockResolvedValueOnce({ slug: 'acme' });

        await redeemOrgInvite(redeemInput);

        const actions = auditCalls.map((a) => a.action);
        expect(actions).toContain('ORG_INVITE_REDEEMED');
        expect(actions).toContain('ORG_MEMBER_ADDED');
        expect(actions).not.toContain('ORG_ADMIN_PROVISIONED_TO_TENANTS');
    });

    it('safeOrgAudit swallows failures: redemption returns its happy-path result', async () => {
        // Audit emission is best-effort. A failure in the audit
        // emitter must NOT undo a successful membership.
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1', organizationId: 'org-1', email: 'bob@example.com',
            role: 'ORG_READER', invitedById: 'u-admin',
        });
        mockPrisma.orgMembership.upsert.mockResolvedValueOnce({ id: 'mem-1' });
        mockPrisma.organization.findUnique.mockResolvedValueOnce({ slug: 'acme' });
        (appendOrgAuditEntry as jest.Mock).mockRejectedValue(new Error('audit db down'));

        const result = await redeemOrgInvite(redeemInput);

        expect(result.role).toBe('ORG_READER');
        expect(result.organizationSlug).toBe('acme');
    });

    it('case-insensitive email match: bob@x.y === BOB@X.Y (trimmed)', async () => {
        // Email is normalized at compare time; mixed case in either
        // the invite or the session must still match.
        mockPrisma.orgInvite.updateMany.mockResolvedValueOnce({ count: 1 });
        mockPrisma.orgInvite.findFirst.mockResolvedValueOnce({
            id: 'inv-1', organizationId: 'org-1',
            email: 'BOB@example.com',
            role: 'ORG_READER', invitedById: 'u-admin',
        });
        mockPrisma.orgMembership.upsert.mockResolvedValueOnce({ id: 'mem-1' });
        mockPrisma.organization.findUnique.mockResolvedValueOnce({ slug: 'acme' });

        const result = await redeemOrgInvite({
            ...redeemInput,
            userEmail: '  bob@example.com ',
        });

        expect(result.role).toBe('ORG_READER');
    });
});
