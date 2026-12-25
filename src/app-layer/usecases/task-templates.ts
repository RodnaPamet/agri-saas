/**
 * The task library (agri-saas #3656; owner, 2026-12-21): the farm's own
 * templates («Запази като шаблон»), newest first, then the 50 standard tasks,
 * most used first, each in both languages so the web and the phone show the
 * farmer's own. A template holds what a task IS — its name, type and
 * description — and never its day, assignee or blocks, which the farmer sets
 * each time.
 */
import type { FieldOperationType } from '@prisma/client';
import type { RequestContext } from '@/app-layer/types';
import { assertCanRead, assertCanWrite } from '@/app-layer/policies/common';
import { logEvent } from '@/app-layer/events/audit';
import { STANDARD_TASKS } from '@/lib/agriculture/standard-tasks';
import { getFarmTaskType } from '@/lib/agriculture/farm-task-types';
import { runInTenantContext } from '@/lib/db-context';
import { createOnceInTenantContext } from '@/lib/db/create-once';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { translateFor } from '@/lib/i18n/server-messages';
import { sanitizePlainText } from '@/lib/security/sanitize';

export interface LibraryText {
    bg: string;
    en: string;
}

export interface StandardTaskView {
    key: string;
    rank: number;
    farmTaskType: string;
    operationType: string | null;
    title: LibraryText;
    description: LibraryText;
}

export interface OwnTemplateView {
    id: string;
    farmTaskType: string;
    operationType: string | null;
    title: string;
    description: string | null;
    createdAt: string;
}

export interface TaskLibrary {
    standard: StandardTaskView[];
    own: OwnTemplateView[];
}

/** A farm keeps a handful; the bound is a backstop, not a page. */
const OWN_TEMPLATE_LIMIT = 200;

async function both(key: string): Promise<LibraryText> {
    const [bg, en] = await Promise.all([translateFor('bg', key), translateFor('en', key)]);
    return { bg, en };
}

// The catalogue is static: built once per process.
let built: Promise<StandardTaskView[]> | null = null;

async function standardTasks(): Promise<StandardTaskView[]> {
    built ??= Promise.all(STANDARD_TASKS.map(async (task, index) => ({
        key: task.key,
        rank: index + 1,
        farmTaskType: task.farmTaskType,
        operationType: task.operationType,
        title: await both(`taskLibrary.standardTasks.${task.key}.title`),
        description: await both(`taskLibrary.standardTasks.${task.key}.description`),
    })));
    return built;
}

export async function getTaskLibrary(ctx: RequestContext): Promise<TaskLibrary> {
    assertCanRead(ctx);
    const [standard, own] = await Promise.all([standardTasks(), listOwnTemplates(ctx)]);
    return { standard, own };
}

async function listOwnTemplates(ctx: RequestContext): Promise<OwnTemplateView[]> {
    return runInTenantContext(ctx, async (db) => {
        const rows = await db.taskTemplate.findMany({
            where: { tenantId: ctx.tenantId },
            orderBy: { createdAt: 'desc' },
            take: OWN_TEMPLATE_LIMIT,
        });
        return rows.map((row) => ({
            id: row.id,
            farmTaskType: row.farmTaskType,
            operationType: row.operationType,
            title: row.title,
            description: row.description,
            createdAt: row.createdAt.toISOString(),
        }));
    });
}

export interface SaveTaskTemplateInput {
    title: string;
    farmTaskType: string;
    operationType?: FieldOperationType | null;
    description?: string | null;
}

function bounded(value: string | null | undefined, max: number): string | null {
    const clean = sanitizePlainText(value ?? '');
    return clean ? clean.slice(0, max) : null;
}

/** «Запази като шаблон»: the farm's own template, from a task or typed. */
export async function saveTaskTemplate(
    ctx: RequestContext,
    input: SaveTaskTemplateInput,
    idempotencyKey?: string | null,
): Promise<{ id: string }> {
    assertCanWrite(ctx);
    const title = bounded(input.title, 200);
    if (!title) throw codedBadRequest('TASK_TEMPLATE_TITLE_REQUIRED', 'A template needs a name.');
    if (!getFarmTaskType(input.farmTaskType)) {
        throw codedBadRequest(
            'INVALID_FARM_TASK_TYPE',
            `Unknown farm task type: ${input.farmTaskType}`,
            { type: String(input.farmTaskType) },
        );
    }
    const description = sanitizePlainText(input.description ?? '').slice(0, 4000) || null;
    return createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'task-template',
        body: { ...input },
        read: (db, id) => db.taskTemplate.findFirst({ where: { id, tenantId: ctx.tenantId }, select: { id: true } }),
        recordId: (row) => row.id,
    }, async (db) => {
        const row = await db.taskTemplate.create({
            data: {
                tenantId: ctx.tenantId,
                title,
                farmTaskType: input.farmTaskType,
                operationType: input.operationType ?? null,
                description,
            },
            select: { id: true },
        });
        await logEvent(db, ctx, {
            action: 'TASK_TEMPLATE_SAVED',
            entityType: 'TaskTemplate',
            entityId: row.id,
            details: 'Saved a task template',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'TaskTemplate',
                operation: 'created',
                summary: 'Saved a task template',
            },
        });
        return row;
    });
}

export async function deleteTaskTemplate(ctx: RequestContext, templateId: string): Promise<{ id: string }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const removed = await db.taskTemplate.deleteMany({ where: { id: templateId, tenantId: ctx.tenantId } });
        if (removed.count === 0) throw codedNotFound('TASK_TEMPLATE_NOT_FOUND', 'Template not found.');
        await logEvent(db, ctx, {
            action: 'DELETE',
            entityType: 'TaskTemplate',
            entityId: templateId,
            details: 'Deleted a task template',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'TaskTemplate',
                operation: 'deleted',
                summary: 'Deleted a task template',
            },
        });
        return { id: templateId };
    });
}
