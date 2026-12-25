/**
 * A photo or a PDF of a delivery note into filled deliveries (#3899).
 *
 * Stores nothing: each line opens «Нова доставка», and the person saves it
 * through `POST inventory/receipts`. See `usecases/delivery-note`.
 */
import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { scanDeliveryNote } from '@/app-layer/usecases/delivery-note';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { assertRequestBodyWithinProxyLimit } from '@/lib/http/upload-body-limit';
import { assertAiConsent } from '@/lib/legal/ai-consent';
import { DELIVERY_NOTE_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ tenantSlug: string }> }) => {
        const ctx = await getTenantCtx(await params, req);
        await assertModuleEnabled(ctx, 'INVENTORY');
        // The paper goes to the AI provider: not before this person agreed.
        await assertAiConsent(ctx.userId);
        assertRequestBodyWithinProxyLimit(req.headers.get('content-length'));
        const form = await req.formData().catch(() => null);
        const file = form?.get('file');
        if (!(file instanceof File)) throw codedBadRequest('INVALID_BODY', 'Expected a `file`.');
        return jsonResponse(await scanDeliveryNote(ctx, Buffer.from(await file.arrayBuffer())), {
            headers: { 'Cache-Control': 'no-store' },
        });
    },
    { rateLimit: { config: DELIVERY_NOTE_LIMIT, scope: 'delivery-note' } },
);
