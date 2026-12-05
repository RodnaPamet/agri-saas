import { NextRequest } from 'next/server';
import { z } from 'zod';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';
import {
    listAutomationRules,
    createAutomationRule,
} from '@/app-layer/usecases/automation-rules';
import { CreateAutomationRuleSchema } from '@/app-layer/schemas/automation.schemas';
import { AutomationActionType, AutomationRuleStatus } from '@prisma/client';

const RulesQuerySchema = z
    .object({
        status: z.nativeEnum(AutomationRuleStatus).optional(),
        triggerEvent: z.string().optional(),
        actionType: z.nativeEnum(AutomationActionType).optional(),
        includeDeleted: z.enum(['true', 'false']).optional(),
    })
    .strip();

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const sp = Object.fromEntries(req.nextUrl.searchParams.entries());
        const q = RulesQuerySchema.parse(sp);
        const rules = await listAutomationRules(ctx, {
            status: q.status,
            triggerEvent: q.triggerEvent,
            actionType: q.actionType,
            includeDeleted: q.includeDeleted === 'true',
        });
        return jsonResponse(rules);
    },
);

export const POST = withApiErrorHandling(
    withValidatedBody(
        CreateAutomationRuleSchema,
        async (req, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }, body) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            const rule = await createAutomationRule(ctx, {
                name: body.name,
                description: body.description ?? null,
                triggerEvent: body.triggerEvent,
                triggerFilter: body.triggerFilter ?? null,
                actionType: body.actionType,
                // Validated against actionType by the schema's superRefine.
                actionConfig: body.actionConfig as never,
                status: body.status,
                priority: body.priority,
                slaWindowMinutes: body.slaWindowMinutes,
                slaReminderMinutes: body.slaReminderMinutes,
                slaBreachActionType: body.slaBreachActionType,
                slaBreachConfig: body.slaBreachConfig,
                nextRuleId: body.nextRuleId,
                nextRuleDelay: body.nextRuleDelay,
                // FORWARDED since #3299. Both handlers enumerate the body by
                // hand and stopped here, so these two were validated,
                // accepted and dropped — a 200 that silently did less than it
                // was asked. Zod strips nothing; the route did.
                //
                // `scheduleConfig` had NO writer anywhere, so no path in this
                // product could create a `SCHEDULE` rule the sweep would act
                // on: it ran, selected on a column nothing populated, and
                // found nothing, for ever. `elseRuleId` had exactly one —
                // `canvas-rule-sync`, from a condition-fail edge — so an ELSE
                // branch was configurable by drawing it and not by calling the
                // API.
                elseRuleId: body.elseRuleId,
                scheduleConfig: body.scheduleConfig,
            });
            return jsonResponse(rule, { status: 201 });
        },
    ),
);
