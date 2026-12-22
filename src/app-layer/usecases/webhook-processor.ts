/**
 * Webhook Processor — Core Processing Usecase
 *
 * Handles the full lifecycle of an incoming integration webhook:
 *   1. Verify the signature against the provider's enabled connections
 *   2. Resolve the tenant from the connection that verified (never the caller)
 *   3. Drop a replay
 *   4. Persist the event (IntegrationWebhookEvent)
 *   5. Dispatch to the provider handler, then the sync orchestrator
 *
 * SECURITY:
 *   - The sender has no session, so the signature is the ONLY credential. A
 *     connection with no webhook secret, or one whose secret cannot be read,
 *     verifies nothing: it is never a candidate.
 *   - Nothing is written for a delivery that did not verify. An unauthenticated
 *     caller must not decide how much this table grows. The refusal is a log
 *     line carrying a hash and a reason.
 *   - Rows are deleted after 30 days by `data-lifecycle`.
 *
 * @module usecases/webhook-processor
 */
import { prisma } from '@/lib/prisma';
import { registry, integrationRegistry } from '../integrations/registry';
import { isWebhookEventProvider } from '../integrations/types';
import type { WebhookProcessResult } from '../integrations/types';
import { PrismaSyncMappingStore } from '../integrations/prisma-sync-store';
import { PrismaLocalStore } from '../integrations/prisma-local-store';
import { extractSignature, verifyHmacSha256, verifyGitHubSignature } from '../integrations/webhook-crypto';
import { decryptField } from '@/lib/security/encryption';
import { logger } from '@/lib/observability/logger';
import { getPermissionsForRole } from '@/lib/permissions';
import crypto from 'crypto';

/** Dedup window: ignore duplicate payloads within this period */
const DEDUP_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

// ─── Types ───────────────────────────────────────────────────────────

export interface WebhookInput {
    provider: string;
    rawBody: string;
    headers: Record<string, string>;
}

export type WebhookResult =
    | { status: 'processed'; eventId: string }
    | { status: 'ignored'; eventId: string; reason: string }
    | { status: 'auth_failed' }
    | { status: 'invalid_provider' }
    | { status: 'error'; eventId: string; errorMessage: string };

// ─── Helpers ─────────────────────────────────────────────────────────

function decryptWebhookSecret(secretEncrypted: string | null): Record<string, unknown> {
    if (!secretEncrypted) return {};
    try {
        return JSON.parse(decryptField(secretEncrypted));
    } catch {
        return {};
    }
}

function getWebhookSecret(secrets: Record<string, unknown>): string | null {
    // Common secret key names across providers
    for (const key of ['webhookSecret', 'webhook_secret', 'secret', 'signingSecret']) {
        if (typeof secrets[key] === 'string' && secrets[key]) {
            return secrets[key] as string;
        }
    }
    return null;
}

/** Constant-time equality for a token sent in the clear (GitLab's scheme). */
function tokensMatch(a: string, b: string): boolean {
    const digest = (v: string) => crypto.createHash('sha256').update(v).digest();
    return crypto.timingSafeEqual(digest(a), digest(b));
}

/** Verify a delivery against ONE connection's webhook secret. */
function verifyProviderSignature(
    provider: string,
    rawBody: string,
    headers: Record<string, string>,
    webhookSecret: string
): boolean {
    const signature = extractSignature(provider, headers);
    if (!signature) return false;

    // Provider-specific verification
    switch (provider) {
        case 'github':
            return verifyGitHubSignature(rawBody, headers['x-hub-signature-256'] || '', webhookSecret);
        case 'gitlab':
            // GitLab sends the shared token itself in X-Gitlab-Token
            return tokensMatch(headers['x-gitlab-token'] || '', webhookSecret);
        default:
            // Generic HMAC-SHA256 verification
            return verifyHmacSha256(rawBody, signature, webhookSecret, 'hex');
    }
}

// ─── Main Entry Point ────────────────────────────────────────────────

/**
 * Process an incoming webhook event end-to-end.
 *
 * This is the primary entry point called by the webhook route handler.
 * It handles every step from signature verification to dispatch.
 */
export async function processIncomingWebhook(input: WebhookInput): Promise<WebhookResult> {
    const { provider, rawBody, headers } = input;
    const requestId = crypto.randomUUID();

    // 1. Check if we have a registered provider
    const providerImpl = registry.getProvider(provider);
    if (!providerImpl) {
        logger.warn('Webhook for unknown provider', { component: 'integrations', provider, requestId });
        return { status: 'invalid_provider' };
    }

    // 2. Parse body
    let parsedBody: unknown;
    try {
        parsedBody = JSON.parse(rawBody);
    } catch {
        parsedBody = rawBody; // Store raw if not JSON
    }

    const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');

    // 3. Find the connection whose secret signed this body. The order is
    // explicit so that two connections sharing one secret resolve the same way
    // every time. A delivery with no signature at all is refused before the
    // read, since it can match nothing.
    const connections = extractSignature(provider, headers)
        ? await prisma.integrationConnection.findMany({
            where: { provider, isEnabled: true, secretEncrypted: { not: null } },
            select: {
                id: true,
                tenantId: true,
                secretEncrypted: true,
                configJson: true,
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
        : [];

    let matched: { connection: typeof connections[0]; secret: string } | null = null;
    for (const connection of connections) {
        const secret = getWebhookSecret(decryptWebhookSecret(connection.secretEncrypted));
        if (secret && verifyProviderSignature(provider, rawBody, headers, secret)) {
            matched = { connection, secret };
            break;
        }
    }

    // The provider's own check over the same raw bytes. It may be stricter than
    // the generic one (a timestamp window, a payload shape).
    if (
        matched
        && isWebhookEventProvider(providerImpl)
        && !providerImpl.verifyWebhookSignature(
            { provider, headers, body: parsedBody, rawBody, receivedAt: new Date() },
            matched.secret
        )
    ) {
        matched = null;
    }

    if (!matched) {
        logger.warn('Webhook refused — no connection verified it', {
            component: 'integrations',
            provider,
            requestId,
            candidates: connections.length,
            payloadHash: payloadHash.slice(0, 12),
        });
        return { status: 'auth_failed' };
    }
    const matchedConnection = matched.connection;

    // 4. Replay/idempotency check — deduplicate by payload hash, within the
    // tenant the signature resolved to
    const duplicateEvent = await prisma.integrationWebhookEvent.findFirst({
        where: {
            provider,
            tenantId: matchedConnection.tenantId,
            payloadHash,
            createdAt: { gte: new Date(Date.now() - DEDUP_WINDOW_MS) },
            status: { in: ['processed', 'received'] },
        },
        select: { id: true },
    });

    if (duplicateEvent) {
        logger.info('Webhook deduplicated — replay detected', {
            component: 'integrations',
            provider,
            requestId,
            duplicateOf: duplicateEvent.id,
            payloadHash: payloadHash.slice(0, 12),
        });
        return { status: 'ignored', eventId: duplicateEvent.id, reason: 'duplicate_payload' };
    }

    // 5. Persist the authenticated event before processing it
    let event;
    try {
        event = await prisma.integrationWebhookEvent.create({
            data: {
                tenantId: matchedConnection.tenantId,
                provider,
                eventType: typeof parsedBody === 'object' && parsedBody !== null
                    ? (parsedBody as Record<string, unknown>).action as string
                      ?? (parsedBody as Record<string, unknown>).event_type as string
                      ?? null
                    : null,
                payloadJson: (typeof parsedBody === 'object' && parsedBody !== null ? parsedBody : { raw: rawBody }) as object,
                headersJson: sanitizeHeaders(headers) as object,
                payloadHash,
                status: 'received',
            },
        });
    } catch (err) {
        logger.error('Failed to persist webhook event', {
            component: 'integrations',
            provider,
            err: err instanceof Error ? err : new Error(String(err)),
        });
        return { status: 'error', eventId: '', errorMessage: 'Failed to persist event' };
    }

    // 6. Establish tenant execution context
    const ctx = {
        tenantId: matchedConnection.tenantId,
        userId: 'system:webhook',
        requestId,
        role: 'ADMIN' as const,
        permissions: { canRead: true, canWrite: true, canAdmin: true, canAudit: true, canExport: true },
        appPermissions: getPermissionsForRole('ADMIN'),
    };

    // 7. Dispatch to provider handler if it supports webhooks
    let processResult: WebhookProcessResult = { status: 'ignored' };

    if (isWebhookEventProvider(providerImpl)) {
        try {
            processResult = await providerImpl.handleWebhook(
                ctx,
                {
                    provider,
                    eventType: event.eventType ?? undefined,
                    headers,
                    body: parsedBody,
                    rawBody,
                    receivedAt: new Date(),
                },
                {
                    ...(matchedConnection.configJson as Record<string, unknown>),
                    ...decryptWebhookSecret(matchedConnection.secretEncrypted),
                }
            );

            // A provider handler may report `triggeredKeys` (the automation keys
            // the event fired). Practice was the only entity that carried an
            // automationKey and the GRC teardown removed it, so there is nothing
            // local to fan out to — this path no longer mints IntegrationExecution
            // or Evidence rows. Wire a new automationKey-bearing entity in here.

        } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            logger.error('Webhook processing error in ProviderImpl', {
                component: 'integrations',
                provider,
                eventId: event.id,
                error: err instanceof Error ? err : new Error(String(err)),
            });

            await prisma.integrationWebhookEvent.update({
                where: { id: event.id },
                data: { status: 'error', errorMessage, processedAt: new Date() },
            });

            return { status: 'error', eventId: event.id, errorMessage };
        }
    }

    // 8. Dispatch to sync orchestrator if the provider supports CRUD orchestration
    if (integrationRegistry.has(provider)) {
        try {
            // Build complete connection config by merging stored config + decrypted secrets.
            // This ensures the orchestrator gets all required fields (e.g. owner, repo, token for GitHub).
            const connectionSecrets = decryptWebhookSecret(matchedConnection.secretEncrypted);
            const connectionConfig = {
                ...(matchedConnection.configJson as Record<string, unknown>),
                ...connectionSecrets,
            };

            const orchestrator = integrationRegistry.createOrchestrator(provider, {
                config: connectionConfig,
                store: new PrismaSyncMappingStore(),
                localStore: new PrismaLocalStore(),
                logger: {
                    log: (syncEvent: Record<string, unknown>) => logger.info('Sync event from webhook', {
                        component: 'integrations',
                        provider,
                        eventId: event.id,
                        syncEvent,
                    }),
                },
            });

            if (orchestrator) {
                const syncResult = await orchestrator.handleWebhookEvent({
                    ctx,
                    provider,
                    eventType: event.eventType || 'unknown',
                    payload: parsedBody as Record<string, unknown>,
                    connectionId: matchedConnection.id,
                });

                if (syncResult.processed) {
                    logger.info('Webhook dispatched to sync orchestrator', {
                        component: 'integrations',
                        provider,
                        eventId: event.id,
                        tenantId: matchedConnection.tenantId,
                        syncCount: syncResult.syncCount,
                        actions: syncResult.results.map(r => r.action),
                    });
                }
            }
        } catch (err) {
            // Sync orchestrator failures are logged but do NOT fail the webhook.
            // The webhook's primary job (persist event, run provider checks, create evidence)
            // has already succeeded above. Sync is a best-effort follow-on step.
            logger.error('Sync orchestrator dispatch failed', {
                component: 'integrations',
                provider,
                eventId: event.id,
                tenantId: matchedConnection.tenantId,
                error: err instanceof Error ? err : new Error(String(err)),
            });
        }
    }

    // 9. Finalize event status
    const finalStatus = processResult.status === 'error' ? 'error' : 'processed';
    await prisma.integrationWebhookEvent.update({
        where: { id: event.id },
        data: {
            status: finalStatus,
            processedAt: new Date(),
            errorMessage: processResult.errorMessage || null,
        },
    });

    logger.info('Webhook processed', {
        component: 'integrations',
        provider,
        eventId: event.id,
        tenantId: matchedConnection.tenantId,
        status: finalStatus,
    });

    return {
        status: 'processed',
        eventId: event.id,
    };
}

// ─── Header Sanitization ─────────────────────────────────────────────

/**
 * Sanitize headers for storage — remove sensitive values, keep structure.
 */
function sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
    const SENSITIVE_HEADERS = new Set([
        'authorization',
        'cookie',
        'set-cookie',
        'x-api-key',
        // GitLab sends the shared secret itself, not a signature over the body
        'x-gitlab-token',
    ]);

    const sanitized: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
        if (SENSITIVE_HEADERS.has(key.toLowerCase())) {
            sanitized[key] = '[REDACTED]';
        } else {
            sanitized[key] = value;
        }
    }
    return sanitized;
}
