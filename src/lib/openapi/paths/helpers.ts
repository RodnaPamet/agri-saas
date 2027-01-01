/**
 * The shared shape of every documented operation (#944).
 *
 * ## Why path specs live HERE and not beside the handlers
 *
 * The obvious home for a `registerPath` call is the route file it describes,
 * where it cannot drift. That is not available: the spec is built by
 * `scripts/openapi-build.ts`, which `tests/contracts/api-schemas.test.ts`
 * imports at module scope — so its import graph is evaluated with **no
 * `jest.mock` available**. 319 of the 352 `route.ts` files pull in prisma or
 * `next/server` transitively (`@/app-layer/context` → `@/lib/auth`; usecases →
 * repositories → prisma), so co-locating would drag auth, Redis and the Earth
 * Engine client into spec generation.
 *
 * Deriving them from an AST walk is also not enough: that recovers method and
 * path but not the RESPONSE shape, and the response is where the value is.
 * `GET /journal` alone returns three different bodies depending on its query.
 *
 * So: sidecar modules, one per domain, sharded to stay reviewable — and a
 * guard (`tests/guards/openapi-paths-complete.test.ts`) that compares the
 * registered paths against the route files on disk, so a NEW route without a
 * spec fails CI rather than going quietly undocumented. The existing tail sits
 * on a shrinking baseline beside that guard; it is gated, not yet described.
 *
 * Both sentences above described the guard for weeks before it existed.
 *
 * ## The minimum honest operation
 *
 * A path with no response schema is the same empty-selection defect one level
 * down — a spec that lists endpoints and describes none of them would satisfy
 * "paths is non-empty" while telling a client nothing. So `op()` requires a
 * 2xx with content, and attaches the standard error envelope every route
 * shares through `withApiErrorHandling`.
 */
import type { OpenAPIRegistry, ResponseConfig, RouteConfig } from '@asteasolutions/zod-to-openapi';
// `ZodObject`, not `AnyZodObject` — the latter is zod v3 vintage and this
// repo is on zod 4.
import type { ZodObject, ZodTypeAny } from 'zod';
import { ApiErrorResponseSchema, RawErrorResponseSchema } from '@/lib/dto/common';

/**
 * `security: []` — this operation needs NO credential (#1843).
 *
 * Exported so there is ONE spelling of it. `op()` below defaults every
 * operation to `[{sessionCookie}, {bearerToken}]` (`input.security ?? …`) —
 * there is NO document-level `security`, so the default is applied per
 * operation at registration. An anonymous route that omits this is therefore
 * documented as requiring a session it does not require, a client generated
 * from the spec sends credentials it does not have, and a stranger's browser
 * or a signed-out phone cannot send them at all.
 *
 * That was live for two routes whose own descriptions said "ANONYMOUS":
 * `searchPublicFarms` and `fileAnonymousNotice`. The second is a DSA Art 16
 * notice form, which any person must be able to use — the same obligation
 * #1745 found 401'd at the Edge for seven weeks. Documenting it as
 * credentialed is a quieter version of the same mistake.
 *
 * Held by `tests/guards/public-operations-need-no-credential.test.ts`, which
 * derives its population from `isPublicPath` rather than from a list here.
 */
export const NO_AUTH: Array<Record<string, string[]>> = [];

/** On every operation that exports farm data or generates a file from it (`assertCanExport`). */
export const EXPORT_SWITCH_NOTE =
    '\n\nNeeds `reports.export`. A role without it, which includes the built-in READER and '
    + 'MECHANISATOR, gets 403 `ROLE_PERMISSION_WITHHELD`.';

/** On every CSV a person downloads (`writeCsv`). `locale` says whose language decides. */
export const csvNote = (locale: string) =>
    `\n\nThe CSV is made for Excel, in ${locale}: columns split by \`;\` and a decimal comma in Bulgarian, \`,\` and a decimal point in English. `
    + 'UTF-8 with a BOM, CRLF line ends. Text that a spreadsheet would turn into a number or a date, such as a lot code `12-03` or an ЕИК that starts with 0, is written `="12-03"`.';
export const CSV_IN_BULGARIAN = csvNote('Bulgarian for everybody, as its headings are');
export const CSV_IN_READERS_LANGUAGE = csvNote('the caller’s own language');

/** The auth schemes the API actually uses. Registered once, referenced by name. */
export function registerSecuritySchemes(registry: OpenAPIRegistry): void {
    registry.registerComponent('securitySchemes', 'sessionCookie', {
        type: 'apiKey',
        in: 'cookie',
        name: 'next-auth.session-token',
        description:
            'NextAuth session cookie. The default for browser clients. `src/middleware.ts` ' +
            'answers an unauthenticated API route with 401 JSON rather than a redirect.',
    });
    registry.registerComponent('securitySchemes', 'bearerToken', {
        type: 'http',
        scheme: 'bearer',
        description:
            'Access token from `POST /api/auth/token`, bound to the same UserSession as the ' +
            'cookie. Used by native clients; `auth()` resolves it via resolveBearerSession.',
    });
    registry.registerComponent('securitySchemes', 'platformAdminKey', {
        type: 'apiKey',
        in: 'header',
        name: 'x-platform-admin-key',
        description: 'PLATFORM_ADMIN_API_KEY, compared in constant time. Tenant-bootstrap surface only.',
    });
    registry.registerComponent('securitySchemes', 'scimBearer', {
        type: 'http',
        scheme: 'bearer',
        description:
            'Opaque SCIM token compared against a hash in TenantScimToken. Verified in the ' +
            'HANDLER, not at the Edge — the Edge has no database.',
    });
}

/**
 * The errors EVERY route can return, because they come from the layers above
 * the handler rather than from the handler itself.
 *
 * 426 is here deliberately: `src/middleware.ts` returns it on any API route
 * whose declared client version is below the floor, so it is part of the
 * contract for every operation — and a client that mistakes it for a payload
 * rejection parks its queue (#938).
 */
/**
 * Override individual status codes with the BARE error body (#1391).
 *
 * `commonErrorResponses()` declares the `ErrorResponse` envelope for
 * 400/401/403/404/426/429 on every route that uses it. That is right almost
 * everywhere and wrong for the auth family, whose routes answer their own
 * refusals with `{"error": "<code>"}`. Pass the statuses a route actually
 * refuses with and what it can send; `op()` spreads `extraResponses` AFTER the
 * common entries, so this replaces them.
 *
 * Only the codes a route raises ITSELF belong here. 429 and 5xx stay on the
 * envelope — `withApiErrorHandling` builds those and knows nothing about the
 * route's vocabulary, so claiming the bare shape for them would be the same
 * contradiction one status code over.
 */
export function rawErrorResponses(
    spec: Record<number, string>,
): NonNullable<RouteConfig['responses']> {
    const out: NonNullable<RouteConfig['responses']> = {};
    for (const [status, description] of Object.entries(spec)) {
        out[Number(status)] = {
            description,
            content: { 'application/json': { schema: RawErrorResponseSchema } },
        };
    }
    return out;
}

/**
 * Override individual status codes with a DESCRIPTION, keeping the envelope.
 *
 * The sibling of `rawErrorResponses` above, and the reason it has to exist:
 * `op()` spreads `extraResponses` AFTER the common entries, so an entry
 * carrying only a `description` REPLACES the envelope and leaves the status
 * with no schema at all. That is worse than the default — a documented status
 * with no content tells a client nothing — and it is what I did on the first
 * attempt at #1447.
 *
 * Use this when a route wants to name the `error.code` values a status can
 * carry, which is the whole point of a coded refusal: the description is where
 * a client learns what to switch on.
 */
/**
 * The four refusals a Google Drive export can give — #2019.
 *
 * Shared because BOTH export routes raise all four and both document them, and
 * four code descriptions mirrored across two paths files is the drift the
 * `request-body-declared-once` guard exists to stop, one level over.
 *
 * All four are 400-class: each is a state a person can fix, and none of them
 * is a permission refusal. The admin gate answers 403 through
 * `commonErrorResponses` like every other route.
 *
 * Three of these were in `UNDOCUMENTED_BASELINE` in
 * `tests/contracts/error-codes-are-documented.test.ts` from #2369 to #2019:
 * `drive.ts` raised them with no route naming them, and baselining was
 * preferred to documenting them on an unrelated operation. Naming them here is
 * what let those entries be deleted — and the ratchet works both ways, so a
 * documented code that stayed baselined would have gone red too.
 */
export const DRIVE_EXPORT_REFUSALS =
    '`GOOGLE_NOT_CONNECTED` — no Google account is connected for this farm. An administrator '
    + 'connects one in Settings → Integrations.\n\n'
    + '`GOOGLE_DRIVE_NOT_GRANTED` — connected, but Drive was never granted. Google’s consent '
    + 'screen lets the scopes be ticked individually, so this is an ordinary state rather than a '
    + 'corrupt one, and it is refused BEFORE the document is rendered. The fix is to reconnect '
    + 'and grant Drive.\n\n'
    + '`GOOGLE_GRANT_REVOKED` — the stored refresh token no longer works. The server already '
    + 'refreshes an expired access token before trying, so a 401 from Google after that means '
    + 'the grant itself was withdrawn, which only reconnecting fixes.\n\n'
    + '`GOOGLE_DRIVE_REFUSED` — Google refused the write for its own reasons, most often a full '
    + 'Drive. Distinguished from `GOOGLE_DRIVE_NOT_GRANTED` deliberately: both arrive as a 403, '
    + 'and telling a farmer to reconnect when their storage is full would be wrong advice '
    + 'confidently given.\n\n'
    + '`GOOGLE_DRIVE_RATE_LIMITED` — Google is rate-limiting requests; retry shortly. A THIRD '
    + 'code rather than a second meaning for `GOOGLE_DRIVE_REFUSED`, whose sentence tells the '
    + 'operator to check their Drive storage — right for the 403 quota case and wrong advice '
    + 'for a 429, which is the same trap one line up pointing the other way. Before #2447 a 429 '
    + 'fell through to a 502, and because `expose` is `status < 500` the message was replaced '
    + 'by a bare "An error occurred" with no remedy at all.';

/**
 * The 413 every `multipart/form-data` upload can answer (#3316).
 *
 * One sentence, shared by thirteen operations, for the reason
 * `UNTRANSLATED_REFUSAL_CODES` is shared: a per-route copy is how twelve of
 * them come to describe a limit the thirteenth no longer has.
 *
 * It is a statement about the TRANSPORT and not about any surface's appetite,
 * which is why it names no cap of its own — a route's own `FILE_TOO_LARGE`
 * cap may be far tighter (an avatar at 4 MB, a promotion image at 512 KB) and
 * is described on that route.
 */
export const UPLOAD_BODY_LIMIT_413 =
    'The request BODY is larger than the server will accept. `error.code` is '
    + '`UPLOAD_BODY_TOO_LARGE`, with `params.sizeBytes` (the declared '
    + '`Content-Length`) and `params.limitBytes`.\n\n'
    + 'Distinct from `FILE_TOO_LARGE`, and the difference is what a client should '
    + 'say next. `FILE_TOO_LARGE` is reported about a file the route READ and '
    + 'measured against that surface\'s own cap. This one is about a body the '
    + 'server declined to receive, so no file was examined and there is nothing '
    + 'to retry unchanged.\n\n'
    + 'It is refused on the DECLARED length before the form is parsed, because '
    + 'such a body never reaches the route whole: whenever the middleware runs — '
    + 'and it runs for every `/api` path — Next hands a route only the first '
    + '`proxyClientMaxBodySize` bytes and ENDS the stream rather than refusing, '
    + 'so `formData()` threw on a partial body and the answer was a generic 500 '
    + '(#3316). Nine routes additionally declared file caps ABOVE that limit, and '
    + 'those caps are now clamped to it — a cap above the body limit promises '
    + 'something the server cannot do.\n\n'
    + '`STORAGE_QUOTA_EXCEEDED` is the other code here: the farm has used all of '
    + 'its file storage, across documents, photos, evidence, invoices, map files '
    + 'and saved registers. Params: `usedBytes`, `limitBytes`, `incomingBytes`. It '
    + 'is NOT a plan ceiling and no role lifts it; the remedy is deleting files. '
    + 'Nothing was kept from the refused upload. `DOCUMENT_STORAGE_FULL` is the '
    + 'smaller ceiling of the documents library alone.\n\n'
    + 'A request with NO `Content-Length` is a **411** instead — see that '
    + 'response (#3319).';

/**
 * The 411 every `multipart/form-data` upload can answer (#3319).
 *
 * Its own response rather than a line inside the 413, because a status a
 * client can receive and the spec does not declare is a status a generated
 * client cannot handle.
 */
export const UPLOAD_LENGTH_REQUIRED_411 =
    'The request declared no `Content-Length`. `error.code` is '
    + '`UPLOAD_LENGTH_REQUIRED`, with no `params` — nothing was measured.\n\n'
    + 'An unmeasurable body is one the server cannot bound: the proxy truncates '
    + 'it exactly as it truncates an over-limit one, `formData()` then throws on '
    + 'the remainder, and this reached the client as a generic 500 until #3319.\n\n'
    + '**411 and not 413**, because only one of them is actionable. 413 says '
    + '"this file is too big"; 411 says "declare the size and I will tell you". '
    + 'A client shown the first for the second sends somebody off to shrink a '
    + 'file that was never the problem.\n\n'
    + 'This narrows the contract: a streamed upload — `fetch` with '
    + '`duplex: \'half\'`, or `curl --data-binary @-` — must now declare a '
    + 'length. HTTP/1.1 requires a body-carrying request to use exactly one of '
    + '`Content-Length` or chunked framing, so such a request was already '
    + 'malformed rather than merely unusual, and browsers and URLSession both '
    + 'compute the length for a FormData or file body — so no shipped client is '
    + 'affected.';

/** The 413 of the two uploads that belong to a person: message and channel media. */
export const CHAT_MEDIA_413 =
    UPLOAD_BODY_LIMIT_413
    + '\n\n`CHAT_MEDIA_QUOTA_EXCEEDED` is the code THIS upload answers when '
    + 'storage is full, in place of the farm\'s: the person has used all of their '
    + 'space for photos and recordings, over direct messages and channels '
    + 'together. Params: `usedBytes`, `limitBytes`, `incomingBytes`. Nothing was '
    + 'kept from the refused upload.';

/**
 * The 503 of every upload whose file is decoded on the server.
 *
 * Retryable by definition, and the reason is not the file: nothing was stored.
 */
export const UPLOAD_SERVER_BUSY_503 =
    '`SERVER_BUSY` — the server is processing other files and this one waited its '
    + 'full turn. One person has one file decoded at a time, so sending many '
    + 'together makes the later ones wait. Nothing was stored; send the same '
    + 'request again after the seconds in the `Retry-After` header.';

export function codedErrorResponses(
    spec: Record<number, string>,
): NonNullable<RouteConfig['responses']> {
    const out: NonNullable<RouteConfig['responses']> = {};
    for (const [status, description] of Object.entries(spec)) {
        out[Number(status)] = {
            description,
            content: { 'application/json': { schema: ApiErrorResponseSchema } },
        };
    }
    return out;
}

/**
 * The refusal codes whose `message` stays ENGLISH, on purpose.
 *
 * #1677's coded-message migration is complete — every code raised in `src/`
 * has an `errors.<CODE>` entry in both catalogues except these, and the
 * backlog that once held 124 names is empty and asserted empty.
 *
 * EXPORTED so the shared 403 description below interpolates it rather than
 * restating it, and so `a-new-code-ships-with-its-entry` can compare this
 * list with its own `DELIBERATELY_UNENTRIED` and fail when they disagree.
 * #3326 is why: a hand-written count beside a hand-written list drifted from
 * nine to fourteen with every suite green, because nothing derived one from
 * the other. A published contract claiming "these two codes" is exactly that
 * shape, and this is the cheap derivation that removes it.
 *
 * The reasons live with the guard, since they are about the CATALOGUE rather
 * than about the API: both codes belong to P5.7 vocabulary in another
 * session's lane, and `THREAD_BLOCKED`'s sentence already exists under
 * `exchange.messaging.blockedForYou`, so a second entry would be a second
 * Bulgarian wording for one refusal.
 */
export const UNTRANSLATED_REFUSAL_CODES = ['BLOCK_SELLER_ONLY', 'THREAD_BLOCKED'] as const;

export function commonErrorResponses(): RouteConfig['responses'] {
    const json = { 'application/json': { schema: ApiErrorResponseSchema } };
    return {
        400: { description: 'Invalid request body or query parameters.', content: json },
        401: { description: 'Not signed in, or the session was refused.', content: json },
        403: {
            description:
                'Signed in, but not permitted.\n\n' +
                'Five of these come from `src/middleware.ts` rather than from any handler, ' +
                'so they are reachable on EVERY route and are the ones worth switching on:\n\n' +
                '- `ADMIN_REQUIRED` — the route is admin-only and this role is not.\n' +
                '- `CSRF_BLOCKED` — a cross-site admin request, or a cookie-authenticated write ' +
                'whose `Origin` is not this app. Retrying will not help; the request must ' +
                'originate from the app. A bearer client never receives the second.\n' +
                '- `MFA_REQUIRED` — the session carries a pending MFA challenge. Complete ' +
                'it and retry; the credential is valid. `error.params.tenantSlug` names the ' +
                'farm to send the code to (`POST /api/t/{tenantSlug}/security/mfa/challenge/verify`) ' +
                '— the farm in the path on a farm route, the first farm still owed on a person ' +
                'route — and is absent when the server does not know it. It is always one of the ' +
                'caller\u2019s own farms.\n' +
                '- `TERMS_ACCEPTANCE_REQUIRED` — consent has not been recorded. ' +
                '`POST /api/auth/accept-terms` is the way out, and the session must be ' +
                're-minted afterwards because `termsPending` is a JWT claim.\n' +
                '- `AGE_CONFIRMATION_REQUIRED` — an account made before the 18+ declaration ' +
                'existed has not made it yet, and the `auth.age-confirmation` flag is on for ' +
                'it (OD33). `POST /api/auth/confirm-age` with `{ "ageConfirmed": true }` is the ' +
                'way out; re-mint the session afterwards because `agePending` is a JWT claim.\n\n' +
                'Each carries a `message`. Since #1677 the SERVER translates it, into the ' +
                'language on the signed-in person\'s profile (`User.uiLanguage`, default ' +
                'Bulgarian) — NOT negotiated from `Accept-Language`, which this API ' +
                'deliberately ignores.\n\n' +
                '  That migration is COMPLETE: every refusal code this server raises has ' +
                'a Bulgarian entry, with documented exceptions that keep their English ' +
                'developer-facing sentence on purpose — ' +
                UNTRANSLATED_REFUSAL_CODES.map((c) => `\`${c}\``).join(' and ') +
                '. So `message` is safe to render to a user.\n\n' +
                '  Switch on `code` and hold your own copy anyway — not because `message` is ' +
                'unreliable, which it no longer is, but because the wording, the tone and the ' +
                'offline case are yours. A client that renders only the server\'s sentence ' +
                'cannot phrase a refusal in its own voice, and can say nothing at all when ' +
                'the request never reached a server. Route-level 403s carry their own codes ' +
                'and are described on the operation that returns them.\n\n' +
                'One route-level code is described HERE rather than per-operation. MOST ' +
                'operations cannot return it — it is confined to the five capability ' +
                'families named below — but it means the same thing on each of them, and ' +
                'one of the five (`upload`) is gated at a choke point that many unrelated ' +
                'routes reach, so an exhaustive per-operation list would be the kind that ' +
                'is wrong by omission:\n\n' +
                '- `ACCOUNT_DELETION_PENDING` — this person asked to delete their account ' +
                'and is inside the 30-day grace period, so the account creates nothing new. ' +
                'It is NOT a moderator action and NOT a permission problem: do not offer an ' +
                'appeal. Reachable on any MUTATION outside `/api/auth/**` and ' +
                '`/api/account/**`, which stay open precisely so the way out stays open — ' +
                '`DELETE /api/account/deletion` cancels it, and the person recovers their ' +
                'account and their listings in full. Reads are unaffected, and ' +
                '`GET /api/account/export` keeps working, because a right of access does ' +
                'not lapse because a right of erasure was invoked.\n\n' +
                '- `ENTRA_GROUP_REQUIRED` — this farm admits only members of its Microsoft Entra ' +
                'groups and the caller\'s last Microsoft sign-in matched none. Reachable on any ' +
                '`/api/t/{tenantSlug}/**` operation; the person\'s other farms are unaffected. It ' +
                'clears when they are added to a group and sign in with Microsoft again, so a ' +
                'retry with the same session changes nothing.\n\n' +
                '- `AI_CONSENT_REQUIRED` — the caller has not agreed to AI processing (owner ' +
                'ruling 2026-12-21; App Store 5.1.2(i)). Reachable ONLY on the routes that send ' +
                'the person\'s data to the external AI provider: the assistant stream, ' +
                '`knowledge/ask`, `grain/costs/invoice-scan`, `reports/field-briefing`, ' +
                '`locations/{id}/warning-explanation` and `POST photo-hint`. It is a QUESTION, not a failure: show the one-time consent ' +
                'screen naming `params.provider`, and on Agree call `POST /api/account/ai-consent` ' +
                'with `{ "agree": true, "version": <the version of the words the client showed>, ' +
                '"extraData": <the second switch> }`, then retry. A client whose words are older ' +
                'than `params.currentVersion` must not send that version: it asks the person to ' +
                'update or reload. `GET /api/auth/me` carries the same state as `user.aiConsent`, ' +
                'so a client can ask before the first request rather than after a refusal.\n\n' +
                '- `AI_EXTRA_DATA_CONSENT_REQUIRED` — the caller agreed to AI features but has ' +
                'not turned on the second switch, «Асистентът да вижда данните на стопанството» ' +
                '(owner ruling 2026-12-22). Reachable ONLY on `reports/field-briefing`, which ' +
                'exists to send the farm\'s data. Also a question: show the second switch with ' +
                'its text, and on yes call `POST /api/account/ai-consent/extra-data`, then retry.\n\n' +
                '- `VOICE_CONSENT_REQUIRED` — the caller has not agreed to send their voice to ' +
                'the speech service (#3902). Reachable ONLY on `POST assistant/transcribe`. Also a ' +
                'question: name `params.provider`, and on yes call `POST /api/account/voice-consent`, ' +
                'then retry. `GET /api/auth/me` carries the state as `user.voiceConsent`.\n\n' +
                '- `PAST_DUE_RESTRICTED` — a payment on this tenant failed and the 14-day ' +
                'grace period has elapsed. It is NOT a quota or a plan ceiling: the plan is ' +
                'untouched and nothing was exceeded. The withheld capabilities are exactly ' +
                '`exchange`, `trends`, `task.create`, `upload` and `journal.create`; every ' +
                'other surface, including reading everything already recorded, is unaffected. ' +
                'The tenant\'s own ACTIVE exchange listings stay visible to other farms and ' +
                'inbound threads keep arriving — this is the unpaid tenant\'s own view ' +
                'closing, not a withdrawal.\n\n' +
                '  The restriction is COMPUTED per request, with no sweep and nothing to ' +
                'settle, so a cleared balance lifts it on the very next request — a client ' +
                'can honestly tell the user to resolve it and refresh. This description ' +
                'deliberately names no remedy beyond that: App Store guideline 3.1.1 keeps ' +
                'the native client from pointing anyone to pay outside the app, so a ' +
                'prescribed destination would be unreachable for one of the two clients ' +
                '(#1490). What both clients CAN do is distinguish this from ' +
                '`PLAN_LIMIT_EXCEEDED` and say which happened.\n\n' +
                'Six billing and capability codes are described here for the same reason ' +
                'and with the same caveat: each is confined to the routes that reach one ' +
                'gate, those gates sit below many operations, and an exhaustive ' +
                'per-operation list would be wrong by omission. Each carries `params` so a ' +
                'client composes its own sentence rather than rendering ours (#1679):\n\n' +
                '- `PLAN_LIMIT_EXCEEDED` — a per-plan ceiling on a COUNT was reached. ' +
                'Params: `plan`, `resource`, `limit`, `current`. Reachable wherever ' +
                '`assertWithinLimit` guards a create. It is NOT a payment problem and NOT ' +
                'a permission shortfall: nothing failed and no role lifts it. The remedy is ' +
                'a higher plan or deleting something, and this description names no ' +
                'destination for the same reason `PAST_DUE_RESTRICTED` does not.\n' +
                '- `PLAN_REQUIRED` — the farm\'s plan does not include this FEATURE. No params. ' +
                'Reachable on every route that renders a PDF of a report, a rent document or a ' +
                'lot trace, and never for a farm with no billing account. Unlike the code above ' +
                'nothing was counted, so deleting something changes nothing. Where the same ' +
                'route also answers a CSV, the CSV does not need the plan.\n' +
                '- `AI_BUDGET_EXCEEDED` — the tenant has spent its monthly AI token budget. ' +
                'Params: `plan`, `limit`, `used`, and `reason: unverified_farm` when what ' +
                'was spent is the smaller allowance of a farm that is not verified: ' +
                'verifying the farm then raises the limit at once. It resets at the start of the next ' +
                '**UTC** month with nothing to settle, so a client can honestly say ' +
                '\"next month\" — which is what distinguishes it from the one above, where ' +
                'waiting changes nothing. UTC is stated because it is not local: for a ' +
                'Bulgarian user the reset lands at 02:00 or 03:00 on the 1st (EET/EEST), ' +
                'so copy naming a DAY would be wrong for a few hours each month. Raised ' +
                'by agrent-ios, which got this right before the spec said it.\n' +
                'Two more AI refusals arrive at OTHER statuses. `AI_BUDGET_IN_USE` (409): ' +
                'the farm is near its limit and its own running AI requests have the rest ' +
                'reserved, so the same request may succeed in a moment. ' +
                '`AI_DEPLOYMENT_LIMIT_REACHED` (503): AI is paused for every farm on this ' +
                'installation, and nothing about this farm is exhausted.\n' +
                '- `AI_TIER_NOT_ALLOWED` — the requested model TIER is above this plan\'s ' +
                'ceiling. Params: `plan`, `tier`, `ceiling`. Distinct from the budget code ' +
                'on purpose: the refusal is on capability, not on spend, so retrying at ' +
                '`ceiling` succeeds immediately and retrying the same tier never will.\n' +
                '- `MODULE_DISABLED` — a product module is off for this tenant. Params: ' +
                '`module` and `reason`. AVAILABLE is a conjunction (plan-allowed AND ' +
                'tenant-enabled) and `reason` says which half failed, because the remedies ' +
                'differ: `\"tenant\"` means an administrator of THIS farm can turn it on, ' +
                '`\"plan\"` means the plan does not include it and no administrator can. ' +
                'Do NOT name an administrator without reading `reason` — telling somebody ' +
                'to ask an admin who cannot help is the defect agrent-ios#241 is about, and ' +
                'an earlier draft of this paragraph said exactly that. A client that ignores ' +
                '`reason` should stay neutral; the code alone only means "off".\n' +
                '- `BILLING_UNAVAILABLE` — this deployment runs self-hosted and exposes no ' +
                'in-app checkout at all. Params: `mode`. Nothing the client or the user can ' +
                'do lifts it; do not offer a retry or a plan picker.\n\n' +
                '  THREE of the six are TRANSLATED by the server (#1677) — ' +
                '`PLAN_REQUIRED`, `MODULE_DISABLED` and `BILLING_UNAVAILABLE` — so their `message` is ' +
                'renderable to a user. The other three still carry an English ' +
                'developer-facing sentence: their Bulgarian needs ICU plural agreement, ' +
                'which the server-side renderer does not yet do, and shipping copy that ' +
                'interpolated a wire identifier (`exchange_listing`, `deep`, `FREE`) into ' +
                'a farmer\'s screen would have been worse than the English. They are ' +
                'tracked on #1677 (closed).\n\n' +
                '  All but `PLAN_REQUIRED` carried a legacy `lower_snake:` prefix at the start of ' +
                '`message` until #1677; that prefix is GONE for all of them. If you are ' +
                'reading a cached copy of this spec and your client matches on ' +
                '`plan_limit_exceeded:` or a sibling, switch to `code` — the prefix was ' +
                'removed once the only client depending on it had shipped the codes.\n\n' +
                '`ROLE_PERMISSION_WITHHELD` — the caller\'s role in this farm, usually a CUSTOM one, has '
                + 'the switch this operation needs turned off. Params: `permission`, the switch, e.g. '
                + '`tasks.edit`. For `reports.export` the built-in READER and MECHANISATOR get it '
                + 'too: every export of farm data needs that switch. Same remedy as the codes '
                + 'below: an administrator of that farm changes the role.\n\n'
                + 'THREE PERMISSION codes are described here, and they are the most diffuse of all '
                + 'of them — 106, 51 and 1 call sites respectively, under most mutating and '
                + 'administrative operations in this document:\n\n'
                + '- `WRITE_FORBIDDEN_FOR_ROLE` — the caller\'s role in THIS farm may not '
                + 'modify records. Params: `role`. It refuses exactly three of the six roles '
                + '— READER, MECHANISATOR and AUDITOR — and no other condition produces it: '
                + 'it is NOT a plan ceiling, NOT a payment problem, and NOT a moderator '
                + 'action, so retrying, paying or waiting all change nothing. The remedy is '
                + 'a different role, which only an administrator of that farm can grant, and '
                + '`params.role` is there so a client can name the role the person actually '
                + 'holds rather than guessing.\n\n'
                + '  Distinguish it from `ADMIN_REQUIRED` above, which comes from the Edge '
                + 'and means the ROUTE is admin-only. This one comes from a usecase and '
                + 'means the OPERATION needs write. A role can pass the Edge and still meet '
                + 'this.\n\n'
                + '  Uncoded until #1767, which is why a client reading a cached copy of '
                + 'this spec should treat its absence as "this server predates the code" '
                + 'rather than "this server cannot refuse a write".\n\n'
                + '- `OPERATOR_SCOPE` — the caller is a MECHANISATOR (machine operator) and this '
                + 'route is outside that persona\'s scope. The Edge refuses the same persona on '
                + 'farm routes with `operator_scope`; this coded form comes from the routes '
                + 'that carry no farm in the URL.\n\n'                + '- `ADMIN_FORBIDDEN_FOR_ROLE` — the caller\'s role in THIS farm may not '
                + 'perform this ADMINISTRATIVE action. Params: `role`. 51 call sites, and it '
                + 'refuses four of the six roles — EDITOR, AUDITOR, READER and '
                + 'MECHANISATOR.\n\n'
                + '  **Distinguish it from `ADMIN_REQUIRED` above, which is a different '
                + 'condition and not a variant of this one.** That one comes from the Edge '
                + 'and means the ROUTE is admin-only: the whole area is closed to this role. '
                + 'This one comes from a usecase and means the route is NOT admin-only — the '
                + 'caller reached the handler legitimately — and this particular OPERATION '
                + 'needs admin. A role can pass the Edge and still meet this check, so a '
                + 'client that shows one sentence for both will tell an EDITOR they lack '
                + 'access to a screen they are looking at.\n\n'
                + '  Uncoded until #1779. `ADMIN_REQUIRED` was deliberately NOT renamed to '
                + 'make room for it: that code is one of the four reachable on every route '
                + 'and the most likely of all of them to be live in a shipped client, and a '
                + 'clearer name is not worth a breaking change to it.\n\n'
                + '- `AUDIT_FORBIDDEN_FOR_ROLE` — the caller\'s role may not perform AUDIT '
                + 'actions. Params: `role`. ONE call site, refusing EDITOR, READER and '
                + 'MECHANISATOR. Coded in the same change as its sibling rather than on its '
                + 'own merits: three sibling helpers raising two coded refusals and one bare '
                + 'string is the state that invites a reader to assume the bare one is '
                + 'deliberate.\n\n'
                + 'Two more are described here rather than per-operation, and their scope is ' +
                'NARROWER than the four above: they come from `getUserCtx`, so they are ' +
                'reachable on the PERSON-scoped routes only — `/api/account/**`, ' +
                '`/api/me/**` and `/api/social/**`. No tenant route can answer either. ' +
                'They are here because that one function is the choke point all of those ' +
                'routes reach and three of their paths are not in this document yet, so a ' +
                'per-operation list would be wrong by omission:\n\n' +
                '- `API_KEY_NOT_PERSON_SCOPED` — an `iflk_` API key was presented on a ' +
                'route about a PERSON. A key belongs to a farm and authorises nobody in ' +
                'particular, so this is a category error rather than a permission ' +
                'shortfall: retrying with a wider-scoped key cannot work. Use a user ' +
                'session or a bearer token minted for one.\n' +
                '- `OPERATOR_SCOPE` — the signed-in user is a MECHANISATOR and the route ' +
                'is a social surface. Deliberately narrower than the Edge lockdown of the ' +
                'same persona: an operator reaches their own account and security pages ' +
                'normally, because a lockdown that locks somebody out of their own ' +
                'credentials is a defect (owner ruling, 2026-10-02). Nothing the client ' +
                'can do lifts it; do not offer a retry.\n\n' +
                'On a TENANT route the lockdown answers the bare body ' +
                '`{ "error": "operator_scope" }` from the Edge, and this same ' +
                '`OPERATOR_SCOPE` in the usual envelope when the role changed after the ' +
                'token was minted. Treat the two alike.\n\n' +
                'Both carried their code in `error.message` with a generic `error.code` ' +
                'until #1645. If you are reading a cached copy of this spec, check that it ' +
                'carries this sentence before switching on either.',
            content: json,
        },
        404: {
            description:
                'Not found, or not visible to this tenant.\n\n'
                + 'Two codes here come from the TENANT RESOLVER rather than from any '
                + 'handler, so they are reachable on every `/api/t/**` route and are the '
                + 'ones worth switching on (#1712):\n\n'
                + '- `TENANT_NOT_FOUND` — no such farm, OR a farm this caller may not see, '
                + 'OR one removed from the organisation. The three are DELIBERATELY '
                + 'indistinguishable and share one code: a response that told them apart '
                + 'would let a caller enumerate farms by slug. So do not offer "check the '
                + 'address" as though the farm were certainly absent — the honest message '
                + 'is that it is not available to this account.\n'
                + '- `TENANT_IDENTIFIER_REQUIRED` — the request reached the resolver with '
                + 'neither a slug nor an id. In practice this means a session carrying no '
                + 'tenant, so re-authenticating or picking a farm is the way out rather '
                + 'than retrying. The 404 status is historical and kept on purpose: '
                + 'changing it would break a client that already handles 404 here, and the '
                + '#1712 migration is about the LANGUAGE a farmer reads.\n\n'
                + 'Both carried an English sentence and no code until #1712. The iOS '
                + 'client resolves display from `error.message` and has no `NOT_FOUND` '
                + 'entry, so an uncoded 404 reached a Bulgarian farmer as English — which '
                + 'is the whole reason these are coded rather than merely translated.',
            content: json,
        },
        426: {
            description:
                'Client too old — the declared `x-agrent-client-version` is below the ' +
                'supported floor. The request was not processed; it is NOT a payload rejection.',
            content: json,
        },
        429: {
            description: 'Rate limited.',
            // DECLARED, not merely described. These four are set on every 429
            // by `rateLimitedResponse` (rate-limit-middleware.ts:187-190), and
            // until now they existed only in this sentence — so a generated
            // client could not see them and had to learn `Retry-After` out of
            // band. That is the measured-not-contracted shape this repo keeps
            // paying for; the iOS client retries 429s today and parses none of
            // this.
            headers: {
                'Retry-After': {
                    description:
                        'Whole seconds to wait before retrying. `max(1, ceil(retryAfterMs / 1000))`, ' +
                        'so it is never 0 — a client that retries immediately on 0 would spend the ' +
                        'next window the moment it opens. The same number is in the body as ' +
                        '`retryAfterSeconds`.',
                    schema: { type: 'integer', minimum: 1 },
                },
                'X-RateLimit-Limit': {
                    description: 'The preset ceiling for this scope, in requests per window.',
                    schema: { type: 'integer' },
                },
                'X-RateLimit-Remaining': {
                    description: 'Always `0` on a 429 — present for symmetry with the other headers.',
                    schema: { type: 'integer' },
                },
                'X-RateLimit-Reset': {
                    description: 'Unix time in SECONDS at which the window frees up.',
                    schema: { type: 'integer' },
                },
            },
            content: json,
        },
        500: { description: 'Unhandled server error. Carries `x-request-id`.', content: json },
    };
}

export interface OperationInput {
    method: 'get' | 'post' | 'put' | 'patch' | 'delete';
    path: string;
    operationId: string;
    summary: string;
    description?: string;
    tags: string[];
    security?: Array<Record<string, string[]>>;
    /**
     * A ZodObject, not a record of schemas. The generator reads its shape to
     * build inline parameters; a plain record reaches `getOpenApiMetadata`
     * with no internal registry entry and dies on `undefined.parent`. An
     * `as never` cast hid that mismatch until generation actually ran — the
     * type was right and the cast was the defect.
     */
    params?: ZodObject;
    query?: ZodObject;
    /**
     * REQUEST headers this operation reads.
     *
     * Added because `Idempotency-Key` lived in prose on the exchange-message
     * send while being load-bearing for it — a client reading the document
     * strictly could not see that the header exists at all.
     */
    headers?: ZodObject;
    /** Request body schema. Omit for GET/DELETE. */
    body?: ZodTypeAny;
    /**
     * Media type of the REQUEST body. Defaults to `application/json`.
     *
     * Not every write on this API takes JSON: the spatial import is a
     * `multipart/form-data` upload read with `req.formData()`. Declaring its
     * body as JSON because that is what the helper happened to support would
     * be a documented lie, and a generated client built on it cannot upload a
     * shapefile at all.
     */
    bodyContentType?: string;
    /**
     * The success response. REQUIRED — an operation that describes no result
     * documents nothing.
     *
     * `schema` is the shorthand for a single `application/json` body and
     * covers almost every operation. `content` is the general form, for the
     * operator endpoints that are not JSON — the MVT parcel tile, the
     * basemap tile — and for `POST .../farm-record`, whose ONE 200 answers
     * `application/pdf` by default and `application/json` when the caller
     * asks to save instead. A client that assumes one of those parses the
     * other as garbage, so the media type is part of the contract, not a
     * detail to approximate.
     */
    success: {
        /**
         * 3xx is here because for some operations the REDIRECT is the success.
         * `/api/auth/native/start` hands the system browser to NextAuth and
         * `/complete` hands the code back to the app's URI; a 200 would be a
         * lie about both. The implementation below already emits a bodyless
         * response when no schema is given — only this type stood in the way.
         */
        status: 200 | 201 | 202 | 204 | 302 | 303 | 307;
        description: string;
        schema?: ZodTypeAny;
        content?: Record<string, ZodTypeAny>;
        /**
         * RESPONSE headers the success can carry — the sibling of the REQUEST
         * `headers` above. Added for the cadastre lookup's `Retry-After` on a
         * pending answer (#3307): a header a client must act on belongs in the
         * document, as the 429's do, not only in a description.
         */
        headers?: ResponseConfig['headers'];
    };
    /** The route passes `readIdempotencyKey(req)` to a create that runs once per key. */
    createsOnce?: boolean;
    /** Extra statuses this operation specifically can return, e.g. 409 on an optimistic lock. */
    extraResponses?: RouteConfig['responses'];
}

const CREATES_ONCE_DESCRIPTION =
    '**Honours `Idempotency-Key`** (optional; 1–128 of `A-Z a-z 0-9 _ -`, else 400 `IDEMPOTENCY_KEY_INVALID`). '
    + 'Mint it before the first attempt and reuse it only to re-send the same body: a re-send answers with the '
    + 'record the first one made, as it is now, and creates nothing. The key is bound to the body: with a '
    + 'different one, or once that record is deleted, it answers 409 `IDEMPOTENCY_KEY_REUSED`. A key is '
    + 'remembered for at least 90 days.';

/** Register one operation with the shared security, params and error envelope. */
export function op(registry: OpenAPIRegistry, input: OperationInput): void {
    const successBodies =
        input.success.content ??
        (input.success.schema ? { 'application/json': input.success.schema } : undefined);

    const description = [input.description, input.createsOnce ? CREATES_ONCE_DESCRIPTION : null]
        .filter(Boolean)
        .join('\n\n');

    const responses: RouteConfig['responses'] = {
        ...commonErrorResponses(),
        ...(input.createsOnce
            ? codedErrorResponses({
                  409: '`IDEMPOTENCY_KEY_REUSED` — the key belongs to a different body, or to a record deleted since. Mint a new one; re-reading does not help.',
              })
            : {}),
        ...(input.extraResponses ?? {}),
        [input.success.status]: {
            description: input.success.description,
            ...(input.success.headers ? { headers: input.success.headers } : {}),
            ...(successBodies
                ? {
                      content: Object.fromEntries(
                          Object.entries(successBodies).map(([mediaType, schema]) => [
                              mediaType,
                              { schema },
                          ]),
                      ),
                  }
                : {}),
        },
    };

    registry.registerPath({
        method: input.method,
        path: input.path,
        operationId: input.operationId,
        summary: input.summary,
        ...(description ? { description } : {}),
        tags: input.tags,
        security: input.security ?? [{ sessionCookie: [] }, { bearerToken: [] }],
        request: {
            ...(input.params ? { params: input.params } : {}),
            ...(input.query ? { query: input.query } : {}),
            ...(input.headers ? { headers: input.headers } : {}),
            ...(input.body
                ? {
                      body: {
                          content: {
                              [input.bodyContentType ?? 'application/json']: { schema: input.body },
                          },
                      },
                  }
                : {}),
        },
        responses,
    });
}

/**
 * HTTP Range on a stored attachment — the paragraph and the two extra
 * responses both attachment operations carry, because both answer through
 * `rangedObjectResponse` in `@/lib/http/byte-range`. One copy, so the two
 * descriptions cannot come to disagree about what the helper does.
 */
export const BYTE_RANGE_DESCRIPTION =
    '**Byte ranges.** A single `Range: bytes=a-b` (or `a-`, or the suffix `-n`) is answered with '
    + '`206 Partial Content`, `Content-Range` and that slice\'s `Content-Length` — what a media '
    + 'player needs to SEEK, and what iOS Safari\'s `bytes=0-1` probe needs before it will play '
    + 'audio at all. Every answer carries `Accept-Ranges: bytes` and `Content-Length`. Several '
    + 'ranges, or a malformed header, are answered with the whole object (a 200). `HEAD` returns '
    + 'the same status and headers with no body. Access is decided BEFORE any of this, so a '
    + 'refused caller gets the same 404 with or without a `Range`, and the cache headers are the '
    + 'same on every status.';

export const BYTE_RANGE_RESPONSES: RouteConfig['responses'] = {
    206: {
        description:
            'One byte range of the object. `Content-Range: bytes <start>-<end>/<size>` and '
            + '`Content-Length` describe the slice.',
        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
    },
    416: {
        description:
            'Range Not Satisfiable: the range starts past the end of the object. No body; '
            + '`Content-Range: bytes */<size>` gives the size.',
    },
};
