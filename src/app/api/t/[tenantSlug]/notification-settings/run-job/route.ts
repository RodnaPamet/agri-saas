/**
 * Run a notification job for THIS farm, by hand.
 *
 * ## `processOutbox` was removed from here (#3363)
 *
 * This route used to accept `jobType: 'processOutbox'`, which called
 * `processOutbox({ limit: 100 })` — no `tenantId`, through the GLOBAL prisma
 * client rather than `runInTenantContext`, so RLS did not bind it either. The
 * effect was that any one farm's OWNER or ADMIN could send up to 100 OTHER
 * farms' queued notifications at a moment of their choosing, and the response
 * handed back `{ sent, failed, skipped }` counted across every tenant.
 *
 * `ctx.tenantId` was resolved and then not used on that branch, while the
 * surviving `dailySweep` branch passes it — which is what made the omission
 * look unintentional rather than considered. The route's own success message
 * said "(Global)", so the scope was known; who could reach it was the part
 * nobody weighed.
 *
 * It was also REDUNDANT, which is why deleting was the right fix rather than
 * scoping: `process-outbox` is a registered job on a 5-minute schedule, so a
 * manual trigger bought at most five minutes. An operator who wants a flush
 * has the worker and the platform surface; a farm administrator has no reason
 * to drain a deployment-wide queue.
 *
 * Do not re-add it here. If a manual global flush is ever wanted, it belongs
 * on the platform-key surface beside the other operator jobs, where "global"
 * matches the credential.
 *
 * ## What remains is tenant-scoped
 *
 * `dailySweep` passes `ctx.tenantId`, so it acts on this farm only. It scans the
 * farm's evidence and queues mail, so it carries the hourly mail-sending budget
 * per person rather than the general per-minute one.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { runDailyEvidenceExpiryNotifications } from '@/app-layer/jobs/dailyEvidenceExpiry';
import { jsonResponse } from '@/lib/api-response';
import { EMAIL_DISPATCH_LIMIT } from '@/lib/security/rate-limit';

export const POST = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    // Epic 1 — OWNER is a superset of ADMIN per CLAUDE.md RBAC.
    if (ctx.role !== 'OWNER' && ctx.role !== 'ADMIN') {
        return jsonResponse({ error: 'Forbidden: insufficient permissions' }, { status: 403 });
    }

    const body = await req.json();
    const jobType = body.jobType;

    // `processOutbox` deliberately absent — see the header (#3363). An unknown
    // jobType, which it now is, falls through to the 400 below.
    if (jobType === 'dailySweep') {
        const stats = await runDailyEvidenceExpiryNotifications({ tenantId: ctx.tenantId });
        return jsonResponse({ success: true, stats, message: 'Daily sweep executed successfully' });
    }

    return jsonResponse({ error: 'Invalid job type' }, { status: 400 });
}, { rateLimit: { config: EMAIL_DISPATCH_LIMIT, scope: 'notification-run-job' } });
