import { NextRequest } from 'next/server';

import { SubmitFarmEikSchema } from '@/app-layer/schemas/farm-profile.schemas';
import { submitFarmEik } from '@/app-layer/usecases/farm-identity-claim';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

/** Submit the ЕИК of a farm that has none; staff check it before it is stored. */
export const POST = withApiErrorHandling(
    requirePermission('admin.manage', async (req: NextRequest, _routeArgs, ctx) => {
        const body = SubmitFarmEikSchema.parse(await req.json());
        return jsonResponse(await submitFarmEik(ctx, body), { status: 201 });
    }),
);
