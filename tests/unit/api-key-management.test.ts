/**
 * API Key Management + Scope Enforcement Tests
 *
 * Verifies:
 * 1. Admin can create/list/revoke API keys
 * 2. Non-admin cannot manage API keys
 * 3. Revoked key fails auth
 * 4. Scope validation rejects invalid scopes
 * 5. scopesToPermissions maps correctly
 * 6. enforceApiKeyScope allows/blocks correctly
 * 7. Full-access scope grants everything
 * 8. Resource wildcard scopes work
 */
import { getPermissionsForRole } from '@/lib/permissions';
import { API_KEY_SCOPE_FAMILIES } from '@/lib/auth/api-key-scope';
import type { RequestContext } from '@/app-layer/types';
import type { Role } from '@prisma/client';

// ─── Mock db-context ───
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockTx: Record<string, any> = {};

// API keys exist on the platform farm only (owner ruling 2026-12-22).
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env') as { env: Record<string, unknown> };
    return {
        env: new Proxy(actual.env, {
            get: (t, k) => (k === 'PLATFORM_TENANT_SLUG' ? 'acme-co' : t[k as string]),
        }),
    };
});

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: unknown, fn: (db: unknown) => unknown) => {
        return fn(mockTx);
    }),
}));

jest.mock('@/app-layer/events/audit', () => ({
    logEvent: jest.fn(async () => undefined),
}));

import {
    validateScopes,
    scopesToPermissions,
    enforceApiKeyScope,
    VALID_SCOPES,
} from '@/lib/auth/api-key-auth';

import {
    listApiKeys,
    createApiKey,
    revokeApiKey,
} from '@/app-layer/usecases/api-keys';

// ─── Helpers ───

function makeCtx(role: Role = 'ADMIN', overrides: Partial<RequestContext> = {}): RequestContext {
    return {
        requestId: 'req-test',
        userId: 'user-1',
        tenantId: 'tenant-1',
        tenantSlug: 'acme-co',
        role,
        permissions: {
            canRead: true,
            canWrite: role !== 'READER',
            canAdmin: role === 'ADMIN',
            canAudit: role === 'ADMIN' || role === 'AUDITOR',
            canExport: role !== 'READER',
        },
        appPermissions: getPermissionsForRole(role),
        ...overrides,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    Object.keys(mockTx).forEach(k => delete mockTx[k]);
});

// ─── Scope Validation ───

describe('API Key Scopes — Validation', () => {
    // GRC teardown phase 2 removed the practices / policies / vendors /
    // tests / frameworks / audits permission domains from
    // SCOPE_ACTION_MAP, so every scope in this file is re-pointed at a
    // SURVIVING resource. `tasks` stands in for the old `practices`
    // wherever the point was "a resource with distinct read and write
    // action groups" — the bound under test (read ≠ write, wildcard
    // covers both, one resource's grant doesn't leak to another) is
    // unchanged.
    it('accepts valid scopes', () => {
        expect(validateScopes(['tasks:read'])).toEqual([]);
        expect(validateScopes(['*'])).toEqual([]);
        expect(validateScopes(['tasks:read', 'evidence:write'])).toEqual([]);
        expect(validateScopes(['tasks:*'])).toEqual([]);
    });

    it('rejects non-array', () => {
        expect(validateScopes('tasks:read')).toContainEqual(expect.stringMatching(/array/i));
    });

    it('rejects empty array', () => {
        expect(validateScopes([])).toContainEqual(expect.stringMatching(/at least one/i));
    });

    it('rejects invalid scope strings', () => {
        const errors = validateScopes(['invalid:scope']);
        expect(errors.length).toBeGreaterThan(0);
        expect(errors[0]).toContain('Invalid scope');
    });

    // The removed domains must be REJECTED, not silently accepted and
    // ignored: a key minted with `practices:*` after the teardown would
    // otherwise look granted while conferring nothing.
    it('rejects scopes for the domains removed by the GRC teardown', () => {
        for (const scope of [
            'practices:read',
            'practices:*',
            'policies:write',
            'vendors:*',
            'tests:read',
            'frameworks:read',
            'audits:read',
        ]) {
            const errors = validateScopes([scope]);
            expect(errors).toHaveLength(1);
            expect(errors[0]).toContain(`Invalid scope: "${scope}"`);
        }
    });

    it('VALID_SCOPES still contains every scope a key was ever issued with', () => {
        // Backward compatibility, asserted explicitly. The vocabulary widened
        // from four resources to one per tenant-API path family when API-key
        // auth was enabled; all four originals ARE path families, so this is a
        // strict superset and no issued key changed meaning. Dropping one
        // would silently revoke live credentials.
        expect(VALID_SCOPES).toContain('*');
        for (const legacy of ['admin', 'evidence', 'reports', 'tasks']) {
            expect(VALID_SCOPES).toContain(`${legacy}:read`);
            expect(VALID_SCOPES).toContain(`${legacy}:write`);
            expect(VALID_SCOPES).toContain(`${legacy}:*`);
        }
    });

    it('the scope vocabulary is exactly the scopable path families', () => {
        // This replaced a hard-coded four-name list. The resource IS the first
        // path segment after /api/t/<slug>/, so the vocabulary has one source
        // of truth and cannot drift from the routes it gates — which is what
        // `tests/guards/api-key-scope-families.test.ts` keeps true against the
        // filesystem.
        expect(
            [...new Set(VALID_SCOPES.filter(s => s !== '*').map(s => s.split(':')[0]))].sort(),
        ).toEqual([...API_KEY_SCOPE_FAMILIES].sort());
    });

    it('a resource that is not a path family is not a scope', () => {
        // `practices` left with the GRC teardown and is not a route family, so
        // no scope can name it. The negative keeps the generated vocabulary
        // honest: a generator that emitted everything would pass the test above.
        expect(VALID_SCOPES).not.toContain('practices:read');
        expect(VALID_SCOPES).not.toContain('nonexistent:write');
    });
});

// ─── Scope to Permission Mapping ───

describe('API Key Scopes — scopesToPermissions', () => {
    it('full access (*) returns ADMIN permissions', () => {
        const perms = scopesToPermissions(['*']);
        const adminPerms = getPermissionsForRole('ADMIN');
        expect(perms).toEqual(adminPerms);
    });

    // Re-pointed practices → tasks (GRC teardown phase 2 removed the
    // practices domain). Same read/write split, same bound.
    it('tasks:read grants only tasks.view', () => {
        const perms = scopesToPermissions(['tasks:read']);
        expect(perms.tasks.view).toBe(true);
        expect(perms.tasks.create).toBe(false);
        expect(perms.tasks.edit).toBe(false);
        expect(perms.tasks.assign).toBe(false);
    });

    it('tasks:write grants tasks.create, tasks.edit and tasks.assign', () => {
        const perms = scopesToPermissions(['tasks:write']);
        expect(perms.tasks.create).toBe(true);
        expect(perms.tasks.edit).toBe(true);
        expect(perms.tasks.assign).toBe(true);
        expect(perms.tasks.view).toBe(false); // read not included in write
    });

    it('tasks:* grants all tasks actions', () => {
        const perms = scopesToPermissions(['tasks:*']);
        expect(perms.tasks.view).toBe(true);
        expect(perms.tasks.create).toBe(true);
        expect(perms.tasks.edit).toBe(true);
        expect(perms.tasks.assign).toBe(true);
    });

    it('evidence:read grants view and download', () => {
        const perms = scopesToPermissions(['evidence:read']);
        expect(perms.evidence.view).toBe(true);
        expect(perms.evidence.download).toBe(true);
        expect(perms.evidence.upload).toBe(false);
    });

    it('multiple scopes combine correctly', () => {
        const perms = scopesToPermissions(['tasks:read', 'evidence:write']);
        expect(perms.tasks.view).toBe(true);
        expect(perms.tasks.create).toBe(false);
        expect(perms.evidence.upload).toBe(true);
        expect(perms.evidence.edit).toBe(true);
        expect(perms.evidence.view).toBe(false); // read not granted
    });

    it('grants nothing for empty scopes', () => {
        const perms = scopesToPermissions([]);
        // All should be false
        expect(perms.tasks.view).toBe(false);
        expect(perms.evidence.upload).toBe(false);
        expect(perms.admin.manage).toBe(false);
    });
});

// ─── Scope Enforcement ───

describe('API Key Scopes — enforceApiKeyScope', () => {
    // Re-pointed practices → tasks (GRC teardown phase 2). The
    // enforcement bound is resource+action string matching, so a
    // surviving resource proves it identically.
    it('no-op for session-authenticated requests (no apiKeyId)', () => {
        const ctx = makeCtx();
        // Should not throw
        expect(() => enforceApiKeyScope(ctx, 'tasks', 'read')).not.toThrow();
    });

    it('allows access when scope matches', () => {
        const ctx = makeCtx('ADMIN', {
            apiKeyId: 'ak-1',
            apiKeyScopes: ['tasks:read', 'evidence:write'],
        });
        expect(() => enforceApiKeyScope(ctx, 'tasks', 'read')).not.toThrow();
        expect(() => enforceApiKeyScope(ctx, 'evidence', 'write')).not.toThrow();
    });

    it('blocks access when scope is missing', () => {
        const ctx = makeCtx('ADMIN', {
            apiKeyId: 'ak-1',
            apiKeyScopes: ['tasks:read'],
        });
        expect(() => enforceApiKeyScope(ctx, 'evidence', 'write')).toThrow(/does not have scope/);
        expect(() => enforceApiKeyScope(ctx, 'tasks', 'write')).toThrow(/does not have scope/);
    });

    it('full access (*) allows everything', () => {
        const ctx = makeCtx('ADMIN', {
            apiKeyId: 'ak-1',
            apiKeyScopes: ['*'],
        });
        expect(() => enforceApiKeyScope(ctx, 'tasks', 'read')).not.toThrow();
        expect(() => enforceApiKeyScope(ctx, 'admin', 'write')).not.toThrow();
    });

    it('resource wildcard (tasks:*) allows all actions on resource', () => {
        const ctx = makeCtx('ADMIN', {
            apiKeyId: 'ak-1',
            apiKeyScopes: ['tasks:*'],
        });
        expect(() => enforceApiKeyScope(ctx, 'tasks', 'read')).not.toThrow();
        expect(() => enforceApiKeyScope(ctx, 'tasks', 'write')).not.toThrow();
        expect(() => enforceApiKeyScope(ctx, 'evidence', 'read')).toThrow(/does not have scope/);
    });
});

// ─── API Key CRUD ───

describe('API Key Management — Authorization', () => {
    const NON_ADMIN_ROLES: Role[] = ['EDITOR', 'READER', 'AUDITOR'];

    NON_ADMIN_ROLES.forEach((role) => {
        it(`${role} cannot list API keys`, async () => {
            await expect(listApiKeys(makeCtx(role))).rejects.toThrow(/permission|admin/i);
        });

        it(`${role} cannot create API keys`, async () => {
            await expect(
                createApiKey(makeCtx(role), { name: 'Test', scopes: ['*'] })
            ).rejects.toThrow(/permission|admin/i);
        });

        it(`${role} cannot revoke API keys`, async () => {
            await expect(revokeApiKey(makeCtx(role), 'ak-1')).rejects.toThrow(/permission|admin/i);
        });
    });
});

describe('API Key Management — Create', () => {
    it('creates a key and returns plaintext', async () => {
        mockTx.tenantApiKey = {
            create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
                id: 'ak-1',
                name: data.name,
                keyPrefix: data.keyPrefix,
                scopes: data.scopes,
                expiresAt: null,
                createdAt: new Date(),
            })),
        };

        const result = await createApiKey(makeCtx(), {
            // Re-pointed practices → tasks: GRC teardown phase 2 removed
            // the practices domain, so that scope is now rejected by
            // validateScopes and would never reach the create path.
            name: 'CI Key',
            scopes: ['tasks:read'],
        });

        expect(result.name).toBe('CI Key');
        expect(result.plaintext).toBeDefined();
        expect(result.plaintext.startsWith('iflk_')).toBe(true);
        // The hash stored in DB should NOT be the plaintext
        const createCall = mockTx.tenantApiKey.create.mock.calls[0][0];
        expect(createCall.data.keyHash).not.toBe(result.plaintext);
    });

    it('any other farm gets a 404 and nothing is written', async () => {
        mockTx.tenantApiKey = { create: jest.fn() };
        await expect(
            createApiKey(makeCtx('ADMIN', { tenantSlug: 'other-farm' }), {
                name: 'CI Key',
                scopes: ['tasks:read'],
            }),
        ).rejects.toMatchObject({ status: 404 });
        expect(mockTx.tenantApiKey.create).not.toHaveBeenCalled();
    });

    it('any other farm can still list and revoke the keys it already has', async () => {
        const other = makeCtx('ADMIN', { tenantSlug: 'other-farm' });
        mockTx.tenantApiKey = {
            findMany: jest.fn(async () => [{ id: 'ak-1' }]),
            findFirst: jest.fn(async () => ({ id: 'ak-1', name: 'Old', revokedAt: null })),
            update: jest.fn(async () => ({ id: 'ak-1', revokedAt: new Date() })),
        };
        await expect(listApiKeys(other)).resolves.toHaveLength(1);
        await expect(revokeApiKey(other, 'ak-1')).resolves.toMatchObject({ id: 'ak-1' });
    });

    it('rejects invalid scopes', async () => {
        await expect(
            createApiKey(makeCtx(), { name: 'Bad', scopes: ['invalid:scope'] })
        ).rejects.toThrow(/Invalid scopes/);
    });

    it('rejects empty name', async () => {
        await expect(
            createApiKey(makeCtx(), { name: '  ', scopes: ['*'] })
        ).rejects.toThrow(/name/i);
    });

    it('rejects past expiry', async () => {
        await expect(
            createApiKey(makeCtx(), {
                name: 'Expired',
                scopes: ['*'],
                expiresAt: new Date(Date.now() - 86400000).toISOString(),
            })
        ).rejects.toThrow(/future/i);
    });
});

describe('API Key Management — Revoke', () => {
    it('revokes an active key', async () => {
        mockTx.tenantApiKey = {
            findFirst: jest.fn(async () => ({
                id: 'ak-1', tenantId: 'tenant-1', name: 'Active Key', revokedAt: null,
            })),
            update: jest.fn(async () => ({
                id: 'ak-1', name: 'Active Key', keyPrefix: 'iflk_test', revokedAt: new Date(),
            })),
        };

        const result = await revokeApiKey(makeCtx(), 'ak-1');
        expect(result.revokedAt).toBeDefined();
    });

    it('rejects revoking already-revoked key', async () => {
        mockTx.tenantApiKey = {
            findFirst: jest.fn(async () => ({
                id: 'ak-1', tenantId: 'tenant-1', name: 'R Key', revokedAt: new Date(),
            })),
        };

        await expect(revokeApiKey(makeCtx(), 'ak-1')).rejects.toThrow(/already revoked/i);
    });

    it('rejects revoking non-existent key', async () => {
        mockTx.tenantApiKey = {
            findFirst: jest.fn(async () => null),
        };

        await expect(revokeApiKey(makeCtx(), 'missing')).rejects.toThrow(/not found/i);
    });
});
