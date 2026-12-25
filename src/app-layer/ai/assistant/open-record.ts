/**
 * The record the person has open while they ask: «приключи тази задача»,
 * «поправи дозата» (#909).
 *
 * The provider is told only THAT one is open, and of which kind. Its id stays
 * here: the owner's ruling that lets an id into the prompt is for the parcel
 * page alone (`PARCEL_DETAIL_ROUTE`, 2026-11-09), and a tool that is told
 * «the one on the screen» needs no id from the model.
 *
 * The id is the caller's word. Every read behind it is the person's own, for
 * their farm and their role, so an id that is not theirs finds nothing.
 */
import type { PageContextSchema } from '@/app-layer/schemas/assistant';
import type { z } from 'zod';

export interface OpenRecord {
    readonly kind: 'task' | 'diary_record';
    readonly id: string;
}

const KINDS: Readonly<Record<string, OpenRecord['kind']>> = {
    '/t/[tenantSlug]/farm-tasks/[taskId]': 'task',
    '/t/[tenantSlug]/journal/[id]': 'diary_record',
};

/** The routes above, for the test that holds them to the generated page list. */
export const OPEN_RECORD_ROUTES = Object.keys(KINDS);

export function openRecordOf(page: z.infer<typeof PageContextSchema> | undefined): OpenRecord | undefined {
    const kind = page && KINDS[page.route];
    const id = page?.selectedIds?.[0];
    // Several rows ticked are not one open record.
    return kind && id && page.selectedIds?.length === 1 ? { kind, id } : undefined;
}

/** The argument both tools take for it. */
export const ON_SCREEN_ARG = {
    type: 'boolean',
    enum: [true],
    description:
        'true for «тази», «този запис», «това»: the record open on the screen. Only when SCREEN_CONTEXT has '
        + 'an `openRecord` of this kind; then no words that name it are needed.',
} as const;
