import { NextRequest } from 'next/server';
import { requirePermission } from '@/lib/security/permission-middleware';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { badRequest } from '@/lib/errors/types';
import { askAdvisor } from '@/app-layer/usecases/agronomy-advisor';
import type { RetrievedChunk } from '@/app-layer/ai/rag/retrieve';
import { sanitizeUntrusted } from '@/app-layer/ai/safety/sanitize-untrusted';
import { KNOWLEDGE_ASK_LIMIT } from '@/lib/security/rate-limit-middleware';
import { AskKnowledgeBaseSchema } from '@/lib/schemas';
import { assertAiConsent } from '@/lib/legal/ai-consent';

/**
 * POST /api/t/[tenantSlug]/knowledge/ask (W3/#91 — KB wire-up PR)
 *
 * Thin HTTP boundary over `askAdvisor` (`usecases/agronomy-advisor.ts`),
 * which answers from `askKnowledgeBase` (`usecases/rag.ts`).
 *
 * `askKnowledgeBase` already returns the fixed "not in my sources" answer
 * WITHOUT calling the model when retrieval finds nothing (see
 * `ai/rag/build-context.ts::NO_SOURCES_ANSWER`), so this route never falls
 * through to an ungrounded completion — a real 4xx/5xx here means the
 * request itself failed (bad input, auth, rate limit, an actual server
 * error), which is distinct from "the knowledge base had nothing to say"
 * and MUST reach the client as a real error, not get folded into the 200
 * body. See `KnowledgeAskModal.tsx` for how the client keeps those two
 * cases apart.
 *
 * Gating:
 *   - `requirePermission('knowledge.view', …)` — an LLM completion per
 *     request is a cost/abuse surface, so (unlike the sibling article
 *     CRUD routes, which stay on the coarser usecase-layer
 *     assertCanRead/Write gate) this one gets the audited permission
 *     check. Rule registered in `route-permissions.ts`.
 *   - `KNOWLEDGE_ASK_LIMIT` (10/min per person) — see its doc comment in
 *     `rate-limit.ts` for the threat model.
 *   - The query is run through `sanitizeUntrusted` before it reaches
 *     `askKnowledgeBase`'s grounding prompt — the same treatment
 *     `askAgronomyAdvisor` gives retrieved chunks and tenant free text,
 *     since a user-supplied question is exactly the kind of untrusted
 *     input a prompt-injection line ("ignore the sources above…") would
 *     ride in on.
 *
 * ## Always through the safety advisor (#3505; permanent since 2026-12-24)
 *
 * `askAdvisor` runs `askKnowledgeBase` and then the safety guard: the
 * question's advisory intent, the safe fallback for a dosage / mixing /
 * regulatory question that is not safely grounded, and the disclaimer in the
 * question's language. It was behind the runtime flag `ai.advisor-routing`
 * and is not any more (owner decision): with the flag off, or the all-flags
 * kill switch on, a dose question was answered with no fallback and no
 * disclaimer. A row left in the flag table for the old key is read by nothing.
 */

/** The DTO projection of a retrieved chunk — see the comment in the handler. */
function sourceDto(s: RetrievedChunk) {
    return { id: s.id, source: s.source, sourceType: s.sourceType, language: s.language };
}

export const POST = withApiErrorHandling(
    requirePermission('knowledge.view', async (req: NextRequest, _routeArgs, ctx) => {
        // Before any work: this request would send the person's data to the
        // external AI provider (App Store 5.1.2(i)). 403 AI_CONSENT_REQUIRED until
        // they agree — the server-side gate an older client cannot bypass.
        // The farm's OWN articles are farm data: searched only with the second
        // switch on, so without it the excerpts sent with the question come
        // from the shared catalogue alone.
        const { extraData } = await assertAiConsent(ctx.userId);
        const scope = { includeOwn: extraData };
        const raw = await req.json().catch(() => ({}));
        const parsed = AskKnowledgeBaseSchema.safeParse(raw);
        if (!parsed.success) {
            throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid body');
        }

        const query = sanitizeUntrusted(parsed.data.query);

        const advised = await askAdvisor(ctx, query, scope);
        return jsonResponse({
            answer: advised.answer,
            // The DTO stays a projection of `RetrievedChunk`: `id` + `source`
            // (the human-legible provenance label every chunk carries, e.g.
            // "Agri-SaaS agronomy desk (original)" or "Knowledge base: <article
            // title>") + `sourceType` + `language`. The full chunk `text` and
            // `score` are internal ranking detail, not citation material.
            sources: advised.sources.map(sourceDto),
            intent: advised.intent,
            disclaimer: advised.disclaimer,
            // Told to the farmer, because a search by words alone can miss a
            // passage that says the same thing differently.
            searchMode: advised.searchMode,
        });
    }),
    { rateLimit: { config: KNOWLEDGE_ASK_LIMIT, scope: 'knowledge-ask' } },
);
