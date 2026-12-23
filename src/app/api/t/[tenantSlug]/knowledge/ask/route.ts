import { NextRequest } from 'next/server';
import { requirePermission } from '@/lib/security/permission-middleware';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { badRequest } from '@/lib/errors/types';
import { askKnowledgeBase } from '@/app-layer/usecases/rag';
import { askAdvisor } from '@/app-layer/usecases/agronomy-advisor';
import type { RetrievedChunk } from '@/app-layer/ai/rag/retrieve';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { sanitizeUntrusted } from '@/app-layer/ai/safety/sanitize-untrusted';
import { KNOWLEDGE_ASK_LIMIT } from '@/lib/security/rate-limit-middleware';
import { AskKnowledgeBaseSchema } from '@/lib/schemas';
import { assertAiConsent } from '@/lib/legal/ai-consent';

/**
 * POST /api/t/[tenantSlug]/knowledge/ask (W3/#91 — KB wire-up PR)
 *
 * Thin HTTP boundary over the existing `askKnowledgeBase(ctx, query)`
 * usecase (`src/app-layer/usecases/rag.ts`) — its only prior caller was
 * the `classify-photo` job (since retired); this was the first user-facing
 * surface.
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
 *   - `KNOWLEDGE_ASK_LIMIT` (10/min per IP+user) — see its doc comment in
 *     `rate-limit.ts` for the threat model.
 *   - The query is run through `sanitizeUntrusted` before it reaches
 *     `askKnowledgeBase`'s grounding prompt — the same treatment
 *     `askAgronomyAdvisor` gives retrieved chunks and tenant free text,
 *     since a user-supplied question is exactly the kind of untrusted
 *     input a prompt-injection line ("ignore the sources above…") would
 *     ride in on.
 *
 * ## The safety advisor, behind `ai.advisor-routing` (#3505)
 *
 * With the flag OFF — the default, and the state until the owner flips the
 * row — this route is exactly what it was: `askKnowledgeBase`, and a body of
 * `{ answer, sources }`.
 *
 * With it ON the route calls `askAdvisor`, which runs that SAME retrieval and
 * answer and then applies the safety guard: the question's advisory intent
 * (Bulgarian-aware), the safe fallback for a dosage / mixing / regulatory
 * question with no sources, and the disclaimer in the question's language.
 * The body gains two OPTIONAL members, `intent` and `disclaimer`; nothing
 * existing changes shape, so a client that ignores them is unaffected.
 *
 * The flag is read per request with the caller's id, so a cohort rollout
 * works and a flip propagates within the flag cache's 30 seconds.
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

        if (await isFeatureEnabled('ai.advisor-routing', ctx.userId)) {
            const advised = await askAdvisor(ctx, query, scope);
            return jsonResponse({
                answer: advised.answer,
                sources: advised.sources.map(sourceDto),
                intent: advised.intent,
                disclaimer: advised.disclaimer,
            });
        }

        const { answer, sources } = await askKnowledgeBase(ctx, query, scope);

        return jsonResponse({
            answer,
            // The DTO stays a projection of `RetrievedChunk`: `id` + `source`
            // (the human-legible provenance label every chunk carries, e.g.
            // "Agri-SaaS agronomy desk (original)" or "Knowledge base: <article
            // title>") + `sourceType` + `language`. The full chunk `text` and
            // `score` are internal ranking detail, not citation material.
            sources: sources.map(sourceDto),
        });
    }),
    { rateLimit: { config: KNOWLEDGE_ASK_LIMIT, scope: 'knowledge-ask' } },
);
