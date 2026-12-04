/**
 * Admin Diagnostics Endpoint
 *
 * GET /api/admin/diagnostics
 *
 * Returns lightweight service health and configuration status.
 * Admin-only — requires authenticated session with ADMIN role.
 *
 * SAFETY: Never exposes secrets, DSNs, or sensitive configuration values.
 */
import { withApiErrorHandling } from '@/lib/errors/api';
import { getLegacyCtx } from '@/app-layer/context';
import { forbidden } from '@/lib/errors/types';
import { isTelemetryInitialized } from '@/lib/observability/instrumentation';
import { isSentryInitialized } from '@/lib/observability/sentry';
import { jsonResponse } from '@/lib/api-response';
import { SERVICE_ID } from '@/lib/service-identity';

const startedAt = new Date();

export const GET = withApiErrorHandling(async (req) => {
    const ctx = await getLegacyCtx(req);
    if (!ctx.permissions.canAdmin) {
        throw forbidden('Admin access required');
    }

    const uptimeSeconds = Math.round((Date.now() - startedAt.getTime()) / 1000);

    return jsonResponse({
        service: {
            /*
             * `SERVICE_ID`, not `OTEL_SERVICE_NAME` — #3354.
             *
             * This read `process.env.OTEL_SERVICE_NAME || 'inflect-compliance'`,
             * and that variable is measured ABSENT on the production VM and set
             * nowhere in `deploy/`. So the one endpoint whose job is answering
             * "what am I talking to" answered with the SIBLING PRODUCT's name.
             *
             * `service-identity.ts` names this exact variable as the thing not
             * to derive identity from, because it defaults to the same string
             * `package.json` still carries and therefore matches the sibling
             * EXACTLY — which is worse than no identity at all. That is the
             * #1117/#1143 class: `app.agrent.bg` was served intermittently by
             * another application for nearly six hours, and the uptime check
             * survived only because the misrouting app happened not to emit
             * the matched string.
             *
             * The three probes (`/api/readyz`, `/api/livez`, `/api/health`)
             * already emit `SERVICE_ID` as a literal for that reason. This is
             * now the fourth, so a misroute reads the same way wherever an
             * operator looks.
             */
            name: SERVICE_ID,
            /*
             * `BUILD_SHA`, not `npm_package_version` — same issue.
             *
             * npm only sets that variable when the process is started through
             * an npm script, and the runtime image starts the server directly,
             * so this reported `0.0.0` in production: a version-shaped string
             * that is not a version, which reads as real. `BUILD_SHA` is
             * measured PRESENT on the VM and is what the probes report, so
             * this removes a second spelling rather than adding one.
             */
            version: process.env.BUILD_SHA || process.env.VERCEL_GIT_COMMIT_SHA || 'dev',
            environment: process.env.NODE_ENV || 'development',
            startedAt: startedAt.toISOString(),
            uptimeSeconds,
        },
        observability: {
            otelEnabled: !!process.env.OTEL_ENABLED && process.env.OTEL_ENABLED === 'true',
            otelInitialized: isTelemetryInitialized(),
            sentryConfigured: !!process.env.SENTRY_DSN,
            sentryInitialized: isSentryInitialized(),
            logLevel: process.env.LOG_LEVEL || 'info',
        },
        runtime: {
            nodeVersion: process.version,
            platform: process.platform,
            memoryUsageMB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        },
    });
});
