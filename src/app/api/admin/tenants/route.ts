/**
 * POST /api/admin/tenants
 *
 * Platform-admin endpoint for programmatic tenant creation. Gated by
 * `PLATFORM_ADMIN_API_KEY` (X-Platform-Admin-Key header) — no user
 * session is required or expected. Atomically creates:
 *   - Tenant row (with encrypted DEK)
 *   - OWNER TenantMembership for the ownerEmail
 *   - TenantOnboarding row
 *
 * Rate-limited at TENANT_CREATE_LIMIT (5/hour per platform-key IP).
 *
 * Permission: platform-admin-key-gated — does not use requirePermission;
 * excluded from api-permission-coverage.test.ts guardrail with a reason.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';
import { TENANT_CREATE_LIMIT } from '@/lib/security/rate-limit';
// IMPORTED, not declared here — #3359. `platform-ops.paths.ts` documents
// this body, and a second declaration is what let the published contract
// lose the slug PATTERN while this route kept enforcing it.
import { PlatformCreateTenantSchema } from '@/app-layer/schemas/platform-tenant-admin.schemas';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        const body = PlatformCreateTenantSchema.parse(await req.json());
        const result = await createTenantWithOwner({
            ...body,
            requestId: req.headers.get('x-request-id') ?? 'platform-admin',
        });

        return NextResponse.json(result, { status: 201 });
    },
    {
        rateLimit: {
            config: TENANT_CREATE_LIMIT,
            scope: 'tenant-create',
        },
    },
);
