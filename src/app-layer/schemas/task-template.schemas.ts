import { z } from 'zod';

/**
 * «Запази като шаблон» (#3656): what a task IS — its name, type and
 * description. Never its day, assignee or blocks, which the farmer sets each
 * time a task is made from it.
 */
export const TaskTemplateSchema = z.object({
    title: z.string().min(1).max(200),
    farmTaskType: z.string().min(1).max(64),
    operationType: z.enum(['SPRAY', 'FERTILIZE', 'SEED', 'OTHER']).nullable().optional(),
    description: z.string().max(4000).nullable().optional(),
});

export type TaskTemplateInput = z.infer<typeof TaskTemplateSchema>;
