/**
 * CI Regression Guard: Prevents accidental direct prisma/logAudit usage in route handlers.
 *
 * This test scans source files and FAILS if:
 * - Repositories import global prisma (except allowlisted)
 * - Usecases import global prisma (except allowlisted)
 * - ANY route handler (tenant-scoped or legacy) contains direct prisma usage
 * - ANY route handler contains logAudit calls (should be in usecases/events)
 * - ANY business route handler contains requireRole calls (should be in policies)
 *
 * RUN: npx jest tests/unit/no-direct-prisma.test.ts
 */

import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';

const SRC_ROOT = path.resolve(__dirname, '../../src');

function readFilesInDir(dir: string, ext = '.ts'): { name: string; content: string; relPath: string }[] {
    // A named throw, not a silent empty return (#875, #2385). Every caller
    // passes a MANDATORY root — `app-layer/repositories`, `app-layer/usecases`
    // — so an absent one is a moved directory, and the assertions below are
    // negated: they would read "no direct prisma calls" from having read
    // nothing at all.
    if (!fs.existsSync(dir)) {
        throw new Error(`no-direct-prisma: scan root does not exist: ${dir}`);
    }
    return fs.readdirSync(dir)
        .filter((f) => f.endsWith(ext))
        .map((f) => ({
            name: f,
            // Comments blanked (#1774): the import checks below ask whether a
            // module IMPORTS global prisma, and a docblock explaining why a
            // repository must not must not read as the import itself.
            content: blankNonCode(fs.readFileSync(path.join(dir, f), 'utf8')),
            relPath: path.join(dir, f).replace(SRC_ROOT, 'src'),
        }));
}

function walkDir(dir: string): string[] {
    // Called on `src/app/api`, which is mandatory. The recursive descent below
    // only enters directories `readdirSync` just returned, so this check only
    // ever judges the top-level root.
    if (!fs.existsSync(dir)) {
        throw new Error(`no-direct-prisma: scan root does not exist: ${dir}`);
    }
    const results: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...walkDir(fullPath));
        } else if (entry.name.endsWith('.ts')) {
            results.push(fullPath);
        }
    }
    return results;
}

/**
 * Split already-blanked content into lines (#1774).
 *
 * This used to drop lines by PREFIX — `//`, `*`, `/*` — which misses a
 * trailing `x(); // prisma.user.findMany()` entirely, since that line does
 * not start with a comment marker. Callers now pass content whose comments
 * were blanked by `blankNonCode`, so the prefix test is both redundant and
 * weaker than what replaced it; the name is kept because the contract — lines
 * with no comment text in them — still holds.
 *
 * To be exact, because the name invites the wrong reading: this function
 * strips NOTHING. It is `content.split('\n')`. The contract holds only because
 * every caller passes content that `blankNonCode` has already blanked, so the
 * comment text is gone before it arrives. The name describes a property of the
 * INPUT, not an action this performs — and if a future caller forgets the
 * blanking, this function will not notice.
 */
function getNonCommentLines(content: string): string[] {
    return content.split('\n');
}

describe('CI Guard: No direct prisma in tenant-scoped code', () => {
    describe('[no-direct-prisma] the selectors can select — the controls', () => {
        // All three were reported dead by `scripts/selector-teeth.mjs`
        // (#2407), and one of them fails in a way worse than a passing
        // assertion.
        it('readFilesInDir reaches both populations it drives', () => {
            // `for (const file of repos)` GENERATES the tests below. An empty
            // population does not make them pass — it means they are never
            // created, so the suite reports fewer tests and nothing fails.
            // That is invisible in a way a false green is not.
            const repoFiles = readFilesInDir(path.join(SRC_ROOT, 'app-layer/repositories'));
            const usecaseFiles = readFilesInDir(path.join(SRC_ROOT, 'app-layer/usecases'));
            console.log(
                `[no-direct-prisma] ${repoFiles.length} repositor(ies), ${usecaseFiles.length} usecase(s)`,
            );
            expect(repoFiles.length).toBeGreaterThan(10);
            expect(usecaseFiles.length).toBeGreaterThan(20);
            // The shape the loops read.
            expect(repoFiles[0].name).toMatch(/\.ts$/);
            expect(repoFiles[0].content.length).toBeGreaterThan(0);
            expect(repoFiles[0].relPath.startsWith('src')).toBe(true);
            // And the allowlist must name files that are actually in the
            // population — an exemption for a file nothing scans is a reason
            // recorded for a risk that no longer exists.
            const names = new Set(repoFiles.map((f) => f.name));
            for (const allowed of REPO_ALLOWLIST) {
                expect({ allowed, present: names.has(allowed) }).toEqual({ allowed, present: true });
            }
        });

        it('walkDir reaches the API route population', () => {
            const routes = walkDir(path.join(SRC_ROOT, 'app/api')).filter((f) => f.endsWith('route.ts'));
            console.log(`[no-direct-prisma] ${routes.length} route.ts file(s) under app/api`);
            expect(routes.length).toBeGreaterThan(100);
            expect(routes.every((f) => f.endsWith('route.ts'))).toBe(true);
        });

        it('getNonCommentLines returns the lines, and strips nothing itself', () => {
            // Pinned because the NAME says otherwise. It is `split('\n')`; the
            // comment text is gone only because callers blank first. Asserting
            // the real behaviour stops someone "fixing" the function to match
            // its name and silently double-stripping, and stops anyone relying
            // on it to do the blanking.
            expect(getNonCommentLines('a\nb\nc')).toEqual(['a', 'b', 'c']);
            expect(getNonCommentLines('// still here')).toEqual(['// still here']);
        });
    });

    // ─── Repositories ───
    // `ClauseRepository.ts` and `RiskTemplateRepository.ts` were removed from
    // this list on 2026-10-27: neither file exists anywhere under src/. They
    // were deleted by the GRC teardown — `eba5cf890` (#547) and `c18773589`
    // (#501) — and the exemptions outlived them by months.
    //
    // An exemption for a file nothing scans is a reason recorded for a risk
    // that no longer exists, and it reads as coverage. Found by the control
    // above, which asserts every entry here is actually in the population, so
    // the next one cannot go stale unnoticed.
    const REPO_ALLOWLIST = ['SsoConfigRepository.ts', 'IdentityLinkRepository.ts'];

    const repos = readFilesInDir(path.join(SRC_ROOT, 'app-layer/repositories'));

    for (const file of repos) {
        if (REPO_ALLOWLIST.includes(file.name)) continue;

        it(`${file.name} must NOT import global prisma`, () => {
            const hasPrismaImport =
                file.content.includes("from '@/lib/prisma'") ||
                file.content.includes('from "@/lib/prisma"') ||
                file.content.includes("from '../../lib/prisma'") ||
                file.content.includes('from "../../lib/prisma"');

            expect(hasPrismaImport).toBe(false);
        });
    }

    // ─── Usecases ───
    const USECASE_ALLOWLIST: string[] = [
    // #493 — `usage-insights.ts` is the superuser's read of product usage
    // ACROSS every farm, and that breadth IS the question: "which screens are
    // used, in the product" cannot be asked one tenant at a time. A
    // tenant-scoped version would need a tenant list, take a connection per
    // tenant, and silently omit any farm the loop forgot — so it would answer a
    // narrower question while looking like it answered this one.
    //
    // What stands in for tenant scoping is the CALLER and the SHAPE:
    //
    //   * the only consumer is `/t/{PLATFORM_TENANT_SLUG}/admin/usage`, gated
    //     on `isPlatformTenant` AND `canAdmin` — the same gate as
    //     `admin/market-prices` and `admin/promotions`, and there is no API
    //     route, so the page is the whole surface.
    //   * it returns AGGREGATES only. `distinctUsers` is a COUNT, never a list
    //     of ids, and there is no per-user timeline and no event list. The same
    //     table could answer "what did this named person do on Tuesday"; the
    //     absence of a query shape that returns rows is what stops it, and that
    //     absence is the thing to check in review.
    //
    // The INGEST side is deliberately not here: `usage-events.ts` writes
    // through `runInTenantContext` so `UsageEvent`'s FORCED insert policy
    // applies. Reads being cross-tenant does not make writes so.
    'usage-insights.ts',
    // #3703 — the DSA Art 24(3) figure is a count over the whole platform,
    // read from a tenantless, bypass-only table; there is no tenant to scope
    // it to, for the same reason as `usage-insights.ts`.
    'dsa-recipients.ts',
    // #2727 — `promotion-admin.ts`'s `listPromotionLeads` is «кой е питал», one
    // promotion's enquiries across every farm that sent one. Cross-tenant by
    // CONSTRUCTION rather than by preference: `PromotionLead`'s RLS is
    // symmetric own-tenant on `inquirerTenantId`, so a read under the PLATFORM
    // tenant's context returns zero rows of any other farm's leads — which is
    // every row this surface exists to show. It cannot name a single tenant,
    // the same category as `usage-insights.ts` above.
    //
    // What stands in for tenant scoping is NOT the shape — unlike
    // `usage-insights.ts` this returns ROWS, and one field is personal data.
    // It is:
    //
    //   * the two gates. `requirePermission('admin.manage')` plus
    //     `assertPlatformSupport`, so the surface exists only on the platform
    //     tenant and 404s everywhere else.
    //   * `where: { promotionId }`, which IS the control. With RLS unable to
    //     help, a dropped clause reads every promotion's enquiries instead of
    //     one's — the same inversion `personal-data-export` documents, and the
    //     reason `promotion-leads-decrypt-per-farm` asserts that a different
    //     promotion's id returns `[]`.
    //
    // THE ENCRYPTED COLUMN IS NOT READ THIS WAY, and that is the point of the
    // split. `requestMessage` is under the inquiring farm's DEK, so it goes
    // through `readContentPerTenant`, which binds each farm in turn — a
    // privileged read of it would return `v2:` envelopes with no error and no
    // log (#2724, #2723). So this exemption covers METADATA only; the content
    // is per-tenant, and `readableOrNull` is what stops an envelope reaching an
    // operator if a farm's key cannot be resolved.
    'promotion-admin.ts',
    // #2664 — `promotion-disclosure.ts` reads PLATFORM promotions, which are
    // tenantless by design: the owner loads them once for every farm, so
    // `Promotion` carries no tenantId and there is no RLS arm to run under.
    // Same situation as the moderation console below.
    //
    // What stands in for tenant scoping is that it reads NOTHING tenant-scoped:
    // `Promotion` and `Company` only, selected by id, returning three fields —
    // advertiser name, a ПРЗ flag, and configured legal wording. There is no
    // farm data in the result to confine.
    //
    // Worth knowing while reviewing a change here: because the table is
    // tenantless there is no backstop behind the query at all. For every
    // tenant read in this codebase RLS would catch a dropped filter; here the
    // `where` IS the entire control. Same inversion the account export has.
    'promotion-disclosure.ts',
        // P3.6 / agrent-ios — `my-farms.ts` answers "which farms are mine",
        // so there is no tenant to scope to: that IS the question. And
        // `runInUserContext` cannot serve it — `TenantMembership`'s only
        // policies are `tenant_isolation` (keyed on `app.tenant_id`), its
        // INSERT twin and `superuser_bypass`, with NO person clause, so a read
        // with no tenant bound returns ZERO ROWS SILENTLY. An empty switcher
        // would be indistinguishable from a person with no farms.
        //
        // What stands in for RLS is that `userId` comes from the session and
        // never from the request, so a caller can only enumerate their own
        // memberships. `src/app/tenants/page.tsx` queries the identical shape
        // directly for the identical reason; this is that query moved
        // somewhere an API route can reach.
        'my-farms.ts',
        // P5.2a (#1593) — `trust-safety.ts` holds BOTH halves of the notice
        // flow, and they use different clients ON PURPOSE:
        //
        //   * the READ (`listOwnReports`) goes through `runInUserContext`,
        //     because `content_report_reporter_read` matches on `app.user_id`
        //     and only that runner sets it. It is NOT the global handle.
        //   * the WRITES (`fileNotice`, the snapshot capture) use the global
        //     handle, because `ContentReport` has no `app_user` INSERT policy
        //     arm and `ReportSnapshot` denies `app_user` for every command.
        //     A write through `runInUserContext` would be refused by design.
        //
        // So this is the opposite of the usual shape of this exemption: there
        // IS RLS, it is deliberately write-denying, and the global handle is
        // how the privileged writer satisfies it. What stands in for tenant
        // scoping is that `reporterUserId` comes from the verified session or
        // is NULL, never from the request body — a write here that took a
        // reporter id from a request would be the defect this exemption could
        // hide, and it is the thing to check in review.
        //
        // The anonymous path has no session at all, which is the Art 16 duty
        // and the reason a tenant- or person-bound client cannot serve it.
        'trust-safety.ts',
        // P8.2 (#2796) — direct messages. The same shape as `trust-safety.ts`
        // above and for the same kind of reason: there IS RLS, parts of it are
        // deliberately write-denying, and the global handle is how the
        // privileged writer satisfies it.
        //
        // SIX of the nine operations use `runInUserContext` and the database is
        // their authority — the edits, the delete, the read, the read cursor and
        // both reaction verbs. Three cannot:
        //
        //   * OPENING writes the OTHER person's `ConversationParticipant` row.
        //     A caller able to insert that directly could add themselves to a
        //     stranger's conversation.
        //   * RESPONDING writes `Conversation.state`, which has no `app_user`
        //     UPDATE arm and must not get one — the arm would let the person who
        //     OPENED a request accept it themselves.
        //   * SENDING must stamp `Conversation.lastMessageAt` ATOMICALLY with
        //     the message, because that column is what the request rule's WITH
        //     CHECK reads. Inserting under user context and stamping afterwards
        //     needs a second pool connection while holding one, which is #1191's
        //     P0.8 deadlock; a `SECURITY DEFINER` trigger avoids that and works
        //     only because the definer is a superuser (the `role` GUC does not
        //     change inside one, so `superuser_bypass` never applies), which
        //     breaks silently the day the app role is hardened.
        //
        // What stands in for tenant scoping is that `senderUserId`,
        // `initiatedByUserId` and every participant id come from the verified
        // session or from a server-side handle resolution — never from a request
        // body. A write here that took a user id from a request would be the
        // defect this exemption could hide, and it is the thing to check in
        // review. `OpenConversationSchema` accepts a HANDLE for exactly that
        // reason.
        // P9.3a (#2937) — channels. A NARROWER exemption than
        // `direct-messages.ts` below, and the difference is worth stating
        // because it is the better arrangement where it was available.
        //
        // Exactly TWO verbs are privileged — `joinChannel` and `leaveChannel`
        // — and for one reason: `Channel.memberCount` is DENORMALISED, forced
        // by P8.1's recursion rule. `channel_membership_select` admits the
        // caller's OWN row only (a policy admitting "every member of a channel
        // I am in" must ask that table whether I am in it, which Postgres
        // refuses outright), so a member cannot count the others and the
        // counter has to be maintained by whoever writes the membership. A
        // user-context insert could write the row and not the counter, leaving
        // it wrong with nothing able to notice.
        //
        // Everything else runs in `runInUserContext`: the directory, the feed,
        // and POSTING. That last one matters — a direct message had to be sent
        // privileged because the request rule reads
        // `Conversation.lastMessageAt` and the insert must stamp it, whereas
        // `channel_post_insert`'s WITH CHECK reads a DIFFERENT table, so the
        // post is inserted AS THE CALLER and all three access rules (no forged
        // author, no non-member, no banned member) are enforced by the
        // DATABASE rather than by the usecase.
        //
        // What stands in for tenant scoping is that `userId` and
        // `authorUserId` come from the verified session — `ctx.userId`, never
        // from a request body. A write here taking a person id from a body is
        // the defect this exemption could hide, and it is the thing to check
        // in review.
        'channels.ts',
        // #3858 — slow mode and closing a channel. `Channel` has no tenant and
        // no `app_user` UPDATE policy, so there is no context a write could run
        // in; what authorises it is the platform farm's `admin.manage` door.
        // Nothing here names a person except the actor, from the session.
        'channel-controls.ts',
        // #3858 — whom a member may name. `channel_membership_select` shows a
        // caller their own row only, so this ONE read is privileged and its
        // SQL is the control: the caller an unbanned member (`ctx.userId`),
        // each answer an unbanned member with a PUBLISHED name and no block
        // either way. `channel-mentionable.test.ts` runs every refusal.
        'channel-mentionable.ts',
        'direct-messages.ts',
        // 2026-12-22 — WHO WROTE THIS, shared by channels and direct messages.
        // Privileged for ONE read: `resolveActingFarmId` checks the caller's
        // ACTIVE membership of the farm a slug names, and a DM or a channel
        // has no tenant context to run that read in. The person id is always
        // `ctx.userId` from the verified session, and the two resolvers take
        // their client as an argument, so the global client is reached only
        // through that one membership check.
        'person-attribution.ts',
        // P8.6 (#2800) — conversation photographs. Privileged for ONE narrow
        // thing and otherwise user-scoped: the insert needs the `lastMessageAt`
        // stamp to be atomic with it (the request rule reads that column), and
        // the participant read that decides who to notify is privileged
        // because `conversation_participant_select` admits the caller's OWN
        // row only — forced by P8.1's recursion rule — so a user-context read
        // returns one row and the counterparty would never be told.
        //
        // What is NOT privileged is the part that matters: PARTICIPATION.
        // `readDirectPhoto` resolves a storage key through
        // `runInUserContext`, where `direct_message_select` admits a
        // participant's rows and nobody else's, so the egress refusal is the
        // database's and there is no second spelling of "may this person see
        // it" to drift from the first. The privileged participant read returns
        // IDS ONLY and is bounded.
        'direct-message-photos.ts',
        // P8.5 (#2799) — the one inbox. Privileged for a reason neither of the
        // two entries above has: it reads ACROSS two scopes that no single
        // context satisfies. The exchange half's RLS keys on
        // `app.actor_user_id` (a tenant context), the DM half's on
        // `app.user_id` (a person context), and the list spans every farm the
        // caller is a party in — so there is no tenant to enter with and no
        // person context that admits the exchange rows.
        //
        // That makes the `where` the control rather than the backstop, which
        // is P5.6a's posture and carries P5.6a's warning verbatim: here a
        // dropped clause exports the database. What stands in for scoping is
        // that every clause is keyed on `ctx.userId` — a participant row, an
        // `inquirerUserId`, a listing's `sellerUserId` — and never on anything
        // from a request. `tests/integration/p8-5-one-inbox.test.ts` asserts a
        // SECOND person's rows are ABSENT on every read for that reason; a
        // presence-only suite would pass while this function leaked
        // everything.
        'inbox.ts',
        // P5.4a (#1595) — the moderation console. Every table it touches
        // denies `app_user` for every command (`ModerationAction`,
        // `StatementOfReasons`) or admits only a reporter reading their own
        // row (`ContentReport`), so there is no tenant or person context that
        // COULD serve this surface: the caller is a platform admin holding an
        // API key, with no `User` in scope at all.
        //
        // The global handle is therefore not a shortcut here, it is the only
        // client the policies permit. What stands in for RLS is the route gate
        // (`verifyPlatformApiKey`), and the defect this exemption could hide
        // is a function here taking a tenant or user id from a request body —
        // which is the thing to check in review. Today it takes neither:
        // `moderatorRef` comes from the verified key generation and the
        // subject is denormalised from the notice.
        'moderation.ts',
        // #3785 — a channel ban and its lift. `moderation.ts`'s exemption and
        // reason: `ModerationAction` denies `app_user`, and the trigger on
        // `ChannelMembership` refuses `bannedAt` to every session but the
        // privileged one. It takes a notice or action id and never a user id:
        // the channel and the person are read off the post.
        'channel-bans.ts',
        // #1667 — `statement-queue.ts` is the half of `moderation.ts` that
        // writes a `StatementOfReasons`. It was IN `moderation.ts` and carries
        // the same exemption for the same reason: a statement is addressed to
        // a PERSON who may hold several farms or none, written by a platform
        // moderator with no tenant context, so there is no tenant client to
        // reach for and the route gate (`verifyPlatformApiKey`) is what stands
        // in for RLS.
        //
        // It moved only to break a cycle — `moderation.ts` already imports
        // `suspendAccountOnTx` from `account-suspension.ts`, which needs the
        // queue for #1667's auto-queue — so this is the pre-existing exemption
        // following its code rather than a new one being granted.
        //
        // The defect this could hide is the same one to check in review: a
        // function here taking a tenant or user id from a request BODY. It
        // takes `recipientUserId` from its caller, which is either the notice's
        // validated `suspendUserId` or `suspendAccount`'s own target.
        'statement-queue.ts',
        // #3758 — `moderation-evidence.ts` reads ONE notice's `ReportSnapshot`
        // for a platform moderator. Same exemption and reason as
        // `moderation.ts`: `ContentReport` and `ReportSnapshot` deny `app_user`
        // outright and have no tenant, so the global handle is the only client
        // the policies permit. What stands in for RLS is the two route gates
        // (`platformKeyGate`, or `admin.manage` + `assertPlatformSupport`). It
        // takes only a notice id from the caller and selects no reporter.
        'moderation-evidence.ts',
        // P5.9 (#1600) — `account-suspension.ts` writes `User.suspendedAt`,
        // `User.sessionVersion` and `UserSession.revokedAt` for a person the
        // caller is NOT: a platform moderator with no tenant context, acting
        // on an account that may hold several farms or none at all. A
        // tenantless account is precisely what an abuse suspension most often
        // hits, which is why `revokeUserSessions` — tenant-scoped by
        // construction, requiring a `TenantMembership` for the target — cannot
        // serve it (#1600 DECISION 2).
        //
        // So the global handle is not a shortcut, it is the only client that
        // can reach the row. What stands in for RLS is the route gate
        // (`verifyPlatformApiKey`) plus, for the notice path, the same gate on
        // `POST /notices`.
        //
        // The defect this exemption could hide is the one to check in review:
        // a function here taking the target id from somewhere a NON-platform
        // caller controls. Today both verbs take an explicit `userId` from a
        // platform-gated body, and `actOnNotice` passes the `suspendUserId`
        // its own platform-gated schema requires — never a value derived from
        // the notice, because a notice names content rather than a person.
        'account-suspension.ts',
        // P5.6 (#1597) — `personal-data-export.ts` reads one person's rows
        // across THREE incompatible policy regimes, which is why no session
        // context can serve it: `StatementOfReasons` denies `app_user` for
        // every command; `ContentReport` admits only a reporter through
        // `app.user_id`, which `runInUserContext` sets and
        // `runInTenantContext` does not; and the exchange models are
        // tenant-scoped, while a person's messages span every farm they deal
        // with. One query shape cannot satisfy all three.
        //
        // So the global handle is the only client that can assemble the
        // export — and the consequence is that the `where` clause is the ONLY
        // control, which is the inverse of the usual arrangement where RLS is
        // the backstop and the filter is defence in depth.
        //
        // The defect this exemption could hide is therefore precise: a
        // collection read without a person filter, or filtered on something a
        // caller supplies. Both are checked in review, and
        // `tests/integration/p5-6a-export.test.ts` asserts a SECOND person's
        // rows are ABSENT from the first person's export — the assertion a
        // dropped clause fails, and the one a presence-only test would pass
        // straight through. The subject id comes from `getUserCtx`, never from
        // a query parameter or a body.
        'personal-data-export.ts',
        // P5.6b (#1597) — `account-erasure.ts` is the export's mirror and needs
        // the global handle for the same reason plus one more: the erasure
        // SPANS every tenant the person ever dealt with. A tenant context
        // would reach one farm's rows, and the whole point is that a person's
        // name must stop appearing anywhere — a listing they created on one
        // farm, a conversation they opened with another.
        //
        // It also writes columns no tenant session may write: `ContentReport`
        // and `StatementOfReasons` deny `app_user` entirely, and they are the
        // RETAIN side the erasure must deliberately NOT touch.
        //
        // The defect this exemption could hide: an erasure keyed on anything
        // other than the subject's own id. Both verbs take a `userId` that
        // comes from `getUserCtx` at the route, or from
        // `findAccountsDueForErasure` in the sweep — never from a request
        // body, and there is no parameter by which a caller could name
        // somebody else's account.
        'account-erasure.ts',
        // Erases a farm nobody can enter any more, so there is no tenant
        // context to run in, and it reaches rows other farms can see. The
        // defect this exemption could hide is erasing a farm somebody NAMED:
        // the only caller is the sweep, whose ids come from
        // `findFarmsDueForErasure`, and the usecase re-reads the deletion date
        // under the farm's row lock before it touches anything.
        'farm-erasure.ts',
        // The diary kept from an erased farm (owner decision 2026-12-24).
        // `FarmDiaryArchive` is tenantless and bypass-only, and outlives the
        // farm. Its callers are the same sweep and an operator command; no
        // request reaches it. The diary itself is read in tenant context, by
        // `gatherFarmRecord`.
        'farm-diary-archive.ts',
        // Applies the deletion ledger to a restored database (#3762). It spans
        // accounts, messages and posts, none of which has a tenant, and acts for
        // people who are not signed in. The only caller is an operator command
        // run before the application starts; no request reaches it.
        'deletion-reapply.ts',
        // #3832 — the operator's lookup of a suspended person, in `dist/ops.mjs`.
        // No session, no farm: `User` is found by its email hash, and
        // `ModerationAction` and `StatementOfReasons` are tenantless and deny
        // `app_user` outright. Three reads, no writes.
        'suspended-account-lookup.ts',
        // The sole-owner handover before account deletion (owner decision
        // 2026-12-22). PERSON-scoped: the routes carry no farm slug in the path,
        // so there is no tenant context to borrow, and the read spans every farm
        // the caller owns. The defect this exemption could hide is a read or a
        // promotion not anchored on the caller: every query filters on the
        // caller's own ACTIVE OWNER membership (`userId` from `getUserCtx`,
        // never the body), and the handover re-reads it inside the same
        // transaction as the promotion.
        'sole-owner-handover.ts',
        // #3797 — its sibling for an organisation's only administrator. Reads
        // `OrgMembership` alone, which has no tenant; anchored on the caller's
        // own ORG_ADMIN row, checked again under the lock.
        'sole-admin-handover.ts',
        // #3792 — which farms a suspended person owes a code to before the
        // erasure cancel, for `/suspended`. Person-scoped for the same reason
        // (no slug, and a suspended person has no tenant context), and every
        // read is anchored on the caller: the owed list comes from the
        // caller's own session row, and the enrolment read filters on the
        // signed-in user's id, never a value from the request.
        'erasure-cancel-codes.ts',
        // #15 — `AgriEvent` is a GLOBAL catalogue (no tenantId / no RLS, like
        // `Unit` / `Promotion` / `Framework`). The tenant-facing READ still goes
        // through `runInTenantContext`; the global handle is used by exactly two
        // kinds of caller that have no tenant transaction to borrow:
        //   - `hasUpcomingAgriEvents`, the ctx-free existence check the tenant
        //     layout uses to hide the Events nav entry on an empty catalogue;
        //   - the platform-admin curation writes, invoked from
        //     PLATFORM_ADMIN_API_KEY-gated routes where no user session and
        //     therefore no RequestContext exists (the `tenant-lifecycle.ts`
        //     pattern).
        // There is no tenantId to filter on, so the global handle carries no
        // RLS risk.
        'agri-events.ts',
        // Calendar roadmap PR 3 — `NewsDerivedEvent` is the identical GLOBAL-
        // catalogue shape as `AgriEvent` above (no tenantId / no RLS). Every
        // caller here is the PLATFORM_ADMIN_API_KEY-gated review surface
        // (list/approve/reject), invoked with no user session and therefore
        // no RequestContext — same rationale as agri-events.ts.
        'news-derived-events.ts',
        // P0.4 — `FeatureFlag` + `FeatureFlagCohortMember` are PLATFORM-scoped
        // by design (no tenantId; see prisma/schema/social.prisma), because a
        // dark-launch rail is flipped for the whole deployment and the surfaces
        // it gates are person-scoped rather than farm-scoped. Every caller is
        // the PLATFORM_ADMIN_API_KEY-gated flag console, invoked with no user
        // session and therefore no RequestContext — the same shape as the two
        // entries above, and the reason this is a usecase at all: the first
        // version put these queries in the route handlers and THIS guard caught
        // it. There is no tenantId to filter on, so the global handle carries
        // no RLS risk. (Both tables ship `rowsecurity=false`, recorded as
        // P1.7/P1.5 debt on #1192 — that is about classifying non-tenant models
        // generally, not about a missing tenant filter here.)
        'feature-flag-admin.ts',
        // P11.8 — the national launch. It reads the `launch` chain of
        // `PlatformAuditLog` and the two launch `FeatureFlag` rows, both
        // PLATFORM-scoped with no tenantId, and every flag WRITE goes through
        // `feature-flag-admin.ts` above. Callers are the platform-key launch
        // console and the `launch-rollback-guard` job, neither of which has a
        // RequestContext or a tenant to bind.
        'launch.ts',
        // The GLOBAL master-KEK rotation sweep. It re-encrypts every master-KEK
        // column in the deployment, and two of those models have no `tenantId`
        // at all (`User`, `Account`) — which is precisely the gap it exists to
        // close, since `jobs/key-rotation.ts` does `if (!hasTenantId) continue`.
        // No tenant to scope to, no RequestContext during an operator rotation,
        // and the reads are raw SQL on purpose: the sweep must see the
        // CIPHERTEXT, not a value the encryption extension or pii-middleware has
        // already decrypted on its way out.
        'global-key-rotation.ts',
        // #1237 — the LOOKUP-hash rehash sweep, the companion to the sweep
        // above and exempt for the same reason one level sharper: the two
        // models it touches (`User`, `UserIdentityLink`) have no `tenantId`
        // because a PERSON exists before and across tenants. There is nothing
        // to scope to, no RequestContext during an operator sweep, and the
        // caller is the PLATFORM_ADMIN_API_KEY-gated route.
        //
        // Raw SQL for the same reason as well, and it is load-bearing here: the
        // sweep compares the STORED hash against what the current key produces,
        // so it must read the column as it sits on disk. A read through
        // pii-middleware would hand back a value the middleware had already
        // resolved, and the comparison would answer about the middleware rather
        // than about the data.
        'lookup-rehash.ts',
        'sso.ts', 'mfa.ts', 'mfa-enrollment.ts', 'mfa-challenge.ts',
        'session-security.ts', 'webhook-processor.ts', 'scim-users.ts',
        // EI-3 — scim-groups resolves SCIM externalIds → IC users via a global
        // userIdentityLink lookup (cross-context, like scim-users); group
        // mutations themselves run inside runInTenantContext.
        'scim-groups.ts',
        'framework.ts', 'audit-hardening.ts',
        // Phase 7 — certification schemes ARE global `Framework` rows
        // (kind=AG_SCHEME); `certification-scheme.ts` is a thin facade over
        // the framework catalog. listSchemes/createScheme query the global
        // `Framework` / `FrameworkRequirement` tables, which have no
        // `tenantId` to filter on — identical rationale to `framework.ts`
        // and the Epic-47 `search.ts` entry below. Reads gate with
        // `assertCanViewFrameworks`, the create with `assertCanAdmin`; the
        // audit write routes through `appendAuditEntry(ctx.tenantId)`, so
        // the global prisma handle carries no RLS risk.
        'certification-scheme.ts',
        // Epic 1, PR 3 — redeemInvite and previewInviteByToken operate without
        // a tenant-scoped RequestContext (the caller is not yet a tenant member),
        // so they use the global prisma client directly. RLS policies are
        // bypassed intentionally here since the user has no tenant session.
        'tenant-invites.ts',
        // Epic 1, PR 2 — createTenantWithOwner + transferTenantOwnership run
        // under platform-admin auth with NO user RequestContext. Tenant is
        // being created or its ownership is changing; RLS doesn't apply
        // (Tenant itself is not in TENANT_SCOPED_MODELS).
        'tenant-lifecycle.ts',
        // P3.9 — staff review of farm identity claims. Review is inherently
        // CROSS-tenant: a platform reviewer looks at every farm's queue, and
        // the collision case is by definition two different tenants holding
        // one ЕИК. `FarmIdentityClaim` is FORCE ROW LEVEL SECURITY with a
        // `superuser_bypass` policy — `USING (current_setting('role') !=
        // 'app_user')` — so the privileged singleton is the only client that
        // can see the queue at all. An `app_user` read returns the silent zero
        // that `tests/integration/farm-identity-claim-unique.test.ts` pins.
        //
        // It also writes `FarmProfile` for the tenant whose claim it promotes,
        // in the same transaction — a tenant ctx it has no session for, since
        // the actor is a platform operator and not a member of that farm.
        'farm-identity-review.ts',
        // OD21 (#3862) — the registered name of a company. `RegisteredCompany` is
        // tenantless and bypass-only: read by the anonymous number check, written
        // whole by an operator command. Its other table, `FarmClaimRegisterEntry`,
        // holds a name, and names are read and written through `withTenantDb`; the
        // global client only finds which of the queue's claims have one, and
        // clears stale ones at an import. Both span every farm.
        'company-register.ts',
        'company-register-import.ts',
        // OD76 (#3862) — what the farm is told about its claim. The global
        // client reads only `User` and `Tenant` by id, for the submitter's
        // address and language and the farm's name; neither is tenant-scoped.
        // Everything about the farm's owners goes through `withTenantDb`.
        'farm-claim-notices.ts',
        // Epic O-2 — org-layer usecases. Organization + OrgMembership are
        // user-scoped (org_isolation policy keyed on app.user_id), NOT
        // tenant-scoped — they're not in TENANT_SCOPED_MODELS. The
        // provisioning service crosses tenant boundaries by design (one
        // ORG_ADMIN add fans out to N tenants); cross-tenant fan-out goes
        // through createMany/deleteMany under the postgres role. The
        // tenant-scoped portion of `org-tenants.ts` (the OWNER membership
        // for the new tenant) runs in the same transaction as the tenant
        // creation itself — there's no pre-existing tenant ctx to switch
        // into, same pattern as `tenant-lifecycle.ts` above.
        'org-members.ts',
        'org-provisioning.ts',
        'org-tenants.ts',
        // Epic B — org audit ledger is org-scoped (not tenant-scoped).
        // The `OrgAuditLog` table has no `tenantId`; reads filter on
        // `organizationId` against the global prisma instance. Same
        // shape as the other org-level usecases above.
        'org-audit.ts',
        // Epic D — org invitation lifecycle. Same org-scoped shape:
        // OrgInvite/OrgMembership are user-scoped not tenant-scoped,
        // and redeemOrgInvite specifically operates pre-membership
        // (the redeemer is not yet a member, mirroring tenant-invites).
        'org-invites.ts',
        // Epic 41 — configurable dashboard widget CRUD. OrgDashboardWidget
        // is org-scoped, NOT tenant-scoped (not in TENANT_SCOPED_MODELS).
        // Same access shape as org-members.ts / org-invites.ts: global
        // prisma + getOrgCtx for isolation. Read gated by canViewPortfolio,
        // write gated by canConfigureDashboard (ORG_ADMIN only).
        'org-dashboard-widgets.ts',
        // Epic E.3 — request-scoped portfolio data helper. Memoises
        // tenants + snapshots reads via the AsyncLocalStorage
        // RequestContext + WeakMap. The repository methods it calls
        // are themselves org-scoped (not tenant-scoped), so the
        // helper proxies them at the global prisma layer.
        'portfolio-data.ts',
        // Epic O-3 — portfolio aggregation uses `runInGlobalContext` for
        // ComplianceSnapshot reads (org-wide aggregates, no business data)
        // and switches to per-tenant `withTenantDb(tid, ...)` for drill-
        // downs. The cross-tenant fan-out can't fit `runInTenantContext`'s
        // single-tenant RequestContext shape — the WITH_TENANT_DB_ALLOWLIST
        // entry below covers that side.
        'portfolio.ts',
        // Epic 47 — global search reads cross-tenant `Framework` rows
        // (frameworks are not tenant-scoped: they're shared catalogue
        // data). The tenant-scoped portion of the search runs through
        // `runInTenantContext` already; the framework lookup uses the
        // global prisma client because Framework has no `tenantId`
        // column to filter on. Authorization gate: the route's
        // `getTenantCtx` already enforces tenant membership; framework
        // metadata leaks no business data.
        'search.ts',
        // Epic G-3 — public token-gated vendor questionnaire response
        // surface. Token verification (SHA-256 hash compare) precedes
        // tenant resolution: the external respondent has no session
        // and no tenantId until after the token matches an assessment
        // row. `loadResponseByToken` and `submitResponse` therefore
        // use the global prisma client to look up the assessment by
        // hash, then continue under that row's tenantId. RLS bypass
        // is intentional and bounded — every subsequent write goes
        // through `runWithAuditContext` bound to the matched
        // assessment's tenantId. See
        // src/lib/security/external-assessment-access.ts for the
        // verifier and src/lib/errors/route-exemptions.ts for the
        // route-level anti-enumeration shape.
        'vendor-assessment-response.ts',
        // Audit S3 (2026-05-22) — daily cron that sweeps APPROVED
        // evidence past its `nextReviewDate` to NEEDS_REVIEW. Runs
        // either tenant-scoped (one tenant) OR sweep-all (all tenants
        // in one query). The sweep-all mode can't fit
        // `runInTenantContext`'s single-tenant shape; the global
        // prisma + tenantId-optional updateMany is the right call.
        // Pure write-only transition (no business data read), bounded
        // by the WHERE clause.
        'evidence-stale-review-sweep.ts',
        // Audit S6 (2026-05-22) — `notifyAssessmentReviewed` runs
        // post-commit, after `runInTenantContext` has returned, so
        // it needs a non-tenant-bound prisma client to look up the
        // recipient's email and tenant slug. Pre-this-allowlist the
        // file used `require('@/lib/prisma')` inline; the static
        // import is honest about the dependency and the audit
        // confirms it's correctly scoped (email lookup only).
        'vendor-assessment-review.ts',
        // Audit S6 (2026-05-22) — vendor re-assessment reminder cron.
        // Same shape as the evidence-stale-review-sweep above: sweeps
        // all tenants OR scopes to one; bounded WHERE clause; writes
        // a Notification row per overdue vendor + bumps the vendor's
        // nextReviewAt to silence the reminder until next cycle.
        'vendor-reassessment-reminder.ts',
        // Agro-intel — public token-gated data-stream ingestion. Same
        // shape as vendor-assessment-response.ts: the device-facing
        // `ingestReadings` path has NO user RequestContext — token
        // verification (SHA-256 hash compare) precedes tenant
        // resolution, so it looks up the DataStream by id with the
        // global prisma client, then `createMany`s readings under
        // `runWithAuditContext` bound to the matched stream's tenantId.
        // RLS bypass is intentional + bounded (writes scoped to that
        // tenant). The tenant-scoped CRUD in the same file
        // (createDataStream / listDataStreams / listReadings) uses
        // runInTenantContext. See route-exemptions.ts for the
        // anti-enumeration route shape.
        'data-stream.ts',
        // Cadastre ownership — `CadastreOwner` is a GLOBAL open-data cache
        // (no tenantId / no RLS, like CadastreArchive / SoilSample), keyed by
        // cadastral identifier and shared across tenants. `fetchAndStore-
        // CadastreOwners` upserts it with the global prisma client (the same
        // shape the cadastre-import job uses for `cadastreArchive`); there is
        // no tenant to bind and no business data — physical persons are dropped
        // by lib/cadastre/ownership.ts before any write.
        'cadastre-owners.ts',
        // #3307 — the cadastre lookup by identifier reads `CadastreLookupParcel`
        // / `CadastreLookupSettlement`, GLOBAL open-data tables (no tenantId /
        // no RLS, like CadastreArchive) built from КАИС archives by the
        // `cadastre-lookup-index` job. Read-only here, with the global client
        // because there is no tenant to bind; the route calls getTenantCtx
        // before the usecase runs, and the payload is public reference data.
        'cadastre-lookup.ts',
        // #3307 — the same two GLOBAL tables, and the same reasoning: the
        // bounded "get these settlements indexed" loop both cadastre surfaces
        // share reads `CadastreLookupSettlement` markers with the global
        // client because a settlement archive belongs to no tenant. It takes a
        // `ctx` only for its log lines.
        'cadastre-settlement-index.ts',
        // #3325 — the viewport overlay reads the SAME global index, and makes
        // the one tenant-scoped read in the family: the settlements an extent
        // covers come from the caller's OWN parcels, raw, with an explicit
        // `"tenantId" = ${ctx.tenantId}` predicate (geo.ts →
        // `tenantParcelSettlementsInViewportSql`, the shape
        // `locationParcelBoundsSql` already uses). That predicate IS the
        // isolation — Prisma's filtering is not involved in raw SQL — so it is
        // asserted behaviourally, with a second tenant denied the first one's
        // extent IN THE SAME SETTLEMENT, in
        // tests/integration/cadastre-overlay-index.test.ts.
        'cadastre-overlay.ts',
        // #3424 — the partial-number search and a field's имоти read the SAME
        // global index with the global client, and the field read makes the
        // overlay's one tenant-scoped raw read: the field comes from the
        // caller's OWN parcel by `"tenantId" = ${ctx.tenantId}` (geo.ts →
        // `fieldParcelKeySql` / `fieldCadastreParcelsSql`). That predicate is
        // the isolation, asserted with a second tenant denied the field in
        // tests/integration/cadastre-field-parcels.test.ts — and mutation-
        // proved: dropping it reddens that case.
        'cadastre-search.ts',
        // #3463 — `AccessKey` is deployment-wide (no tenantId, no RLS): a key
        // is spent before its holder belongs to any farm. Classified in
        // rls-coverage; its writers are the platform-tenant console and the
        // person's own `/api/auth/access-key`, neither in a tenant context.
        'access-keys.ts',
        // #3478 — `PasskeyCredential` / `PasskeyChallenge` are deployment-wide
        // like `AccessKey`: a sign-in happens before any farm. Classified in
        // rls-coverage; every read is keyed on the person or the credential id.
        'passkeys.ts',
        // #3741 — `Account`, `UserSession` and `SignInLinkAttempt` are a
        // person's, not a farm's. Every read is keyed on the session's own user
        // or on a hash only that session or browser holds.
        'sign-in-methods.ts',
        // #3881 — `Account` and `AppleLinkRevocation` are a person's, and the
        // retry runs in a job. Keyed on the session's own user, on an attempt
        // the browser proved it holds, or on the row's own id.
        'apple-link.ts',
        // P10.5 (#1201) — `ReferralCode` / `ReferralAttribution` are tenantless
        // and bypass-only (rls-coverage, PLATFORM_ONLY_RLS_MODELS): a referral
        // is a PERSON's, and the beacon that counts an open runs before its
        // caller has an account. Every statement is keyed on the session's own
        // userId or on a code; nothing takes a person id from a request.
        'referrals.ts',
        // P10.5 §1b — `ReferralLead` is tenantless and bypass-only, the same
        // posture: the anonymous form writes it before anybody has an account,
        // and only the platform console (gated at its route) reads it.
        'referral-leads.ts',
        // Trends (feat/trends-data-backbone) — `MarketPriceSeries` /
        // `MarketPricePoint` are GLOBAL market-price cache tables (no tenantId
        // / no RLS, like SoilSample / CadastreArchive / Framework), shared
        // identically across every tenant. `getPriceTrends` reads them with the
        // global prisma client because there is no tenantId to filter on — the
        // global handle carries no RLS risk. The read is still access-gated:
        // the route (src/app/api/t/[tenantSlug]/trends/prices/route.ts) calls
        // getTenantCtx to enforce tenant membership before serving; the payload
        // is public reference data (no business data leak).
        'trends.ts',
        // Farm-record traceability — `Framework` / `FrameworkRequirement` are
        // GLOBAL catalog tables (no tenantId / no RLS, like Clause and
        // PracticeTemplate): the scheme definition is identical for every
        // tenant. The two reads against the global client resolve the
        // framework and its requirement codes; EVERY tenant-scoped read in the
        // file (practiceRequirementLink / evidence / logEntry) runs inside
        // `runInTenantContext` and filters on ctx.tenantId. Access is gated by
        // `assertCanViewFrameworks` before either read.
        'farm-record-traceability.ts',
        // Support schemes — `SupportScheme` is a GLOBAL table (no tenantId / no
        // RLS, like MarketNewsItem / AgriEvent / NewsDerivedEvent): a national
        // ДФЗ or EC measure is the same fact for every tenant, so there is no
        // tenantId to bind. The read is still access-gated — the tenant route
        // calls getTenantCtx before serving — and the payload is public
        // reference data. The review queue is PLATFORM_ADMIN_API_KEY-gated.
        'support-schemes.ts',
        // #3173 — `CampaignProgressSnapshot` is GLOBAL reference data (no
        // tenantId / no RLS, like MarketPricePoint): МЗХ's national harvest
        // and sowing figures, the same for every farm. The one read takes the
        // newest snapshot with the global client; the route gates it on a
        // signed-in caller, like /api/agro-benchmarks.
        'campaign-progress.ts',
        // `FarmSectorFigure` is GLOBAL reference data like the snapshot above:
        // МЗХ's yearly counts of farmers, the same for every farm. The one read
        // takes them with the global client, for the assistant and for the
        // weekly job that keeps them current.
        'farm-sector-statistics.ts',
        // #3308 — `SourceDocumentDiscovery` is GLOBAL (no tenantId / no RLS,
        // like CampaignProgressSnapshot above): a document МЗХ published is
        // one fact for every farm. The one read lists the newest non-baseline
        // rows with the global client because there is no tenant to bind; the
        // route resolves the caller's membership with getTenantCtx first. The
        // defect this exemption could hide is a read of a TENANT table from
        // here — the file reads nothing else.
        'mzh-documents.ts',
        // #3457 — the same GLOBAL table: «Обобщи» reads one document's row and
        // writes its key points onto it with the global client, because a
        // document is one fact for every farm and its points are kept for all
        // of them. The route resolves the caller's membership with getTenantCtx
        // first. The file reads and writes nothing else.
        'mzh-key-points.ts',
        // #3095 — `AgroCalendarOverride` is GLOBAL (no tenantId / no RLS):
        // a correction to the published calendar is the same agronomy for
        // every farm. Its reads and writes use the global client because there
        // is no tenant to bind; both write doors are platform-admin gated
        // (the platform key, or admin.manage + assertPlatformSupport).
        'agro-calendar-overrides.ts',
        // #2671 — `assistant-memory.ts` is the `trust-safety.ts` shape: the
        // READ and the WRITES use different clients ON PURPOSE.
        //
        //   * the READ (`listRememberedPoints`) goes through
        //     `runInUserContext`, because `memory_fact_owner_read_user`
        //     matches on `app.user_id` and only that runner sets it.
        //   * the WRITES (forget, forget-all, edit) use the global handle,
        //     because `AssistantMemoryFact` carries only TWO SELECT arms plus
        //     `superuser_bypass` — there is no `app_user` UPDATE, INSERT or
        //     DELETE policy at all, by design, since a person may correct a
        //     point but not forge its provenance (`editedByPerson`,
        //     `sourceQuote`, `sourceAt` are set by the usecase).
        //
        // That makes the global handle the only client the policies permit,
        // and the failure it avoids is SILENT: with no permissive arm for the
        // command, an `updateMany` under a user context selects zero rows and
        // RETURNS NORMALLY, so a forget would report success having changed
        // nothing. Only INSERT raises 42501.
        //
        // What stands in for tenant scoping is that `userId` comes from the
        // verified session and never from the request, and every write carries
        // it in the `where` beside the id — so a caller can only reach their
        // own points. A function here taking a user id from a request body is
        // the defect this exemption could hide, and is the thing to check in
        // review. This model has no `tenantId` to filter on: a remembered
        // point is about a PERSON, who may farm in several tenants.
        'assistant-memory.ts',
        // #2695 — `assistant-conversations-control.ts` is «Какво помни
        // асистентът»'s EXCHANGES half, and it is `my-farms.ts`'s situation
        // rather than `assistant-memory.ts`'s.
        //
        // `AssistantConversation` IS tenant-scoped: `tenant_isolation` keyed on
        // `app.tenant_id`, its INSERT twin, and `superuser_bypass`. There is NO
        // person clause. But the owner's scope is "all exchanges from all
        // sessions with a user", so the question is person-scoped ACROSS farms —
        // and no context can serve it: `runInUserContext` binds no tenant and
        // returns zero rows SILENTLY, while `runInTenantContext` would confine
        // the answer to whichever farm happened to be open and hide the rest of
        // the person's own history.
        //
        // So the global handle is not a shortcut, it is the only client that can
        // express the query. The read goes through PRISMA rather than raw SQL
        // deliberately: `AssistantTurn.content` is encrypted under the tenant
        // DEK and the extension is what decrypts it, so a raw query would hand
        // the person ciphertext as the label on their own conversation.
        //
        // What stands in for tenant scoping is that `userId` comes from the
        // verified session and never from a request, and every statement here
        // carries it. A function here taking a userId from a request body is the
        // defect this exemption could hide, and is the thing to check in review.
        // «Изтрий» deletes the conversation (owner ruling 2026-12-22); rows
        // tombstoned before the ruling are still filtered by every reader.
        'assistant-conversations-control.ts',
        // #3860 — `my-farms.ts`'s question again, one column wider: the
        // caller's own choice in each of their farms. `userId` comes from the
        // session and is in the `where`; the write binds the farm.
        'notification-preference.ts',
    ];

    const usecases = readFilesInDir(path.join(SRC_ROOT, 'app-layer/usecases'));

    for (const file of usecases) {
        if (USECASE_ALLOWLIST.includes(file.name)) continue;

        it(`${file.name} must NOT import global prisma`, () => {
            const hasPrismaImport =
                file.content.includes("from '@/lib/prisma'") ||
                file.content.includes('from "@/lib/prisma"');

            expect(hasPrismaImport).toBe(false);
        });
    }

    // ─── Usecases must use runInTenantContext, not raw withTenantDb ───
    // Exception: background-job modules that accept raw tenantId (no RequestContext)
    // legitimately use the lower-level withTenantDb wrapper. RLS is still enforced.
    const WITH_TENANT_DB_ALLOWLIST = [
        'evidence-maintenance.ts',
        // OD76 (#3862) — tells a farm's owners what platform staff decided about
        // its claim. The actor is not a member of that farm, so there is no
        // `RequestContext` for it; `withTenantDb` binds the farm the claim names.
        'farm-claim-notices.ts',
        // OD21 — a claim's registered name, for a queue that spans farms.
        'company-register.ts',
        // Epic O-3 — cross-tenant drill-down loops over the org's tenants,
        // running each per-tenant query inside `withTenantDb(tid, ...)`.
        // RLS is preserved per-call (the CISO's auto-provisioned AUDITOR
        // membership is what grants read access). Can't use
        // `runInTenantContext` because that expects a single tenant id
        // on the RequestContext — drill-down is many tenants.
        'portfolio.ts',
        // Enterprise-grain — org portfolio grain aggregation. Same
        // cross-tenant fan-out shape as `portfolio.ts`: walks the org's
        // child tenants and runs each per-tenant grain aggregate inside
        // `withTenantDb(tid, ...)` (RLS-bound, app_user role). Does NOT
        // import the global prisma client — the tenant list comes from
        // the org-scoped `getPortfolioData` helper. Single-tenant
        // `runInTenantContext` can't express the many-tenant fan-out.
        'portfolio-grain.ts',
        // Exchange — cross-tenant P2P marketplace. `createInquiry` commits the
        // inquiry in the INQUIRER's context, then notifies the SELLER's
        // admins/owners. That fanout reads the seller's `TenantMembership`
        // rows and writes `Notification` rows — both RLS-forced tables under a
        // DIFFERENT tenant than `ctx.tenantId`, so it must bind the seller's
        // context via `withTenantDb(listing.sellerTenantId, …)`. Single-tenant
        // `runInTenantContext` can't switch to the seller's tenant. Best-effort
        // + fail-open — the inquiry never rolls back on notify failure.
        'exchange.ts',
        // Exchange messaging — same shape as `exchange.ts` above, one step
        // further along the same conversation. `sendExchangeMessage` commits
        // the message in the SENDER's context, then notifies the other party,
        // who is by definition a DIFFERENT tenant: reading their
        // `TenantMembership` rows and writing their `Notification` row are
        // both RLS-forced under that tenant, so the notify step binds
        // `withTenantDb(recipientTenantId, …)`. `runInTenantContext` takes the
        // single tenant on the RequestContext and cannot switch to the
        // recipient's. Best-effort + fail-open — a message is never rolled
        // back because its notification failed.
        'exchange-messaging.ts',
        // «Какво помни асистентът» — the EXCHANGES half (#2721). Same
        // cross-tenant fan-out as the four above, arrived at from the other
        // direction: the question is PERSON-scoped across farms ("all
        // exchanges from all sessions with a user"), so the answer spans
        // every farm that person belongs to and there is no single tenant for
        // `runInTenantContext` to take.
        //
        // Two reasons `withTenantDb` is the RIGHT tool here rather than a
        // concession. The caller is `getUserCtx` — person-scoped, with no
        // `RequestContext` and so no tenant, role or permission set to pass;
        // synthesizing one per farm to satisfy this rule would invent an
        // authorization context nobody granted, when the authorization has
        // already happened (every row matched `userId` from the verified
        // session). And `withTenantDb` binds exactly what is needed and
        // nothing more: `app.tenant_id`, so RLS confines the read, plus the
        // audit context, so the per-tenant DEK resolves.
        //
        // That last part is why the fan-out is not optional. `AssistantTurn
        // .content` is encrypted under the FARM's DEK, and a single context
        // would return the `v2:` envelope for every other farm — silently,
        // with no error and no log. That is the defect #2721 fixed and #2723
        // tracks as a class; `memory-extract.ts` states the rule.
        'assistant-conversations-control.ts',
        // #3858 — which channels fit a farm. A person-scoped caller too: the
        // farm is one `resolveActingFarmId` has just found among their ACTIVE
        // memberships, and this only reads its crops, blocks and oblast there.
        'channel-suggestions.ts',
        // #3860 — a person-scoped caller again (`getUserCtx`), writing in ONE
        // farm that `ownFarmOrRefuse` has just found among their own.
        'notification-preference.ts',
    ];

    for (const file of usecases) {
        if (WITH_TENANT_DB_ALLOWLIST.includes(file.name)) continue;

        it(`${file.name} must use runInTenantContext (not raw withTenantDb)`, () => {
            const hasWithTenantDb = file.content.includes('withTenantDb(');
            expect(hasWithTenantDb).toBe(false);
        });
    }

    // ─── ALL route handlers (tenant-scoped + legacy) ───
    // Auth routes are explicitly excluded — they handle registration/login with global tables
    const ROUTE_DIR_ALLOWLIST = [
        'auth', 'health', 'staging', 'scim', 'integrations',
        // SP-4 — the MS Graph change-notification receiver verifies clientState
        // against policy.spSubscriptionId + enqueues a pull job. Caller is Graph
        // (no tenant context); the cross-tenant policy lookup is by id + the
        // verified clientState, not a tenant filter.
        'webhooks',
        // Epic O-1/O-2 — org routes operate at the org-management plane,
        // above tenant scope. They legitimately query the global prisma
        // for Organization + OrgMembership rows (user-scoped, not
        // tenant-scoped — see org_isolation policy). Cross-tenant
        // drill-down INSIDE these routes still uses withTenantDb per-
        // tenant — see `src/app-layer/usecases/portfolio.ts` security-
        // invariant block.
        'org',
        // System-level callbacks invoked by external services without
        // a tenant context. The AV webhook in particular is called by
        // ClamAV / Defender ATP after a scan — it looks up a
        // FileRecord by id (cross-tenant) and updates scan status.
        // The Epic C cast removal exposed this previously-hidden
        // direct-prisma usage; the access pattern is correct, the
        // allowlist entry codifies it.
        'storage',
    ];

    const apiDir = path.join(SRC_ROOT, 'app/api');
    const allRouteFiles = walkDir(apiDir).filter((f) => f.endsWith('route.ts'));

    for (const filePath of allRouteFiles) {
        const relPath = filePath.replace(SRC_ROOT + path.sep, '');

        // Skip allowlisted auth routes
        const pathParts = relPath.split(path.sep);
        const isAllowlisted = ROUTE_DIR_ALLOWLIST.some((dir) =>
            pathParts.includes(dir)
        );
        if (isAllowlisted) continue;

        const content = blankNonCode(fs.readFileSync(filePath, 'utf8'));
        const nonCommentLines = getNonCommentLines(content);

        it(`route ${relPath} must NOT call prisma directly`, () => {
            const violations = nonCommentLines.filter((line) =>
                /\bprisma\.\w+\b/.test(line) &&
                !line.includes('customPrisma') &&
                !line.includes('globalPrisma')
            );
            expect(violations).toEqual([]);
        });

        it(`route ${relPath} must NOT call logAudit directly`, () => {
            const violations = nonCommentLines.filter((line) =>
                /\blogAudit\s*\(/.test(line)
            );
            expect(violations).toEqual([]);
        });

        it(`route ${relPath} must NOT call requireRole directly`, () => {
            const violations = nonCommentLines.filter((line) =>
                /\brequireRole\s*\(/.test(line)
            );
            expect(violations).toEqual([]);
        });
    }
});
