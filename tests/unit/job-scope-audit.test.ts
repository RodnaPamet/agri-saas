/**
 * Scheduled Job Scope Audit — Cross-Job Tenant Isolation Guard
 *
 * This test suite acts as a structural guard to ensure every scheduled
 * job's executor properly propagates tenantId from payload to the
 * underlying service function. If a new job is added without tenant
 * scoping, these tests catch it.
 *
 * Tests verify:
 * 1. Every job payload with tenantId passes it through the executor
 * 2. The executor-registry wiring does not silently drop tenantId
 * 3. Known tenant-scoped services accept tenantId in their API signatures
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';

import { blankNonCode } from '../helpers/blank-non-code';

// ═════════════════════════════════════════════════════════════════════
// 1. Executor Registry — tenantId propagation audit
// ═════════════════════════════════════════════════════════════════════

describe('Executor Registry — tenantId propagation audit', () => {
    const registryPath = resolve(__dirname, '../../src/app-layer/jobs/executor-registry.ts');
    const registrySource = blankNonCode(readFileSync(registryPath, 'utf8'));

    /**
     * Extract each executor registration block and verify that if the
     * payload type has tenantId, the executor references payload.tenantId.
     */
    test('no executor silently ignores payload.tenantId', () => {
        // Walk register(...) blocks via brace-counting — a non-greedy
        // regex stops at the first inner `});` and misses outer body
        // content for executors with nested closures (e.g.
        // evidence-import passing an async progress callback to
        // runEvidenceImport). The tenantId reference may appear AFTER
        // the inner closure (in the result/payload), so we need the
        // full body, not just the prefix up to the first `}));`.
        const openerRe =
            /executorRegistry\.register\('([^']+)',\s*async\s*\(([^)]*)\)\s*=>\s*\{/g;
        const violations: string[] = [];

        let opener: RegExpExecArray | null;
        while ((opener = openerRe.exec(registrySource)) !== null) {
            const jobName = opener[1];
            const paramName = opener[2].trim();
            const start = opener.index + opener[0].length;
            let depth = 1;
            let i = start;
            while (i < registrySource.length && depth > 0) {
                const ch = registrySource[i];
                if (ch === '{') depth++;
                else if (ch === '}') depth--;
                i++;
            }
            const body = registrySource.slice(start, i - 1);

            // Skip jobs that don't need tenantId in the executor: health-check,
            // sync-pull, and the global cron sweeps that scan every tenant and
            // scope each query by the row's own tenantId internally.
            // sharepoint-delta-sync-dispatch is a global fan-out (SP-3): it scans
            // every enabled connection across tenants and enqueues a per-connection
            // (tenant-scoped) sharepoint-delta-sync job that does reference tenantId.
            // exchange-expiry-sweep is a GLOBAL sweep: the Exchange tables carry
            // no tenantId (cross-tenant marketplace), so there is no payload
            // tenant axis — each transition's audit row is scoped by the row's
            // own sellerTenantId internally.
            // market-prices-pull writes GLOBAL, tenant-agnostic price cache
            // tables (no tenantId, like SoilSample) + reads global Exchange
            // listings — no tenant axis by design.
            // market-news-pull writes the GLOBAL, tenant-agnostic MarketNewsItem
            // cache (no tenantId, like MarketPriceSeries) from public RSS feeds —
            // no tenant axis by design.
            // support-scheme-extraction is the WEEKLY sibling of the above: same
            // GLOBAL policy-news input, writing the GLOBAL SupportScheme table (a
            // national ДФЗ measure is the same fact for every tenant). No tenant
            // axis by design — a tenantId on this payload would be meaningless.
            // news-event-extraction (calendar roadmap PR 3) reads the GLOBAL
            // policy-news slice of MarketNewsItem and writes GLOBAL
            // NewsDerivedEvent rows — no tenantId on either model, same shape
            // as market-news-pull above.
            // referral-lead-retention sweeps ReferralLead, which is TENANTLESS
            // (a would-be farmer has no farm yet), decided from createdAt alone.
            // insurance-lead-retention sweeps InsuranceLead for the same reason
            // as promotion-lead-retention below: CROSS-tenant (inquirerTenantId),
            // decided from createdAt alone, the encrypted message never read.
            // promotion-lead-retention sweeps PromotionLead, which is CROSS-tenant
            // (keyed on inquirerTenantId, not tenantId) and must be swept in one
            // pass: no single tenant context can see every tenant's leads. It
            // decides purely from createdAt / deletedAt and never reads the
            // encrypted message, so it needs neither a tenant axis nor a DEK.
            // Row-level isolation is still enforced — it runs as a non-app_user
            // role and passes promotion_lead_inquirer_isolation's superuser_bypass.
            // process-outbox drains the mail queue for EVERY tenant in one pass,
            // which is the only shape that delivers: the outbox is written by
            // whichever tenant's request enqueued it, and a per-tenant sweep
            // would need a schedule per tenant to reach them all. The tenant
            // axis is not absent, it is PER ROW — `processOutbox` reads
            // `row.tenantId` to resolve that tenant's notification settings and
            // sender identity before each send, so isolation is enforced at the
            // row rather than at the payload.
            // zero-success-route-check folds per-ROUTE request-outcome
            // counters. The tenant slug is deliberately collapsed out of the
            // route label (`/api/t/:tenantSlug/...`) for metric cardinality,
            // so the counters carry no tenant axis to scope by — and a client
            // sending a body the server will never accept is broken for every
            // tenant that runs it, not for one.
            // unverified-account-sweep (P3.5e) is IDENTITY-level: it deletes
            // `User` rows that never verified their email, and such an account
            // has NO farm — that absence is the selection criterion itself. A
            // tenantId here would be contradictory, not merely unused, since
            // any account holding a tenant is explicitly spared.
            // statement-dispatch (P5.4b) delivers DSA Art 17 statements, which are
            // addressed to a PERSON and not to a farm. `StatementOfReasons` carries
            // no tenantId by design — that is why `NotificationOutbox`, whose
            // tenantId is non-nullable, could not be the outbox for it — and the
            // recipient may hold no farm or several, so resolving one would invent
            // a tenant for a person-scoped legal obligation.
            // notice-triage-alert (P5.8) mails the PLATFORM contact point about
            // notices awaiting triage. A notice belongs to no farm — the
            // table is tenantless — and the recipient is a role mailbox from
            // `DSA_CONTACT_EMAIL`, not a tenant's compliance address.
            // referral-lead-alert (P10.5 §1b) mails PLATFORM staff about
            // referral leads. A lead is a person with no farm — the table is
            // tenantless by ruling — and the recipients are the platform
            // tenant's staff, resolved inside the job, not a tenant payload.
            // account-erasure-sweep (P5.6b) erases an ACCOUNT, which belongs to
            // a person rather than to a farm — and the person may hold several
            // farms or none. A tenantId would be contradictory rather than
            // merely unused: the erasure spans every tenant the person ever
            // dealt with, which is why it runs on the privileged client.
            // farm-erasure-sweep selects the deleted farms itself; a tenantId
            // in its payload would be a way to ask for one farm's erasure.
            // farm-media-retention (#3806) covers every farm by the age of each
            // image; the farm is on the row.
            // deletion-ledger (#3762) records deletions of accounts, messages
            // and posts, none of which belongs to a farm.
            // embed-chunks-sweep picks the farms that have chunks without a
            // vector, then runs embed-chunks inside each one's own context.
            // notice-score (P5.5b) shadow-scores DSA notices, which are
            // person-scoped: the signed-in report path runs `runInUserContext`
            // and sets NO tenant, and the anonymous Art 16 path has no user at
            // all. `ContentReport` and `NoticeScore` both carry no tenantId, so
            // there is no tenant axis to scope by — and inventing one would
            // charge an arbitrary farm for platform moderation work.
            // document-retention-sweep (#2495 step 5) purges expired farm
            // documents in one pass. CROSS-tenant by design: the deadline is a
            // per-document day key and `@@index([expiresOn, purgedAt])`
            // deliberately does not lead with tenantId, because retention is a
            // platform duty rather than a tenant action. The tenant axis is PER
            // ROW — each document carries its own tenantId, which the job reads
            // for its log lines — so a payload tenantId would be a narrower
            // claim than the job makes, and a per-tenant schedule would need one
            // schedule per farm to reach them all.
            // usage-event-retention (#493) deletes usage events past their
            // 90-day life. CROSS-tenant by design, for document-retention-sweep's
            // reason exactly: the deadline is a per-row `receivedAt` and the
            // queue is `receivedAt < cutoff`, which names no tenant by
            // construction. The tenant axis is PER ROW — each event carries its
            // own tenantId — so a payload tenantId would be a NARROWER claim
            // than the job makes, and a per-tenant schedule would need one
            // schedule per farm to reach them all.
            // memory-extract (#2671) sweeps ENDED assistant conversations across
            // every farm. The tenant axis is PER ROW — each conversation carries
            // its own tenantId, and the turn read runs under
            // runInTenantContext with THAT value, so a conversation's turns are
            // only ever decrypted in their own farm's context. A payload
            // tenantId would be a NARROWER claim than the job makes and would
            // leave every other farm's conversations unextracted. The profile it
            // writes has no tenantId at all, by the owner's "one memory per
            // person, across farms" decision.
            // channel-auto-hide (P9.3d) hides a CHANNEL POST once three
            // verified farms have reported it. Channels are tenantless by
            // design (P9.1's five models carry no tenantId) and so is
            // `ContentReport`, so there is no tenant axis to scope by. A farm
            // does appear — «verified» is a property of the REPORTER's farm —
            // but per ROW and on the reporting side, never as the subject's
            // owner, so a payload tenantId would name the wrong party. It is
            // also a NARROWER claim than the job makes: the sweep is every
            // channel on the platform, and charging one arbitrary farm for
            // platform moderation work is the `notice-score` reason exactly.
            // zarnoborsa-pull (#3081) ingests a price feed. `MarketPriceSeries`
            // is a GLOBAL catalogue with no `tenantId` at all, so there is no
            // tenant for this job to have forgotten — the same position as
            // `market-prices-pull`, which has read the EC feed since it
            // shipped.
            //
            // mzh-prices-pull (#3136) writes those same two tables from МЗХ's
            // weekly «Оперативен анализ», so it holds the identical position:
            // a global catalogue, no tenant axis, nothing forgotten. It is the
            // fourth entry here for the same reason, which is why the reason
            // is stated once and referred to rather than restated.
            //
            // channel-digest (#2941) sends P9.7's opt-in 07:15 recap. Carries
            // no tenantId for `channel-cards`' reason — a channel has no
            // farm — and the job is addressed to a PERSON rather than to a
            // farm's members, so there is no tenant for it to have forgotten.
            //
            // channel-cards (#2938) generates P9.4's daily cards. A CHANNEL
            // has no tenant at all — the five P9.1 models carry none, because
            // a channel is shared across every farm — so there is no tenantId
            // to propagate and a resolved one would be invented.
            // channel-push-trailing (owner ruling 2026-12-21) is the end of a
            // channel push window: one person, one channel, no farm.
            // person-push-summary (#3020) is the 06:00 drain for the pushes
            // quiet hours held back from a PERSON. Person-scoped for its
            // producer's reason exactly: the rows it reads carry no tenant,
            // because `PersonPushDeferral` has none — a channel mention and a
            // direct message belong to somebody who may have no farm or
            // several.
            // person-push-send (#2987) delivers a channel mention, a channel
            // reply or a direct message to one person's devices. Tenantless
            // for the strongest reason on this list: the subject has no farm,
            // because P9.1's five channel tables and P8.1's four DM tables
            // carry no tenantId at all. A payload tenantId would not be a
            // narrower claim — it would be a FABRICATED one, since the only
            // candidate is an arbitrary membership of the recipient's, which
            // is P5.4a's invent-a-tenant mistake. It would also pick wrong:
            // PushSubscription is one row per (tenant, user, endpoint) and the
            // registration route is tenant-scoped, so a person in three farms
            // may hold a row under only one of them. The axis this job scopes
            // by is the RECIPIENT, and every query under `person-push-devices`
            // filters userId to that one person.
            // source-document-watch (#3146) hashes the documents the agro
            // calendar CITES and flags one that changed. Tenantless for
            // `mzh-prices-pull`'s reason one step further out: the subject is
            // a PUBLISHED DOCUMENT, so `SourceDocumentWatch` carries no
            // tenantId because a revised МЗХ bulletin is one fact for every
            // farm. The job's population comes from the committed calendar
            // dataset rather than from any farm's rows, so there is no tenant
            // it could have forgotten and a payload one would be invented.
            // cadastre-lookup-index (#3307) builds the GLOBAL lookup index of
            // one settlement from its КАИС OpenData archive. Tenantless for
            // `source-document-watch`'s reason: the subject is a published
            // archive, one fact for every farm, and `CadastreLookupParcel` /
            // `CadastreLookupSettlement` carry no tenantId, like
            // `CadastreArchive`. The payload is the ЕКАТТЕ alone; the lookup
            // that queued it may be any farm's, and the index it writes serves
            // them all, so a payload tenantId would name a party the job has
            // nothing to do with.
            // cadastre-owners-fetch fills the GLOBAL `CadastreOwner` register
            // of one settlement, on the same terms.
            // cadastre-folder-map (#3333) records where each settlement's
            // folder sits in the same public portal — `CadastreSettlementFolder`
            // and `CadastreFolderMap` are global for the same reason, and the
            // payload is empty: the walk covers the whole country.
            // dem-tile-sync (#3549) writes the GLOBAL elevation catalogue
            // (`DemTile` / `DemRaster`, no tenantId) for every farm's fields at
            // once — `cadastre-lookup-index`'s position: one published dataset,
            // no farm to have forgotten.
            // notice-outcome-dispatch (#3848) tells the PERSON who filed a DSA
            // notice what was decided — `ContentReport` has no tenantId.
            // farm-sector-figures refreshes МЗХ's yearly counts of farmers in
            // the GLOBAL `FarmSectorFigure`: a published number has no farm.
            if (['farm-sector-figures', 'notice-outcome-dispatch', 'dem-tile-sync', 'cadastre-lookup-index', 'cadastre-owners-fetch', 'cadastre-folder-map', 'person-push-send', 'person-push-summary', 'channel-push-trailing', 'personal-data-retention', 'channel-cards', 'channel-digest', 'zarnoborsa-pull', 'mzh-prices-pull', 'source-document-watch', 'source-document-discovery', 'channel-auto-hide', 'usage-event-retention', 'machine-position-sweep', 'health-check', 'sync-pull', 'sharepoint-delta-sync-dispatch', 'sharepoint-subscription-renew', 'risk-appetite-monitor', 'risk-snapshot', 'report-delivery', 'exchange-expiry-sweep', 'market-prices-pull', 'market-prices-barchart', 'market-news-pull', 'news-event-extraction', 'support-scheme-extraction', 'promotion-lead-retention', 'insurance-lead-retention', 'referral-lead-retention', 'dsa-recipient-count', 'dsa-record-retention', 'process-outbox', 'zero-success-route-check', 'unverified-account-sweep', 'mail-canary', 'statement-dispatch', 'notice-score', 'account-erasure-sweep', 'farm-erasure-sweep', 'farm-media-retention', 'deletion-ledger', 'embed-chunks-sweep', 'notice-triage-alert', 'referral-lead-alert', 'launch-rollback-guard', 'document-retention-sweep', 'document-drive-copy-sweep', 'memory-extract'].includes(jobName)) continue;

            // If the parameter is named _payload, it means tenantId is being ignored
            if (paramName.startsWith('_')) {
                violations.push(
                    `${jobName}: parameter named "${paramName}" — tenantId is likely ignored`
                );
                continue;
            }

            // The body should reference payload.tenantId somewhere
            if (!body.includes('tenantId')) {
                violations.push(
                    `${jobName}: executor body does not reference tenantId`
                );
            }
        }

        expect(violations).toEqual([]);
    });

    /**
     * Verify that no executor uses _payload (underscore-prefixed = unused).
     * This was the exact pattern that caused the policy-review-reminder bug.
     */
    test('no executor uses _payload (unused parameter pattern)', () => {
        const underscorePattern = /executorRegistry\.register\('[^']+',\s*async\s*\(_payload\)/g;
        const matches = registrySource.match(underscorePattern) || [];
        expect(matches).toEqual([]);
    });
});

// ═════════════════════════════════════════════════════════════════════
// 2. Service API — tenantId acceptance audit
// ═════════════════════════════════════════════════════════════════════

// GRC teardown phase 2 removed `src/app-layer/services/vendor-renewals.ts`
// and `src/app-layer/jobs/policyReviewReminder.ts` with the Vendor-renewal
// and policy-review jobs. The bound they carried is NOT dropped — it is
// RE-POINTED at the scanners that survive, so the original bug (a service
// that silently widens from one tenant to every tenant) is still caught.
//
// The re-pointed form is also stronger than what it replaces: instead of
// "at least N tenantFilter spreads" it DERIVES the expected count from the
// file's own `findMany` calls, so a new unscoped scanner fails immediately
// rather than sliding under a hand-written floor.
describe('Service API — tenantId acceptance audit', () => {
    const services = [
        { name: 'deadline-monitor', path: 'src/app-layer/jobs/deadline-monitor.ts' },
        { name: 'evidence-expiry-monitor', path: 'src/app-layer/jobs/evidence-expiry-monitor.ts' },
        { name: 'task-due-notification', path: 'src/app-layer/jobs/task-due-notification.ts' },
    ];

    for (const svc of services) {
        test(`${svc.name} accepts tenantId in its options API`, () => {
            const source = blankNonCode(readFileSync(resolve(__dirname, '../../', svc.path), 'utf8'));
            // An optional `tenantId?: string` on the options type is what makes
            // the job addressable to one tenant at all.
            expect(source).toMatch(/tenantId\?:\s*string/);
        });

        test(`${svc.name} applies tenantId to EVERY query it issues`, () => {
            const source = blankNonCode(readFileSync(resolve(__dirname, '../../', svc.path), 'utf8'));

            // Measured on the post-teardown sources (2026-08-12):
            //   deadline-monitor       3 findMany / 3 `if (tenantId)`
            //   evidence-expiry-monitor 3 findMany / 3 `if (tenantId)`
            //   task-due-notification   1 findMany / 1 `if (tenantId)`
            // Derived rather than hardcoded: adding a scanner without a
            // tenant gate breaks the equality on the next run.
            const queries = (source.match(/\.findMany\(/g) || []).length;
            const tenantGates = (source.match(/if\s*\(tenantId\)/g) || []).length;

            expect(queries).toBeGreaterThan(0);
            expect(tenantGates).toBe(queries);
        });
    }
});

// ═════════════════════════════════════════════════════════════════════
// 3. Schedule definitions — no tenant-scoped job runs without tenantId
// ═════════════════════════════════════════════════════════════════════

describe('Schedule definitions — scope clarity', () => {
    test('scheduled jobs with empty defaultPayload are system-wide by design', () => {
        // This is a documentation guard — all scheduled cron jobs run without
        // tenantId, which means they are system-wide. This is intentional.
        // Tenant-scoped execution only happens via notification-dispatch or
        // direct executor calls with a specific tenantId.
        const schedulesPath = resolve(__dirname, '../../src/app-layer/jobs/schedules.ts');
        const source = blankNonCode(readFileSync(schedulesPath, 'utf8'));

        // No schedule should hardcode a specific tenantId
        expect(source).not.toMatch(/tenantId:\s*'/);
        expect(source).not.toMatch(/tenantId:\s*"/);
    });
});
