import { KnowledgeArticleStatus } from '@prisma/client';
import { z } from 'zod';
import { getTenantCtx } from '@/app-layer/context';
import { listArticles } from '@/app-layer/usecases/knowledge';
import { readPageFilters } from '@/lib/filters/page-filters';
import { normalizeQ } from '@/lib/filters/query-helpers';
import { csvEnumField, csvIdField } from '@/lib/validation/query-params';
import { KnowledgeClient } from './KnowledgeClient';

export const dynamic = 'force-dynamic';

/** What the first page is filtered by, read as the articles API reads it. */
const Filters = z.object({
    q: z.string().optional().transform(normalizeQ),
    status: csvEnumField(z.nativeEnum(KnowledgeArticleStatus)),
    category: csvIdField(),
});

// SSR fetch is capped so the initial HTML payload + DB query stay
// bounded as tenants accumulate articles. The SWR client immediately
// re-fetches the unbounded list in the background and swaps it in
// transparently (mirrors the Policies page).
const SSR_PAGE_LIMIT = 100;

/**
 * Knowledge Base — Server Component.
 * Fetches the article list server-side (with URL filters applied) and
 * delegates interaction to the client island. Mirrors PoliciesPage.
 */
export default async function KnowledgePage({
    params,
    searchParams,
}: {
    params: Promise<{ tenantSlug: string }>;
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    const { tenantSlug } = await params;
    const sp = await searchParams;

    const ctx = await getTenantCtx({ tenantSlug });

    // Build filters from searchParams for the server-side data fetch.
    const { raw: filters, query } = readPageFilters(sp, Filters);

    const articles = await listArticles(ctx, query);

    return (
        <KnowledgeClient
            initialArticles={JSON.parse(JSON.stringify(articles)).slice(
                0,
                SSR_PAGE_LIMIT,
            )}
            initialFilters={filters}
            tenantSlug={tenantSlug}
            permissions={ctx.permissions}
        />
    );
}
