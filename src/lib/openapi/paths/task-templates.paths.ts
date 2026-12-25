/**
 * The task library (#3656).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { codedErrorResponses, op } from './helpers';
import { TaskTemplateSchema } from '@/app-layer/schemas/task-template.schemas';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

const Text = z.object({ bg: z.string(), en: z.string() });

const StandardTask = z
    .object({
        key: z.string().openapi({ example: 'SPRAY' }),
        rank: z.number().int().openapi({ description: '1 is the most used.' }),
        farmTaskType: z.string().openapi({ description: 'A key of the farm-task-type catalogue, for the task made from it.' }),
        operationType: z.enum(['SPRAY', 'FERTILIZE', 'SEED']).nullable().openapi({
            description: 'Set where the task is a field operation with products.',
        }),
        title: Text,
        description: Text.openapi({ description: 'What to fill in or check — a starting point the farmer edits.' }),
    })
    .openapi('StandardTask');

const OwnTemplate = z
    .object({
        id: z.string(),
        farmTaskType: z.string(),
        operationType: z.enum(['SPRAY', 'FERTILIZE', 'SEED', 'OTHER']).nullable(),
        title: z.string(),
        description: z.string().nullable(),
        createdAt: z.string().datetime(),
    })
    .openapi('TaskTemplate');

const TemplateParams = TenantParams.extend({
    templateId: z.string().openapi({ param: { name: 'templateId', in: 'path' } }),
});

export function registerTaskTemplatePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/task-templates',
        operationId: 'getTaskLibrary',
        summary: 'The task library',
        description:
            'The farm\'s own templates, newest first, and the 50 standard tasks, most used first, in Bulgarian and English. '
            + 'A client offers «Празна задача» above both and opens the new-task form filled from the one chosen.',
        tags: ['Farm tasks'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'The library.',
            schema: z.object({ standard: z.array(StandardTask), own: z.array(OwnTemplate) }),
        },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/task-templates',
        operationId: 'saveTaskTemplate',
        createsOnce: true,
        summary: 'Save a task template',
        description: '«Запази като шаблон»: a name, a task type and a description. A template never holds a day, an assignee or blocks.',
        tags: ['Farm tasks'],
        params: TenantParams,
        body: TaskTemplateSchema,
        extraResponses: codedErrorResponses({ 400: 'INVALID_JSON, INVALID_BODY, TASK_TEMPLATE_TITLE_REQUIRED, INVALID_FARM_TASK_TYPE.' }),
        success: { status: 201, description: 'Saved.', schema: z.object({ id: z.string() }) },
    });
    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/task-templates/{templateId}',
        operationId: 'deleteTaskTemplate',
        summary: 'Delete a task template',
        description: 'Removes one of the farm\'s own templates. Tasks made from it are untouched.',
        tags: ['Farm tasks'],
        params: TemplateParams,
        extraResponses: codedErrorResponses({ 404: 'TASK_TEMPLATE_NOT_FOUND.' }),
        success: { status: 200, description: 'Deleted.', schema: z.object({ id: z.string() }) },
    });
}
