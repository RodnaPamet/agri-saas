/**
 * «Документи» settings — the retention period, the Drive toggle, and the
 * farm's own storage usage (#2495 step 3).
 *
 * GET is readable by every member, because the page shows the current
 * retention and how full the farm is; PUT is admin-only, because changing
 * either is a farm-wide decision.
 */
import { NextRequest } from 'next/server';

import {
    getFarmDocumentSettings,
    updateFarmDocumentSettings,
} from '@/app-layer/usecases/farm-documents';
import { googleDriveState } from '@/app-layer/usecases/document-drive-state';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { jsonResponse } from '@/lib/api-response';
import { jsonWithETag } from '@/lib/http/etag';

export const GET = withApiErrorHandling(
    requirePermission('documents.view', async (req: NextRequest, _routeArgs, ctx) => {
        const [settings, google] = await Promise.all([
            getFarmDocumentSettings(ctx),
            googleDriveState(ctx),
        ]);
        return jsonWithETag(req, { ...settings, google });
    }),
);

export const PUT = withApiErrorHandling(
    requirePermission('documents.manage', async (req: NextRequest, _routeArgs, ctx) => {
        const body = (await req.json()) as { retention?: unknown; driveSync?: unknown };
        const settings = await updateFarmDocumentSettings(ctx, body);
        const google = await googleDriveState(ctx);
        return jsonResponse({ ...settings, google });
    }),
);
