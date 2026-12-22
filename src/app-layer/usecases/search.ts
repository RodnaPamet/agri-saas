/**
 * Unified tenant-scoped global search usecase.
 *
 * Replaces the per-entity fan-out the command palette used to do
 * client-side. Every read happens inside `runInTenantContext` so
 * RLS is the load-bearing isolation guarantee; the explicit
 * `tenantId` filter on each query is defence-in-depth (matches
 * every other usecase in this layer).
 *
 * Design notes:
 *
 *   - **parallel queries** (evidence / asset / task / knowledge).
 *     Same fan-out the client used to do; just consolidated
 *     server-side so one round-trip replaces four.
 *   - **Per-type cap before sort.** Each underlying query is
 *     bounded at `perTypeLimit * 3` rows so the substring filter
 *     never scans an unbounded table. The post-sort step then
 *     enforces the actual `perTypeLimit` after ranking selects
 *     the best ones.
 *   - **Frameworks are global.** No tenant filter on the query;
 *     callers can still find ISO27001 even before installing it.
 *   - **Evidence has no detail page.** Hits link to the evidence
 *     LIST (the existing per-row drawer opens from there).
 */

import { isWithheld } from '../policies/common';
import type { RequestContext } from '../types';
import { runInTenantContext } from '@/lib/db-context';
import { forbidden } from '@/lib/errors/types';
import { capPerType, computeRankScore, sortHits } from '@/lib/search/rank';
import { EXCLUDE_DIARY_CONTAINERS } from '@/lib/operations/diary-container';
import {
    DEFAULT_PER_TYPE_LIMIT,
    MAX_QUERY_LENGTH,
    MIN_QUERY_LENGTH,
    SEARCH_TYPE_DEFAULTS,
    type SearchHit,
    type SearchHitType,
    type SearchResponse,
} from '@/lib/search/types';

export interface GetUnifiedSearchOptions {
    /** Override the per-type cap (test hook + future power-user surfaces). */
    perTypeLimit?: number;
}

export async function getUnifiedSearch(
    ctx: RequestContext,
    rawQuery: string,
    options: GetUnifiedSearchOptions = {},
): Promise<SearchResponse> {
    if (!ctx.role) throw forbidden('Authentication required');

    const limit = options.perTypeLimit ?? DEFAULT_PER_TYPE_LIMIT;
    // The `perTypeLimit * 3` headroom on each query lets ranking
    // promote a strong substring match over a weak prefix match
    // — without it, the DB might hand us the first N alphabetical
    // matches and discard better ones we never saw.
    const dbLimit = limit * 3;

    const trimmed = rawQuery.trim().slice(0, MAX_QUERY_LENGTH);
    if (trimmed.length < MIN_QUERY_LENGTH) {
        return emptyResponse(trimmed, limit);
    }

    const tenantId = ctx.tenantId;
    const tenantSlug = ctx.tenantSlug ?? '';

    // Postgres ILIKE is case-insensitive and can use a btree
    // index for prefix matches; Prisma's `mode: 'insensitive'`
    // generates the same SQL. Each `contains` produces a
    // `WHERE field ILIKE %q%`.
    const contains = trimmed;

    type Row<T> = T & { id: string };

    const allHits: SearchHit[] = [];

    await runInTenantContext(ctx, async (db) => {
        const [evidence, assets, tasks, knowledge] = await Promise.all([
            // A kind whose list a custom role has switched off is not searched.
            isWithheld(ctx, 'evidence.view') ? [] : db.evidence.findMany({
                where: {
                    tenantId,
                    title: { contains, mode: 'insensitive' },
                },
                select: { id: true, title: true, type: true },
                take: dbLimit,
            }),
            // Asset search — matches against `name` and the optional
            // `externalRef` field. `externalRef` is the canonical
            // place users put external system IDs / asset tags
            // (`patent1`, `srv-prod-04`, etc.), so it's the field
            // the "I'm looking for that specific asset" use case
            // depends on.
            db.asset.findMany({
                where: {
                    tenantId,
                    OR: [
                        { name: { contains, mode: 'insensitive' } },
                        { externalRef: { contains, mode: 'insensitive' } },
                    ],
                },
                select: {
                    id: true,
                    name: true,
                    type: true,
                    status: true,
                    externalRef: true,
                },
                take: dbLimit,
            }),
            // Task search — title + description + `key` (the
            // optional public-facing task identifier like "TASK-42").
            // Description is often the most informative field; we
            // search it but cap result to keep ranking honest.
            isWithheld(ctx, 'tasks.view') ? [] : db.task.findMany({
                where: {
                    tenantId,
                    OR: [
                        { title: { contains, mode: 'insensitive' } },
                        { description: { contains, mode: 'insensitive' } },
                        { key: { contains, mode: 'insensitive' } },
                    ],
                    // Not one of the surfaces the owner named, and included
                    // for the same reason: a diary record writes one container
                    // per block and they share a title, so searching
                    // «обработка» returned the same «Обработка на почвата»
                    // three times as tasks beside the one journal entry that
                    // is the actual record. The record is reachable from
                    // Дневник, which is where it lives.
                    ...EXCLUDE_DIARY_CONTAINERS,
                },
                select: {
                    id: true,
                    title: true,
                    status: true,
                    severity: true,
                    key: true,
                },
                take: dbLimit,
            }),
            // Knowledge Base — SOPs + growing guides. Matches title +
            // summary. Writers find their own drafts; a reader is held to
            // PUBLISHED, as `listArticles` holds them.
            db.knowledgeArticle.findMany({
                where: {
                    tenantId,
                    deletedAt: null,
                    ...(ctx.permissions.canWrite ? {} : { status: 'PUBLISHED' as const }),
                    OR: [
                        { title: { contains, mode: 'insensitive' } },
                        { summary: { contains, mode: 'insensitive' } },
                    ],
                },
                select: { id: true, title: true, status: true, category: true },
                take: dbLimit,
            }),
        ]);

        for (const e of evidence as Row<{ title: string; type: string }>[]) {
            allHits.push(buildEvidenceHit(e, trimmed, tenantSlug));
        }
        for (const a of assets as Row<{
            name: string;
            type: string;
            status: string;
            externalRef: string | null;
        }>[]) {
            allHits.push(buildAssetHit(a, trimmed, tenantSlug));
        }
        for (const t of tasks as Row<{
            title: string;
            status: string;
            severity: string;
            key: string | null;
        }>[]) {
            allHits.push(buildTaskHit(t, trimmed, tenantSlug));
        }
        for (const k of knowledge as Row<{
            title: string;
            status: string;
            category: string | null;
        }>[]) {
            allHits.push(buildKnowledgeHit(k, trimmed, tenantSlug));
        }
    });

    // Rank + cap. Capping happens AFTER sort so a strong substring
    // match within a kind survives even when the DB returned more
    // rows than the cap.
    const sorted = sortHits(allHits);
    const { kept, perTypeCounts, truncated } = capPerType(sorted, limit);

    return {
        hits: kept,
        meta: {
            query: trimmed,
            perTypeCounts,
            truncated,
            perTypeLimit: limit,
        },
    };
}

// ─── Per-type hit builders ─────────────────────────────────────────────

function emptyResponse(query: string, limit: number): SearchResponse {
    return {
        hits: [],
        meta: {
            query,
            perTypeCounts: {
                evidence: 0,
                asset: 0,
                task: 0,
                knowledge: 0,
            },
            truncated: false,
            perTypeLimit: limit,
        },
    };
}

function buildEvidenceHit(
    row: { id: string; title: string; type: string },
    query: string,
    slug: string,
): SearchHit {
    const meta = SEARCH_TYPE_DEFAULTS.evidence;
    return {
        type: 'evidence',
        id: row.id,
        title: row.title,
        subtitle: null,
        badge: row.type,
        // Evidence has no dedicated detail route — hits land on the
        // list page and the existing per-row drawer opens from there.
        href: `/t/${slug}/evidence`,
        score: computeRankScore(query, { type: 'evidence', title: row.title }),
        ...meta,
    };
}

function buildAssetHit(
    row: {
        id: string;
        name: string;
        type: string;
        status: string;
        externalRef: string | null;
    },
    query: string,
    slug: string,
): SearchHit {
    const meta = SEARCH_TYPE_DEFAULTS.asset;
    // Title leads with externalRef when present (that's typically
    // what the user typed to find the asset — `patent1`,
    // `srv-prod-04`); falls back to plain name otherwise.
    const title = row.externalRef
        ? `${row.externalRef} — ${row.name}`
        : row.name;
    return {
        type: 'asset',
        id: row.id,
        title,
        subtitle: row.type,
        badge: row.status,
        href: `/t/${slug}/assets/${row.id}`,
        score: computeRankScore(query, {
            type: 'asset',
            title: row.name,
            code: row.externalRef,
        }),
        ...meta,
    };
}

function buildTaskHit(
    row: {
        id: string;
        title: string;
        status: string;
        severity: string;
        key: string | null;
    },
    query: string,
    slug: string,
): SearchHit {
    const meta = SEARCH_TYPE_DEFAULTS.task;
    // Title leads with the public-facing task key when present
    // (`TASK-42` or whatever pattern the tenant uses). Falls back
    // to plain title otherwise.
    const title = row.key ? `${row.key} — ${row.title}` : row.title;
    return {
        type: 'task',
        id: row.id,
        title,
        subtitle: row.severity,
        badge: row.status,
        href: `/t/${slug}/farm-tasks/${row.id}`,
        score: computeRankScore(query, {
            type: 'task',
            title: row.title,
            code: row.key,
        }),
        ...meta,
    };
}

function buildKnowledgeHit(
    row: { id: string; title: string; status: string; category: string | null },
    query: string,
    slug: string,
): SearchHit {
    const meta = SEARCH_TYPE_DEFAULTS.knowledge;
    return {
        type: 'knowledge',
        id: row.id,
        title: row.title,
        subtitle: row.category,
        badge: row.status,
        href: `/t/${slug}/knowledge/${row.id}`,
        score: computeRankScore(query, { type: 'knowledge', title: row.title, subtitle: row.category }),
        ...meta,
    };
}

// Re-export the shape so route + clients have one import path.
export type { SearchHit, SearchResponse } from '@/lib/search/types';

// Test-only export so structural assertions can verify the
// expected union of types without re-deriving it.
export const __SEARCHABLE_TYPES__: ReadonlyArray<SearchHitType> = [
    'evidence',
    'asset',
    'task',
    'knowledge',
];
