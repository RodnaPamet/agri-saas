/**
 * Epic A.1 — Prisma ↔ PostgreSQL RLS cooperation layer.
 *
 * This module is the canonical entry point for running Prisma queries
 * with PostgreSQL row-level-security in effect. It does three things:
 *
 *   1. Re-exports the transaction-scoped tenant-context helpers from
 *      `src/lib/db-context.ts` (`runInTenantContext`, `withTenantDb`).
 *      The list also named `runInGlobalContext`, which P1.7 DELETED in
 *      favour of the typed `runWithoutRls({ reason })` below — so this
 *      claimed to re-export a symbol that does not exist (P1.10, #1192).
 *      These set `SET LOCAL ROLE app_user` and
 *      `set_config('app.tenant_id', …, true)` inside a Prisma
 *      `$transaction`, so every query inside the callback inherits
 *      the tenant context. `SET LOCAL` + `set_config(..., true)` are
 *      transaction-scoped — they auto-reset at commit/rollback and
 *      are safe under PgBouncer transaction pooling.
 *
 *   2. Provides `runWithoutRls` as the explicit, grep-able bypass
 *      path for admin / auth-discovery / webhook-ingest code. The
 *      superuser_bypass policy on every RLS-protected table permits
 *      non-`app_user` sessions, so calling the raw prisma client from
 *      inside this helper is sufficient. The helper exists for
 *      *documentation*: it makes the intent explicit at the call
 *      site instead of hiding in a bare `prisma.xxx.foo()` call.
 *
 *   3. Installs a Prisma `$use` tripwire (`installRlsTripwire`) that
 *      observes every query and logs when a tenant-scoped model is
 *      touched *without* either a tenant context or an explicit
 *      bypass marker. This is **defense in depth** — the authoritative
 *      isolation is in the database (RLS), the tripwire just makes
 *      dev-time detection louder than "empty result set".
 *
 * WHY NOT A PER-QUERY `SET LOCAL` MIDDLEWARE?
 *
 * The Epic A.1 brief suggested "before each query, SET LOCAL
 * app.current_tenant_id". A literal implementation would fail: Prisma
 * `$use` runs in the same async frame as the query it wraps, but a
 * bare `SET LOCAL` fired outside a transaction lands in its own
 * connection and doesn't affect the subsequent query. Inside a
 * transaction it works but is redundant with the transaction-level
 * set.
 *
 * The transaction-wrapper pattern is strictly superior:
 *   - One round-trip per transaction instead of N per query.
 *   - `SET LOCAL` naturally scopes to the transaction — commit/
 *     rollback resets automatically.
 *   - PgBouncer transaction-pool compatible.
 *
 * The brief's name (`app.current_tenant_id`) is also not what the
 * existing 51 policies use. We keep `app.tenant_id` for zero-churn
 * compatibility — the enforcement contract is the isolation model,
 * not the variable name.
 */

import type { PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { getAuditContext, runWithAuditContext } from '@/lib/audit-context';
import { logger } from '@/lib/observability/logger';
import * as prismaModule from '@/lib/prisma';

// Same pattern as `audit-writer.ts` — `import * as prismaModule` gives
// a live namespace binding; reading `prismaModule.prisma` inside the
// function defers the dereference to call-time. That sidesteps both
// the historical TDZ hazard (prisma.ts statically imports this module
// for the tripwire extension, but only USES the runtime helpers like
// `runWithoutRls` after both modules have evaluated) AND Turbopack's
// production-build issue with dynamic TS-module `require()` returning
// `undefined`.
function getPrismaClient(): PrismaClient {
    return prismaModule.prisma as unknown as PrismaClient;
}

// ─── Re-exports: the canonical RLS API ────────────────────────────────
//
// New code should import from this module (`@/lib/db/rls-middleware`)
// rather than `@/lib/db-context`. The physical location of the
// transaction helpers is an implementation detail.

export {
    runInTenantContext,
    withTenantDb,
} from '@/lib/db-context';
export type { PrismaTx } from '@/lib/db-context';

// ─── Explicit bypass helper ──────────────────────────────────────────

/**
 * Enumerated set of reasons the bypass helper may be invoked with.
 * Adding a new reason is an architectural decision — treat it as a
 * code review checkpoint, not a routine change. The runtime rejects
 * any reason not in this set.
 */
export type RlsBypassReason =
    /**
     * The handle of the farm a channel post was written AS — #3043.
     *
     * `FarmBrand` is tenant-scoped, and the channel read paths run in a USER
     * context (`app.user_id`, no `app.tenant_id`), so a scoped read returns
     * zero rows SILENTLY — #1664's shape. The author line therefore resolves
     * the handle privileged, OUTSIDE the feed's transaction, and returns one
     * only where `PublicFarmProfile` confirms the page is published.
     */
    | 'channel-author-farm-handle'
    /**
     * The PUBLISHED public name of the farm each participant of a direct
     * message speaks as — owner ruling 2026-12-22, `direct-messages.ts`.
     *
     * The same shape as `channel-author-farm-handle` and the same reason it
     * cannot run scoped: `FarmBrand` is tenant-scoped, a DM is person-scoped,
     * and the two people may share no farm. It is called only for
     * conversations the caller has already been admitted to, with tenant ids
     * recorded on those conversations' participant rows, and it answers a
     * farm's PUBLIC name only — `FarmBrand.published` AND a live
     * `PublicFarmProfile` — which anybody could read on the farm's page.
     * Its own reason rather than the channel's: the rule is shared, the
     * reader is not.
     */
    | 'dm-farm-attribution'
    /**
     * The LIVE state of the listings a page of LISTING channel cards names —
     * owner ruling 2026-12-21. `ExchangeListing` is tenant-scoped and the
     * channel reads run in a USER context, so a scoped read returns zero rows
     * silently and every card would read as unavailable. Bounded by the page's
     * listing ids, and the answer is four displayable facts: no seller, no
     * tenant, no description.
     */
    | 'channel-listing-card-state'
    /**
     * The monthly AI token total across every farm. It is one SUM compared
     * with an operator's ceiling: no row and no farm leaves the query.
     */
    | 'ai-deployment-usage'
    | 'channel-card-generation'
    | 'channel-digest'
    /** NextAuth JWT callback discovering a user's tenant memberships. */
    | 'auth-tenant-discovery'
    /** Credentials lookup (password reset, invite redemption, etc.). */
    | 'auth-credentials'
    /** Inbound webhook receipt before tenant identification. */
    | 'webhook-ingest'
    /** Scheduled sweep that iterates every tenant by design. */
    | 'cross-tenant-sweep'
    /** Seed scripts (prisma/seed.ts and friends). */
    | 'seed'
    /** One-off admin / maintenance script. */
    | 'admin-script'
    /** Library import / bootstrap of global catalogue data. */
    | 'library-import'
    /** Tests exercising the bypass path itself. */
    | 'test'
    /**
     * Serving the BYTES of an image a published farm profile references —
     * P6.3 (#1812), `/api/public/media/[hash]`.
     *
     * Its own reason rather than `public-projection-read`, and the difference
     * is the one the ratchet in `no-untyped-rls-bypass.test.ts` cares about.
     * That reason's safety argument is "bounded by the TABLE":
     * `PublicFarmProfile` has no PII columns and no `tenantId`, so a mistake
     * at the call site cannot widen its reach. This read is of `FileRecord`,
     * which IS tenant-scoped — so that argument does not cover it, and
     * borrowing the reason would make an audit of `public-projection-read`'s
     * call sites claim a bound it no longer has.
     *
     * What bounds THIS one is the ORDER of two reads, not the table. The
     * caller first asks whether a `PublicFarmProfile` references the hash, and
     * only a yes leads here. So the row it returns belongs to whichever tenant
     * published that image, which is precisely the tenant that chose to make
     * it public. Reverse the two reads and this becomes a cross-tenant file
     * lookup by hash — which is why the order has its own test rather than
     * only a comment.
     */
    | 'public-media-read'
    /**
     * Resolving a farm HANDLE to the person who should receive a direct
     * message — P8.2 (#2796), `POST /api/social/conversations`.
     *
     * The caller is a signed-in person who is NOT a member of the farm they
     * are writing to, so there is no tenant context to enter with: a DM is
     * person-scoped and the two people may share no farm. `runInUserContext`
     * sets `app.user_id` and no tenant, and neither `FarmBrand` nor
     * `TenantMembership` has an `app_user` arm that admits a non-member.
     *
     * What bounds it is the ORDER of the reads and the SHAPE of what comes
     * back, not the table — `public-media-read`'s argument, because the tables
     * here are tenant-scoped and so the "bounded by the table" claim that
     * covers `public-projection-read` does not cover this.
     *
     *   1. a PUBLISHED `PublicFarmProfile` must exist for the handle, which is
     *      the farm's own decision to be publicly reachable;
     *   2. only then is `FarmBrand` read, by that same handle, for its
     *      `tenantId`;
     *   3. only then is that tenant's oldest ACTIVE OWNER membership read, for
     *      its `userId` and nothing else.
     *
     * The function returns a bare `userId`. No tenant id, no slug, no
     * membership row and no farm identity crosses the boundary — which
     * matters because P6 deliberately kept `tenantId` OFF the public
     * projection so that reading a public page cannot teach anyone the
     * internal tenant identifier. Reversing steps 1 and 2 would turn this
     * into a handle→tenant oracle for UNPUBLISHED farms, which is why the
     * order has its own assertion rather than only this comment.
     */
    | 'dm-recipient-resolution'
    /**
     * Handing an APNs device token to the person now signed in on that phone —
     * agrent-ios #678, `claimDevice`.
     *
     * An iOS device token identifies the PHONE, not the person or the farm. A
     * previous person's rows for the same token sit under their own user, and
     * usually under a tenant the new person is not a member of, so a
     * tenant-scoped transaction cannot see them — and while they exist that
     * phone keeps receiving the previous person's notifications (task
     * assignments, messages) on top of the new person's.
     *
     * Bounded by the WHERE, which is the whole argument: `platform: 'IOS'`,
     * `deviceToken` equal to the one this caller just proved they hold (iOS
     * hands it only to the app on that device), and `userId` NOT the caller.
     * It deletes and returns nothing, so no row of another tenant is read out.
     *
     * The same step links the CALLER's own rows for that token, in every farm,
     * to the session registering now; it writes one column and reads nothing.
     *
     * A browser is the same case with `platform: 'WEB'` and its push `endpoint`,
     * an unguessable address only that browser holds.
     */
    | 'push-device-token-handover'
    /**
     * Reading (and pruning) ONE PERSON's push devices across every farm —
     * #2987.
     *
     * A channel post and a direct message have no `tenantId` at all, so there
     * is no tenant to run the read under. `PushSubscription` is one row per
     * (tenant, user, endpoint) and the registration route is tenant-scoped, so
     * a person in three farms may hold a row under only the farm they happened
     * to be in when the device registered — which means a resolved-tenant read
     * would find nothing about half the time, silently.
     *
     * The bound is the `userId`, and the function returns only the device
     * token and its APNs environment (or the Web Push keys). No tenant id,
     * slug, membership or farm identity crosses the boundary, and nothing of
     * anybody else's is reachable: every query under this reason filters
     * `userId` to the one recipient.
     *
     * It also asks which of those devices' sessions are still live: a
     * `UserSession` is scoped to the farm the person signed in against, so a
     * send for another farm would not see it and would read "signed out".
     *
     * It also covers the PRUNE, and that half needs the bypass more than the
     * read does: a token APNs reported gone may be stored under a farm the
     * person has since left, and a tenant-scoped `deleteMany` would remove
     * ZERO rows and return normally — so the dead device would be pushed to
     * for ever. `[[rls-delete-is-silent-and-select-governs-it]]`.
     */
    | 'person-push-devices'
    | 'person-push-deferral'
    /**
     * One person's dictation allowance for the day (#3901,
     * `usecases/voice-allowance.ts`). The 30 minutes are the PERSON's, over
     * every farm they work in, so the sum has to see their rows in other farms.
     * Bounded by the WHERE: this caller's own `userId`, or this farm's id, and
     * the dictation task only. Two sums come back and no row, no farm and no
     * other person; the one row written is this farm's own.
     */
    | 'voice-person-allowance'
    /**
     * Request-time read across the tenants of ONE organization, for the
     * Epic O-3 portfolio summary. Reads aggregate `ComplianceSnapshot` rows
     * and tenant metadata (id/slug/name) only — never per-tenant business
     * data, which drills down through `runInTenantContext` with the CISO's
     * auto-provisioned AUDITOR membership.
     *
     * Distinct from `cross-tenant-sweep`, which is for SCHEDULED jobs that
     * iterate every tenant. This one runs on a user's request and is bounded
     * to one org's tenants, so it would have been the wrong claim.
     */
    | 'org-portfolio-read'
    /**
     * Reading `PublicFarmProfile` on a PUBLIC, unauthenticated route — the
     * `/f/[handle]` profile page and its OG image (P6.1, #1810).
     *
     * The bypass is load-bearing rather than convenient, and for a different
     * reason from every other entry here: there is no principal at all. An
     * anonymous visitor has no session, no tenant and no membership, so
     * `runInTenantContext` has nothing to enter with — the alternative is not
     * a narrower context, it is no query.
     *
     * What it may read is bounded by the TABLE, not by this reason. Every
     * column on `PublicFarmProfile` is already decided to be public, and the
     * private farm identity — ЕГН, ЕИК, address, municipality, settlement —
     * lives on `FarmProfile`, whose columns do not exist there. So a mistake
     * in a caller cannot widen what this reason can reach.
     *
     * Public routes read ONLY this projection and never a tenant table. A
     * caller using this reason to touch anything else is the defect the
     * reason exists to make findable in an audit.
     */
    | 'public-projection-read'
    /**
     * Checking whether a public handle is free, across every tenant — P6.6
     * (#1815).
     *
     * `FarmBrand.handle` is `@unique` across the whole table while `FarmBrand`
     * is tenant-scoped, so "is this name taken?" is a question about rows the
     * asker must never see. Under the owner's own context the read would
     * return at most their own row and every name would look free.
     *
     * Selects `handle` ONLY, and only for a short list of candidate strings
     * the caller already holds. It cannot enumerate: there is no unfiltered
     * read, so it answers "is this specific name free" and never "what are
     * the names". That matters because a handle is chosen by a stranger's
     * neighbour as often as not, and the question must not become a way to
     * list who exists.
     *
     * The answer is ADVISORY by construction and the code says so: two owners
     * can ask in the same second and both be told yes. The unique index is
     * what actually prevents the collision, so this exists to make a REFUSAL
     * useful — suggesting names that are probably free — not to prevent one.
     */
    | 'farm-handle-availability'
    /**
     * Resolving which seller tenants are PUBLISHED farms, to attribute an
     * exchange listing to the farm that posted it — P6.7 (#1816).
     *
     * The bypass is load-bearing rather than convenient, and for exactly the
     * reason `module-availability` below gives for the same feed: `FarmBrand`
     * is tenant-scoped, so under the viewer's own context this read would
     * return at most the VIEWER's own brand. Every other farm's listing would
     * silently fall back to anonymous, and the feature would appear to work
     * for whoever was testing it.
     *
     * Bounded three ways, and none of them is the caller's discipline:
     *
     *   - It selects `tenantId`, `handle` and `displayName` ONLY. Those three
     *     are already public for a published farm — `handle` and
     *     `displayName` are served at `/f/{handle}` to anonymous visitors.
     *   - It filters `published: true`. An unpublished or withdrawn farm is
     *     not returned at all, so a listing cannot name a farm that has no
     *     public page. That is what makes withdrawal propagate to every old
     *     listing in the same moment.
     *   - It takes an explicit list of tenant ids the caller already holds —
     *     the sellers on ONE page of listings. There is no unfiltered read,
     *     so it answers "is this seller a published farm" and never "which
     *     farms exist".
     *
     * `tenantId` is in the projection because it is the join key and the
     * caller needs it to put the right name on the right row. It never
     * reaches the wire: `toPublicListing` emits `farmHandle`, and
     * `ExchangePublicListing` has carried no raw tenant id since it was
     * written.
     */
    | 'exchange-farm-attribution'
    /**
     * Reading tenant-scoped `TenantModuleSettings` to compute a
     * marketplace-wide exclusion — which sellers have the EXCHANGE module
     * off. Selects tenant IDs only.
     *
     * The bypass is load-bearing rather than convenient: under the viewer's
     * own context this read would see at most the viewer's own row, so the
     * exclusion would silently do nothing and withdrawn sellers' listings
     * would stay on the map fielding inquiries they cannot answer.
     */
    | 'module-availability'
    /**
     * Creating a tenant under an organization, before that tenant exists
     * (#1368).
     *
     * There is genuinely no tenant context to set: an ORG_ADMIN is creating a
     * tenant that does not exist yet, so there is nothing to scope to. The
     * three writes in `createTenantUnderOrg` — the tenant row, the creator's
     * OWNER membership and the onboarding row — are correct, and they were
     * tripping `missing_tenant_context` at WARN three times per create because
     * the bypass was undeclared rather than because anything was wrong.
     *
     * Declared because the same org boundary was already NAMED on the way out
     * and unnamed on the way in: `PortfolioRepository` had five
     * `org-portfolio-read` call sites and the create path had zero. #1261 made
     * the typed bypass the only door precisely so an intentional one is named
     * with a reason and an unnamed one is what warns.
     *
     * Distinct from `seed` and `admin-script`: this runs on a user's request,
     * through a permission-gated route, and creates exactly one tenant.
     */
    | 'org-tenant-bootstrap';

/**
 * Execute a callback with the raw `prisma` client — no tenant context,
 * no `app_user` role switch.
 *
 * RLS bypass is permitted because every tenant-protected table carries
 * a `superuser_bypass` policy of the form:
 *     USING (current_setting('role') != 'app_user')
 *
 * A session running as `postgres` (which is what Prisma's default
 * connection uses) matches this policy. Callers inside this helper see
 * all rows regardless of tenant.
 *
 * Use this SPARINGLY. Every invocation:
 *   - must supply a typed `reason` from `RlsBypassReason` (compile-time
 *     allowlist); arbitrary strings are rejected.
 *   - is logged at info level with the reason and a short caller
 *     fingerprint (module path from the stack trace), so audit
 *     review can find every bypass site without a grep.
 *
 * Anything not covered by an existing reason must go through
 * `runInTenantContext` so RLS enforces, OR get a new reason added
 * here after review.
 *
 * @example
 *   await runWithoutRls(
 *     { reason: 'auth-tenant-discovery' },
 *     async (db) => db.tenantMembership.findMany({ where: { userId } })
 *   );
 */
export async function runWithoutRls<T>(
    options: { reason: RlsBypassReason },
    callback: (db: PrismaClient) => Promise<T>,
): Promise<T> {
    if (!KNOWN_REASONS.has(options.reason)) {
        throw new Error(
            `runWithoutRls called with unknown reason '${options.reason}'. ` +
                `Add the reason to RlsBypassReason in rls-middleware.ts ` +
                `after reviewing whether bypass is actually required.`
        );
    }

    logger.info('rls-middleware.bypass_invoked', {
        component: 'rls-middleware',
        reason: options.reason,
        caller: extractCallerFingerprint(new Error()),
    });

    // Publish the declaration into the audit context so the warning below can
    // tell a DECLARED bypass from an undeclared one (#1431). Before this, it
    // could not: `runWithoutRls` set no ALS state, so the only way to quieten
    // the warning was the other vocabulary (`source`), and #1368 had to carry
    // two wrappers for one intent.
    //
    // SPREAD, never replace. `runWithAuditContext` installs a fresh store, so
    // passing only the reason would drop `tenantId`, `actorUserId` and
    // `requestId` for everything inside the bypass — which is how an audit row
    // loses its actor. Same mistake #1368 avoided by spreading there.
    return runWithAuditContext(
        { ...getAuditContext(), rlsBypassReason: options.reason },
        () => callback(getPrismaClient()),
    );
}

/**
 * Compile-time bridge between the documented union above and the runtime
 * allowlist below.
 *
 * `Record<RlsBypassReason, true>` requires EVERY union member as a key, so
 * adding a reason to the union without adding it here is a `tsc` error rather
 * than a runtime throw at the one call site that uses it.
 *
 * These were two hand-maintained lists until P1.7, and the duplication bit
 * immediately: I added `org-portfolio-read` and `module-availability` to the
 * union and not to the Set. `tsc` passed — the union was the only thing it
 * checked. The three migrated exchange suites passed too, because they MOCK
 * `runWithoutRls` and so never reached the runtime check. Only the unmocked
 * portfolio suites threw `unknown reason 'org-portfolio-read'`.
 *
 * A mocked test cannot see a defect in the thing it replaced. The duplication
 * was the defect; this removes it rather than adding a guard for it.
 */
const REASON_REGISTRY: Record<RlsBypassReason, true> = {
    'public-projection-read': true,
    'public-media-read': true,
    'farm-handle-availability': true,
    'exchange-farm-attribution': true,
    'channel-author-farm-handle': true,
    'dm-farm-attribution': true,
    'channel-listing-card-state': true,
    'ai-deployment-usage': true,
    'channel-card-generation': true,
    'channel-digest': true,
    'auth-tenant-discovery': true,
    'auth-credentials': true,
    'webhook-ingest': true,
    'cross-tenant-sweep': true,
    'seed': true,
    'admin-script': true,
    'library-import': true,
    'test': true,
    'org-portfolio-read': true,
    'module-availability': true,
    'org-tenant-bootstrap': true,
    'dm-recipient-resolution': true,
    'push-device-token-handover': true,
    'person-push-devices': true,
    'person-push-deferral': true,
    'voice-person-allowance': true,
};

const KNOWN_REASONS: ReadonlySet<string> = new Set(Object.keys(REASON_REGISTRY));

/**
 * Pull the first non-middleware frame out of a stack trace so the log
 * line points at the calling usecase/script, not at this file. Returns
 * a compact `module:line` marker. Never throws.
 */
function extractCallerFingerprint(err: Error): string {
    const stack = err.stack ?? '';
    const lines = stack.split('\n').slice(1); // drop "Error"
    for (const line of lines) {
        // Skip frames in this module.
        if (line.includes('rls-middleware')) continue;
        // Typical: "    at functionName (/abs/path/file.ts:123:45)"
        const match = line.match(/\(([^)]+):(\d+):\d+\)/) ||
            line.match(/at ([^ ]+):(\d+):\d+/);
        if (!match) continue;
        const [, file, lineNum] = match;
        // Trim to last two path segments so log output is readable.
        const short = file.split('/').slice(-2).join('/');
        return `${short}:${lineNum}`;
    }
    return 'unknown';
}

// ─── Tenant-scoped model catalogue ───────────────────────────────────

/**
 * Set of model names that carry a `tenantId` column or are
 * semantically tenant-scoped via an ownership relation.
 *
 * The direct-scoped list is enumerated at startup from Prisma's DMMF
 * (introspectable datamodel) so it stays in lockstep with
 * `schema.prisma` — no manual maintenance.
 *
 * The ownership-chained list is hand-curated: those tables have no
 * `tenantId` column but are tenant-scoped via their parent(s). This
 * mirrors the RLS coverage in migration
 * `20260422180000_enable_rls_coverage`.
 */

const OWNERSHIP_CHAINED_MODELS: readonly string[] = [
    // Ownership-chained tables — no `tenantId` column, RLS policy walks
    // the parent. EMPTY TODAY, and that is the healthy state: every
    // tenant-scoped table in the schema now carries `tenantId` directly,
    // so `enumerateDirectTenantScopedModels()` finds all of them from
    // the DMMF and there is nothing left to maintain by hand.
    //
    // Six ex-members (EvidenceReview, AuditChecklistItem,
    // FindingEvidence, AuditorPackAccess, PolicyPracticeLink,
    // PolicyApproval) were migrated to direct-tenantId by the
    // denorm-tenantId / promote-tenant migration sequences. The last
    // one, PolicyAcknowledgement, went with its model in GRC teardown
    // phase 3 — it hung off `policyVersion`, and both are gone.
    //
    // Add an entry ONLY for a new model that is genuinely tenant-scoped
    // without a `tenantId` column, and give it an RLS policy that walks
    // the parent in the same diff.
];

function enumerateDirectTenantScopedModels(): string[] {
    return Prisma.dmmf.datamodel.models
        .filter((m) => m.fields.some((f) => f.name === 'tenantId'))
        .map((m) => m.name);
}

export const TENANT_SCOPED_MODELS: ReadonlySet<string> = new Set([
    ...enumerateDirectTenantScopedModels(),
    ...OWNERSHIP_CHAINED_MODELS,
]);

/**
 * Predicate — is this Prisma model tenant-scoped (and therefore
 * RLS-protected in production)?
 */
export function isTenantScopedModel(modelName: string | undefined): boolean {
    return modelName !== undefined && TENANT_SCOPED_MODELS.has(modelName);
}

// ─── Prisma tripwire ─────────────────────────────────────────────────

/**
 * Read actions — allowed without context (empty result under RLS
 * is the fail-closed behaviour we want; the tripwire just logs).
 * Write actions — much higher signal; log at warn level because RLS
 * will reject them under app_user and the error message benefits
 * from a clear "missing context" annotation.
 */
const PRISMA_WRITE_ACTIONS = new Set([
    'create',
    'createMany',
    'update',
    'updateMany',
    'delete',
    'deleteMany',
    'upsert',
]);

/**
 * Install the dev-time RLS tripwire on the provided PrismaClient.
 *
 * Behaviour per query:
 *   - If the target model is NOT tenant-scoped: pass through.
 *   - If the target model IS tenant-scoped AND an audit context with a
 *     tenantId is active: pass through. (This is the normal
 *     `runInTenantContext` path — tenant is bound, RLS will enforce.)
 *   - If the target model IS tenant-scoped AND no tenant context is
 *     active AND the source is one of the known bypass paths
 *     ('seed', 'job', 'system'): pass through. (Those paths
 *     legitimately run without a tenant.)
 *   - Otherwise: log. `warn` for writes, `debug` for reads.
 *
 * The tripwire NEVER throws and NEVER blocks the query — the database
 * is the authoritative gate. Its purpose is *observability*: when RLS
 * returns an empty set in production because the caller forgot to
 * wrap in `runInTenantContext`, the logs point to the right file
 * immediately instead of "why is my query returning nothing".
 */
/**
 * Wire the RLS tripwire as a Prisma 7 `$extends` extension.
 *
 * Returns the extended client. The tripwire is observation-only —
 * the `$allOperations` handler reads model + operation, decides
 * whether to log a missing-tenant-context warning, then passes
 * through unchanged. It does NOT change query behaviour; the
 * authoritative isolation remains the database's RLS policies.
 *
 * Migrated from `client.$use(...)` (removed in Prisma 7). The v5
 * idempotency guard (`installedClients` WeakSet) is gone — Prisma
 * 7 extensions don't mutate the client, so calling this twice just
 * stacks two read-only handlers and the tripwire fires twice (a
 * harmless duplicate log line).
 *
 * Composition: `src/lib/prisma.ts` declares this LAST, which makes it the
 * INNERMOST extension — it sees the call after soft-delete and the
 * encryption extensions have rewritten it. That costs nothing here: it
 * reads the model and the operation, never a value.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function withRlsTripwireExtension<T extends { $extends: any }>(
    client: T,
): T {
    return client.$extends({
        name: 'rls-tripwire',
        query: {
            $allModels: {
                async $allOperations({
                    model,
                    operation,
                    args,
                    query,
                }: {
                    model: string;
                    operation: string;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    args: any;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    query: (a: any) => Promise<any>;
                }) {
                    if (!isTenantScopedModel(model)) {
                        return query(args);
                    }

                    const ctx = getAuditContext();
                    const hasTenant = !!ctx?.tenantId;
                    const source = ctx?.source;

                    // A declared bypass counts as deliberate alongside the
                    // three `source` values (#1431). `runWithoutRls` validates
                    // the reason against `RlsBypassReason` before setting it,
                    // so presence here means a reviewed declaration and not
                    // merely a caller-supplied string.
                    const isBypassContext =
                        source === 'seed' ||
                        source === 'job' ||
                        source === 'system' ||
                        !!ctx?.rlsBypassReason;

                    if (hasTenant || isBypassContext) {
                        return query(args);
                    }

                    const isWrite = PRISMA_WRITE_ACTIONS.has(operation);
                    const logFn = isWrite ? logger.warn : logger.debug;
                    logFn('rls-middleware.missing_tenant_context', {
                        component: 'rls-middleware',
                        model,
                        action: operation,
                        hasAuditContext: !!ctx,
                        source: source ?? null,
                    });

                    return query(args);
                },
            },
        },
    }) as T;
}

/**
 * Compatibility shim — the old name kept so the existing call in
 * `src/instrumentation.ts` (which mutates the singleton) continues
 * to compile while we migrate all wiring into `src/lib/prisma.ts`.
 * This shim no-ops; the real wiring is now in the extension chain.
 *
 * @deprecated Remove once `instrumentation.ts` stops calling it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function installRlsTripwire(_client: any): void {
    /* no-op — see docstring */
}

// ─── Test-only reset ─────────────────────────────────────────────────

/**
 * @internal — kept as a no-op so existing v5 tests that called this
 * to clear the install guard still compile. Extensions don't carry
 * registration state.
 */
export function _resetTripwireInstallState(): void {
    /* no-op — see docstring */
}
