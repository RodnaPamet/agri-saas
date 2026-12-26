/**
 * A farmer's table (.xlsx, .csv) into rows ready to save (#3899). Stores
 * nothing, and no AI reads it. See `usecases/table-read`.
 */
import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { TableChoicesSchema } from '@/app-layer/schemas/table.schemas';
import { readTable } from '@/app-layer/usecases/table-read';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { assertRequestBodyWithinProxyLimit } from '@/lib/http/upload-body-limit';
import { UPLOAD_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

const invalid = (message: string) => codedBadRequest('INVALID_BODY', message);

function choicesOf(raw: FormDataEntryValue | null) {
    if (raw === null) return {};
    let said: unknown;
    try {
        said = JSON.parse(String(raw));
    } catch {
        throw invalid('`choices` is not JSON.');
    }
    const choices = TableChoicesSchema.safeParse(said);
    if (!choices.success) throw invalid('`choices` is not valid.');
    return choices.data;
}

export const POST = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ tenantSlug: string }> }) => {
        const ctx = await getTenantCtx(await params, req);
        assertRequestBodyWithinProxyLimit(req.headers.get('content-length'));
        const form = await req.formData().catch(() => null);
        const file = form?.get('file');
        if (!(file instanceof File)) throw invalid('Expected a `file`.');
        const read = await readTable(ctx, Buffer.from(await file.arrayBuffer()), choicesOf(form!.get('choices')));
        return jsonResponse(read, { headers: { 'Cache-Control': 'no-store' } });
    },
    { rateLimit: { config: UPLOAD_LIMIT, scope: 'table-read' } },
);
