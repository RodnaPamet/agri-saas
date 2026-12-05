/**
 * Integration Connection Management API
 *
 * GET    /api/t/[tenantSlug]/admin/integrations — list connections (secrets masked)
 * POST   /api/t/[tenantSlug]/admin/integrations — create/update connection
 * PUT    /api/t/[tenantSlug]/admin/integrations — validate connection
 * DELETE /api/t/[tenantSlug]/admin/integrations — disable connection
 *
 * Admin-only. Secrets are encrypted at rest (AES-256-GCM).
 * Secrets are NEVER returned after creation — only a masked status.
 */
import { NextRequest } from 'next/server';
import { requirePermission } from '@/lib/security/permission-middleware';
import { withApiErrorHandling } from '@/lib/errors/api';
import {
    listIntegrationConnections,
    upsertIntegrationConnection,
    removeIntegrationConnection,
    listAvailableProviders,
    updateConnectionTestStatus,
} from '@/app-layer/usecases/integrations';
import { registry } from '@/app-layer/integrations/registry';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';

/**
 * GET — list all integration connections for this tenant.
 * Secrets are never included. Returns provider metadata too.
 */
export const GET = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {

    // NOT cast to `Record<string, unknown>` any more — #3344. The cast is
    // what let `hasSecret: true` be written over a list that had never
    // selected the column: with the real shape, the usecase's derived boolean
    // is a property `tsc` knows about and overwriting it would be visible.
    const connections = await listIntegrationConnections(ctx);

    // Build webhook endpoint URL for display
    const baseUrl = `${req.nextUrl.protocol}//${req.nextUrl.host}`;

    return jsonResponse({
        connections: connections.map((c) => ({
            ...c,
            // DERIVED, from `c.hasSecret`. Both of these were constants —
            // `true` and the mask — so a connection created without secrets
            // (which `POST` accepts: only `provider` and `name` are required)
            // read as configured while every webhook delivery to the URL
            // below was 401'd for want of a signature.
            secretStatus: c.hasSecret ? '••••••••' : 'not configured',
            webhookUrl: `${baseUrl}/api/integrations/webhooks/${c.provider}`,
        })),
        availableProviders: listAvailableProviders(),
        webhookBaseUrl: `${baseUrl}/api/integrations/webhooks`,
    });
    }),
);

/**
 * POST — create or update an integration connection.
 * Secrets are encrypted before storage. Plaintext is never persisted.
 */
export const POST = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {

    const body = await req.json() as {
        id?: string;
        provider: string;
        name: string;
        configJson?: Record<string, unknown>;
        secrets?: Record<string, unknown>;
        isEnabled?: boolean;
    };

    // CODED, not bare `{ error: string }` (#3080). This path's 400 also carries
    // the tenant resolver's own coded refusals — every `/api/t/**` route's does —
    // so a bare string here CONTRADICTED the envelope the spec declares for the
    // status, and a client switching on `error.code` read `undefined`.
    // `error-bodies-match-their-declared-schema` is what refuses the mismatch,
    // and documenting the path is what surfaced it.
    //
    // `availableProviders` moves into `details`, which is the envelope's slot for
    // exactly this and is already how Zod issues travel.
    if (!body.provider || typeof body.provider !== 'string') {
        throw codedBadRequest('PROVIDER_REQUIRED', 'A provider is required.');
    }
    if (!body.name || typeof body.name !== 'string') {
        throw codedBadRequest('CONNECTION_NAME_REQUIRED', 'A connection name is required.');
    }

    if (!registry.getProvider(body.provider)) {
        throw codedBadRequest(
            'UNKNOWN_PROVIDER',
            `Unknown provider: ${body.provider}`,
            undefined,
            { availableProviders: registry.listProviderIds() },
        );
    }

    const connection = await upsertIntegrationConnection(ctx, {
        id: body.id,
        provider: body.provider,
        name: body.name,
        configJson: body.configJson,
        secrets: body.secrets,
        isEnabled: body.isEnabled,
    });

    // Return connection WITHOUT secrets
    return jsonResponse({
        id: connection.id,
        provider: connection.provider,
        name: connection.name,
        isEnabled: connection.isEnabled,
        createdAt: connection.createdAt,
        updatedAt: connection.updatedAt,
        secretStatus: body.secrets ? 'configured' : 'unchanged',
        warning: body.secrets ? 'Secrets have been encrypted and stored. They cannot be retrieved.' : undefined,
    }, { status: body.id ? 200 : 201 });
    }),
);

/**
 * PUT — validate/test an integration connection.
 * Tests connectivity without saving changes.
 */
export const PUT = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {

    const body = await req.json() as {
        connectionId?: string;
        provider: string;
        configJson?: Record<string, unknown>;
        secrets?: Record<string, unknown>;
    };

    if (!body.provider) {
        throw codedBadRequest('PROVIDER_REQUIRED', 'A provider is required.');
    }

    const providerImpl = registry.getProvider(body.provider);
    if (!providerImpl) {
        throw codedBadRequest(
            'UNKNOWN_PROVIDER',
            `Unknown provider: ${body.provider}`,
            undefined,
            { availableProviders: registry.listProviderIds() },
        );
    }

    // Validate connection
    const result = await providerImpl.validateConnection(
        body.configJson ?? {},
        body.secrets ?? {}
    );

    // If validating existing connection, update test status via usecase
    if (body.connectionId) {
        await updateConnectionTestStatus(ctx, body.connectionId, result.valid ? 'ok' : 'error');
    }

    return jsonResponse({
        valid: result.valid,
        error: result.error,
        testedAt: new Date().toISOString(),
    });
    }),
);

/**
 * DELETE — disable an integration connection.
 */
export const DELETE = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {

    const { connectionId } = await req.json() as { connectionId: string };
    if (!connectionId) {
        throw codedBadRequest('CONNECTION_ID_REQUIRED', 'A connection id is required.');
    }

    await removeIntegrationConnection(ctx, connectionId);

    return jsonResponse({ ok: true });
    }),
);
