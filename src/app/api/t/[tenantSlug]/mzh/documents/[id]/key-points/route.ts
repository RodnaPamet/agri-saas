/**
 * `POST /api/t/{tenantSlug}/mzh/documents/{id}/key-points` — «Обобщи» on an
 * МЗХ document (owner, 2026-12-08, #3457): its key points, written on the
 * first tap and kept for every later one.
 *
 * A POST because the first call writes (the model's answer onto the row),
 * though every later one only reads. 404 `MZH_DOCUMENT_NOT_FOUND` for an id
 * the feed never listed. The other outcomes are 200s with a `state`, because
 * each is something the phone says, not a client error.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { keyPointsForMzhDocument } from '@/app-layer/usecases/mzh-key-points';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedNotFound } from '@/lib/errors/types';
import { MZH_KEY_POINTS_LIMIT } from '@/lib/security/rate-limit';
import { jsonResponse } from '@/lib/api-response';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string; id: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const outcome = await keyPointsForMzhDocument(ctx, params.id);
        if (!outcome) throw codedNotFound('MZH_DOCUMENT_NOT_FOUND', 'No such МЗХ document.');
        return jsonResponse(
            { state: outcome.state, points: outcome.state === 'ok' ? outcome.points : [] },
            { headers: { 'Cache-Control': 'no-store' } },
        );
    },
    { rateLimit: { config: MZH_KEY_POINTS_LIMIT, scope: 'mzh-key-points' } },
);
