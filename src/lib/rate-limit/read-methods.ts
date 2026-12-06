/**
 * Which HTTP methods a READ tier must charge (#3315).
 *
 * ## The regression this exists for
 *
 * Next implements HEAD on a route that exports only GET by **running the GET
 * handler in full** — `methods.HEAD = handlers.GET` in
 * `next/dist/server/route-modules/app-route/helpers/auto-implement-methods.js`,
 * read out of the installed 16.4.6, not guessed. Only the response BODY is
 * dropped. So a HEAD costs exactly what the GET costs: the same database
 * reads, and on the routes that call a third party, the same outbound request
 * from the production VM's address.
 *
 * All three read tiers tested `method !== 'GET'` and returned false for
 * anything else, and the mutation tier in `withApiErrorHandling` covers
 * POST/PUT/PATCH/DELETE only. No route under `src/app` exports its own HEAD
 * (checked 2026-12-06, one exception noted below). So **HEAD had no budget at
 * all, on any tier**:
 *
 *   · `apiReadRateLimit`     — every tenant- and person-scoped GET.
 *   · `publicReadRateLimit`  — UNAUTHENTICATED. Invites, public farm reads.
 *   · `publicMediaRateLimit` — UNAUTHENTICATED, and it serves BYTES.
 *
 * #3315 names the first. The other two were found by reading the siblings and
 * are strictly more exposed, because reaching them needs no credential —
 * which is why this fixes all three rather than the one that was reported.
 *
 * ## Why ONE predicate and not three `|| method === 'HEAD'`
 *
 * Three copies of a method rule is how one gets fixed and two do not. That is
 * the #1664 class: two spellings of one rule made the divergence a disclosure
 * rather than a wrong sentence. `tests/guards/read-tiers-count-head.test.ts`
 * holds every read tier to this function, so a FOURTH tier cannot be added
 * with its own inline check.
 *
 * ## What is deliberately NOT here
 *
 * OPTIONS. Next auto-implements it as a static 204 carrying an `Allow` header
 * — it never reaches the GET handler, so it costs nothing to serve and
 * charging it would throttle CORS preflights against a read budget. The
 * middleware answers `/api/**` OPTIONS itself.
 */

/**
 * True for a method a read tier must charge: GET, and HEAD because Next serves
 * it by running GET.
 *
 * Takes the raw `req.method`, which Next gives in upper case; compared
 * case-insensitively anyway, because a method is case-sensitive per RFC 9110
 * and a lower-case `get` from a hand-rolled client must not slip the budget by
 * failing a string equality.
 */
export function isThrottledReadMethod(method: string): boolean {
    const m = method.toUpperCase();
    return m === 'GET' || m === 'HEAD';
}
