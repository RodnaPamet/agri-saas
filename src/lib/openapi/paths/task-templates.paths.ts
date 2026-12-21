/**
 * The task library (#3656).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { op } from './helpers';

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

export function registerTaskTemplatePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/task-templates',
        operationId: 'getTaskLibrary',
        summary: 'The task library',
        description:
            'The 50 standard tasks, most used first, in Bulgarian and English; the farm\'s own templates (empty until they ship). '
            + 'A client opens the new-task form filled from the one chosen.',
        tags: ['Farm tasks'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'The library.',
            schema: z.object({ standard: z.array(StandardTask), own: z.array(z.object({ id: z.string() })) }),
        },
    });
}
