/**
 * «Каталог на събитията» — the owner console's SESSION door onto the global
 * events catalogue (#3078). The keyed sibling under `/api/admin/agri-events`
 * (scripts) is described in `platform-review.paths.ts`.
 */
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { CreateAgriEventSchema, UpdateAgriEventSchema } from '@/app-layer/schemas/agri-event.schemas';
import { z } from '@/lib/openapi/zod';

import { codedErrorResponses, op } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' } }),
});

const EventParams = TenantParams.extend({
    eventId: z.string().openapi({ param: { name: 'eventId', in: 'path' } }),
});

const ConsoleEvent = z
    .object({
        id: z.string(),
        title: z.string(),
        description: z.string().nullable(),
        category: z.enum(['fair', 'training', 'webinar', 'subsidy-deadline']),
        startsAt: z.string().datetime().openapi({
            description: 'An INSTANT. The console types it as Bulgarian wall-clock time and converts with the `Europe/Sofia` offset of that day.',
        }),
        endsAt: z.string().datetime().nullable(),
        place: z.string().nullable(),
        url: z.string().nullable(),
    })
    .openapi('AgriEventConsoleRow');

const DOORS =
    '\n\n**Platform-admin only.** `AgriEvent` has no tenant — every farm\'s calendar and the channel '
    + 'EVENT cards read it — so `admin.manage` alone (which every farm\'s admin holds) is not enough: '
    + 'the handler adds the platform-support tenant check and 404s elsewhere. The decision is '
    + 'attributed to the SESSION (`user:<id>`), never to a body field. Scripts use the keyed '
    + '`/api/admin/agri-events`.';

export function registerAgriEventsAdminPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/agri-events',
        operationId: 'listAgriEventsConsole',
        summary: 'The global events catalogue, for the owner console',
        description:
            'Upcoming events soonest-first (at most 100) and the most recent past events newest-first '
            + '(at most 50). "Upcoming" is the same predicate the tenant calendar uses: not yet ended.' + DOORS,
        tags: ['Admin'],
        params: TenantParams,
        extraResponses: codedErrorResponses({ 404: 'Not the platform-support tenant.' }),
        success: {
            status: 200,
            description: 'Both halves of the catalogue.',
            schema: z.object({ upcoming: z.array(ConsoleEvent), past: z.array(ConsoleEvent) }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/agri-events',
        operationId: 'createAgriEventConsole',
        summary: 'Add an event to the global catalogue',
        description:
            'Owner ruling 2026-12-20: events are entered by hand by the owner or the moderation deputy. '
            + 'Free text is sanitised at the usecase. The event appears in every farm\'s calendar and, '
            + 'once upcoming, in the next nightly channel EVENT card.' + DOORS,
        tags: ['Admin'],
        params: TenantParams,
        body: CreateAgriEventSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, AGRI_EVENT_TITLE_REQUIRED, AGRI_EVENT_ENDS_BEFORE_START.',
            404: 'Not the platform-support tenant.',
        }),
        createsOnce: true,
        success: { status: 201, description: 'Created. The id only.', schema: z.object({ id: z.string() }) },
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/admin/agri-events/{eventId}',
        operationId: 'updateAgriEventConsole',
        summary: 'Edit an event in the global catalogue',
        description: 'Every field optional — send only what changes. Visible to every farm at once.' + DOORS,
        tags: ['Admin'],
        params: EventParams,
        body: UpdateAgriEventSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, AGRI_EVENT_TITLE_REQUIRED, AGRI_EVENT_ENDS_BEFORE_START.',
            404: '`AGRI_EVENT_NOT_FOUND`, or not the platform-support tenant.',
        }),
        success: { status: 200, description: 'Updated.', schema: z.object({ id: z.string() }) },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/admin/agri-events/{eventId}',
        operationId: 'deleteAgriEventConsole',
        summary: 'Remove an event from the global catalogue',
        description:
            'A real delete, for every farm. The console holds it behind a five-second undo window '
            + 'before sending it; nothing restores it afterwards.' + DOORS,
        tags: ['Admin'],
        params: EventParams,
        extraResponses: codedErrorResponses({
            404: '`AGRI_EVENT_NOT_FOUND`, or not the platform-support tenant.',
        }),
        success: { status: 204, description: 'Deleted. No body.' },
    });
}
