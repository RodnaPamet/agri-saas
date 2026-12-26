/** The checked rows of a table, saved (#3899). See `usecases/table-save`. */
import { getTenantCtx } from '@/app-layer/context';
import { SaveTableRowsSchema } from '@/app-layer/schemas/table.schemas';
import { saveTableRows } from '@/app-layer/usecases/table-save';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';

export const POST = withApiErrorHandling(
    withValidatedBody(
        SaveTableRowsSchema,
        async (req, { params }: { params: Promise<{ tenantSlug: string }> }, body) => {
            const ctx = await getTenantCtx(await params, req);
            return jsonResponse(await saveTableRows(ctx, body));
        },
    ),
);
