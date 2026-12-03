import { NextRequest } from 'next/server';
import { requirePermission } from '@/lib/security/permission-middleware';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { SharePointImportSchema } from '@/app-layer/schemas/sharepoint.schemas';
import { importSharePointItems } from '@/app-layer/integrations/providers/sharepoint';

/**
 * SP-3 — manual import of picked SharePoint files as evidence (synchronous).
 * Gated by `evidence.upload`. Capped server-side (SP_IMPORT_MAX_ITEMS).
 */

export const POST = withApiErrorHandling(
    requirePermission('evidence.upload', async (req: NextRequest, _routeArgs, ctx) => {
        const body = SharePointImportSchema.parse(await req.json());
        return jsonResponse(await importSharePointItems(ctx, body), { status: 201 });
    }),
);
