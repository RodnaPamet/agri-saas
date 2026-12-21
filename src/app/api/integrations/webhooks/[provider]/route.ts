/**
 * POST /api/integrations/webhooks/[provider]
 *
 * Generic webhook receiver for the integration framework.
 * Routes incoming webhooks to the correct provider handler.
 *
 * Security:
 *   - Per-IP budget, taken before the body is read. The Edge tier covers this
 *     path too, but its counters are per process and shared with SCIM
 *   - Reads the raw body, up to a cap, for signature verification
 *   - Resolves tenant from IntegrationConnection (never from caller)
 *   - Verifies the signature BEFORE anything is stored
 *   - Returns 200 for authentic events (even if processing fails) to prevent retries
 *   - Never exposes internal errors in responses
 */
import { NextRequest, NextResponse } from 'next/server';
import { processIncomingWebhook } from '@/app-layer/usecases/webhook-processor';
import { logger } from '@/lib/observability/logger';
import { jsonResponse } from '@/lib/api-response';
import { BodyTooLargeError, readTextCapped, WEBHOOK_MAX_BODY_BYTES } from '@/lib/http/capped-body';
import { enforceRateLimit, isRateLimitBypassed } from '@/lib/security/rate-limit-middleware';
import { INTEGRATION_WEBHOOK_LIMIT } from '@/lib/security/rate-limit';

interface RouteParams {
    params: Promise<{ provider: string }>;
}

export async function POST(req: NextRequest, props: RouteParams): Promise<NextResponse> {
    const params = await props.params;
    const { provider } = params;

    if (!provider || typeof provider !== 'string') {
        return jsonResponse({ error: 'Missing provider' }, { status: 400 });
    }

    if (!isRateLimitBypassed()) {
        const limited = await enforceRateLimit(req, {
            scope: 'integration-webhook',
            config: INTEGRATION_WEBHOOK_LIMIT,
        });
        if (limited.response) return limited.response;
    }

    try {
        // Read raw body BEFORE parsing — needed for signature verification
        const rawBody = await readTextCapped(req, WEBHOOK_MAX_BODY_BYTES);

        // Collect relevant headers (lowercase keys)
        const headers: Record<string, string> = {};
        req.headers.forEach((value, key) => {
            headers[key.toLowerCase()] = value;
        });

        // Dispatch to processing usecase
        const result = await processIncomingWebhook({
            provider,
            rawBody,
            headers,
        });

        // Always return 200 for valid requests (prevent webhook retries on processing errors)
        // Only return 4xx for auth/validation failures
        if (result.status === 'auth_failed') {
            return jsonResponse(
                { error: 'Webhook authentication failed' },
                { status: 401 }
            );
        }

        if (result.status === 'invalid_provider') {
            return jsonResponse(
                { error: 'Unknown integration provider' },
                { status: 404 }
            );
        }

        return jsonResponse({
            received: true,
            eventId: result.eventId,
            status: result.status,
        });
    } catch (err) {
        if (err instanceof BodyTooLargeError) {
            return jsonResponse({ error: 'Payload too large' }, { status: 413 });
        }
        // Never expose internal errors
        logger.error('Webhook route: unexpected error', {
            component: 'integrations',
            provider,
            err: err instanceof Error ? err : new Error(String(err)),
        });
        return jsonResponse(
            { error: 'Internal server error' },
            { status: 500 }
        );
    }
}
