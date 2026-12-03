import { NextRequest } from 'next/server';
import { requirePermission } from '@/lib/security/permission-middleware';
import { updateCustomRole, deleteCustomRole } from '@/app-layer/usecases/custom-roles';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { UpdateCustomRoleSchema } from '@/app-layer/schemas/tenant-config.schemas';


export const PATCH = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; roleId: string }>(
        'admin.manage',
        async (req: NextRequest, { params }, ctx) => {
            const body = await req.json();
            const input = UpdateCustomRoleSchema.parse(body);
            const role = await updateCustomRole(ctx, params.roleId, input);
            return jsonResponse(role);
        },
    ),
);

export const DELETE = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; roleId: string }>(
        'admin.manage',
        async (_req: NextRequest, { params }, ctx) => {
            const result = await deleteCustomRole(ctx, params.roleId);
            return jsonResponse(result);
        },
    ),
);
