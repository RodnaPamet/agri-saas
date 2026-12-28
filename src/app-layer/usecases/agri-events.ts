/**
 * Agriculture events (#15) — the GLOBAL events catalogue (fairs, trainings,
 * webinars, subsidy deadlines). `AgriEvent` has no tenantId (a shared catalog
 * like `Unit`), so the list is the same for every tenant.
 *
 * **Population.** Tenants can only READ this catalogue — a tenant-facing write
 * would let one farm edit what every other farm sees. Rows come from exactly
 * two places:
 *   - `scripts/seed-agri-events.ts` — DEMO rows, for local dev / demo /
 *     staging only (never production; the dates there are synthetic).
 *   - `POST|PATCH|DELETE /api/admin/agri-events` — the platform-admin curation
 *     API, gated by `PLATFORM_ADMIN_API_KEY` (the `createTenantWithOwner`
 *     pattern), for scripts.
 *   - `/api/t/{slug}/admin/agri-events` — the SESSION door behind the owner
 *     console «Събития» (#3078), gated by `admin.manage` + platform-tenant.
 *
 * Owner ruling 2026-12-20: production events are entered BY HAND by the owner
 * or the moderation deputy — never seeded, invented or AI-extracted. The two
 * doors are the only producers, and both write through the functions below.
 *
 * @module app-layer/usecases/agri-events
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { createOnceInTenantContext } from '@/lib/db/create-once';
import { runInTenantContext } from '@/lib/db-context';
import { logger } from '@/lib/observability';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { moderatorRefFor, type ModerationActor } from '@/lib/auth/platform-admin';
import { sanitizePlainText } from '@/lib/security/sanitize';
import type {
    CreateAgriEventBody,
    UpdateAgriEventBody,
} from '@/app-layer/schemas/agri-event.schemas';

export interface AgriEventDto {
    id: string;
    title: string;
    description: string | null;
    category: string;
    startsAt: string;
    endsAt: string | null;
    place: string | null;
    url: string | null;
}

/**
 * Upcoming agriculture events, soonest first. "Upcoming" = the event hasn't
 * ended yet (endsAt in the future, or startsAt in the future when there's no
 * end). Bounded to a sensible page. The global catalogue carries no tenant
 * scope, but we still read it through the tenant transaction (no RLS on the
 * table — mirrors how the Unit catalogue is read).
 */
export async function listUpcomingAgriEvents(
    ctx: RequestContext,
    opts: { limit?: number; now?: Date } = {},
): Promise<AgriEventDto[]> {
    assertCanRead(ctx);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
    const now = opts.now ?? new Date();
    return runInTenantContext(ctx, async (db) => {
        const rows = await db.agriEvent.findMany({
            where: {
                OR: [{ endsAt: { gte: now } }, { endsAt: null, startsAt: { gte: now } }],
            },
            orderBy: { startsAt: 'asc' },
            take: limit,
        });
        return rows.map((e) => ({
            id: e.id,
            title: e.title,
            description: e.description,
            category: e.category,
            startsAt: e.startsAt.toISOString(),
            endsAt: e.endsAt ? e.endsAt.toISOString() : null,
            place: e.place,
            url: e.url,
        }));
    });
}

/**
 * The global prisma handle, resolved lazily.
 *
 * The tenant-facing read borrows the tenant transaction via
 * `runInTenantContext`; only the ctx-free probe and the platform-admin writes
 * need the global handle, and neither runs on most code paths that merely
 * IMPORT this module (the tenant layout imports it for the probe, the events
 * page for the list, unit tests for the exported surface). A top-level
 * `import { prisma }` made every such importer pay client instantiation —
 * measurably, it took `agriculture-usecases.test.ts` from ~55s to ~84s, and it
 * was the first module in that file's import graph to pull prisma in at all.
 * Lazy resolution keeps module load free, mirroring how `appendAuditEntry`
 * lazy-imports the audit-stream buffer.
 */
async function globalDb() {
    const { prisma } = await import('@/lib/prisma');
    return prisma;
}

/** The "upcoming" predicate, shared so the nav gate and the page agree on the word. */
function upcomingWhere(now: Date) {
    return { OR: [{ endsAt: { gte: now } }, { endsAt: null, startsAt: { gte: now } }] };
}

/**
 * Existence-only check backing the sidebar's Events entry.
 *
 * Deliberately ctx-free: the tenant layout holds a `TenantServerContext`, not a
 * `RequestContext`, and the table has no tenant scope to enforce anyway. It is
 * a `findFirst`, not a `count` — we only need "is there anything", and the
 * `@@index([startsAt])` covers the predicate.
 *
 * Memoised in-process because the answer is IDENTICAL for every tenant and
 * every user: it depends only on the catalogue and the clock. The tenant layout
 * is `force-dynamic` + `noStore()` for permission freshness, which would
 * otherwise re-run this once per navigation per user across the fleet. The TTL
 * is deliberately short — "upcoming" is time-relative, so a cached `true` can
 * briefly outlive the last event. That is harmless: the nav gate is a polish
 * affordance and the page still renders its own empty state.
 */
const NONEMPTY_TTL_MS = 60_000;
let nonEmptyMemo: { value: boolean; expiresAt: number } | null = null;

export async function hasUpcomingAgriEvents(now: Date = new Date()): Promise<boolean> {
    if (nonEmptyMemo && nonEmptyMemo.expiresAt > now.getTime()) return nonEmptyMemo.value;
    const row = await (await globalDb()).agriEvent.findFirst({
        where: upcomingWhere(now),
        select: { id: true },
    });
    const value = row !== null;
    nonEmptyMemo = { value, expiresAt: now.getTime() + NONEMPTY_TTL_MS };
    return value;
}

/** Drop the memo so a curation write is reflected without waiting out the TTL. */
export function invalidateAgriEventsCache(): void {
    nonEmptyMemo = null;
}

/**
 * ── Platform-admin curation ──────────────────────────────────────────────
 *
 * These three take no `RequestContext`. They are called from TWO doors: the
 * `PLATFORM_ADMIN_API_KEY`-gated routes, which have no user session (exactly
 * like `createTenantWithOwner` in `tenant-lifecycle.ts`), and the session
 * routes behind the owner console (#3078), which have one — but the table is
 * tenantless, so a tenant context would scope nothing. Both pass a
 * `PlatformActor`, so the log line names who decided on either door.
 *
 * **They are not written to `AuditLog`, and cannot be.** `AuditLog.tenantId` is
 * non-nullable with an FK to `Tenant`, and its hash chain is anchored per
 * tenant (`pg_advisory_xact_lock(hashtext(tenantId))`). A global catalogue has
 * no tenant to hang a row on, and the three workarounds are all wrong: a
 * sentinel tenantId dangles the FK, a synthesized `RequestContext` is the
 * anti-pattern `tenant-lifecycle.ts` calls out, and one row per tenant would
 * record a single global fact N times. So these follow the other half of the
 * platform-admin precedent — the structured log at `tenant-lifecycle.ts:153`.
 *
 * If this catalogue ever needs a tamper-evident ledger, the template is
 * `OrgAuditLog` + `src/lib/audit/org-audit-writer.ts`: a parallel chain keyed
 * on its own scope, which is how the repo already solves "audit something that
 * isn't tenant-scoped".
 */
/**
 * Who is curating, and the request that carried it.
 *
 * `actor` is the ATTRIBUTION — `moderatorRefFor` turns it into
 * `platform-key:<generation>` for the keyed door and `user:<id>` for the
 * session door (#3078). It is never read from a body or a header: the keyed
 * route takes it from `platformKeyGate`, the session route from `ctx.userId`.
 *
 * `requestId` is CORRELATION and nothing else. It used to be the only field
 * here, which made `x-request-id` the de-facto "who" in these log lines — and
 * `src/middleware.ts` preserves a client-supplied value, so that was a name the
 * caller chose (#3358's finding, one catalogue over).
 */
export interface PlatformActor {
    actor: ModerationActor;
    requestId: string;
}

/** One event as the owner console shows it — the tenant-facing DTO. */
function toDto(e: {
    id: string;
    title: string;
    description: string | null;
    category: string;
    startsAt: Date;
    endsAt: Date | null;
    place: string | null;
    url: string | null;
}): AgriEventDto {
    return {
        id: e.id,
        title: e.title,
        description: e.description,
        category: e.category,
        startsAt: e.startsAt.toISOString(),
        endsAt: e.endsAt ? e.endsAt.toISOString() : null,
        place: e.place,
        url: e.url,
    };
}

/**
 * The owner console's read (#3078): upcoming soonest-first, and the most
 * recent past events newest-first.
 *
 * Both halves are BOUNDED. Upcoming at 100 because the catalogue is entered by
 * hand and a hundred future fairs is far past anything a person types; past at
 * `pastLimit` because the past only grows. The split uses the same predicate
 * as the nav probe and the tenant calendar, so the console never files an
 * event as "past" that a farmer still sees as upcoming.
 *
 * No `RequestContext`: the caller is either session route, which has already
 * run `requirePermission('admin.manage')` AND `assertPlatformSupport`, and the
 * table is tenantless — there is no tenant scope to read it under.
 */
export async function listAgriEventsForConsole(
    opts: { now?: Date; pastLimit?: number } = {},
): Promise<{ upcoming: AgriEventDto[]; past: AgriEventDto[] }> {
    const now = opts.now ?? new Date();
    const pastLimit = Math.min(Math.max(opts.pastLimit ?? 50, 1), 100);
    const db = await globalDb();
    const [upcoming, past] = await Promise.all([
        db.agriEvent.findMany({
            where: upcomingWhere(now),
            orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
            take: 100,
        }),
        db.agriEvent.findMany({
            where: {
                OR: [{ endsAt: { lt: now } }, { endsAt: null, startsAt: { lt: now } }],
            },
            orderBy: [{ startsAt: 'desc' }, { id: 'desc' }],
            take: pastLimit,
        }),
    ]);
    return { upcoming: upcoming.map(toDto), past: past.map(toDto) };
}

/**
 * Sanitise the free-text fields at the USECASE (Epic C.5), so the keyed door,
 * the session door and any future writer store the same thing. The row is read
 * by every farm's calendar AND copied into channel EVENT cards, so it is the
 * platform's own voice — a stray tag here would render in every channel.
 *
 * `undefined` stays `undefined` (a PATCH that did not touch the field), and an
 * emptied optional field becomes NULL rather than `''`, so "no place" has one
 * spelling.
 */
function cleanOptional(v: string | null | undefined): string | null | undefined {
    if (v === undefined) return undefined;
    if (v === null) return null;
    const cleaned = sanitizePlainText(v);
    return cleaned === '' ? null : cleaned;
}

function cleanTitle(v: string): string {
    const title = sanitizePlainText(v);
    // `sanitizePlainText` trims (#1825), so three spaces — or a title that was
    // nothing but markup — is refused here rather than stored as an event
    // with no name in every farm's calendar.
    if (!title) throw codedBadRequest('AGRI_EVENT_TITLE_REQUIRED', 'An event needs a title.');
    return title;
}

function notFoundEvent() {
    return codedNotFound('AGRI_EVENT_NOT_FOUND', 'Agriculture event not found');
}

export async function createAgriEvent(
    input: CreateAgriEventBody,
    by: PlatformActor,
    /** A person's form, whose second send must not make a second event. The keyed door has no farm to keep a key in. */
    once?: { readonly ctx: RequestContext; readonly key: string | null },
) {
    const data = {
        ...input,
        title: cleanTitle(input.title),
        description: cleanOptional(input.description),
        place: cleanOptional(input.place),
    };
    const event = once
        ? await createOnceInTenantContext(once.ctx, {
              key: once.key,
              kind: 'agri-event',
              body: { ...input },
              read: (db, id) => db.agriEvent.findUnique({ where: { id } }),
              recordId: (row) => row.id,
          }, (db) => db.agriEvent.create({ data }))
        : await (await globalDb()).agriEvent.create({ data });
    invalidateAgriEventsCache();
    logger.info('agri-events.event_created', {
        component: 'agri-events',
        actorType: 'PLATFORM_ADMIN',
        actorRef: moderatorRefFor(by.actor),
        requestId: by.requestId,
        agriEventId: event.id,
        category: event.category,
        startsAt: event.startsAt.toISOString(),
    });
    return event;
}

export async function updateAgriEvent(id: string, input: UpdateAgriEventBody, by: PlatformActor) {
    const existing = await (await globalDb()).agriEvent.findUnique({ where: { id } });
    if (!existing) throw notFoundEvent();

    // The cross-field check the update schema can't make: a partial payload may
    // carry only one end of the span, so the other has to come from the row.
    const startsAt = input.startsAt ?? existing.startsAt;
    const endsAt = input.endsAt === undefined ? existing.endsAt : input.endsAt;
    if (endsAt && endsAt < startsAt) {
        throw codedBadRequest('AGRI_EVENT_ENDS_BEFORE_START', 'endsAt must not precede startsAt');
    }

    const data = {
        ...input,
        ...(input.title !== undefined ? { title: cleanTitle(input.title) } : {}),
        ...(input.description !== undefined ? { description: cleanOptional(input.description) } : {}),
        ...(input.place !== undefined ? { place: cleanOptional(input.place) } : {}),
    };
    const event = await (await globalDb()).agriEvent.update({ where: { id }, data });
    invalidateAgriEventsCache();
    logger.info('agri-events.event_updated', {
        component: 'agri-events',
        actorType: 'PLATFORM_ADMIN',
        actorRef: moderatorRefFor(by.actor),
        requestId: by.requestId,
        agriEventId: event.id,
        fields: Object.keys(input),
    });
    return event;
}

export async function deleteAgriEvent(id: string, by: PlatformActor): Promise<void> {
    const existing = await (await globalDb()).agriEvent.findUnique({
        where: { id },
        select: { id: true },
    });
    if (!existing) throw notFoundEvent();
    await (await globalDb()).agriEvent.delete({ where: { id } });
    invalidateAgriEventsCache();
    logger.info('agri-events.event_deleted', {
        component: 'agri-events',
        actorType: 'PLATFORM_ADMIN',
        actorRef: moderatorRefFor(by.actor),
        requestId: by.requestId,
        agriEventId: id,
    });
}
