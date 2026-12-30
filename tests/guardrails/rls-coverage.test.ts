/**
 * Epic A.1 guardrail — RLS coverage must stay at 100%.
 *
 * This test is the ratchet that makes it impossible to silently add
 * a new tenant-scoped table without shipping a matching RLS
 * migration. Flow:
 *
 *   1. Compute the canonical tenant-scoped model set from
 *      `TENANT_SCOPED_MODELS` in `@/lib/db/rls-middleware` — that
 *      set itself is derived from the live Prisma DMMF, so any new
 *      `tenantId` column automatically enters the inventory.
 *   2. Query `pg_policies` against the live database and pg_tables
 *      for `forcerowsecurity = true`.
 *   3. Assert set equality:
 *        - Every tenant-scoped table has BOTH a `tenant_isolation`
 *          AND a `superuser_bypass` policy.
 *        - Every tenant-scoped table has `FORCE ROW LEVEL SECURITY`
 *          enabled.
 *
 * If a new model with `tenantId` lands in schema.prisma without a
 * matching RLS migration, this test fails with the exact model name
 * in the error message.
 *
 * This test REQUIRES the live Postgres with migrations applied. In
 * CI it runs against the migrated test DB; locally it runs against
 * the dev DB.
 *
 * ─── Why the skip is loud ────────────────────────────────────────
 *
 * Being DB-backed used to mean being SILENT. The gate was a bare
 * `const describeFn = DB_AVAILABLE ? describe : describe.skip`, so an
 * unreachable database was indistinguishable from a pass: the run got
 * *greener* the moment the DB went away (the assertions below stopped
 * executing, nothing said so, and the sweep still reported all-green).
 * A check that passes by not running reads as verified forever.
 *
 * Three things close that, none of which weaken an assertion:
 *
 *   1. `Guardrail: RLS coverage — execution status` ALWAYS runs. When
 *      no database is reachable it prints a banner stating in words
 *      that RLS is UNVERIFIED in this run. Jest attaches console
 *      output to the suite, so it lands in the output a reader is
 *      already scanning.
 *   2. Both the status test's name and the DB-backed suite's name
 *      carry the verdict (VERIFIED / NOT VERIFIED), so `--verbose`,
 *      JSON reporters and CI annotations surface it with no extra
 *      tooling.
 *   3. `RLS_GUARDRAIL_REQUIRE_DB=1` upgrades the banner to a hard
 *      failure — for any environment that guarantees a database and
 *      wants "did not run" to be a red build.
 *
 * It deliberately does NOT fail by default: CI provides the database
 * (the `test` job's postgres service in `.github/workflows/ci.yml`),
 * and a developer without a local Postgres must still be able to run
 * the guardrail sweep.
 *
 * The structural half of the contract — the skip must stay derived
 * from the imported probe and can never decay into a hard
 * `describe.skip(` — lives in
 * `tests/guards/rls-coverage-skip-visibility.test.ts`, modelled on
 * `tests/guards/tooltip-kill-switch-consistency.test.ts`.
 */

import * as fs from 'fs';
import * as path from 'path';

import { DB_AVAILABLE, DB_URL } from '../integration/db-helper';
import { prismaTestClient } from '../helpers/db';
import type { PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { TENANT_SCOPED_MODELS } from '@/lib/db/rls-middleware';

// Epic O-1 — hub-and-spoke organization layer.
//
// `Organization` and `OrgMembership` are user-scoped, NOT tenant-
// scoped (no `tenantId` column on either). They live on a parallel
// RLS axis keyed on `app.user_id`:
//
//   * Organization                       → `org_isolation`
//                                          USING EXISTS(membership)
//   * OrgMembership                      → `org_membership_self_isolation`
//                                          USING (userId = current user)
//
// Both also carry the canonical `superuser_bypass` and
// `FORCE ROW LEVEL SECURITY` so the `postgres`-role privileged paths
// (org CRUD API, auto-provisioning, seeds, migrations) work
// unchanged. See migration 20260426060000_add_organization_layer_rls.
//
// Each entry maps the model name → the policy name we expect to
// find on its row in pg_policies. Using a Map (not a Set) so a
// future third org-scoped table can have its own policy name
// without needing yet another structural exception.
const ORG_SCOPED_MODELS: ReadonlyMap<string, string> = new Map([
    ['Organization', 'org_isolation'],
    ['OrgMembership', 'org_membership_self_isolation'],
]);

// Promotions #12 — `PromotionLead` is CROSS-TENANT on a third axis.
//
// It holds one tenant's contact PII but keys on `inquirerTenantId`, a plain
// FK that is deliberately NOT a `tenantId` RLS column. That is precisely why
// it needed listing here: this file's inventory keys off `tenantId`, so the
// table sat outside the ratchet while being readable by any tenant's session
// — the failure mode the ratchet exists to prevent.
//
// Single policy (not the split isolation/insert pair): `inquirerTenantId` is
// NOT NULL, so there is no nullable-row case needing a permissive USING, and
// both USING and WITH CHECK are the strict own-tenant predicate.
// See migration 20260721090000_promotion_lead_consent_rls.
// `ExchangeInquiry` is the same third axis, with two parties instead of one.
//
// It holds private buyer↔seller messages and keys on `inquirerTenantId` — the
// same plain-FK-not-a-tenantId shape as PromotionLead, and the same
// consequence: `grep -c "Exchange"` on this file returned 0, so the table sat
// outside the ratchet while migration 20260323180000 granted `app_user` full
// DML on every table. One forgotten `where` in a future repository method
// would have read every tenant's private messages with no DB-side backstop.
//
// Where PromotionLead belongs to ONE tenant, an inquiry legitimately has TWO
// parties — the inquirer who wrote it and the seller whose listing it targets
// — so the predicate is a disjunction with the seller side resolved through
// the listing. Still a SINGLE policy: `inquirerTenantId` is NOT NULL, so there
// is no nullable-row case, and per-command policies would be permissive
// siblings OR'd together (the Epic D.1 lesson).
// See migration 20260728120000_exchange_inquiry_rls.
// `InsuranceLead` is the THIRD instance of the same shape, fixed in P1.7
// (migration 20261002190000). It holds one farm's contact PII — the free-text
// `message` they wrote, plus the asking user and tenant — and keys on
// `inquirerTenantId`, a plain FK. Measured before the fix: the table carried no
// RLS at all, while `src/app-layer/usecases/insurance.ts` queries it under
// `runInTenantContext`, i.e. as `app_user`, who holds full DML on every table.
//
// It was a MISSING BACKSTOP rather than a live leak, and the distinction is
// worth keeping: all four call sites already filtered by `inquirerTenantId`, so
// no farm could read another's enquiries. What was absent was the floor under
// that discipline. The model's docblock asserted it "needs no RLS", and
// `insurance.ts` went further and offered the ABSENCE of RLS as the reason one
// farm's key cannot return another's lead — the causality backwards, since the
// safety came from the `where`. Both are corrected.
const CROSS_TENANT_SCOPED_MODELS: ReadonlyMap<string, string> = new Map([
    ['PromotionLead', 'promotion_lead_inquirer_isolation'],
    ['ExchangeInquiry', 'exchange_inquiry_party_isolation'],
    ['InsuranceLead', 'insurance_lead_inquirer_isolation'],
]);

// Models whose RLS keys on the PAIR of parties to a conversation rather than on
// one tenant. All three carry FORCE RLS and were verified present by query, not
// assumed: ExchangeBlock has FIVE policies because the commands are split
// deliberately — the blocked party must be able to READ the row that refuses
// them (a refusal they cannot see cannot refuse them) but must not be able to
// DELETE it, and one USING clause would have governed DELETE too and let a
// blocked tenant unblock itself.
//
// A LIST of policy names per model, not one name: `ExchangeBlock`'s are
// per-command, so a single-name map would have asserted a policy that does not
// exist. (I first wrote `exchange_block_party_isolation` by analogy with its
// two siblings; querying pg_policy showed the real names are
// `exchange_block_{select,insert,update,delete}`. An entry naming a
// non-existent policy fails loudly here, but only because this file checks
// them — the analogy was wrong and the check is what caught it.)
const PARTY_SCOPED_MODELS: ReadonlyMap<string, readonly string[]> = new Map([
    // #1298 — renamed when conversations became private to PEOPLE. The
    // party_isolation names described a TENANT pair; the audience is now the
    // thread's principal plus either farm's OWNER/ADMIN, keyed on
    // `app.actor_user_id`. `exchange_thread_insert_names_self` is RESTRICTIVE
    // and INSERT-only: it carries the half the permissive FOR ALL policy
    // cannot express once UPDATE is allowed, namely that a new thread must
    // name its own opener.
    ['ExchangeThread', ['exchange_thread_audience', 'exchange_thread_insert_names_self']],
    ['ExchangeMessage', ['exchange_message_audience']],
    [
        'ExchangeBlock',
        ['exchange_block_select', 'exchange_block_insert',
         'exchange_block_update', 'exchange_block_delete'],
    ],
    // P5.1 (#1553). The same asymmetry for the same reason, one level down:
    // person↔person rather than tenant↔person. The blocked PERSON must be able
    // to SELECT the row that refuses them — the refusal is enforced in their
    // own context — and must not be able to DELETE it. Keyed on `app.user_id`
    // (set by `runInUserContext`) rather than `app.actor_user_id`, because a
    // social block is person-scoped and has no tenant.
    [
        'UserBlock',
        ['user_block_select', 'user_block_insert',
         'user_block_update', 'user_block_delete'],
    ],
    // #2671 — the assistant's per-person memory profile. Person-scoped like
    // `UserBlock`, with one difference that shapes the policy list: there is
    // only ONE party. A remembered point is about one person and read by that
    // person, so the audience is a single user rather than a pair.
    //
    // SELECT-only for `app_user`, deliberately. Every write goes through the
    // privileged client in a usecase that sets `userId` itself, so a caller
    // cannot forge a fact about somebody else or resurrect one they deleted —
    // `ContentReport`'s arrangement for the same reason.
    //
    // TWO read arms, one per session variable, and this is #1664 avoided
    // rather than rediscovered. The profile is read from BOTH contexts: the
    // assistant reads it mid-answer inside a tenant transaction
    // (`app.actor_user_id`), and «Какво помни асистентът» reads it
    // person-scoped under /api/account/** (`app.user_id`). One arm would make
    // the other context select from an empty view and return nothing, with
    // nothing erroring — which is exactly what `UserBlock` did for every pair
    // until #1664. The two arms admit the same person in the two contexts, so
    // this widens nothing.
    [
        'AssistantMemoryFact',
        ['memory_fact_owner_read_user', 'memory_fact_owner_read_actor',
         'superuser_bypass'],
    ],
    // ── P8.1 (#2795) — direct messages ──
    //
    // Party-scoped in the `ExchangeThread` sense rather than the `UserBlock`
    // sense: the parties are PEOPLE, and access is by PARTICIPATION rather
    // than by a column naming them. Keyed on `app.user_id`, which
    // `runInUserContext` sets — a direct conversation is between people who
    // may share no farm, so there is no tenant to key on even in principle.
    //
    // Writes to `Conversation` and `ConversationParticipant` are PRIVILEGED,
    // so neither carries an `app_user` INSERT arm: opening a conversation
    // writes the OTHER person's participant row, and a caller able to insert
    // it directly could add themselves to a stranger's conversation. That is
    // `ContentReport`'s arrangement, one axis over.
    ['Conversation', ['conversation_select']],
    // The caller's OWN row only, and that narrowness is load-bearing: a policy
    // admitting "every participant of a conversation I am in" must ask this
    // same table whether I am in it, which Postgres refuses with `infinite
    // recursion detected in policy for relation`. Nothing needs it wider —
    // the counterparty is read off a message, as P5.2b reads it off an
    // exchange thread.
    [
        'ConversationParticipant',
        ['conversation_participant_select', 'conversation_participant_update'],
    ],
    // `direct_message_insert` is where the REQUEST rule lives — P8's phase
    // note requires "one message until accepted" in a WITH CHECK and not only
    // in a usecase, because the usecase is the layer a refactor removes.
    [
        'DirectMessage',
        ['direct_message_select', 'direct_message_insert', 'direct_message_update'],
    ],
    // SPLIT per command for `ExchangeBlock`'s reason: a participant must be
    // able to SEE a reaction they did not write without being able to DELETE
    // it, and one USING clause would govern both.
    [
        'MessageReaction',
        ['message_reaction_select', 'message_reaction_insert',
         'message_reaction_delete'],
    ],
    // ── #3007 — PersonProfile, now that a reader exists ──
    //
    // P6.1 shipped this table with NO policy and said why: "no reader of any
    // kind yet". It also named the condition for revisiting, and this file's
    // own NO_RLS entry repeated it — "The policy belongs to the FIRST PR that
    // routes a person-scoped read through app_user". #2989 was that PR (the
    // channel author line reads this table on every feed) and shipped without
    // it; #3007 is the correction.
    //
    // FIVE per-command policies, because the read and the write admit
    // DIFFERENT rows. A published profile is readable by any authenticated
    // caller — that cross-farm read IS the author line the owner approved —
    // while writes are own-row only. One `ALL` policy whose USING said
    // `published = true OR own` would govern UPDATE too and let every caller
    // rename anybody; `person-profile-rls` asserts exactly that case.
    //
    // KNOWN LIMIT, written down rather than left to be found: this bucket is
    // CONTAINMENT, so the ABSENCE of a delete arm is not guarded. Adding
    // `person_profile_delete_own` would leave every policy below in place and
    // pass. That absence is deliberate — erasure runs privileged, and
    // clearing a name is an unpublish rather than a row deletion, so a person
    // cannot take their own channel authorship out from under a thread —
    // and making it ENFORCED means moving this to the equality bucket, which
    // is the #3014 treatment and a different measurement.
    [
        'PersonProfile',
        [
            'person_profile_select_published',
            'person_profile_select_own',
            'person_profile_insert_own',
            'person_profile_update_own',
        ],
    ],
    // ── P9.1 (#2935) — channels ──
    //
    // Party-scoped, keyed on `app.user_id` like the DM family above, and for
    // the same reason: a channel spans every farm growing a crop or sitting in
    // an oblast, so there is no tenant to key on even in principle.
    //
    // THE DIFFERENCE FROM A CONVERSATION IS THAT A CHANNEL IS PUBLIC.
    // `conversation_select` admits participants only; `channel_select` admits
    // any authenticated caller, because P9.2 cannot suggest a channel nobody
    // can read and nobody joins one they cannot look into. The gate is on
    // POSTING, not on reading — which is why `ChannelPost` has a SELECT arm
    // that is a session-presence check rather than a membership test, and why
    // that is not an oversight.
    //
    // `Channel` itself is NOT here any more: it has no `app_user` write arm at
    // all, so it is a global catalogue with a public read and belongs in the
    // EQUALITY bucket where an added arm is visible (#3014). The four tables
    // below stay, because each of their write arms is genuinely per-person.
    // The caller's OWN row only, and the narrowness is load-bearing for the
    // same reason as `ConversationParticipant`: a policy admitting "every
    // member of a channel I am in" must ask this table whether I am in it,
    // which Postgres refuses with `infinite recursion detected in policy for
    // relation`. `Channel.memberCount` is denormalised BECAUSE of this.
    //
    // Insert is privileged — joining maintains `memberCount` in the same
    // transaction, and a direct insert would leave the count wrong with
    // nothing detecting it.
    [
        'ChannelMembership',
        ['channel_membership_select', 'channel_membership_update',
         'channel_membership_delete'],
    ],
    // `channel_post_insert` is where P9.10's three access rules live in SQL
    // rather than only in a usecase: the author is the session (no forged
    // author), a membership row exists (no non-member), and that row's
    // `bannedAt` is NULL (no banned member).
    [
        'ChannelPost',
        ['channel_post_select', 'channel_post_insert', 'channel_post_update'],
    ],
    // SPLIT per command, exactly as `MessageReaction` above: a reader must be
    // able to SEE a reaction they did not write without being able to DELETE
    // it, and one USING clause would govern both.
    [
        'ChannelPostReaction',
        ['channel_post_reaction_select', 'channel_post_reaction_insert',
         'channel_post_reaction_delete'],
    ],
    // READ-ONLY to `app_user`, and that is the whole point: a mention is a PUSH
    // TRIGGER, so a caller able to insert one could push to any person on the
    // platform without posting anything they would read. Written in the same
    // privileged transaction as the post, where the five-mention cap is counted.
    // P9.3b (#2937) added the INSERT and DELETE arms. P9.1 withheld them on the
    // grounds that a mention is a PUSH TRIGGER — and the arms answer that
    // rather than overriding it: both are bounded to a post the caller
    // AUTHORED, and authoring requires `channel_post_insert` to admit them,
    // which requires an unbanned membership. The cap of five stays in the
    // usecase, because counting rows already inserted for a post is a query
    // against the table being guarded.
    [
        'ChannelPostMention',
        ['channel_post_mention_select', 'channel_post_mention_insert',
         'channel_post_mention_delete'],
    ],
]);

// Models reached ONLY through a platform-admin surface, with RLS that no
// `app_user` session satisfies (P5.1, #1553).
//
// Distinct from `NO_RLS_NOT_APP_USER_MODELS` above, and the difference is the
// point: those have no RLS because no code path reaches them under `app_user`.
// These DO have RLS, forced, and their protection is the absence of a
// permissive policy per command rather than the absence of a caller. The
// distinction matters because `ALTER DEFAULT PRIVILEGES` (migration
// 20260323180000) grants `app_user` SELECT/INSERT/UPDATE/DELETE on every new
// table in `public` automatically — so a new tenantless table is reachable by
// `app_user` the moment it exists, and only RLS refuses.
//
// The value is the EXACT set of policies the table may carry. Set equality,
// not containment: a containment check would pass a table that had gained a
// permissive `app_user` arm, which is the one regression this needs to catch.
const PLATFORM_ONLY_RLS_MODELS: ReadonlyMap<string, readonly string[]> = new Map([
    // The reporter self-read arm is the owner's decision of 2026-10-10 on
    // DECISION 3, and it is SELECT-only: a reporter may read their own notice
    // back, and may not write one directly (an Art 16 notice is submitted
    // through the P5.2 platform surface, which sanitises it; a direct INSERT
    // could forge `reporterUserId` or set any `status`).
    ['ContentReport', ['content_report_reporter_read', 'superuser_bypass']],
    // No arm but the bypass. Moderation internals: the decision, the
    // rationale, `moderatorRef`.
    ['ModerationAction', ['superuser_bypass']],
    // #3095 — platform-admin corrections and additions to the published
    // agronomic calendar. Bypass-only, and deliberately so: the calendar is
    // served by a PERSON-scoped route that holds no tenant context at all, so
    // a tenant-scoped arm could never see an override, and the loader reads
    // them through the privileged client. An `app_user` SELECT arm would be a
    // second, weaker way to reach the same rows.
    //
    // It is also TENANTLESS for a product reason rather than a technical one:
    // the published calendar is global agronomy, identical for every farm in a
    // region, so there is no tenant to scope a correction to. A per-farm
    // override would be a different feature — a farm's own adjusted plan —
    // and must not be confused with correcting a published figure.
    ['AgroCalendarOverride', ['superuser_bypass']],
    // Also bypass-only, and deliberately NOT recipient-readable. DSA Art 17
    // gives the recipient a right to the statement, satisfied by DELIVERY (a
    // push, in their language per P5.4) rather than by read access — and a
    // recipient arm would be row-level, exposing `actionId` and through it the
    // moderation rationale.
    ['StatementOfReasons', ['superuser_bypass']],
    // #3794. Bypass-only: the consent routes write it and the person's own
    // export reads it, both on the privileged path.
    ['AiConsentEvent', ['superuser_bypass']],
    // Also bypass-only, and the one where the EQUALITY check earns its keep:
    // this table is WRITTEN while serving a reporter's request (P5.2), so the
    // temptation to give `app_user` an insert arm is real. The capture runs on
    // the privileged path instead, as the moderation write does.
    ['ReportSnapshot', ['superuser_bypass']],
    // P5.5b (#1596). Bypass-only, and the EQUALITY check matters here for a
    // reason the others do not have: shadow mode means nothing may READ a
    // score on a request path, so an arm added later would not merely widen
    // access — it would be the first step of the exact violation
    // `notice-score-is-shadow-only` exists to prevent. The two controls are
    // the database and source halves of one rule, and neither subsumes the
    // other: a platform-key route runs privileged and would read these rows
    // fine, which is the moderation console the guard is about.
    ['NoticeScore', ['superuser_bypass']],
    // P10.5 (#1201) — referrals. Bypass-only: every read and write is in
    // `usecases/referrals.ts` on the privileged path, keyed on the caller's own
    // id (the inviter's code and counts) or on a code arriving from the
    // anonymous landing beacon. An `app_user` arm would serve nothing — and
    // on `ReferralAttribution` a SELECT arm keyed on the inviter would be the
    // way to learn WHO registered, which the inviter is deliberately never told.
    ['ReferralCode', ['superuser_bypass']],
    // #3741 — ten-minute attempts to add a sign-in provider: hashes and a
    // provider subject. Read only by the privileged path that made them.
    ['SignInLinkAttempt', ['superuser_bypass']],
    // #3881 — Apple's encrypted refresh token while a link waits to be ended.
    // Written on the privileged path and drained by a job.
    ['AppleLinkRevocation', ['superuser_bypass']],
    ['ReferralAttribution', ['superuser_bypass']],
    // §1b — a would-be farm owner's contact details. Written by the anonymous
    // form on the privileged path; read only by the platform console.
    ['ReferralLead', ['superuser_bypass']],
    // The diary kept from an erased farm. Written by the erasure job, read by an
    // operator command; the farm's members are gone, so no arm serves anybody.
    ['FarmDiaryArchive', ['superuser_bypass']],
    // #3762 — deletions noted for the record kept outside the database. Written
    // and read by a job; a session that could write it could make a restore
    // delete somebody.
    ['DeletionLedgerEntry', ['superuser_bypass']],
    // OD21 — company names from the public register. Read on the privileged path
    // (the public number check, a claim), written by an operator command.
    ['RegisteredCompany', ['superuser_bypass']],
    // #3703 — DSA Art 24(3): one count per closed month. Written by a JOB,
    // read by the platform console on the privileged path; it names nobody,
    // so no `app_user` arm has anything to serve.
    ['DsaMonthlyRecipients', ['superuser_bypass']],
    // #3020 — a person-scoped push quiet hours held back, waiting for the
    // 06:00 summary. Bypass-only, and this one is not a moderation internal:
    // it is written by a JOB (`person-push-send`) and drained by a JOB
    // (`person-push-summary`), so no request path reads or writes it and no
    // `app_user` arm has anything to serve.
    //
    // Deliberately NOT given a recipient self-read arm, which is the arm a
    // reader would expect by analogy with `ContentReport` above. Postgres RLS
    // is ROW-level, so such an arm would expose every column of the row — and
    // the thing the subject is entitled to is the PUSH, which they get. An arm
    // here would be a disclosure surface with no feature behind it, and the
    // rows say who contacted whom overnight.
    ['PersonPushDeferral', ['superuser_bypass']],
]);

// Models that are GLOBAL REFERENCE DATA and still carry RLS: readable by any
// AUTHENTICATED caller, writable by nobody holding `app_user`.
//
// ── why this is a bucket of its own, and not one of the two next to it ──
//
// The taxonomy above had a hole on this exact axis. `GLOBAL_BY_DESIGN_MODELS`
// is "global, and therefore NO RLS at all" — the `Unit` / `AgriEvent` /
// `SoilSample` shape. `PLATFORM_ONLY_RLS_MODELS` is "RLS, and no `app_user`
// arm for anything" — the P5.1 moderation tables. A published book is
// neither: every farm may READ it, and nobody may write it.
//
// Filing it under `PARTY_SCOPED_MODELS` was the available option and is the
// wrong one twice over. There is no party — a book belongs to nobody — and
// that check is CONTAINMENT, which cannot see the regression this bucket
// exists for: an added permissive `book_insert` leaves every expected policy
// in place and passes. The check below is set EQUALITY, for
// `PLATFORM_ONLY_RLS_MODELS`'s stated reason — `ALTER DEFAULT PRIVILEGES`
// (migration 20260323180000) grants `app_user` SELECT/INSERT/UPDATE/DELETE on
// every new table in `public`, so the ABSENCE of a policy is the mechanism and
// an EXTRA policy is the failure to look for.
//
// #3014 did that measurement, and it SPLITS the channel family rather than
// moving it. The claim this comment used to make — that `Channel` and
// `ChannelPost` both have `app_user` write arms, so neither could move — is
// true of exactly one of them. Measured against `pg_policy` on the migrated
// database:
//
//   Channel              channel_select, superuser_bypass          → no write arm
//   ChannelMembership    _select, _update, _delete                 → per-person
//   ChannelPost          _select, _insert, _update                 → per-person
//   ChannelPostReaction  _select, _insert, _delete                 → per-person
//   ChannelPostMention   _select, _insert, _delete                 → per-person
//
// So `Channel` moves here and the other four stay party-scoped. It is the
// table that benefits most: nothing could write it and nothing checked that
// it stays that way, while the four below have arms a containment check is
// the right shape for.
const GLOBAL_CATALOGUE_RLS_MODELS: ReadonlyMap<string, readonly string[]> = new Map([
    // #2980 «Вдъхновение». The SELECT arm admits EITHER session variable,
    // which is #1664 avoided rather than rediscovered: a book belongs to
    // nobody, so the only question is whether the caller is authenticated and
    // both runners answer it. `runInUserContext` sets `app.user_id`;
    // `runInTenantContext` sets `app.actor_user_id` and not the other.
    //
    // It also carries `publishedAt IS NOT NULL`, which is a DISCLOSURE
    // boundary and not a display flag: the owner's constraint is that
    // publishing waits for their review of the text, so production holds
    // unpublished rows for a while and a `where` clause is one line somebody
    // deletes while refactoring a list query.
    ['Book', ['book_select', 'superuser_bypass']],
    // The same, asking the PARENT whether it is published. Hiding the book row
    // while serving its text is the whole of the leak rather than half a fix,
    // and that is the one assertion a book-only test would pass over.
    ['BookChapter', ['book_chapter_select', 'superuser_bypass']],
    // #3014 — P9.1's channel directory. A public read and NO write arm:
    // channels are seeded by `dist/seed.mjs channels` and administered, and a
    // caller able to insert one could mint a channel impersonating a crop or
    // an oblast — a «Пшеница» nobody official created.
    //
    // Here rather than party-scoped because the ABSENCE of a write arm is the
    // control, and containment cannot see it being removed: adding a
    // permissive `channel_insert` leaves `channel_select` in place and
    // passes. Equality fails. Mutation-proved by creating exactly that arm on
    // the migrated database, where this bucket's test reported
    // `Channel → policies [channel_insert_probe, channel_select,
    // superuser_bypass], allowed [channel_select, superuser_bypass]`.
    //
    // Worth knowing for the next reader: that proof only has teeth with a
    // database. Without one the suite's checks pass in about a millisecond
    // and `RLS_GUARDRAIL_REQUIRE_DB=1` is what turns a skip into a failure —
    // the 70ms run is the one that means something.
    //
    // `memberCount` is maintained by `joinChannel`/`leaveChannel` through the
    // PRIVILEGED client, which is why no `app_user` arm is needed for the one
    // write a member does perform — see `ChannelMembership` above.
    ['Channel', ['channel_select', 'superuser_bypass']],
]);

// Models that are GLOBAL BY DESIGN — deliberately readable across every
// tenant, so the absence of RLS is a product decision rather than a gap.
//
// This list exists so the next reader finds a DECISION, not an omission. A
// model that simply has no `tenantId` is invisible to this file's inventory;
// without an explicit entry there is no way to tell "considered and exempted"
// from "nobody looked". Adding an entry requires a written reason.
const GLOBAL_BY_DESIGN_MODELS: ReadonlyMap<string, string> = new Map([
    [
        'ExchangeListing',
        'Cross-tenant readability IS the product — a marketplace whose offers ' +
            'only their author can see is not a marketplace. Listings carry no ' +
            'private data by construction: `description` and `sellerDisplayName` ' +
            'are sanitised public plaintext, and a tenant that wants anonymity ' +
            'omits the display name. Write safety is enforced at the usecase ' +
            'layer (ctx.tenantId === listing.sellerTenantId), and the PRIVATE ' +
            'half of the marketplace — ExchangeInquiry — is RLS-protected above.',
    ],
    [
        'PublicFarmProfile',
        'P6.1 — the read model every public `/f/[handle]` page uses. ' +
            'Cross-tenant readability IS the product, the same argument ' +
            'ExchangeListing carries above: a public profile only its own farm ' +
            'can read is not a public profile. Two things make the absence of ' +
            'RLS safe and neither is discipline. (1) The table has NO PII ' +
            'columns: egn, eik, address, municipality and settlement live on ' +
            'FarmProfile and do not exist here, so a projection writer cannot ' +
            'leak them by forgetting an allowlist entry — there is nowhere for ' +
            'the value to land, which is what makes P6.10\u2019s "0 hits" ' +
            'hardening test structurally satisfied for anything read from it. ' +
            '(2) Writes never come from a tenant session: the projection is ' +
            'written by the allowlist path on the global client, so there is no ' +
            'write surface for RLS to constrain. FORCE ROW LEVEL SECURITY is ' +
            'deliberately NOT set either — with no policy to force it would ' +
            'make the table unreadable under app_user, which reads as isolation ' +
            'but would be an outage of the public page.',
    ],
    // The reference catalogues. Every one of these says so in its own schema
    // docblock — "GLOBAL ... NO tenantId ... no RLS: every tenant reads the
    // same shared list" — and is written by a platform-admin surface or a
    // scheduled job, never by a tenant. Listed here so the ratchet can tell
    // "considered and exempted" from "nobody looked"; the reasons are
    // deliberately short because the schema is the long form.
    ['Unit', 'Global unit-of-measure catalogue, seeded by scripts/import-units.ts.'],
    ['AgriEvent', 'Global agri-events catalogue; written only by the PLATFORM_ADMIN_API_KEY surface.'],
    ['Promotion', 'Global supplier-promotions feed, curated by platform support. Lead-gen only.'],
    ['Company', 'Global supplier catalogue behind Promotion; every tenant sees the same suppliers.'],
    ['SupportScheme', 'Government ДФЗ/МЗХ/EC measures — the same facts for every farm.'],
    ['SoilSample', 'Global soil cache keyed by a rounded lat/lon cell; open non-tenant data.'],
    ['CadastreArchive', 'Global cache of a КАИС OpenData settlement archive, keyed by ЕКАТТЕ.'],
    ['CadastreOwner', 'Legal-entity cadastral ownership from КАИС open data. Physical persons are never stored.'],
    ['CadastreParcelPrivateOwners', '#3474 — how many PRIVATE owners a cadastral parcel has, from КАИС open data: a count per parcel, never a person (the extractor counts masked rows in memory and stores the number only). Global like CadastreOwner beside it, written by the same settlement fetch on the global client, and read by every farm\'s parcel page.'],
    [
        'CadastreLookupParcel',
        '#3307 — the lookup-by-identifier index built from a CadastreArchive: identifier, WGS84 ' +
            'outline and land-use code per parcel, nothing else. Global for CadastreArchive\'s reason; ' +
            'written only by the cadastre-lookup-index job.',
    ],
    [
        'CadastreLookupSettlement',
        '#3307 — the per-settlement commit marker of CadastreLookupParcel (ЕКАТТЕ, freshness, ' +
            'count). Inherits that table\'s decision.',
    ],
    [
        'OsmWaterLoad',
        '#3521 — one load of OpenStreetMap surface water (ODbL), from the Geofabrik extract an operator ' +
            'downloads. Open data, the same for every farm; written only by `seed.mjs osm-water`.',
    ],
    [
        'OsmWaterFeature',
        '#3521 — the water lines and areas of an OsmWaterLoad. Inherits that table\'s decision; read by every ' +
            'farm\'s water strips, joined against the farm\'s own RLS-scoped parcel.',
    ],
    [
        'DemTile',
        '#3521 — one 1°×1° tile of the Copernicus GLO-30 elevation model: open data, the same for every ' +
            'farm. Written only by `seed.mjs dem-tiles`.',
    ],
    [
        'DemRaster',
        '#3521 — the 256×256 elevation pieces of a DemTile. Inherits that table\'s decision; read by every ' +
            'farm\'s parcel slope, joined against the farm\'s own RLS-scoped parcel.',
    ],
    [
        'NitrateZoneDesignation',
        '#3525 — one official designation of nitrate vulnerable zones (МОСВ order, source, validity). ' +
            'Public open data, the same for every farm; written only by the operator\'s ' +
            '`seed.mjs nitrate-zones` load.',
    ],
    [
        'NitrateZonePart',
        '#3525 — the subdivided boundary pieces of a NitrateZoneDesignation. Inherits that table\'s ' +
            'decision; read by every farm\'s parcel coverage, joined against the farm\'s own RLS-scoped parcel.',
    ],
    [
        'CadastreSettlementFolder',
        '#3333 — where each settlement\'s folder sits in the public КАИС OpenData tree (ЕКАТТЕ, ' +
            'name, path). Global for CadastreArchive\'s reason; written only by the cadastre-folder-map job.',
    ],
    [
        'CadastreFolderMap',
        '#3333 — the one-row completion marker of CadastreSettlementFolder. Inherits that table\'s decision.',
    ],
    ['MarketPriceSeries', 'Global market-price series — public reference data / k-anonymised aggregate.'],
    ['MarketPricePoint', 'A dated observation on a MarketPriceSeries; inherits the series decision.'],
    ['MarketNewsItem', 'Global agri-news cache aggregated from public feeds.'],
    [
        'CampaignProgressSnapshot',
        '#3173 \u2014 the field campaign\'s progress (harvested shares, sown hectares) from \u041c\u0417\u0425\'s ' +
            'public weekly bulletin. One fact for every farm, like MarketPricePoint: national ' +
            'figures, nothing about any farm or person. Written only by the mzh-prices-pull job.',
    ],
    [
        'SourceDocumentWatch',
        '#3146 \u2014 the registry of EXTERNAL documents this product cites, watched for ' +
            'revision. The same decision as MarketPriceSeries above and for the same reason: a ' +
            'published \u041c\u0417\u0425 bulletin or guide is one fact for every farm, so there is no tenant ' +
            'axis to filter on. It holds a URL, a publisher, a sha256 and two byte counts \u2014 ' +
            'nothing about any farm and nothing about any person. Written only by the daily ' +
            '`source-document-watch` job, never by a tenant request.',
    ],
    [
        'SourceDocumentDiscovery',
        '#3146 \u2014 documents FOUND on \u041c\u0417\u0425\u2019s listing pages. The ' +
            'same decision as SourceDocumentWatch above: a publication is one fact for every ' +
            'farm. It holds a URL, a series, a title, timestamps and (#3308) a model-written ' +
            'one-line summary of the PUBLIC document \u2014 nothing about any farm or person. ' +
            'Written only by the daily `source-document-discovery` job; every farm reads it ' +
            'through `GET /mzh/documents`, which is why it must hold nothing a farm may not see.',
    ],
    [
        'FarmSectorFigure',
        'МЗХ\u2019s yearly counts of Bulgarian farmers (owner, 2026-12-29). One fact for every ' +
            'farm, like CampaignProgressSnapshot: a number, its year and its source, nothing ' +
            'about any farm or person. Written only by the weekly farm-sector-figures job.',
    ],
    [
        'SourceListingRead',
        '#3146 \u2014 which \u041c\u0417\u0425 listing pages discovery has read: a URL and two ' +
            'timestamps, global like SourceDocumentDiscovery above. Nothing about any farm or person.',
    ],
    [
        'PppRegisterImport',
        '#2077 \u2014 one dated upload of the \u0411\u0410\u0411\u0425 register of approved ' +
            'plant-protection products. NATIONAL public reference data: the register is identical ' +
            'for every farm, which is the same decision as MarketPriceSeries above and for the same ' +
            'reason. It carries no tenant column because there is nothing tenant-specific in it \u2014 ' +
            'a dose approved for wheat is approved for wheat everywhere. `importedById` is an OPAQUE ' +
            'id rather than a relation, deliberately: GDPR erasure deletes User rows, and a foreign ' +
            'key would either cascade a national register away with an operator\u2019s account or need ' +
            'registering as an exception in `eraseAccount`.',
    ],
    [
        'PppRegisterEntry',
        'One crop \u00d7 product row of a PppRegisterImport; inherits the import\u2019s decision. ' +
            'NOT READ by the application at all \u2014 the suggestion surface it was built for was ' +
            'retired 2026-10-21 (#2077) and the loader kept. Written solely by the operator ' +
            'upload path and never ' +
            'by a tenant request \u2014 and holds nothing about any farm: a crop name, a product name, ' +
            'a \u0417\u0417\u0420 registration number, pests, a dose range and a quarantine period, all of ' +
            'which are published facts.',
    ],
    ['NewsDerivedEvent', 'AI-derived calendar proposal from a global news item; a deadline is one fact for everyone.'],
]);

/**
 * Models with NO row-level security, protected instead by never being queried
 * as `app_user`.
 *
 * This is a WEAKER protection than a policy and the map is named for the claim
 * so that stays visible: RLS is inert on these tables, and what keeps them safe
 * is that every access path uses the global Prisma client or an explicitly
 * privileged role, so `superuser_bypass`-style reasoning never comes into play.
 * The same basis P1.4 recorded for the null-tenant auth tables.
 *
 * MEASURED 2026-10-02, not assumed. For each model below, every `src/` call
 * site was checked against `runInTenantContext` / `withTenantDb` /
 * `runInUserContext`; none sits inside one. The two apparent hits for `Account`
 * were prose in docblocks — and `src/lib/auth/native/refresh-tokens.ts:25`
 * states outright that "token issue and refresh run OUTSIDE
 * `runInTenantContext` by construction".
 *
 * An entry here is therefore a claim that can GO STALE: the day one of these is
 * read under `runInTenantContext`, it becomes the `InsuranceLead` case — PII
 * reachable by `app_user` with nothing beneath it. That is why the reason
 * records the access shape rather than just saying "internal".
 */
const NO_RLS_NOT_APP_USER_MODELS: ReadonlyMap<string, string> = new Map([
    ['OutboundMessage', '#1769 \u2014 one row per outbound email, keyed by the provider\u2019s message id, so a delivery webhook can undo what the send caused. Written by `sendEmail` and read by `/api/webhooks/resend`, both on the GLOBAL client: tenant context binds `app_user` with `SET LOCAL ROLE` inside a `$transaction` and hands the callback that `tx`, so the global client is a different connection and never carries the role. Verified for the hardest case rather than assumed \u2014 the invite routes call `sendInviteEmail` at route scope, AFTER `createInviteToken` has committed its own context, which is also why the recorder works there at all. The webhook has no tenant to scope by: it self-authenticates by signature and its caller is Resend. Deliberately not tenant-scoped \u2014 password resets and the canary have no tenant, and a nullable `tenantId` on a lookup-by-message-id table invites a query that silently misses them. Holds the recipient DOMAIN only, never the address.'],
    ['User', 'The person. Read via the global client on auth paths; pii-middleware handles the encrypted columns.'],
    ['Account', 'NextAuth OAuth link rows, owned by the adapter. No src/ call site runs under app_user.'],
    ['AuthSession', 'NextAuth adapter session table (@@map "Session"). ZERO src/ references — the adapter owns it.'],
    ['PasswordResetToken', 'Single-purpose reset tokens, claimed by a conditional updateMany on the auth path.'],
    ['VerificationToken', 'Single-purpose verify-email tokens, keyed by identifier rather than by user.'],
    ['EmailVerificationCode', 'Single-purpose 6-digit registration codes (P3.5b), keyed by emailHash rather than by user — and necessarily so: the row exists BEFORE any account is confirmed and before any farm, which is the whole point of verifying the email first. Read and claimed by the public register routes on the global client, exactly as VerificationToken above is; no code path reaches it under a tenant context, and it has no tenantId to scope by.'],
    ['AppleSignInNonce', 'Single-purpose Sign in with Apple nonce claims (P4.2), keyed by the nonce SHA-256 rather than by user — and necessarily so: the row is written to REFUSE a replay before any principal exists, on an unauthenticated route, which is the whole point. It is the VerificationToken / EmailVerificationCode shape exactly: created and claimed by a public auth route on the global client, no tenantId to scope by, and no code path reaches it under a tenant context. It also holds nothing to protect — a SHA-256 of a value Apple already published inside a signed token, and an expiry.'],
    ['Tenant', 'The tenant row itself. Written by platform/org flows; read by slug resolution before any tenant context exists.'],
    ['PlatformAiUsageEvent', 'The PLATFORM\u2019s own AI spend ledger (#1423) \u2014 deliberately NOT the globally-readable kind above. No tenant reads it and none should: it is operational telemetry about what the platform spent on its own jobs, not reference data every farm shares. Written by `field-briefing`, `news-event-extractor` and `support-scheme-extractor` on the GLOBAL Prisma client, because each has no tenant RequestContext to enter with \u2014 which is the same reason they bypass the router and the reason no per-tenant budget could cover them. Read only by the platform cap, which is platform-wide by definition. It holds nothing to protect: a job name, a model id, three token counts and a cost estimate, with no prompt, no response and no tenant reference anywhere.'],
    ['FeatureFlag', 'Platform runtime switches, written only via the X-Platform-Admin-Key console.'],
    ['AccessKey', '#3463 \u2014 the keys that let a NEW account in. Deployment-wide by nature: a key is spent before its holder belongs to any farm, so there is no tenant to scope by. Written and listed only by the platform-tenant admin console and spent by `POST /api/auth/access-key`, both on the global client; no code path reaches it under a tenant context.'],
    ['PasskeyCredential', '#3478 \u2014 the passkeys a person signs in with. Deployment-wide by nature: a sign-in happens before there is a farm to scope by. Read and written only by `usecases/passkeys.ts` on the global client, always keyed on the person (`/api/account/passkeys/**` for the owner, the sign-in routes by credential id); no code path reaches it under a tenant context. It holds no secret \u2014 `publicKey` is the PUBLIC half.'],
    ['PasskeyChallenge', '#3478 \u2014 single-use, five-minute WebAuthn challenges. A sign-in challenge exists before any principal does, on an unauthenticated route \u2014 the AppleSignInNonce shape exactly: created and consumed (by DELETE) on the global client, no tenantId to scope by.'],
    ['FeatureFlagCohortMember', 'Cohort membership behind those flags; same platform-admin-only write path.'],
    ['OrgAuditLog', 'Org-layer audit rows. Append-only, read by org APIs on the privileged path.'],
    ['OrgDashboardWidget', 'Org dashboard layout, written by org APIs on the privileged path.'],
    ['OrgInvite', 'Org invitations, resolved by token on a public path that runs as the global client.'],
    ['PlatformAuditLog', 'Platform-level audit chain (P1.9). Written only by the platform-admin surfaces on the privileged role; append-only at the DB via platform_audit_log_immutable. app_user holds SELECT/INSERT as defence in depth but no code path reads it under a tenant context.'],
]);

// ═══════════════════════════════════════════════════════════════════
// P1.7 — EVERY model is classified, derived from the DMMF.
// ═══════════════════════════════════════════════════════════════════
//
// The gap this closes, in the words of this file's own earlier comment: "a
// model that simply has no `tenantId` is invisible to this file's inventory".
// The inventory was built from `TENANT_SCOPED_MODELS`, which is DMMF-derived
// but filtered to models WITH a `tenantId` — so the 32 models without one were
// outside it, and the three manual maps covered 5 of those 32. `InsuranceLead`
// is what the other 27 looked like.
//
// Measured on 2026-10-02: 120 models, 88 with a `tenantId`, 32 without.
//
// `dbName ?? name` is NOT optional. `AuthSession` is `@@map("Session")`, and a
// probe of mine that queried `pg_class.relname` using MODEL names reported it
// as having no table at all — a false absence that looked exactly like a
// missing migration. Any check here that crosses from the DMMF to the database
// has to resolve the table name the same way.
const ALL_MODELS: readonly string[] = Prisma.dmmf.datamodel.models
    .map((m) => m.name)
    .sort();

/** model -> the table it actually lives in. */
const TABLE_OF: ReadonlyMap<string, string> = new Map(
    Prisma.dmmf.datamodel.models.map((m) => [m.name, m.dbName ?? m.name]),
);

const CLASSIFIED: ReadonlyMap<string, string> = new Map([
    ...[...TENANT_SCOPED_MODELS].map((m) => [m, 'tenant-scoped'] as const),
    ...[...ORG_SCOPED_MODELS.keys()].map((m) => [m, 'org-scoped'] as const),
    ...[...CROSS_TENANT_SCOPED_MODELS.keys()].map((m) => [m, 'cross-tenant-fk'] as const),
    ...[...PARTY_SCOPED_MODELS.keys()].map((m) => [m, 'party-scoped'] as const),
    ...[...PLATFORM_ONLY_RLS_MODELS.keys()].map((m) => [m, 'platform-only-rls'] as const),
    ...[...GLOBAL_CATALOGUE_RLS_MODELS.keys()].map((m) => [m, 'global-catalogue-rls'] as const),
    ...[...GLOBAL_BY_DESIGN_MODELS.keys()].map((m) => [m, 'global-by-design'] as const),
    ...[...NO_RLS_NOT_APP_USER_MODELS.keys()].map((m) => [m, 'no-rls-not-app-user'] as const),
]);

describe('Guardrail: every model is classified (no database required)', () => {
    it('reports the population, so a zero would be visible', () => {
        // A broken DMMF read would otherwise make every assertion below pass
        // over an empty set.
        expect(ALL_MODELS.length).toBeGreaterThanOrEqual(100);
        expect(TENANT_SCOPED_MODELS.size).toBeGreaterThanOrEqual(60);
    });

    it('EVERY model carries a classification', () => {
        const unclassified = ALL_MODELS.filter((m) => !CLASSIFIED.has(m));
        if (unclassified.length > 0) {
            throw new Error(
                `${unclassified.length} model(s) have no access classification:\n  ` +
                    unclassified.join('\n  ') +
                    `\n\nAdd each to exactly ONE map in this file with a written reason. ` +
                    `A model with no \`tenantId\` is invisible to the tenant inventory, which ` +
                    `is how InsuranceLead held one farm's PII readable by app_user with no ` +
                    `policy beneath it. The classification is how "considered and exempted" ` +
                    `is told from "nobody looked".`,
            );
        }
    });

    it('no model is classified TWICE', () => {
        // Two buckets means two different claims about one table, and the
        // weaker one is the one that silently wins.
        const seen = new Map<string, string[]>();
        const add = (m: string, cls: string): void => {
            seen.set(m, [...(seen.get(m) ?? []), cls]);
        };
        for (const m of TENANT_SCOPED_MODELS) add(m, 'tenant-scoped');
        for (const m of ORG_SCOPED_MODELS.keys()) add(m, 'org-scoped');
        for (const m of CROSS_TENANT_SCOPED_MODELS.keys()) add(m, 'cross-tenant-fk');
        for (const m of PARTY_SCOPED_MODELS.keys()) add(m, 'party-scoped');
        for (const m of PLATFORM_ONLY_RLS_MODELS.keys()) add(m, 'platform-only-rls');
        for (const m of GLOBAL_CATALOGUE_RLS_MODELS.keys()) add(m, 'global-catalogue-rls');
        for (const m of GLOBAL_BY_DESIGN_MODELS.keys()) add(m, 'global-by-design');
        for (const m of NO_RLS_NOT_APP_USER_MODELS.keys()) add(m, 'no-rls-not-app-user');
        const dupes = [...seen].filter(([, v]) => v.length > 1);
        expect(dupes.map(([m, v]) => `${m}: ${v.join(' + ')}`)).toEqual([]);
    });

    it('every classification names a model that EXISTS', () => {
        // The stale half. A renamed or deleted model leaves an entry that reads
        // as coverage and protects nothing.
        const ghosts = [...CLASSIFIED.keys()].filter((m) => !ALL_MODELS.includes(m));
        expect(ghosts).toEqual([]);
    });

    it('the no-RLS and global buckets hold nothing with a tenantId', () => {
        // Consistency between the bucket and the schema: a model WITH a
        // `tenantId` belongs on the tenant axis, and putting it here would
        // exempt a tenant-scoped table from the ratchet by misfiling it.
        const withTenantId = new Set(
            Prisma.dmmf.datamodel.models
                .filter((m) => m.fields.some((f) => f.name === 'tenantId'))
                .map((m) => m.name),
        );
        const misfiled = [
            ...GLOBAL_BY_DESIGN_MODELS.keys(),
            ...NO_RLS_NOT_APP_USER_MODELS.keys(),
        ].filter((m) => withTenantId.has(m));
        expect(misfiled).toEqual([]);
    });

    it('every reason is a real sentence, not a placeholder', () => {
        for (const [model, reason] of [
            ...GLOBAL_BY_DESIGN_MODELS,
            ...NO_RLS_NOT_APP_USER_MODELS,
        ]) {
            expect(reason.length).toBeGreaterThan(40);
            expect(ALL_MODELS).toContain(model);
        }
    });

    it('TABLE_OF resolves @@map, and at least one model actually needs it', () => {
        // The positive control for the mapping rule above. If no model were
        // mapped, `dbName ?? name` would be untested and the next person could
        // simplify it away.
        const mapped = [...TABLE_OF].filter(([m, t]) => m !== t);
        expect(mapped.length).toBeGreaterThan(0);
        expect(TABLE_OF.get('AuthSession')).toBe('Session');
    });
});

// ═══════════════════════════════════════════════════════════════════
// Execution visibility — always runs, with or without a database.
// ═══════════════════════════════════════════════════════════════════

/**
 * Opt-in escalation. Any environment that GUARANTEES a migrated
 * Postgres (CI, a release gate, a pre-deploy smoke) can set
 * `RLS_GUARDRAIL_REQUIRE_DB=1` to turn "the RLS assertions did not
 * run" into a red build instead of a warning.
 */
const RLS_REQUIRE_DB = process.env.RLS_GUARDRAIL_REQUIRE_DB === '1';

/** Strip any credentials before the URL is written to the log. */
function redactDbUrl(url: string): string {
    return url.replace(/\/\/[^@/]*@/, '//***@');
}

const NOT_VERIFIED_BANNER = [
    '',
    '═══════════════════════════════════════════════════════════════════',
    '  RLS COVERAGE GUARDRAIL: NOT VERIFIED IN THIS RUN',
    '═══════════════════════════════════════════════════════════════════',
    '  No database was reachable, so every pg_policies assertion in',
    '  tests/guardrails/rls-coverage.test.ts was SKIPPED. Row-level',
    '  security coverage is UNKNOWN — a green result for this file does',
    '  NOT mean the tenant-scoped tables are protected.',
    '',
    `  Probed: ${redactDbUrl(DB_URL)}`,
    '',
    '  To actually verify RLS:',
    '    docker-compose up -d',
    '    npx prisma migrate deploy',
    '    npx jest tests/guardrails/rls-coverage.test.ts',
    '',
    '  To make non-execution a hard failure (environments that',
    '  guarantee a database):',
    '    RLS_GUARDRAIL_REQUIRE_DB=1 npx jest tests/guardrails/rls-coverage.test.ts',
    '═══════════════════════════════════════════════════════════════════',
    '',
].join('\n');

describe('Guardrail: RLS coverage — execution status', () => {
    test(
        DB_AVAILABLE
            ? 'database reachable — the DB-backed RLS assertions EXECUTED'
            : 'database UNREACHABLE — the DB-backed RLS assertions DID NOT RUN (RLS is NOT VERIFIED)',
        () => {
            // Sanity: the probe still resolves to something this gate can
            // read. If `DB_AVAILABLE` ever stops being a boolean, the gate
            // below starts making a truthiness decision instead of an
            // availability one — and the skip can go quiet again.
            expect(typeof DB_AVAILABLE).toBe('boolean');

            if (DB_AVAILABLE) return;

            if (RLS_REQUIRE_DB) {
                throw new Error(
                    NOT_VERIFIED_BANNER +
                        '\nRLS_GUARDRAIL_REQUIRE_DB=1 is set, so a run that could ' +
                        'not verify RLS is a failure rather than a warning.',
                );
            }

            // Not a failure — the suite is DB-backed by design and CI
            // supplies the database. The banner is the signal: it makes a
            // non-executing check visible to whoever is reading the run.
            console.warn(NOT_VERIFIED_BANNER);
        },
    );
});

// ═══════════════════════════════════════════════════════════════════
// Static inventory checks — no database required.
// ═══════════════════════════════════════════════════════════════════
//
// These two assertions read only `TENANT_SCOPED_MODELS` /
// `ORG_SCOPED_MODELS`, both resolved from the Prisma DMMF at import
// time. They sat inside the DB-gated block purely by proximity, which
// meant they stopped running whenever the database was unreachable —
// two more checks that "passed" by not executing. They belong here.

describe('Guardrail: RLS inventory (no database required)', () => {
    test('guardrail inventory size is in the expected range', () => {
        // Defence against the inventory collapsing to zero (e.g. if the
        // DMMF enumeration breaks or TENANT_SCOPED_MODELS becomes empty).
        // At the time of writing, the schema has 65 direct + 7 ownership-
        // chained = 72 tenant-scoped models. Allow for growth and
        // occasional deprecations by asserting a reasonable floor.
        expect(TENANT_SCOPED_MODELS.size).toBeGreaterThanOrEqual(60);
    });

    test('org-scoped and tenant-scoped sets are disjoint', () => {
        // Two different isolation axes — a model being on both lists
        // would mean its policies are keyed on both `app.tenant_id`
        // AND `app.user_id`, which Postgres OR's together permissively
        // and weakens the guarantee of either. If a future model
        // legitimately needs both axes, that's a deliberate hybrid
        // design and should land its own policy strategy + test.
        const overlap: string[] = [];
        for (const model of ORG_SCOPED_MODELS.keys()) {
            if (TENANT_SCOPED_MODELS.has(model)) {
                overlap.push(model);
            }
        }
        if (overlap.length > 0) {
            throw new Error(
                `Isolation-axis overlap — ${overlap.length} model(s) appear in ` +
                    `BOTH ORG_SCOPED_MODELS and TENANT_SCOPED_MODELS:\n  ` +
                    overlap.join('\n  ') +
                    `\n\nThis is almost certainly an accident — the two axes are ` +
                    `keyed on different session variables (app.user_id vs ` +
                    `app.tenant_id) and combining them via Postgres's permissive ` +
                    `OR weakens both. Pick one axis per model.`,
            );
        }
    });
});

// ═══════════════════════════════════════════════════════════════════
// DB-backed assertions — gated on the availability probe.
// ═══════════════════════════════════════════════════════════════════

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const DB_SUITE_NAME = DB_AVAILABLE
    ? 'Guardrail: RLS coverage (pg_policies ↔ schema) — VERIFIED against a live database'
    : 'Guardrail: RLS coverage (pg_policies ↔ schema) — NOT VERIFIED (no database reachable)';

describeFn(DB_SUITE_NAME, () => {
    let prisma: PrismaClient;
    let policies: Array<{
        tablename: string;
        policyname: string;
        cmd: string;
        // `qual` is the USING expression; `with_check` is the
        // WITH CHECK expression. Both come back as raw SQL strings or
        // null when the clause was omitted at CREATE POLICY time. We
        // lift them out of pg_catalog so the SINGLE_POLICY_EXCEPTIONS
        // sanity check can verify the asymmetric shape is real, not
        // just that the policy name exists.
        qual: string | null;
        with_check: string | null;
    }>;
    let forcedTables: Set<string>;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();

        policies = await prisma.$queryRawUnsafe<typeof policies>(`
            SELECT tablename, policyname, cmd, qual, with_check
            FROM pg_policies
            WHERE schemaname = 'public'
        `);

        const forced = await prisma.$queryRawUnsafe<
            Array<{ tablename: string }>
        >(`
            SELECT c.relname AS tablename
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relkind = 'r'
              AND c.relforcerowsecurity = true
        `);
        forcedTables = new Set(forced.map((r) => r.tablename));
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    function policiesFor(table: string): string[] {
        return policies
            .filter((p) => p.tablename === table)
            .map((p) => p.policyname);
    }

    test('every tenant-scoped model has a tenant_isolation policy', () => {
        const missing: string[] = [];
        for (const model of TENANT_SCOPED_MODELS) {
            const names = policiesFor(model);
            if (!names.includes('tenant_isolation')) {
                missing.push(model);
            }
        }

        if (missing.length > 0) {
            throw new Error(
                `RLS coverage gap — ${missing.length} tenant-scoped model(s) lack a ` +
                    `'tenant_isolation' policy. Ship a migration that adds ` +
                    `'CREATE POLICY tenant_isolation' for each:\n  ` +
                    missing.join('\n  ') +
                    `\n\nSee prisma/migrations/20260422180000_enable_rls_coverage/migration.sql ` +
                    `for the canonical policy shape.`
            );
        }
    });

    test('every tenant-scoped model has a superuser_bypass policy', () => {
        const missing: string[] = [];
        for (const model of TENANT_SCOPED_MODELS) {
            const names = policiesFor(model);
            if (!names.includes('superuser_bypass')) {
                missing.push(model);
            }
        }

        if (missing.length > 0) {
            throw new Error(
                `Superuser bypass gap — ${missing.length} tenant-scoped model(s) lack a ` +
                    `'superuser_bypass' policy. Without it, migrations and seeds ` +
                    `will be blocked by FORCE ROW LEVEL SECURITY. Ship a ` +
                    `migration adding:\n  ` +
                    missing.map((m) => `'${m}'`).join(', ') +
                    `\n\nCanonical: superuser_bypass USING (current_setting('role') != 'app_user')`
            );
        }
    });

    test('every tenant-scoped model has FORCE ROW LEVEL SECURITY enabled', () => {
        const missing: string[] = [];
        for (const model of TENANT_SCOPED_MODELS) {
            if (!forcedTables.has(model)) {
                missing.push(model);
            }
        }

        if (missing.length > 0) {
            throw new Error(
                `FORCE RLS gap — ${missing.length} tenant-scoped model(s) are not ` +
                    `FORCING ROW LEVEL SECURITY. Without FORCE, the table owner ` +
                    `(postgres) bypasses RLS policies unconditionally — which ` +
                    `defeats the superuser_bypass role-switching design. ` +
                    `Ship a migration adding:\n  ` +
                    missing.map((m) => `ALTER TABLE "${m}" FORCE ROW LEVEL SECURITY;`).join('\n  ')
            );
        }
    });

    test('tenant-scoped tables with direct tenantId also carry tenant_isolation_insert', () => {
        // Class-A direct-scoped tables have a dedicated INSERT policy.
        // Class-E ownership-chained tables use a single permissive
        // policy with USING + WITH CHECK; they legitimately lack a
        // separate _insert policy. We only require it for tables that
        // also have a Prisma-level `tenantId` scalar.
        //
        // KNOWN EXCEPTIONS — tables that intentionally use the single-
        // policy form (USING + WITH CHECK on one policy). These tables
        // have asymmetric USING vs WITH CHECK semantics where a split
        // INSERT policy would leak via permissive-OR (see
        // prisma/migrations/20260422180000_enable_rls_coverage comments).
        const SINGLE_POLICY_EXCEPTIONS = new Set<string>([
            // Nullable tenantId — USING permissive on NULL, WITH CHECK strict.
            'IntegrationWebhookEvent',
            // Epic D.1 — `UserSession` follows the same nullable-tenant
            // pattern: USING (tenantId IS NULL OR own) lets the
            // operational sign-in flow read pre-resolution rows;
            // WITH CHECK (own) keeps writes strictly own-tenant.
            // A split tenant_isolation_insert FOR INSERT WITH CHECK
            // would be a permissive sibling that re-introduces the
            // cross-tenant UPDATE leak documented in the migration.
            'UserSession',
            // Native bearer auth — `NativeRefreshToken` hangs off
            // `UserSession` and inherits its nullable tenantId (a mint
            // can precede tenant resolution). Same asymmetric single
            // policy: USING (tenantId IS NULL OR own), WITH CHECK (own).
            // A split INSERT policy would let an app_user-bound session
            // re-point a LIVE refresh token at another tenant — the
            // permissive-OR leak, on a credential table.
            'NativeRefreshToken',
            // Native OAuth handoff — `NativeAuthCode` hangs off `UserSession`
            // and inherits its nullable tenantId. Same asymmetric single
            // policy: a split INSERT policy would let an app_user-bound
            // session re-point a LIVE authorization code at another tenant.
            'NativeAuthCode',
            // feat/ai-rag — `KnowledgeChunk` has a NULLABLE tenantId:
            // NULL = the GLOBAL licensed catalog (KCC / FAIR-Forward QA /
            // EU/USDA organic), readable by every tenant; non-null =
            // tenant-private RAG chunks. Same asymmetric single-policy
            // form as UserSession — USING (tenantId IS NULL OR own)
            // WITH CHECK (own). A split tenant_isolation_insert policy
            // would be a permissive sibling letting app_user re-tenant a
            // NULL GLOBAL row. See migration 20260619100000_ai_rag_pgvector.
            'KnowledgeChunk',
            // W5 (final task) — `KnowledgeArticle` / `KnowledgeArticleVersion`
            // gained NULLABLE tenantId: NULL = GLOBAL, platform-authored
            // content (e.g. the satellite-imagery guide), readable by every
            // tenant; non-null = tenant-private, unchanged. Same asymmetric
            // single-policy form as KnowledgeChunk/UserSession — a split
            // tenant_isolation_insert policy would let app_user re-tenant a
            // GLOBAL row. `KnowledgeAcknowledgement` is DELIBERATELY NOT
            // listed here — it stays NOT NULL tenantId on the canonical
            // split-policy pair (see migration
            // 20260809130000_knowledge_global_articles for why an
            // acknowledgement can never attach to a GLOBAL article).
            'KnowledgeArticle',
            'KnowledgeArticleVersion',
        ]);

        /*
         * READ-ONLY TO `app_user` — a direct-tenantId table whose ONLY
         * `app_user` arm is a SELECT, because every write belongs to a
         * privileged job.
         *
         * This is a third shape, and neither list next door can express it.
         * `SINGLE_POLICY_EXCEPTIONS` means "one policy carrying both USING and
         * WITH CHECK, because a split pair would leak through permissive-OR" —
         * a statement about a NULLABLE tenant column, which these tables do not
         * have; filing a table here under that name would be a false reason
         * rather than a documented one. And the rule above cannot simply be
         * relaxed, because for most tables the missing INSERT arm IS the
         * defect it names.
         *
         * What makes the absence SAFE here is the direction of the failure.
         * `ALTER DEFAULT PRIVILEGES` (migration 20260323180000) grants
         * `app_user` full DML on every new table in `public`, so a policy is
         * the only control — and with NO permissive INSERT policy an insert is
         * REFUSED outright (42501) rather than admitted unchecked. So the
         * table is strictly TIGHTER than the canonical split pair, not looser:
         * the pair would let a farm's own member write rows for their own
         * tenant, and that is what these tables must not allow.
         *
         * `MachineAreaState` is the measured case. It stores one verdict per
         * machine — `outside`, and the fix it was computed from — and
         * `machine-area-alert` pushes only on a false → true crossing. A
         * tenant member able to INSERT or UPDATE their own farm's row could
         * therefore write `outside: true` ahead of a real departure and
         * SILENCE the alert for that machine, with nothing failing and no
         * trace: the job would read a prior verdict that says the machine is
         * already away and conclude there is nothing new to report. Its five
         * siblings in #2948 (`MachineTracker`, `MachinePosition`,
         * `WorkedParcel`, `MachineWorkedDay`, `MachineGeofenceState`) carry
         * the canonical pair, and the asymmetry is deliberate rather than an
         * oversight: those hold OBSERVATIONS, where a forged row is visible
         * in the data a farmer reads, while this one holds the state an ALERT
         * is suppressed by.
         *
         * The exemption is self-enforcing — the block below asserts each
         * member has no non-SELECT arm at all, so adding `tenant_isolation_insert`
         * to one of these tables fails HERE instead of quietly passing the
         * rule it was exempted from.
         */
        const READ_ONLY_FOR_APP_USER = new Set<string>(['MachineAreaState']);

        const { Prisma } = require('@prisma/client');
        const directScoped = new Set<string>(
            Prisma.dmmf.datamodel.models
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .filter((m: any) => m.fields.some((f: any) => f.name === 'tenantId'))
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                .map((m: any) => m.name)
        );

        const missing: string[] = [];
        for (const model of directScoped) {
            if (SINGLE_POLICY_EXCEPTIONS.has(model)) continue;
            if (READ_ONLY_FOR_APP_USER.has(model)) continue;
            const names = policiesFor(model);
            if (!names.includes('tenant_isolation_insert')) {
                missing.push(model);
            }
        }

        if (missing.length > 0) {
            throw new Error(
                `INSERT-protection gap — ${missing.length} direct-tenantId model(s) ` +
                    `have no 'tenant_isolation_insert' FOR INSERT WITH CHECK policy. ` +
                    `Without it, a tenant running under app_user could insert a row ` +
                    `carrying another tenant's id. Ship a migration adding:\n  ` +
                    missing.join('\n  ') +
                    `\n\nIf this model legitimately uses the single-policy form ` +
                    `(USING + WITH CHECK on one policy, for asymmetric semantics), ` +
                    `add it to SINGLE_POLICY_EXCEPTIONS in this test. If every ` +
                    `write is a privileged job's and \`app_user\` may only READ, ` +
                    `add it to READ_ONLY_FOR_APP_USER instead — and read that ` +
                    `comment first, because the two reasons are not ` +
                    `interchangeable.`
            );
        }

        /*
         * The READ_ONLY_FOR_APP_USER half, asserted rather than trusted.
         *
         * Every policy on such a table is either `superuser_bypass` or a
         * SELECT arm. `pg_policies.cmd` is `ALL` for a policy declared without
         * `FOR`, so this also refuses a `tenant_isolation` that was widened
         * from `FOR SELECT` to a bare `USING (...)` — which is the likelier
         * regression than a new `_insert` policy, since it is one deleted
         * keyword and it reads as a simplification.
         *
         * The denominator is printed because this set is small and the
         * assertion passes vacuously over an empty one.
         */
        const readOnlyOffenders: string[] = [];
        for (const model of READ_ONLY_FOR_APP_USER) {
            const table = TABLE_OF.get(model) ?? model;
            const own = policies.filter((p) => p.tablename === table);
            expect(own.length).toBeGreaterThan(0);
            for (const p of own) {
                if (p.policyname === 'superuser_bypass') continue;
                if (p.cmd !== 'SELECT') {
                    readOnlyOffenders.push(`${model}.${p.policyname} (cmd=${p.cmd})`);
                }
            }
        }
        console.log(
            `[rls-read-only-arm] ${READ_ONLY_FOR_APP_USER.size} table(s) asserted ` +
                `to carry no app_user write arm`
        );
        if (readOnlyOffenders.length > 0) {
            throw new Error(
                `READ_ONLY_FOR_APP_USER violated — ${readOnlyOffenders.length} ` +
                    `policy(ies) on a table listed as read-only to \`app_user\` ` +
                    `admit something other than SELECT:\n  ` +
                    readOnlyOffenders.join('\n  ') +
                    `\n\nEither drop the arm, or remove the table from ` +
                    `READ_ONLY_FOR_APP_USER and give it the canonical ` +
                    `tenant_isolation + tenant_isolation_insert pair.`
            );
        }

        // Sanity check — the exceptions list must still exist as
        // tenant-scoped tables AND each one's `tenant_isolation`
        // policy must actually carry BOTH a USING (qual) and a
        // WITH CHECK clause. That is the entire reason the table is
        // exempt from the split-policy rule; if a future migration
        // "simplifies" the policy back to USING-only or WITH CHECK-
        // only, the asymmetric-semantics guarantee evaporates and the
        // exception is no longer load-bearing.
        for (const exception of SINGLE_POLICY_EXCEPTIONS) {
            expect(TENANT_SCOPED_MODELS.has(exception)).toBe(true);

            const isolation = policies.find(
                (p) =>
                    p.tablename === exception &&
                    p.policyname === 'tenant_isolation',
            );
            expect(isolation).toBeDefined();
            if (!isolation) continue;

            // Both clauses must be non-null — that's what makes the
            // single-policy form safer than a permissive split.
            if (!isolation.qual || !isolation.with_check) {
                throw new Error(
                    `Single-policy exception '${exception}' lost its asymmetric ` +
                        `USING + WITH CHECK shape — qual=${JSON.stringify(isolation.qual)} ` +
                        `with_check=${JSON.stringify(isolation.with_check)}.\n\n` +
                        `Either restore the policy to the canonical form\n` +
                        `  CREATE POLICY tenant_isolation ON "${exception}"\n` +
                        `      USING (... permissive read filter ...)\n` +
                        `      WITH CHECK (... strict write filter ...);\n` +
                        `or remove '${exception}' from SINGLE_POLICY_EXCEPTIONS in ` +
                        `tests/guardrails/rls-coverage.test.ts and add the dedicated ` +
                        `tenant_isolation_insert policy via a new migration.`,
                );
            }
        }
    });

    test('no tenant-scoped table carries the deprecated allow_all policy', () => {
        // `allow_all` was the USING(true) WITH CHECK(true) stopgap for
        // ownership-chained tables before they got EXISTS policies. It's
        // zero isolation. The coverage migration dropped them; this test
        // stops them from sneaking back via a clumsy merge.
        const violators = policies.filter((p) => p.policyname === 'allow_all');
        if (violators.length > 0) {
            throw new Error(
                `allow_all policies detected — these provide ZERO tenant ` +
                    `isolation and must be replaced with EXISTS-based policies:\n  ` +
                    violators.map((p) => `${p.tablename}.${p.policyname}`).join('\n  ')
            );
        }
    });

    // ─── Epic O-1 — organization-layer RLS ─────────────────────────

    test('every org-scoped model has its named isolation policy', () => {
        const missing: Array<{ model: string; policy: string }> = [];
        for (const [model, expectedPolicy] of ORG_SCOPED_MODELS) {
            const names = policiesFor(model);
            if (!names.includes(expectedPolicy)) {
                missing.push({ model, policy: expectedPolicy });
            }
        }
        if (missing.length > 0) {
            throw new Error(
                `Org-layer RLS gap — ${missing.length} org-scoped model(s) lack ` +
                    `their isolation policy. Ship/restore the relevant CREATE ` +
                    `POLICY in prisma/migrations/20260426060000_add_organization_layer_rls:\n  ` +
                    missing
                        .map((m) => `${m.model} → policy '${m.policy}'`)
                        .join('\n  '),
            );
        }
    });

    test('every cross-tenant model has its named isolation policy + bypass + FORCE', () => {
        // The three properties together are what make the table safe; asserting
        // only the policy name would pass a table whose RLS was never ENABLEd.
        const problems: string[] = [];
        for (const [model, expectedPolicy] of CROSS_TENANT_SCOPED_MODELS) {
            const names = policiesFor(model);
            if (!names.includes(expectedPolicy)) {
                problems.push(`${model} → missing policy '${expectedPolicy}'`);
            }
            if (!names.includes('superuser_bypass')) {
                problems.push(`${model} → missing 'superuser_bypass'`);
            }
            if (!forcedTables.has(model)) {
                problems.push(`${model} → FORCE ROW LEVEL SECURITY not enabled`);
            }
        }
        if (problems.length > 0) {
            throw new Error(
                `Cross-tenant RLS gap — a table holding one tenant's PII on a ` +
                    `non-tenantId axis is unprotected. Restore the relevant ` +
                    `statements in prisma/migrations/` +
                    `20260721090000_promotion_lead_consent_rls:\n  ` +
                    problems.join('\n  '),
            );
        }
    });

    test('every party-scoped model carries ALL its named policies + bypass + FORCE', () => {
        // P1.7. The Exchange trio keys its RLS on the PAIR of parties to a
        // conversation, not on one tenant, so it sits on neither the tenantId
        // axis nor the single-column cross-tenant axis — and was therefore
        // classified nowhere before this.
        //
        // A LIST per model rather than one name, because `ExchangeBlock`'s
        // policies are per-command. That split is deliberate and load-bearing:
        // the blocked party must be able to READ the row that refuses them —
        // a refusal they cannot see cannot refuse them — but must not be able
        // to DELETE it, and a single USING clause would have governed DELETE
        // too and let a blocked tenant unblock itself. So asserting "has some
        // policy" would pass a table that had lost exactly the asymmetry.
        const problems: string[] = [];
        for (const [model, expected] of PARTY_SCOPED_MODELS) {
            const names = policiesFor(model);
            for (const policy of expected) {
                if (!names.includes(policy)) {
                    problems.push(`${model} → missing policy '${policy}'`);
                }
            }
            if (!names.includes('superuser_bypass')) {
                problems.push(`${model} → missing 'superuser_bypass'`);
            }
            if (!forcedTables.has(model)) {
                problems.push(`${model} → FORCE ROW LEVEL SECURITY not enabled`);
            }
        }
        if (problems.length > 0) {
            throw new Error(
                `Party-scoped RLS gap — a table holding a private buyer↔seller ` +
                    `conversation is unprotected, or has lost the per-command ` +
                    `asymmetry that stops a blocked tenant unblocking itself:\n  ` +
                    problems.join('\n  '),
            );
        }
    });

    test('platform-only models carry EXACTLY the policies they are allowed', () => {
        // Set EQUALITY, not containment — and that is the whole value of this
        // test over the party-scoped one above.
        //
        // These tables are protected by the ABSENCE of a permissive policy for
        // a command, not by the presence of a restrictive one. A containment
        // check ("the policies I expect are present") therefore cannot see the
        // regression that matters: someone adding a permissive `app_user` arm
        // leaves every expected policy in place and passes. Equality fails.
        //
        // The reason the absence is the mechanism is `ALTER DEFAULT
        // PRIVILEGES` in migration 20260323180000 — `app_user` is granted
        // SELECT/INSERT/UPDATE/DELETE on every new table in `public`
        // automatically, so a tenantless table is reachable the moment it is
        // created and RLS is the only refusal.
        const problems: string[] = [];
        for (const [model, allowed] of PLATFORM_ONLY_RLS_MODELS) {
            const names = policiesFor(model).sort();
            const want = [...allowed].sort();
            if (names.join('|') !== want.join('|')) {
                problems.push(
                    `${model} → policies [${names.join(', ')}], allowed [${want.join(', ')}]`,
                );
            }
            if (!names.includes('superuser_bypass')) {
                problems.push(`${model} → missing 'superuser_bypass'`);
            }
            if (!forcedTables.has(model)) {
                problems.push(`${model} → FORCE ROW LEVEL SECURITY not enabled`);
            }
        }
        if (problems.length > 0) {
            throw new Error(
                `Platform-only RLS drift (P5.1, #1553):\n  ` +
                    problems.join('\n  ') +
                    `\n\nThese tables are reached ONLY through a platform-admin-key ` +
                    `surface. Every role in the enum is tenant-scoped, so a tenant ` +
                    `permission would let an ADMIN of any one farm read every other ` +
                    `farm's reports.\n\nAn EXTRA policy is the failure to look for: it ` +
                    `is how an app_user arm gets added without any expected policy ` +
                    `going missing. If a new arm is genuinely wanted, add it to ` +
                    `PLATFORM_ONLY_RLS_MODELS in the same diff as the migration, with ` +
                    `the reason — and for ContentReport note that RLS is ROW-level, so ` +
                    `a new arm exposes every column of the matched row.`,
            );
        }
    });

    test('global catalogue models carry EXACTLY a read arm and the bypass', () => {
        // Set EQUALITY, like the platform-only test above and for the same
        // reason: these tables are protected by the ABSENCE of a permissive
        // write policy, so a containment check cannot see an added
        // `book_insert` — every expected policy stays in place and it passes.
        //
        // The denominator is printed because this bucket is small and new: a
        // map that silently emptied would make this test pass over nothing,
        // which is the shape `a-gate-narrow-enough-to-always-pass` is about.
        console.log(
            `[rls-global-catalogue] models=${GLOBAL_CATALOGUE_RLS_MODELS.size}`,
        );
        expect(GLOBAL_CATALOGUE_RLS_MODELS.size).toBeGreaterThan(0);

        const problems: string[] = [];
        for (const [model, allowed] of GLOBAL_CATALOGUE_RLS_MODELS) {
            const names = policiesFor(model).sort();
            const want = [...allowed].sort();
            if (names.join('|') !== want.join('|')) {
                problems.push(
                    `${model} → policies [${names.join(', ')}], allowed [${want.join(', ')}]`,
                );
            }
            if (!forcedTables.has(model)) {
                problems.push(`${model} → FORCE ROW LEVEL SECURITY not enabled`);
            }
        }
        if (problems.length > 0) {
            throw new Error(
                `Global-catalogue RLS drift (#2980):\n  `
                    + problems.join('\n  ')
                    + `\n\nThese tables hold reference data every farm reads the same copy `
                    + `of, and nobody may write through a session. An EXTRA policy is the `
                    + `failure to look for — `
                    + `\`ALTER DEFAULT PRIVILEGES\` already grants app_user every command on `
                    + `a new public table, so the absence of a policy IS the refusal. If a `
                    + `new arm is genuinely wanted, add it here in the same diff as the `
                    + `migration, with the reason.`,
            );
        }
    });

    test('global-by-design models are exempt on purpose, and still exempt', () => {
        // Two directions, both load-bearing.
        //
        // A written reason, because an entry without one is indistinguishable
        // from an omission — which is the whole failure this list exists to
        // prevent.
        //
        // And a check that the exemption is still TRUE: if someone later adds
        // RLS to one of these, the entry is stale and saying "global by
        // design" about a protected table misleads the next reader in the
        // opposite direction. Delete the entry in the same diff.
        const problems: string[] = [];
        for (const [model, reason] of GLOBAL_BY_DESIGN_MODELS) {
            if (!reason || reason.trim().length < 40) {
                problems.push(`${model} → exemption needs a written reason`);
            }
            const names = policiesFor(model).filter((n) => n !== 'superuser_bypass');
            if (names.length > 0) {
                problems.push(
                    `${model} → listed as global-by-design but now carries ` +
                        `policies [${names.join(', ')}] — the exemption is stale, remove it`,
                );
            }
            if (CROSS_TENANT_SCOPED_MODELS.has(model)) {
                problems.push(`${model} → cannot be both global-by-design and cross-tenant scoped`);
            }
        }
        if (problems.length > 0) {
            throw new Error(`Global-by-design exemption drift:\n  ${problems.join('\n  ')}`);
        }
    });

    test('cross-tenant isolation is symmetric — USING and WITH CHECK both strict', () => {
        // `inquirerTenantId` is NOT NULL, so unlike the nullable-tenantId
        // exceptions above there is no permissive-read case. A policy with a
        // USING clause but no WITH CHECK would let a session write a row
        // belonging to another tenant.
        for (const [model] of CROSS_TENANT_SCOPED_MODELS) {
            const row = policies.find(
                (p) => p.tablename === model && p.policyname !== 'superuser_bypass',
            );
            expect(row).toBeDefined();
            expect(row!.qual).toBeTruthy();
            expect(row!.with_check).toBeTruthy();
            expect(row!.qual).toContain('inquirerTenantId');
            expect(row!.with_check).toContain('inquirerTenantId');
        }
    });

    test('every org-scoped model has a superuser_bypass policy', () => {
        const missing: string[] = [];
        for (const model of ORG_SCOPED_MODELS.keys()) {
            const names = policiesFor(model);
            if (!names.includes('superuser_bypass')) {
                missing.push(model);
            }
        }
        if (missing.length > 0) {
            throw new Error(
                `Org-layer superuser_bypass gap — ${missing.length} model(s) lack ` +
                    `'superuser_bypass'. Without it, the org-create API, auto-` +
                    `provisioning service, seeds, and migrations are blocked by ` +
                    `FORCE ROW LEVEL SECURITY. Add to each:\n  ` +
                    missing.map((m) => `'${m}'`).join(', ') +
                    `\n\nCanonical: superuser_bypass USING (current_setting('role') != 'app_user')`,
            );
        }
    });

    test('every org-scoped model has FORCE ROW LEVEL SECURITY enabled', () => {
        const missing: string[] = [];
        for (const model of ORG_SCOPED_MODELS.keys()) {
            if (!forcedTables.has(model)) {
                missing.push(model);
            }
        }
        if (missing.length > 0) {
            throw new Error(
                `Org-layer FORCE RLS gap — ${missing.length} org-scoped table(s) ` +
                    `aren't FORCING RLS. Without FORCE, the table owner ` +
                    `(postgres) bypasses RLS unconditionally and the bypass-by-` +
                    `role design collapses. Ship:\n  ` +
                    missing
                        .map((m) => `ALTER TABLE "${m}" FORCE ROW LEVEL SECURITY;`)
                        .join('\n  '),
            );
        }
    });

    test('every org-scoped policy materialised by migration is reproducible from rls-setup.sql', () => {
        // Live-DB cross-check that complements the static-file ratchet
        // below. If pg_policies says the org policy exists but rls-
        // setup.sql doesn't define it, an operator reset (apply
        // migrations + replay rls-setup.sql) ends up in a divergent
        // state from a migration-only reset. Both paths must converge.
        const setupSqlPath = path.resolve(
            __dirname,
            '..',
            '..',
            'prisma',
            'rls-setup.sql',
        );
        const setup = fs.readFileSync(setupSqlPath, 'utf-8');

        const drifted: Array<{ model: string; policy: string }> = [];
        for (const [model, expectedPolicy] of ORG_SCOPED_MODELS) {
            const inDb = policies.some(
                (p) =>
                    p.tablename === model && p.policyname === expectedPolicy,
            );
            const re = new RegExp(
                `CREATE\\s+POLICY\\s+${expectedPolicy}\\s+ON\\s+"${model}"`,
                'i',
            );
            const inSetup = re.test(setup);
            // Drift is "DB has it but the canonical replay file doesn't"
            // — the dangerous direction. A setup-only definition that
            // never made it into a migration is caught by the prior
            // missing-policy test.
            if (inDb && !inSetup) {
                drifted.push({ model, policy: expectedPolicy });
            }
        }
        if (drifted.length > 0) {
            throw new Error(
                `Canonical replay drift — ${drifted.length} org-layer ` +
                    `policy(ies) exist in pg_policies but are NOT defined in ` +
                    `prisma/rls-setup.sql:\n  ` +
                    drifted
                        .map(
                            (d) =>
                                `${d.model}.${d.policy} → add CREATE POLICY ${d.policy} ON "${d.model}" to section 4b of prisma/rls-setup.sql`,
                        )
                        .join('\n  ') +
                    `\n\nWhy this matters: an operator who runs ` +
                    `prisma/rls-setup.sql against a fresh schema (or against ` +
                    `a partially-reset DB during repair) ends up without ` +
                    `these policies. The migration applies them on ` +
                    `'migrate reset', but rls-setup.sql is also a canonical ` +
                    `replay tool — both paths must produce the same end state.`,
            );
        }
    });

    test('ORG_SCOPED_MODELS sanity: every named policy actually carries a USING clause', () => {
        // Defence-in-depth — if a "simplification" PR drops the USING
        // clause from an org-isolation policy and replaces it with
        // USING(true), the named-policy presence assertion above still
        // passes but the isolation property is gone. Assert non-null
        // qual on every named org policy so that path is closed.
        const broken: Array<{ model: string; policy: string }> = [];
        for (const [model, expectedPolicy] of ORG_SCOPED_MODELS) {
            const row = policies.find(
                (p) => p.tablename === model && p.policyname === expectedPolicy,
            );
            if (!row) continue; // missing-policy is caught by the prior test
            if (!row.qual || row.qual.trim() === 'true') {
                broken.push({ model, policy: expectedPolicy });
            }
        }
        if (broken.length > 0) {
            throw new Error(
                `Org-layer USING-clause gap — ${broken.length} policy(ies) lost ` +
                    `their isolation predicate (USING null or true):\n  ` +
                    broken
                        .map((b) => `${b.model}.${b.policy}`)
                        .join('\n  ') +
                    `\n\nRestore the canonical EXISTS / userId predicate from ` +
                    `prisma/migrations/20260426060000_add_organization_layer_rls.`,
            );
        }
    });
});

// ═══════════════════════════════════════════════════════════════════
// Static-file ratchet — runs without a live DB.
// ═══════════════════════════════════════════════════════════════════
//
// Closes the loophole the DB-backed tests above leave open: a
// developer can run all the migrations against a long-lived dev DB,
// silently delete a CREATE POLICY from prisma/rls-setup.sql, and
// every DB-backed assertion still passes (because pg_policies still
// has the row from the earlier migration apply). The drift only
// surfaces the next time someone bootstraps a fresh environment.
//
// Two surfaces protected (both pure file scans, no Postgres required):
//   1. prisma/rls-setup.sql                  — canonical replay/repair tool
//   2. prisma/migrations/**/migration.sql    — canonical apply path used
//                                              by `prisma migrate reset`
//
// Scope intentionally narrowed to the Epic O-1 organization layer
// (the regression class this guardrail was strengthened to catch).
// Tenant-layer drift between rls-setup.sql and the per-feature
// migrations is a known, separate housekeeping item — see follow-up
// in docs/implementation-notes (rls-setup.sql is no longer wired into
// any script; the migrations are the load-bearing apply path).

interface PolicyExpectation {
    model: string;
    policy: string;
}

function readAllMigrationSql(): string {
    const root = path.resolve(__dirname, '..', '..', 'prisma', 'migrations');
    const out: string[] = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const sql = path.join(root, entry.name, 'migration.sql');
        if (fs.existsSync(sql)) out.push(fs.readFileSync(sql, 'utf-8'));
    }
    return out.join('\n');
}

function hasCreatePolicy(haystack: string, expected: PolicyExpectation): boolean {
    const re = new RegExp(
        `CREATE\\s+POLICY\\s+${expected.policy}\\s+ON\\s+"${expected.model}"`,
        'i',
    );
    return re.test(haystack);
}

function hasForceRls(haystack: string, model: string): boolean {
    const re = new RegExp(
        `ALTER\\s+TABLE\\s+"${model}"\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`,
        'i',
    );
    return re.test(haystack);
}

describe('Guardrail: org-layer canonical RLS setup is drift-free', () => {
    it('control: hasForceRls distinguishes a table that has FORCE RLS from one that does not', () => {
        // The consumer is `if (!hasForceRls(setupSql, model)) missing.push(model)`.
        // EVERY container type is truthy in JS, so a `hasForceRls` that stops
        // matching and returns `{}`, `[]`, `new Set()` or `new Map()` reports
        // that every model already has FORCE ROW LEVEL SECURITY, `missing`
        // stays empty, and this RLS guardrail passes having verified nothing.
        // `selector-teeth` (#971) confirmed it survives all four.
        const withForce = 'ALTER TABLE "Parcel" FORCE ROW LEVEL SECURITY;';
        expect(hasForceRls(withForce, 'Parcel')).toBe(true);
        // The negative half is the one that matters: a table WITHOUT the
        // statement must not be reported as covered.
        expect(hasForceRls(withForce, 'Tenant')).toBe(false);
        expect(hasForceRls('ALTER TABLE "Parcel" ENABLE ROW LEVEL SECURITY;', 'Parcel')).toBe(false);
    });

    it('control: redactDbUrl actually removes the credentials', () => {
        // Not a coverage hole — it only shapes a log banner, and every gut
        // the tool tried made it emit LESS. It is pinned because the failure
        // that matters runs the other way: this repository is public, its CI
        // logs are public, and a redactor that stops redacting writes the
        // database password into them. That is a leak, not a flaky test.
        const redacted = redactDbUrl('postgresql://user:hunter2@db.example.com:5432/app');
        expect(redacted).not.toContain('hunter2');
        expect(redacted).not.toContain('user:');
        expect(redacted).toContain('//***@');
        // A URL with no credentials must survive intact, or the banner stops
        // naming which database was probed.
        expect(redactDbUrl('postgresql://db.example.com:5432/app')).toBe(
            'postgresql://db.example.com:5432/app',
        );
    });

    const setupPath = path.resolve(
        __dirname,
        '..',
        '..',
        'prisma',
        'rls-setup.sql',
    );

    let setupSql: string;
    let migrationsSql: string;

    beforeAll(() => {
        setupSql = fs.readFileSync(setupPath, 'utf-8');
        migrationsSql = readAllMigrationSql();
    });

    test('every ORG_SCOPED_MODELS entry has a CREATE POLICY in prisma/rls-setup.sql', () => {
        const missing: PolicyExpectation[] = [];
        for (const [model, policy] of ORG_SCOPED_MODELS) {
            if (!hasCreatePolicy(setupSql, { model, policy })) {
                missing.push({ model, policy });
            }
        }
        if (missing.length > 0) {
            throw new Error(
                `Canonical setup gap — ${missing.length} org-layer policy ` +
                    `definition(s) missing from prisma/rls-setup.sql:\n  ` +
                    missing
                        .map(
                            (m) =>
                                `CREATE POLICY ${m.policy} ON "${m.model}"`,
                        )
                        .join('\n  ') +
                    `\n\nFix: add the missing CREATE POLICY block(s) to ` +
                    `prisma/rls-setup.sql section 4b ("Organization layer ` +
                    `— user-scoped"). Mirror the canonical migration ` +
                    `20260426060000_add_organization_layer_rls verbatim and ` +
                    `keep the DROP POLICY IF EXISTS guard so the script ` +
                    `stays idempotent.\n\n` +
                    `Why this matters: prisma/rls-setup.sql is the canonical ` +
                    `replay/repair tool. An operator who applies it against ` +
                    `a non-migrated DB must end up with the same RLS state ` +
                    `as 'prisma migrate reset'. Both paths must converge.`,
            );
        }
    });

    test('every ORG_SCOPED_MODELS table is set to FORCE ROW LEVEL SECURITY in prisma/rls-setup.sql', () => {
        const missing: string[] = [];
        for (const model of ORG_SCOPED_MODELS.keys()) {
            if (!hasForceRls(setupSql, model)) missing.push(model);
        }
        if (missing.length > 0) {
            throw new Error(
                `Canonical setup gap — ${missing.length} org-layer table(s) ` +
                    `not set to FORCE ROW LEVEL SECURITY in prisma/rls-setup.sql:\n  ` +
                    missing
                        .map(
                            (m) =>
                                `ALTER TABLE "${m}" FORCE ROW LEVEL SECURITY;`,
                        )
                        .join('\n  ') +
                    `\n\nWithout FORCE, the postgres role bypasses RLS ` +
                    `unconditionally and the bypass-by-role design (which ` +
                    `relies on FORCE + a superuser_bypass policy keyed on ` +
                    `current_setting('role')) collapses.`,
            );
        }
    });

    test('every ORG_SCOPED_MODELS policy is also created by at least one migration', () => {
        // Reproducibility check — `prisma migrate reset` applies only
        // migrations, never rls-setup.sql. A canonical policy that
        // exists ONLY in rls-setup.sql vanishes on every fresh reset
        // until somebody runs the setup script by hand.
        const missing: PolicyExpectation[] = [];
        for (const [model, policy] of ORG_SCOPED_MODELS) {
            if (!hasCreatePolicy(migrationsSql, { model, policy })) {
                missing.push({ model, policy });
            }
        }
        if (missing.length > 0) {
            throw new Error(
                `Reset-path gap — ${missing.length} org-layer policy(ies) ` +
                    `defined in prisma/rls-setup.sql but missing from every ` +
                    `migration in prisma/migrations:\n  ` +
                    missing
                        .map(
                            (m) =>
                                `CREATE POLICY ${m.policy} ON "${m.model}"`,
                        )
                        .join('\n  ') +
                    `\n\nA canonical policy only in rls-setup.sql is invisible ` +
                    `to 'prisma migrate reset' and to any environment that ` +
                    `bootstraps from migrations alone. Ship a migration that ` +
                    `creates each missing policy.`,
            );
        }
    });

    test('mutation regression — removing org_isolation from rls-setup.sql is detected', () => {
        // Proves the static-file detector actually works on a known-bad
        // input. Without this, a future "simplification" of the regex
        // could quietly break detection while every assertion above
        // still passes vacuously against a clean repo.
        const removed = setupSql.replace(
            /CREATE\s+POLICY\s+org_isolation\s+ON\s+"Organization"[\s\S]*?\);/i,
            '-- removed for regression test',
        );
        expect(removed).not.toBe(setupSql); // sanity — the source had it
        expect(
            hasCreatePolicy(removed, {
                model: 'Organization',
                policy: 'org_isolation',
            }),
        ).toBe(false);
    });
});
