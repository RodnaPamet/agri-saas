import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';
import { UseAutomationTemplateSchema } from '@/app-layer/schemas/automation.schemas';
import {
    listAutomationTemplates,
    createRuleFromTemplate,
} from '@/app-layer/usecases/automation-templates';

type Ctx = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: Ctx) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    return jsonResponse(listAutomationTemplates(ctx));
});


export const POST = withApiErrorHandling(
    withValidatedBody(UseAutomationTemplateSchema, async (req, { params: paramsPromise }: Ctx, body) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const rule = await createRuleFromTemplate(ctx, body.templateId);
        return jsonResponse(rule, { status: 201 });
    }),
);
