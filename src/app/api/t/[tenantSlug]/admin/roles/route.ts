import { NextRequest } from 'next/server';
import { requirePermission } from '@/lib/security/permission-middleware';
import { listCustomRoles, createCustomRole } from '@/app-layer/usecases/custom-roles';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { CreateCustomRoleSchema } from '@/app-layer/schemas/tenant-config.schemas';


export const GET = withApiErrorHandling(
    requirePermission('admin.manage', async (_req: NextRequest, _routeArgs, ctx) => {
        const roles = await listCustomRoles(ctx);
        return jsonResponse(roles);
    }),
);

export const POST = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {
        const body = await req.json();
        const input = CreateCustomRoleSchema.parse(body);
        const role = await createCustomRole(ctx, input);
        return jsonResponse(role, { status: 201 });
    }),
);
