/**
 * …/inventory/lots/{lotId}/documents — the files of the farm's library that
 * belong to a lot. The file itself is uploaded and opened through `/documents`,
 * with that library's own checks; this route only links and unlinks.
 */
import { NextRequest } from 'next/server';
import { attachLotDocument, detachLotDocument, listLotDocuments } from '@/app-layer/usecases/lot-documents';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { LotDocumentSchema } from '@/app-layer/schemas/inventory.schemas';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';

type Params = { tenantSlug: string; lotId: string };

export const GET = withApiErrorHandling(
    requirePermission<Params>('documents.view', async (_req: NextRequest, { params }, ctx) => {
        await assertModuleEnabled(ctx, 'INVENTORY');
        return jsonResponse(await listLotDocuments(ctx, params.lotId));
    }),
);

/** 200 for the first call and for every repeat of it: one pair is one link. */
export const POST = withApiErrorHandling(
    requirePermission<Params>('documents.upload', async (req: NextRequest, { params }, ctx) => {
        await assertModuleEnabled(ctx, 'INVENTORY');
        const { documentId } = LotDocumentSchema.parse(await req.json());
        return jsonResponse(await attachLotDocument(ctx, params.lotId, documentId));
    }),
);

/**
 * The module is NOT asked for: taking the file off is the way out of a hold, and
 * a farm that switched the module off must not be locked in by it.
 */
export const DELETE = withApiErrorHandling(
    requirePermission<Params>('documents.upload', async (req: NextRequest, { params }, ctx) => {
        const { documentId } = LotDocumentSchema.parse({ documentId: req.nextUrl.searchParams.get('documentId') });
        await detachLotDocument(ctx, params.lotId, documentId);
        return jsonResponse({ ok: true });
    }),
);
