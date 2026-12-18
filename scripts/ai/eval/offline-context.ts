/**
 * The eval runners' offline request context (no DB session, no auth). Its
 * tenant owns no knowledge chunks, so `retrieve()` reads the GLOBAL catalog
 * alone. Shared by `run.ts` and `recall-prefix-sweep.ts` so both measure
 * under the same context.
 */
import { getPermissionsForRole } from '@/lib/permissions';
import type { RequestContext } from '@/app-layer/types';

export function offlineCtx(): RequestContext {
    return {
        requestId: 'eval-runner',
        userId: 'eval-user',
        tenantId: 'eval-tenant',
        tenantSlug: 'eval',
        role: 'ADMIN',
        permissions: {
            canRead: true,
            canWrite: true,
            canAdmin: true,
            canAudit: true,
            canExport: true,
        },
        appPermissions: getPermissionsForRole('ADMIN'),
    };
}
