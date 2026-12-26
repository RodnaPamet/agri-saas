/**
 * An RLS bypass must NAME ITS REASON. P1.7.
 *
 * ── what this is really guarding ──
 *
 * `src/lib/db/rls-middleware.ts` has carried `runWithoutRls({ reason })` for a
 * long time: a closed union of reasons, a runtime rejection of anything not in
 * it, and an info-level log with a caller fingerprint so an audit can
 * enumerate every bypass without grepping. It has unit tests and an
 * integration test.
 *
 * Measured 2026-10-02, before P1.7: it had **ZERO production call sites**. All
 * eighteen references outside its own module were tests. Meanwhile four real
 * bypasses went through `runInGlobalContext` next door — no reason, no record,
 * no constraint, and a docblock ("use this SAFELY and specifically for
 * unauthenticated public routes") that described none of the four actual
 * callers.
 *
 * So the control was code-complete, test-green and inert, with the untyped
 * door still open beside it. That is the shape this file exists to prevent
 * recurring, and it is why the second assertion matters as much as the first:
 * a guard that only banned the old name would be perfectly satisfied by a
 * codebase that had deleted both and bypassed RLS some third way.
 */
import fs from 'fs';
import path from 'path';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';
import { blankNonCode } from '../helpers/blank-non-code';

/** Mask comments so a name discussed in prose is not counted as a call. */
function codeOf(source: string): string {
    return blankNonCode(source);
}

const FILES = collectSourceFiles({
    roots: ['src'],
    // High enough that a broken collector fails rather than reporting a tidy
    // zero over an empty set.
    floor: 500,
}).map((abs) => ({
    rel: path.relative(REPO_ROOT, abs).split(path.sep).join('/'),
    code: codeOf(fs.readFileSync(abs, 'utf8')),
}));

/** Files that CALL a symbol (not merely mention or re-export it). */
function callersOf(symbol: string): string[] {
    const re = new RegExp('\\b' + symbol + '\\s*\\(');
    return FILES.filter((f) => re.test(f.code)).map((f) => f.rel);
}

/**
 * One entry per CALL, as `file:line` — not one per file.
 *
 * `callersOf` answers "which files bypass", which is a different question
 * from "how many reads bypass", and the ceiling below used to be set on the
 * first. Measured when P6.6 added `farm-handle-availability` to
 * `public-farm-profile.ts`, a file that already held
 * `public-projection-read`: the number did not move and the guard stayed
 * green while another query started reading across tenants (#1864).
 *
 * The two reasons in that one file are not the same risk, which is what
 * makes the distinction matter rather than merely tidy. The ceiling's own
 * docblock argues `public-projection-read` is safe because
 * `PublicFarmProfile` has no PII columns and no `tenantId`, so "a mistake at
 * the call site cannot widen its reach" — bounded by the TABLE.
 * `farm-handle-availability` reads `FarmBrand`, which is tenant-scoped; its
 * reach is bounded by the QUERY, and a later edit to that query can widen it
 * with nothing structural objecting.
 *
 * Counts MATCHES, not lines: two calls on one line are two sites. Reads
 * `f.code`, which `blankNonCode` has already blanked, so a comment naming
 * the function is not a site.
 */
export function callSitesIn(
    files: ReadonlyArray<{ rel: string; code: string }>,
    symbol: string,
): string[] {
    const out: string[] = [];
    for (const f of files) {
        f.code.split('\n').forEach((line, i) => {
            const re = new RegExp('\\b' + symbol + '\\s*\\(', 'g');
            const hits = [...line.matchAll(re)].length;
            for (let k = 0; k < hits; k += 1) out.push(`${f.rel}:${i + 1}`);
        });
    }
    return out;
}

/**
 * Takes the file list so a SYNTHETIC one can be handed to it.
 *
 * `selector-teeth` reported the first version dead: gutted to `return []` it
 * survived, because `expect(sites.length).toBeLessThanOrEqual(9)` is
 * satisfied by zero. A ceiling cannot prove its own selector works — the
 * same defect, in the same shape, as `staticSiblings` in #1847.
 *
 * Two controls answer it below: a floor tying sites to files, which an empty
 * result cannot satisfy, and a synthetic population proving the counter sees
 * two calls on one line.
 */
function callSitesOf(symbol: string): string[] {
    return callSitesIn(FILES, symbol);
}

describe('the untyped RLS bypass is gone', () => {
    it('reports the population, so a zero would be visible', () => {
        expect(FILES.length).toBeGreaterThan(500);
    });

    it('`runInGlobalContext` appears NOWHERE in src', () => {
        // P1's exit criterion is "0 runInGlobalContext imports". Checked as
        // "no occurrence in code at all", which also catches a re-export or a
        // local re-definition under the same name.
        const offenders = FILES.filter((f) => /\brunInGlobalContext\b/.test(f.code)).map(
            (f) => f.rel,
        );
        if (offenders.length > 0) {
            throw new Error(
                `${offenders.length} file(s) still reference runInGlobalContext:\n  ` +
                    offenders.join('\n  ') +
                    `\n\nUse runWithoutRls({ reason }) from @/lib/db/rls-middleware. ` +
                    `If no existing reason fits, adding one is a review checkpoint — ` +
                    `which is the entire point of the closed union.`,
            );
        }
    });
});

describe('the typed bypass is actually USED — not a control that only exists', () => {
    it('runWithoutRls has real production call sites', () => {
        // The assertion that would have caught the original defect. Before
        // P1.7 this was ZERO while four bypasses ran next door.
        const callers = callersOf('runWithoutRls').filter(
            (rel) => rel !== 'src/lib/db/rls-middleware.ts',
        );
        expect(callers.length).toBeGreaterThanOrEqual(2);
    });

    it('the bypass sites are RATCHETED, so a new one is a visible diff', () => {
        // Bypasses should not multiply quietly. This is a ceiling on files, not
        // a ban: raising it means saying out loud that another part of the
        // product now reads across tenants.
        const callers = callersOf('runWithoutRls').filter(
            (rel) => rel !== 'src/lib/db/rls-middleware.ts',
        );
        // 3 → 4 (#1814): `readPublicFarmProfile` is the PUBLIC read path for
        // `/f/[handle]`, and its bypass is load-bearing in a way none of the
        // other three are — an anonymous visitor has no session, no tenant and
        // no membership, so `runInTenantContext` has nothing to enter with.
        // The alternative is not a narrower context, it is no query.
        //
        // What it may read is bounded by the TABLE rather than by the reason:
        // `PublicFarmProfile` has no PII columns and no `tenantId`, so a
        // mistake at the call site cannot widen its reach. Raised rather than
        // exempted, so the fourth caller is a visible diff — which is the
        // whole purpose of the number.
        //
        // 4 → 5 (#1812): `public-farm-media.ts` serves the BYTES of an image a
        // published farm profile references, for `/api/public/media/[hash]`.
        // Saying it out loud, as this ceiling is for: another part of the
        // product now reads across tenants — and unlike the fourth caller, it
        // reads a TENANT-SCOPED table.
        //
        // That is why it carries its own reason, `public-media-read`, rather
        // than borrowing `public-projection-read`. The fourth caller's safety
        // argument is the one two paragraphs up — bounded by the TABLE,
        // because `PublicFarmProfile` has no PII columns and no `tenantId`.
        // `FileRecord` has both, so that argument does not transfer, and
        // reusing the reason would have made an audit of
        // `public-projection-read`'s sites claim a bound it no longer had.
        //
        // What bounds the new one is the ORDER of two reads rather than the
        // table: the projection is asked whether it references the hash, and
        // only a yes leads to the file. The row returned therefore belongs to
        // whichever tenant published that image. Reversed, it is a
        // cross-tenant file lookup by hash — so the order is asserted by a
        // test rather than left to this comment.
        //
        // SIX since P8.2 (#2796), and saying it out loud as this ceiling is
        // for. `direct-messages.ts` resolves a farm HANDLE to the person who
        // should receive a message, and the caller is a signed-in stranger who
        // is NOT a member of that farm — so there is no tenant context to
        // enter with, and neither `FarmBrand` nor `TenantMembership` has an
        // `app_user` arm that admits a non-member.
        //
        // It carries its own reason, `dm-recipient-resolution`, rather than
        // borrowing one, and the two nearest were checked rather than assumed:
        // `farm-handle-availability` selects `handle` only and could not reach
        // a membership, and `exchange-farm-attribution` goes the OTHER
        // direction — profiles for tenant ids the caller already holds — so
        // neither safety argument transfers.
        //
        // What bounds the new one is the ORDER of three reads and the SHAPE of
        // the answer, the `public-media-read` pattern: the PUBLISHED profile is
        // asked first, so an unpublished farm never resolves to a tenant at
        // all, and a bare `userId` is all that comes back. Reversed, it is a
        // handle→tenant oracle for farms that never chose to be public — which
        // is the coupling P6 kept `tenantId` off the projection to avoid — so
        // the order is asserted by a test rather than left to this comment.
        //
        // Raised by exactly one, for one named caller, rather than to a round
        // number.
        //
        // EIGHT since #2987's person-scoped push: `lib/notifications/apns.ts`
        // and `lib/notifications/web-push.ts`, both under one new reason,
        // `person-push-devices`. Two files rather than one because the two
        // transports are separate modules by design — each filters its own
        // `platform` in SQL so a row of the other kind never enters its
        // world — and a shared device-reading helper would be a third module
        // holding the bypass for both, which is a worse place for it.
        //
        // The bypass is forced rather than chosen. A channel post and a direct
        // message carry no `tenantId` (P9.1's five tables, P8.1's four), so
        // there is no context to enter with; and `PushSubscription` is one row
        // per (tenant, user, endpoint) with a tenant-scoped registration
        // route, so a resolved-tenant read would MISS a device registered
        // under a different farm — silently, about half the time.
        //
        // What bounds it is the `userId` filter plus the SHAPE of the answer:
        // a device token and its APNs environment, or the Web Push keys.
        // No tenant id, slug, membership or farm identity crosses the
        // boundary, which is the `dm-recipient-resolution` argument one domain
        // over. The nearest existing reasons were checked rather than assumed:
        // `cross-tenant-sweep` is for SCHEDULED jobs iterating every tenant
        // and this runs per recipient, and `dm-recipient-resolution`'s own
        // bound is the ORDER of a handle→profile→owner chain that has nothing
        // to do with devices.
        //
        // NINE, not eight: `app-layer/notifications/person-delivery.ts` is the
        // third file of the same #2987 change and was missed when I first
        // raised this — the ratchet caught it, which is the ratchet working.
        // It reads the recipient's `UserNotificationPreference` rows ACROSS
        // farms (the table is keyed `@@unique([userId, tenantId])`, so a
        // person in three farms has three, and a tenantless event belongs to
        // none of them) and counts their devices the same way. Same forced
        // bypass, same `userId` bound, same shape of answer: a preference enum
        // and two integers.
        //
        // Raised by exactly three, for three named callers.
        //
        // TEN since #3043: `app-layer/usecases/channels.ts`, under one new
        // reason, `channel-author-farm-handle`. A channel post's author line
        // carries the handle of the farm they posted AS, so a direct message
        // can be started from a post.
        //
        // The bypass is forced twice over. `FarmBrand` is tenant-scoped and
        // the channel read paths run in a USER context (`app.user_id`, no
        // `app.tenant_id`), so a scoped read returns ZERO ROWS SILENTLY —
        // #1664's shape, and measured: the first draft of that feature passed
        // all four of its negative cases while both positives failed, because
        // a resolution returning null for everything is indistinguishable from
        // one that is correctly conservative. It also cannot run inside the
        // feed's transaction, because a privileged read there takes a second
        // pool connection while the first is held (#1191).
        //
        // What bounds it is that the RULE is not ours: it delegates to
        // `ExchangeRepository.listPublishedFarmBrands`, the same method the
        // exchange uses to attribute a listing. A second spelling of "which
        // farms are reachable by handle" is the #1664 class, and the
        // divergence would have been a disclosure difference rather than a
        // wrong sentence. The answer's SHAPE is a handle and nothing else —
        // no tenant id crosses the boundary, which is
        // `exchange-farm-attribution`'s own argument.
        //
        // Its own reason rather than borrowing that one: the rule is shared,
        // the READER is not, and `exchange-farm-attribution` in a bypass log
        // would name the wrong surface.
        // 10 -> 11 by #3020: `jobs/person-push-send.ts` writes a
        // `PersonPushDeferral` row when quiet hours holds a push. The table is
        // TENANTLESS and its only policy is `superuser_bypass` — nothing on a
        // request path reads or writes it, by design — so a bypass is the only
        // way to write it at all, not a shortcut past a policy that would have
        // allowed it.
        //
        // Its own reason (`person-push-deferral`) rather than borrowing the
        // `person-push-devices` one this file already uses: that bypass reads
        // a person's PREFERENCES and devices to decide delivery, and this one
        // WRITES a held notification. Sharing the reason would put a write
        // under a name that reads as a lookup in the bypass log.
        // 11 -> 12 by #3020's second half: `jobs/person-push-summary.ts`, the
        // 06:00 drain. Same table, same reason, a different FILE — the
        // deferral is written by one job and settled by another, and a single
        // module doing both would put a write on the request-path side of a
        // boundary that has no request path.
        // 12 -> 13 by #2938: `jobs/channel-cards.ts`. A channel is TENANTLESS,
        // so there is no tenant context to enter with — a card is generated
        // for a surface every farm shares, by a job with no farm of its own.
        // Its own reason (`channel-card-generation`) rather than borrowing
        // `channel-author-farm-handle`: that bypass RESOLVES a published
        // handle for display, and this one WRITES posts.
        // 13 -> 14 by #2941: `jobs/channel-digest.ts`, P9.7's 07:15 recap.
        // Tenantless for `channel-cards`' reason and then one more: the
        // population is `User` OR `UserNotificationPreference`, and those two
        // sit on opposite sides of the tenant boundary — `User` is global
        // while the preference is per (user, farm) — so NO single tenant
        // context could read both halves of one query. Its own reason
        // (`channel-digest`) rather than borrowing `channel-card-generation`:
        // that bypass WRITES channel posts, this one READS a notification
        // population and stamps a send ledger.
        // 14 -> 15 by agrent-ios #678: `usecases/push-subscription.ts`. An iOS
        // device token names the PHONE, and the previous person's rows for it
        // sit under their own user and usually under a farm the new person is
        // not in, so the caller's tenant context cannot see them — and while
        // they exist the phone keeps receiving the previous person's
        // notifications. Its own reason (`push-device-token-handover`): a
        // DELETE bounded by (iOS, this exact token, a different user), which
        // returns nothing.
        // 15 -> 16 (owner ruling 2026-12-21): `jobs/channel-push-trailing.ts`,
        // the end of a channel push window. In quiet hours it asks which held
        // posts already have a `PersonPushDeferral` row, so it writes rows
        // only for the rest. That table is bypass-only (see the
        // `person-push-summary` entry above), so there is no context to read
        // it in. It reuses `person-push-deferral` because it is the same
        // table for the same purpose, and the write goes through
        // `holdPersonPushes`, the one writer.
        // 16 -> 17: `ai/deployment-budget.ts` (`ai-deployment-usage`), one SUM
        // of AI tokens over every farm, compared with the deployment ceiling.
        // The question is about the sum, so no single tenant context can ask it.
        //
        // 17 → 18: `ended-sessions.ts`, moved out of `apns.ts` so both push
        // senders ask one question about a session. Same reason, same two calls.
        //
        // 18 -> 19: `jobs/embed-chunks.ts` (`cross-tenant-sweep`, its first
        // caller), the hourly sweep. It asks which farms have knowledge chunks
        // with no vector and reads their tenant IDS only; every chunk is then
        // read and written inside that farm's own context.
        //
        // 19 → 20 by #3901: `usecases/voice-allowance.ts`, reason
        // `voice-person-allowance`. A person's 30 minutes of dictation a day are
        // summed over every farm they work in, which one farm's transaction
        // cannot see. Only two sums leave it.
        //
        // 20 -> 21 (final review, 2026-12-25): `jobs/reindex-knowledge-article.ts`,
        // the first step of the same hourly sweep and the same reason. It asks
        // which published articles have no passages, or one the old code cut,
        // and reads article and farm IDS only; each article is then written
        // inside its own farm's context.
        expect(callers.length).toBeLessThanOrEqual(21);

        // ── and the SITES, because the file count hid five of them ──
        //
        // Measured 2026-10-15: 10 call sites across those 4 files. The file
        // ceiling was green at 4 the whole time, including when P6.6 added a
        // second reason to `public-farm-profile.ts` and a new query started
        // reading `FarmBrand` across tenants (#1864).
        //
        //   PortfolioRepository.ts   3   org-portfolio-read
        //   public-farm-profile.ts   4   public-projection-read x3,
        //                                farm-handle-availability
        //   exchange.ts              2   module-availability,
        //                                exchange-farm-attribution
        //   org-tenants.ts           1
        //
        // 9 -> 10 by P6.7 (#1816): `exchange-farm-attribution` resolves which
        // seller tenants are published farms, so an exchange listing can be
        // attributed to the farm that posted it. `FarmBrand` is tenant-scoped,
        // so under the viewer's own context the read returns at most the
        // VIEWER's own brand — the same argument the `module-availability`
        // site one line above makes for the same feed.
        //
        // Raised rather than exempted, which is the whole purpose of the
        // number. It also lands in the file that ALREADY bypasses, so the
        // file ceiling stayed green at 4 and did not notice — which is
        // precisely the hole the site count was added to cover (#1864).
        //
        // BOTH numbers are asserted rather than one replacing the other,
        // because they answer different questions: how much of the product
        // may read across tenants, and how many reads actually do. A cap on
        // files alone lets an existing bypasser grow without limit; a cap on
        // sites alone stops reporting when the bypass spreads to a new
        // module. Printed above either way, so a reader of CI output sees
        // the denominators instead of inferring them from a tick.
        const sites = callSitesOf('runWithoutRls').filter(
            (rel) => !rel.startsWith('src/lib/db/rls-middleware.ts'),
        );
        // No eslint-disable: `no-console` does not apply under tests/, so a
        // directive here is UNUSED — and an unused directive is itself a lint
        // finding. `social-routes-flag-gated` records exactly this three
        // files away; I added the directive without looking.
        console.log(
            `[rls-bypass] files=${callers.length} sites=${sites.length}\n  ` +
                sites.join('\n  '),
        );
        //
        // 10 → 12 by P6.3 (#1812): the two reads in `public-farm-media.ts`
        // described above. Two sites rather than one combined block on
        // purpose — they read different classes of table and the reason has to
        // name which, so collapsing them would leave one reason describing a
        // read it does not govern.
        //
        // 12 → 13 by P8.2 (#2796): ONE site in `direct-messages.ts`, holding
        // all three of the handle→tenant→owner reads inside a single
        // `runWithoutRls` block. One block rather than three on purpose, and
        // the opposite choice from P6.3's above — there the two reads needed
        // separate reasons because they touch different classes of table, while
        // here the three reads ARE the safety argument: it is their ORDER that
        // bounds the bypass, and splitting them would let a future edit reorder
        // them across block boundaries without any one reason looking wrong.
        //
        // 13 → 17 by #2987: FOUR sites across the two push transports — a read
        // and a prune in each. The prune needs the bypass more than the read
        // does, and that is the reason it is a separate site rather than
        // folded in: a token the push service reported gone may be stored
        // under a farm the person has since LEFT, and a tenant-scoped
        // `deleteMany` would remove zero rows and return normally
        // (`rls-delete-is-silent-and-select-governs-it`), so the dead device
        // would be pushed to for ever while every send kept reporting `gone`.
        // 17 → 18: the fifth #2987 site, in `person-delivery.ts`. ONE block
        // holding both reads — the preference rows and the device rows — and
        // one rather than two deliberately, the opposite choice from the two
        // transports above. There the read and the PRUNE are separate because
        // the prune needs the bypass for its own reason (a tenant-scoped
        // delete removes zero rows silently). Here the two reads ARE one
        // answer: the decision needs the preference AND the device count
        // together, and splitting them would let a future edit read one under
        // a bypass and the other not, with neither reason looking wrong.
        // 18 -> 19 by #3043: ONE site in `usecases/channels.ts`, holding two
        // reads that are one answer — `listPublishedFarmBrands` is called
        // inside the bypass and does the `FarmBrand` read itself, so the
        // delegation keeps this to a single site rather than spreading the
        // boundary across two modules. The same argument the
        // `person-delivery` entry above makes for keeping a preference read
        // and a device count under one bypass.
        // 19 -> 20 by #3020: ONE site, the `PersonPushDeferral` insert
        // described above. One row, one statement — there is nothing to group
        // with it, which is why this moves by exactly one where #3043's file
        // held two reads under a single bypass.
        // 20 -> 22 by #3020's second half: TWO sites in
        // `jobs/person-push-summary.ts` — the read-and-count, and the settle.
        // They are deliberately not one: the read happens before a delivery
        // decision that can refuse to send, and folding the settle into it
        // would stamp rows as handled before anything had decided they were.
        //
        // The `User` read in that file is NOT a third site: it goes through
        // the plain client, as `push-summary` reads the same column, because
        // `User` carries no `tenantId` for RLS to scope.
        // 22 -> 24 by #2938: TWO sites in `jobs/channel-cards.ts` — the
        // channel list, and the `createMany`. Not one: the news reads happen
        // between them and go through `getMarketNews`, which owns its own
        // access, so holding a bypass across them would widen it for no
        // reason.
        // 24 -> 26 by #2941: `channel-digest.ts` holds TWO sites — the
        // candidate read and the `channelDigestSentOn` stamp. They are
        // deliberately separate `runWithoutRls` calls rather than one wrapping
        // the loop: the stamp must commit per person as the digest goes out,
        // so a run that dies halfway has sent and recorded the same set. One
        // transaction around the whole loop would roll the ledger back while
        // the pushes had already been enqueued, and the retry would then
        // redeliver to everybody — bounded by the collapse key, but still a
        // second banner for people who had already been served correctly.
        // 26 -> 32 by #3063: P9.4's LISTING, SCHEME and EVENT generators, TWO
        // sites each — the source read and the `createMany` write — in the one
        // file that already bypassed for `channel-card-generation`, so the
        // FILE count is unchanged.
        //
        // Two short scopes per generator rather than one wrapping both, and
        // that is deliberate in both directions. A single scope would hold the
        // bypass open across the row building, which for LISTING includes
        // `translateFor` loading a catalogue off disk — a bypass held across
        // unrelated I/O is the thing this ceiling exists to make visible. And
        // separate scopes keep the read and the write independently
        // attributable in `rls-middleware.bypass_invoked`, which logs the
        // caller line: one scope would report both as whichever line opened
        // it.
        // 32 -> 33 by agrent-ios #678: ONE site in `push-subscription.ts`,
        // the device-token hand-over delete, run BEFORE the tenant
        // transaction opens rather than inside it (#1191).
        // 33 -> 34 (owner ruling 2026-12-21): ONE site in
        // `usecases/channels.ts`, reason `channel-listing-card-state`. A
        // LISTING card is re-resolved against its live listing on every read,
        // so a withdrawn, expired, removed or deletion-frozen listing stops
        // being advertised in a channel. `ExchangeListing` is tenant-scoped and
        // the channel reads run in a USER context, so a scoped read would see
        // nothing; it runs after the feed's transaction closes (#1191), in the
        // file that already bypasses, so the FILE count is unchanged. Its own
        // reason rather than `channel-author-farm-handle`, which resolves a
        // handle, not a listing.
        // 34 -> 35 (owner ruling 2026-12-22): ONE site in
        // `usecases/direct-messages.ts`, reason `dm-farm-attribution`. A DM
        // names the farm each person speaks as by its PUBLISHED public name,
        // never the registered `Tenant.name`, which for a sole trader is often
        // the person's own. `FarmBrand` is tenant-scoped and a DM is
        // person-scoped, so a scoped read would see nothing; it runs only for
        // conversations the caller was already admitted to, after the
        // visibility check and outside any transaction (#1191), in a file
        // that already bypasses, so the FILE count is unchanged. Its own
        // reason rather than `channel-author-farm-handle`: same rule, other
        // reader.
        // 35 -> 36 (owner ruling 2026-12-21): ONE site in
        // `jobs/channel-push-trailing.ts` — the read of which held posts
        // already have a deferral row (see the file ceiling above). The WRITE
        // stays the one site in `person-push-send.ts`, now `holdPersonPushes`.
        // 36 -> 37: the deployment-wide AI token SUM (see the file count above).
        // 37 -> 39: `apns.ts` asks whether the session that registered a phone
        // is still live, and removes the row when it is not. Same reason and
        // the same one-recipient bound as the reads beside them.
        // 39 -> 40: `syncWebPushDevice` reads the caller's own rows for ONE
        // browser, across their farms; the browser is not registered per farm.
        // 40 -> 41: the embedding sweep's list of farm ids (see the file count).
        //
        // 41 -> 42 by #3901: ONE site, the dictation allowance above. The
        // locks, the two sums and the insert are one transaction, because their
        // order is what keeps two requests from passing the limit together.
        // 42 -> 44 (#3860): the writes beside the read above, switching that
        // browser on and off for the caller's farms. Both name the caller and
        // one endpoint.
        // 44 -> 45: the list of articles to repair (see the file count).
        expect(sites.length).toBeLessThanOrEqual(45);

        // The floor, and it is an INVARIANT rather than a second hardcoded
        // number: every file that bypasses contains at least one call, so
        // sites can never be fewer than files. A selector returning nothing
        // fails this (0 >= 4 is false) while sailing through the ceiling
        // above — which is exactly how the first version of this was dead.
        //
        // It also costs nothing as bypasses are REMOVED: both numbers fall
        // together, where a floor of 9 would have to be edited down.
        expect(sites.length).toBeGreaterThanOrEqual(callers.length);
    });

    it('every bypass site names a reason from the union', () => {
        // The compiler already enforces the TYPE. What it cannot enforce is
        // that the call passes a reason at all through an `any`-shaped seam, so
        // the shape is checked textually at each site.
        const reasonless: string[] = [];
        for (const f of FILES) {
            if (f.rel === 'src/lib/db/rls-middleware.ts') continue;
            for (const m of f.code.matchAll(/runWithoutRls\s*\(([^)]{0,80})/g)) {
                if (!/reason\s*:/.test(m[1])) reasonless.push(`${f.rel}: ${m[1].trim()}`);
            }
        }
        expect(reasonless).toEqual([]);
    });
});

describe('the detector has teeth', () => {
    it('sees a call and ignores a mention in prose', () => {
        // Without this, a file that merely discusses the helper in a docblock
        // would register as a caller and the ratchet would count fiction.
        expect(codeOf('const x = runInGlobalContext(fn);')).toContain('runInGlobalContext');
        expect(codeOf('// runInGlobalContext would be wrong here')).not.toContain(
            'runInGlobalContext',
        );
        expect(codeOf('/* uses runInGlobalContext internally */')).not.toContain(
            'runInGlobalContext',
        );
    });

    it('a reasonless call is detected', () => {
        // Proven against a synthetic source rather than against zero real
        // matches — an exemption nothing exercises is one nobody can trust.
        const bad = codeOf('await runWithoutRls(async (db) => db.tenant.findMany());');
        expect(/runWithoutRls\s*\(([^)]{0,80})/.exec(bad)?.[1] ?? '').not.toMatch(/reason\s*:/);
        const good = codeOf("await runWithoutRls({ reason: 'seed' }, async (db) => db.x());");
        expect(/runWithoutRls\s*\(([^)]{0,80})/.exec(good)?.[1] ?? '').toMatch(/reason\s*:/);
    });
    it('the site counter can select, and counts CALLS not lines', () => {
        // The positive control `selector-teeth` asked for. Synthetic, because
        // the real population cannot demonstrate the two-on-one-line case —
        // no file in src happens to have one, so only a fixture can show the
        // counter does not merely count lines.
        const synthetic = [
            { rel: 'a.ts', code: 'runWithoutRls(x); runWithoutRls(y);' },
            { rel: 'b.ts', code: 'const q = 1;\nrunWithoutRls(z);' },
        ];
        const sites = callSitesIn(synthetic, 'runWithoutRls');
        expect(sites).toEqual(['a.ts:1', 'a.ts:1', 'b.ts:2']);

        // And it finds nothing when there is nothing, rather than matching a
        // similarly-named symbol.
        expect(callSitesIn([{ rel: 'c.ts', code: 'runWithoutRlsX(1);' }], 'runWithoutRls')).toEqual(
            [],
        );
    });

});
