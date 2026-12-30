/**
 * Background Job Tenant Isolation — Regression Guards
 *
 * This is the regression test suite for the critical tenant-scope bug
 * where background jobs silently widened from single-tenant to all-tenant
 * scans when services ignored the tenantId payload.
 *
 * WHAT THIS CATCHES:
 *   - Job executor ignores tenantId from payload (e.g. `_payload`)
 *   - Service function doesn't accept tenantId parameter
 *   - Service queries don't apply tenantId to WHERE clauses
 *   - Cross-tenant data leakage in results
 *
 * HOW TO ADD A NEW JOB TO THIS SUITE:
 *   1. Add a new describe() block below
 *   2. Mock the Prisma model(s) the job queries
 *   3. Use assertAllQueriesScoped() and assertNoTenantLeakage()
 *   4. Test both tenant-scoped and system-wide modes
 */

import {
    assertAllQueriesScoped,
    assertNoTenantLeakage,
    assertQueriesUnscoped,
    assertScopeLogged,
} from '../helpers/tenant-scope-guard';

import { blankNonCode } from '../helpers/blank-non-code';

const TENANT_A = 'tenant-regression-a';
const TENANT_B = 'tenant-regression-b';

// ── Shared mocks ────────────────────────────────────────────────────

const mockLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    fatal: jest.fn(),
    child: jest.fn().mockReturnThis(),
};

beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    jest.mock('@/lib/observability/logger', () => ({ logger: mockLogger }));
    jest.mock('@/lib/observability/job-runner', () => ({
        runJob: jest.fn(async (_name: string, fn: () => Promise<unknown>) => fn()),
    }));
});

// ═════════════════════════════════════════════════════════════════════
// 1. task-due-notification — REGRESSION for the original bug class
//    (it was vendor-renewal-check until GRC teardown phase 2)
// ═════════════════════════════════════════════════════════════════════

// GRC teardown phase 2 (T3): the vendor-renewal-check and
// policy-review-reminder blocks went with their jobs. The
// task-due-notification block below is the surviving instance of the same
// regression class — a cross-tenant fan-out that forgot its tenant filter —
// and the two structural guards after it cover EVERY registered job, so the
// contract is still enforced for the jobs that remain.
describe('REGRESSION: task-due-notification tenant isolation', () => {
    const mockTaskFindMany = jest.fn().mockResolvedValue([]);
    // The job inserts via `createMany` + `skipDuplicates` — `{ count }`.
    const mockNotificationCreateMany = jest.fn().mockResolvedValue({ count: 1 });

    const mockPrisma = {
        task: { findMany: (...args: unknown[]) => mockTaskFindMany(...args) },
        tenantMembership: {
            findMany: async () => [
                { tenantId: TENANT_A, userId: 'user-1', user: { id: 'user-1', uiLanguage: 'bg' } },
            ],
        },
        notification: {
            createMany: (...args: unknown[]) => mockNotificationCreateMany(...args),
            // The read-back seam (#2142) — the bus frame carries the ROW id,
            // not the dedupeKey, so the helper resolves ids before publishing.
            findMany: async ({ where }: { where: { dedupeKey: { in: string[] } } }) =>
                where.dedupeKey.in.map((dedupeKey, i) => ({ id: `notif-${i + 1}`, dedupeKey })),
        },
    } as any; // eslint-disable-line @typescript-eslint/no-explicit-any

    // Fixed anchor so "due today" classification is deterministic.
    const NOW = new Date('2026-05-20T08:00:00.000Z');

    test('tenant-scoped: task query includes tenantId', async () => {
        const { processTaskDueNotifications } = await import(
            '../../src/app-layer/jobs/task-due-notification'
        );
        await processTaskDueNotifications(mockPrisma, { tenantId: TENANT_A, now: NOW });

        assertAllQueriesScoped(mockTaskFindMany, TENANT_A, 'task query');
    });

    test('tenant-scoped: tenant B never queried', async () => {
        const { processTaskDueNotifications } = await import(
            '../../src/app-layer/jobs/task-due-notification'
        );
        await processTaskDueNotifications(mockPrisma, { tenantId: TENANT_A, now: NOW });

        assertNoTenantLeakage(mockTaskFindMany, TENANT_B);
    });

    test('system-wide: no tenantId when omitted', async () => {
        const { processTaskDueNotifications } = await import(
            '../../src/app-layer/jobs/task-due-notification'
        );
        await processTaskDueNotifications(mockPrisma, { now: NOW });

        assertQueriesUnscoped(mockTaskFindMany);
    });

    test('notification is written to the task tenantId', async () => {
        mockTaskFindMany.mockResolvedValueOnce([
            {
                id: 'task-1',
                tenantId: TENANT_A,
                title: 'Patch servers',
                key: 'TSK-1',
                dueAt: new Date('2026-05-20T15:00:00.000Z'),
                assigneeUserId: 'user-1',
                tenant: { slug: 'tenant-a-slug' },
            },
        ]);

        const { processTaskDueNotifications } = await import(
            '../../src/app-layer/jobs/task-due-notification'
        );
        await processTaskDueNotifications(mockPrisma, { tenantId: TENANT_A, now: NOW });

        expect(mockNotificationCreateMany).toHaveBeenCalledTimes(1);
        expect(mockNotificationCreateMany.mock.calls[0][0].data[0].tenantId).toBe(TENANT_A);
    });

    test('tenant-scoped: logging shows scope', async () => {
        const { processTaskDueNotifications } = await import(
            '../../src/app-layer/jobs/task-due-notification'
        );
        await processTaskDueNotifications(mockPrisma, { tenantId: TENANT_A, now: NOW });

        assertScopeLogged(mockLogger, 'task-due notification scan starting', {
            scope: 'tenant-scoped',
            tenantId: TENANT_A,
        });
    });
});

// ═════════════════════════════════════════════════════════════════════
// 4. Executor Registry — Structural Guards (source-code analysis)
// ═════════════════════════════════════════════════════════════════════

describe('Executor Registry — structural tenant-scope guards', () => {
    const { readFileSync } = require('fs');
    const { resolve } = require('path');
    const registryPath = resolve(__dirname, '../../src/app-layer/jobs/executor-registry.ts');
    const registrySource = blankNonCode(readFileSync(registryPath, 'utf8'));

    // Jobs that are explicitly not tenant-scoped
    // sharepoint-delta-sync-dispatch (SP-3) is a global cross-tenant fan-out —
    // it enqueues per-connection, tenant-scoped sharepoint-delta-sync jobs.
    // exchange-expiry-sweep is a GLOBAL sweep — the Exchange tables carry no
    // tenantId (cross-tenant marketplace), so its executor/payload have no
    // tenant axis; each transition's audit row is scoped by the row's own
    // sellerTenantId internally.
    // market-prices-pull writes GLOBAL, tenant-agnostic price cache tables
    // (MarketPriceSeries/Point, no tenantId — like SoilSample) and reads the
    // global Exchange listings; it has no tenant axis by design.
    // support-scheme-extraction is the WEEKLY sibling of the above: same
    // GLOBAL policy-news input, writing the GLOBAL SupportScheme table (a
    // national ДФЗ measure is the same fact for every tenant). No tenant
    // axis by design — a tenantId on this payload would be meaningless.
    // news-event-extraction (calendar roadmap PR 3) reads the GLOBAL
    // policy-news slice of MarketNewsItem and writes GLOBAL NewsDerivedEvent
    // rows (no tenantId on either model, like market-news-pull above) — a
    // subsidy deadline or regulation date is the same fact for every tenant.
    // unverified-account-sweep (P3.5e) is IDENTITY-level, not merely
    // "global": it deletes `User` rows that never verified their email, and
    // such an account has no farm at all — that absence is the whole
    // selection criterion. A tenantId on this payload would not just be
    // meaningless, it would be contradictory, because any account that HAS a
    // tenant is explicitly excluded from the sweep. This is also why the job
    // does not live in `data-lifecycle.ts`, which is tenant-scoped by
    // construction ("never cross-tenant in one pass").
    // #493 — `usage-event-retention` deletes rows past their 90-day life across
    // EVERY farm. Retention is a platform duty, not a per-tenant errand: a
    // tenant-scoped loop would need a tenant list, take a connection per
    // tenant, and silently skip any farm the loop forgot. The queue is
    // `receivedAt < cutoff`, which names no tenant by construction.
    // #3012 — `machine-position-sweep` deletes raw positions past the 30-day
    // window, across every farm, for `usage-event-retention`'s reason exactly:
    // the deadline is a per-row `recordedAt` and the queue is
    // `recordedAt < cutoff`, which names no tenant by construction. Retention
    // is also a PLATFORM duty rather than a per-farm setting, so iterating
    // tenants would silently omit any farm the loop forgot — the one failure
    // mode a promise about deleting employee location data cannot afford.
    const EXEMPT_JOBS = ['usage-event-retention', 'machine-position-sweep', 'health-check', 'sync-pull', 'sharepoint-delta-sync-dispatch', 'sharepoint-subscription-renew', 'risk-appetite-monitor', 'risk-snapshot', 'report-delivery', 'exchange-expiry-sweep', 'market-prices-pull', 'market-prices-barchart', 'market-news-pull', 'news-event-extraction', 'support-scheme-extraction',
        'unverified-account-sweep',
        // mail-canary (P3.10) sends ONE message to an operator address to
        // prove the mail send path works. There is no farm it belongs to — it
        // is monitoring the platform's own transport, and a tenantId on this
        // payload would be meaningless in the same way it is for health-check.
        'mail-canary',
        // channel-auto-hide (P9.3d) hides a channel post once three verified
        // farms have reported it. Channels are tenantless by design — P9.1's
        // five models carry no tenantId — and neither does `ContentReport`, so
        // there is no tenant axis to scope by. A farm DOES appear, since
        // «verified» is a property of the REPORTER's farm, but per ROW and on
        // the reporting side: a payload tenantId would name the wrong party
        // entirely. It is also a narrower claim than the job makes, which is
        // every channel on the platform.
        'channel-auto-hide',
        // statement-dispatch (P5.4b) delivers a DSA Art 17 statement of reasons,
        // which is addressed to a PERSON rather than to a farm.
        // `StatementOfReasons` carries no tenantId at all — that absence is the
        // documented reason `NotificationOutbox`, whose tenantId is
        // non-nullable, could not serve as its outbox — and the recipient may
        // hold no farm or several. A tenantId here would be an invented answer
        // to a question the obligation does not ask.
        'statement-dispatch',
        // notice-outcome-dispatch (#3848) writes to the PERSON who filed a
        // notice. `ContentReport` carries no tenantId either.
        'notice-outcome-dispatch',
        // notice-score (P5.5b) shadow-scores those same notices. Person-scoped
        // for the same reason, and `NoticeScore` likewise carries no tenantId:
        // the score is about a notice, and a notice belongs to no farm.
        // #2671 — `memory-extract` sweeps ENDED conversations ACROSS tenants,
        // which is the same shape as `notice-score` above and for a stronger
        // reason: the profile it writes is PERSON-scoped with no tenantId at
        // all, because "one memory per person, across farms" is the owner's
        // decision. A tenantId on the payload would narrow the sweep to one
        // farm and silently leave every other farm's conversations unextracted.
        //
        // What stands in for payload tenant-scoping is that the tenantId comes
        // from the QUEUE ROW, never from the payload, and the turn read runs
        // under `runInTenantContext` with that value — so a conversation's
        // turns are only ever read in their own farm's context. A function here
        // taking a tenantId from the payload is the defect this exemption could
        // hide, and is the thing to check in review.
        'memory-extract',
        'notice-score',
        // document-retention-sweep (#2495 step 5) purges expired farm documents
        // in ONE cross-tenant pass. The retention deadline is a per-document day
        // key, and `@@index([expiresOn, purgedAt])` deliberately does not lead
        // with tenantId for that reason — retention is a platform duty. The
        // tenant axis is per ROW, not per payload.
        // document-drive-copy-sweep (#2495 step 4) copies PENDING farm
            // documents into each farm's own Google Drive in ONE cross-tenant
            // pass. `driveState` IS the queue, and it is per DOCUMENT — so the
            // tenant axis is per row, exactly like its sibling above. A payload
            // tenantId would also need one schedule per farm to reach them all,
            // on a two-minute beat.
        'document-drive-copy-sweep',
        'document-retention-sweep',
        // account-erasure-sweep (P5.6b) erases a PERSON's account across every
        // tenant they ever dealt with. A tenantId would be contradictory, not
        // merely unused — the sweep's whole job is to span them.
        'account-erasure-sweep',
        // farm-erasure-sweep picks the farms itself, by age of deletion. A
        // tenantId in the payload would be a way to ask for ONE farm's erasure.
        'farm-erasure-sweep',
        // farm-media-retention (#3806) covers every farm by the age of each
        // image; the farm is on the row.
        'farm-media-retention',
        // deletion-ledger (#3762) records deletions of accounts, messages and
        // posts, none of which belongs to a farm.
        'deletion-ledger',
        // embed-chunks-sweep picks the farms itself (ids only) and embeds each
        // one's chunks inside that farm's own context, through embed-chunks.
        'embed-chunks-sweep',
        // notice-triage-alert (P5.8) mails the PLATFORM contact point. A notice
        // belongs to no farm, and the recipient is a role mailbox rather than
        // a tenant's compliance address.
        'notice-triage-alert',
        // referral-lead-alert (P10.5 §1b) mails PLATFORM staff about tenantless
        // referral leads — people who have no farm yet.
        'referral-lead-alert',
        // launch-rollback-guard (P11.8) reads the PLATFORM launch chain and
        // deployment-wide SLOs, and narrows two deployment-wide flags. There is
        // no farm in any of it.
        'launch-rollback-guard',
        // PromotionLead is CROSS-tenant (inquirerTenantId, not tenantId) and is
        // swept globally in one pass — see job-scope-audit for the full reason.
        'promotion-lead-retention',
        // InsuranceLead is cross-tenant in the same way and swept the same way.
        'insurance-lead-retention',
        // ReferralLead has no tenant at all (#3653): one global pass.
        'referral-lead-retention',
        // DSA trust & safety tables are tenantless (#3676): one global pass.
        'dsa-record-retention',
        // Personal-data retention (owner, 2026-12-22): sessions, e-mail copies
        // and AI usage across every farm, plus tenantless assistant memory —
        // one global pass, each row's own age deciding.
        'personal-data-retention',
        // DSA Art 24(3) (#3703): a platform-wide count of accounts, written to
        // a tenantless table. Per-tenant runs would double-count a person
        // active in two farms.
        'dsa-recipient-count',
        // The outbox holds every tenant's queued mail in one table and must be
        // drained in one pass; a per-tenant sweep would need a schedule per
        // tenant to reach them all. The tenant axis is PER ROW, not per
        // payload — `processOutbox` reads `row.tenantId` to resolve that
        // tenant's notification settings and sender before each send.
        'process-outbox',
        // Folds per-ROUTE request-outcome counters whose route label has the
        // tenant slug collapsed out for cardinality — there is no tenant axis
        // in the data, and an endpoint a client cannot satisfy is broken for
        // every tenant calling it.
        'zero-success-route-check',
        // #2987 — `person-push-send` is the tenantless push, for a channel
        // mention, a channel reply or a direct message. Person-scoped for the
        // STRONGEST reason on this list: the thing being notified about has no
        // farm at all. P9.1's five channel tables and P8.1's four DM tables
        // carry no `tenantId`, deliberately, because a crop channel spans
        // every farm growing that crop and two people in a conversation may
        // share none.
        //
        // A `tenantId` on this payload would not narrow a sweep — it would be
        // FABRICATED. The nearest thing available is one of the recipient's
        // memberships, and picking one is P5.4a's invent-a-tenant mistake
        // ("resolving one would invent a tenant for a person-scoped
        // obligation"). It would also pick WRONG: `PushSubscription` is one
        // row per (tenant, user, endpoint) and the registration route is
        // tenant-scoped, so a person in three farms may hold a row under only
        // the farm they happened to be in when the device registered.
        //
        // What stands in for tenant scoping is that the subject is always the
        // RECIPIENT USER and every query under `person-push-devices` filters
        // `userId` to that one person. A function here that took a tenant from
        // the payload — or resolved one from the recipient — is the defect
        // this exemption could hide, and is the thing to check in review.
        'person-push-send',
        // #3020 — the 06:00 summary of what quiet hours held back from a
        // person. Same reason as its producer above: `PersonPushDeferral` has
        // no tenant column, so there is no tenantId to propagate and a
        // resolved one would be invented.
        'person-push-summary',
        // The end of a channel push window (owner ruling 2026-12-21). A
        // channel has no farm, so there is no tenant axis to scope.
        'channel-push-trailing',
        // #2938 — P9.4's daily card generation. A channel is tenantless by
        // design, so this job ranges over every farm's shared surfaces and
        // has no tenant axis to scope.
        'channel-cards',
        // #2941 — P9.7's 07:15 digest. Person-scoped: a channel has no farm,
        // and the recipient is a person who may belong to several.
        'channel-digest',
        // #3081 — the price catalogue is global; `MarketPriceSeries` carries
        // no tenantId, so there is no scope to isolate.
        'zarnoborsa-pull',
        // #3136 — writes the same global `MarketPriceSeries` catalogue from МЗХ's
        // weekly bulletin, so it holds the identical position to its neighbour
        // above: no tenant axis, nothing forgotten.
        'mzh-prices-pull',
        // #3549 — fetches Copernicus elevation tiles into `DemTile` /
        // `DemRaster`, a global terrain catalogue with no tenantId. It reads
        // every farm's outlines to know which tiles are needed and writes
        // nothing a farm owns, so a tenantId would name one farm for work
        // done for all of them.
        'dem-tile-sync',
        // #3146 — hashes the documents the agro calendar CITES and flags one
        // whose bytes changed. `SourceDocumentWatch` carries no tenantId
        // because a published МЗХ bulletin is one fact for every farm, and
        // the job's population comes from the committed calendar dataset
        // rather than from any farm's rows — so there is no tenant axis to
        // isolate and a resolved one would be invented.
        'source-document-watch',
        // #3146 second slice — reads МЗХ's listing pages; the rows it writes
        // are published documents, which have no farm.
        'source-document-discovery',
        // Reads МЗХ's yearly counts of farmers into `FarmSectorFigure`, which
        // has no tenantId: a published count is one fact for every farm.
        'farm-sector-figures',
        // #3307 — builds the GLOBAL cadastre lookup index of ONE settlement
        // from its КАИС OpenData archive. `CadastreLookupParcel` and
        // `CadastreLookupSettlement` carry no tenantId, like `CadastreArchive`:
        // a published archive is one fact for every farm, and the index built
        // from it answers every farm's lookups. The farm whose lookup queued
        // the job is incidental — a second farm asking a second later is
        // deduplicated onto the same job — so a payload tenantId would name
        // one arbitrary requester of a shared result. The payload is the
        // ЕКАТТЕ alone, validated as five digits before anything is read.
        'cadastre-lookup-index',
        // The same settlement's ownership register, into the global
        // `CadastreOwner`; the payload is the ЕКАТТЕ alone.
        'cadastre-owners-fetch',
        // #3333 — maps the same public portal's folders for every settlement
        // in the country, into the global `CadastreSettlementFolder`. Queued
        // by whichever lookup first finds the map missing and deduplicated
        // onto ONE walk, so no farm is its subject; the payload is empty.
        'cadastre-folder-map'];

    test('no executor uses _payload (unused parameter = ignored tenantId)', () => {
        const pattern = /executorRegistry\.register\('[^']+',\s*async\s*\(_payload\)/g;
        const matches = registrySource.match(pattern) || [];
        expect(matches).toEqual([]);
    });

    test('every non-exempt executor references tenantId', () => {
        // Walk each `executorRegistry.register('<name>', async (payload, ctx) => {`
        // opener, then count braces to find the matching close — the
        // previous regex `\}\);` was non-greedy and stopped at the
        // FIRST inner `});`, which for executors with nested closures
        // (e.g. `evidence-import` passing a progress callback to
        // `runEvidenceImport`) cut off the body before reaching the
        // outer `tenantId: r.tenantId` payload.
        const openerRe =
            /executorRegistry\.register\('([^']+)',\s*async\s*\([^)]*\)\s*=>\s*\{/g;
        const violations: string[] = [];

        let opener: RegExpExecArray | null;
        while ((opener = openerRe.exec(registrySource)) !== null) {
            const jobName = opener[1];
            // Start brace-counting at the opener's `{` (last char of match)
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

            if (EXEMPT_JOBS.includes(jobName)) continue;
            if (!body.includes('tenantId')) {
                violations.push(`${jobName}: body does not reference tenantId`);
            }
        }

        expect(violations).toEqual([]);
    });

    // GRC teardown phase 2 deleted services/vendor-renewals.ts and
    // jobs/policyReviewReminder.ts with their jobs. Re-pointed at the
    // surviving tenant-scoped scanners so the "the service actually applies
    // the tenantId it was handed" half of the contract is still enforced —
    // the structural guards above only prove the EXECUTOR passes it down.
    test('service files for tenant-scoped jobs contain tenantId filtering', () => {
        const serviceFiles = [
            { name: 'deadline-monitor', path: '../../src/app-layer/jobs/deadline-monitor.ts', pattern: /where\.tenantId\s*=\s*tenantId/ },
            { name: 'evidence-expiry-monitor', path: '../../src/app-layer/jobs/evidence-expiry-monitor.ts', pattern: /Where\.tenantId\s*=\s*tenantId/ },
            { name: 'task-due-notification', path: '../../src/app-layer/jobs/task-due-notification.ts', pattern: /where\.tenantId\s*=\s*tenantId/ },
        ];

        for (const svc of serviceFiles) {
            const source = blankNonCode(readFileSync(resolve(__dirname, svc.path), 'utf8'));
            expect(source).toMatch(svc.pattern);
        }
    });
});

// ═════════════════════════════════════════════════════════════════════
// 5. Payload Type Contract — tenantId must exist on all job payloads
// ═════════════════════════════════════════════════════════════════════

describe('Payload Type Contract — tenantId field audit', () => {
    const { readFileSync } = require('fs');
    const { resolve } = require('path');
    const typesPath = resolve(__dirname, '../../src/app-layer/jobs/types.ts');
    const typesSource = blankNonCode(readFileSync(typesPath, 'utf8'));

    // Jobs that legitimately don't need tenantId
    // SharePointDeltaSyncDispatchPayload (SP-3) is the global fan-out cron — no
    // single tenantId; it enqueues per-tenant SharePointDeltaSyncPayload jobs.
    // #493 — see EXEMPT_JOBS above: a cross-tenant retention sweep has no
    // tenant to carry, and a `tenantId` on its payload would be a field that
    // could only ever be wrong.
    // #3012 — see `EXEMPT_JOBS` above. A `tenantId` on this payload would be a
    // narrower claim than the job makes; its only fields bound the batch and
    // override "today" for tests.
    const EXEMPT_PAYLOADS = ['UsageEventRetentionPayload', 'MachinePositionSweepPayload', 'MailCanaryPayload', 'UnverifiedAccountSweepPayload', 'HealthCheckPayload', 'SyncPullPayload', 'ScheduleTriggerSweepPayload', 'SharePointDeltaSyncDispatchPayload', 'SharePointSubscriptionRenewPayload', 'RiskAppetiteMonitorPayload', 'RiskSnapshotPayload', 'ReportDeliveryPayload', 'ExchangeExpirySweepPayload', 'MarketPricesPullPayload', 'MarketNewsPullPayload',
        // Global sweep over a cross-tenant table — no payload tenant axis.
        'PromotionLeadRetentionPayload',
        'InsuranceLeadRetentionPayload',
        'ReferralLeadRetentionPayload',
        'DsaRecordRetentionPayload',
        'DsaRecipientCountPayload',
        'PersonalDataRetentionPayload',
        // Drains the whole outbox; each ROW carries the tenantId, so a
        // payload-level tenantId would be a narrower claim than the job makes.
        'ProcessOutboxPayload',
        // Platform-wide moderation sweep over tenantless tables. See
        // 'channel-auto-hide' in EXEMPT_JOBS above: the only farm in sight
        // belongs to the REPORTER, per row, so a payload tenantId could only
        // ever name the wrong one.
        'ChannelAutoHidePayload',
        // Person-scoped legal obligation: `StatementOfReasons` has no tenantId
        // and the recipient may hold no farm. See 'statement-dispatch' above.
        'StatementDispatchPayload',
        // The reporter's half of the same duty (#3848).
        'NoticeOutcomeDispatchPayload',
        // Person-scoped too: a notice belongs to no farm, so neither does its
        // shadow score. See 'notice-score' above.
        // #2671 — see 'memory-extract' above: the sweep is cross-tenant and
        // the profile it writes has no tenantId by design.
        'MemoryExtractPayload',
        'NoticeScorePayload',
        // Cross-tenant sweep over a per-document deadline; the tenant axis is
        // per row. See 'document-retention-sweep' above.
        // Cross-tenant drain over a per-document queue column; the tenant axis
        // is per row. See 'document-drive-copy-sweep' above.
        'DocumentDriveCopySweepPayload',
        'DocumentRetentionSweepPayload',
        // Person-scoped: an account belongs to a person, who may hold several
        // farms or none. See 'account-erasure-sweep' above.
        'AccountErasureSweepPayload',
        // Chooses the farms itself. See 'farm-erasure-sweep' above.
        'FarmErasureSweepPayload',
        // One pass over every farm. See 'farm-media-retention' above.
        'FarmMediaRetentionPayload',
        // Tenantless rows, and nothing to choose. See 'deletion-ledger' above.
        'DeletionLedgerPayload',
        // Chooses the farms itself. See 'embed-chunks-sweep' above.
        'EmbedChunksSweepPayload',
        // Platform-scoped: the alert is about tenantless notices and goes to a
        // role mailbox. See 'notice-triage-alert' above.
        'NoticeTriageAlertPayload',
        // Platform-scoped: tenantless referral leads, mailed to platform staff.
        'ReferralLeadAlertPayload',
        // Calendar roadmap PR 3 — same GLOBAL shape as MarketNewsPullPayload
        // above; NewsDerivedEvent/MarketNewsItem carry no tenantId.
        'NewsEventExtractionPayload',
        // Same reason as its sibling above: a GLOBAL job over a GLOBAL table
        // has no tenant axis, so a tenantId field here would be a lie the type
        // system enforced.
        'SupportSchemeExtractionPayload',
        // Reads GLOBAL per-route request-outcome counters. The route label
        // they are keyed by collapses the tenant slug (`/api/t/:tenantSlug/`)
        // for cardinality, so a tenantId on this payload would name an axis
        // the data does not have.
        'ZeroSuccessRouteCheckPayload',
        // #2938 — P9.4's card generation takes no arguments at all: the run
        // derives its own day in `Europe/Sofia` and ranges over every
        // non-archived channel, none of which has a tenant.
        'ChannelCardsPayload',
        // #2941 — P9.7's digest takes no arguments either: the run derives
        // its own clock in `Europe/Sofia` and its population from
        // `channelDigestOptIn` OR a per-farm DAILY_DIGEST preference. Those
        // two sit on OPPOSITE sides of the tenant boundary — `User` is global,
        // the preference is per (user, farm) — so there is no one tenant a
        // tenantId here could name, and the recipient is a person who may
        // belong to several farms or none.
        'ChannelDigestPayload',
        // #3081 — takes no arguments: the handoff path and the clock are the
        // job's own, and the catalogue it writes has no tenant.
        'ZarnoBorsaPullPayload', 'MzhPricesPullPayload',
        // #3549 — no arguments: "needed" is read from every live outline.
        'DemTileSyncPayload',
        // #3146 — takes no arguments: the citation list comes from the
        // committed calendar dataset and the clock is the job's own. The
        // registry it writes holds published documents, which have no farm.
        'SourceDocumentWatchPayload',
        'SourceDocumentDiscoveryPayload',
        // No arguments: it reads МЗХ's published counts of farmers.
        'FarmSectorFiguresPayload',
        // #3020 — the 06:00 summary's payload: a recipient and the night key
        // that scheduled it. No tenantId for its producer's reason, and the
        // night key is the SCHEDULING identity rather than a scope — the job
        // reads every unsettled row for the person, so a night whose send
        // failed is recovered by the next one.
        'PersonPushSummaryPayload',
        // The end of a channel push window: a person, a channel and the
        // window's id. A channel has no farm, so a tenantId would be invented.
        'ChannelPushTrailingPayload',
        // #2987 — see `person-push-send` in EXEMPT_JOBS above. The payload
        // carries a recipient and composed copy and nothing else; a tenantId
        // on it would have to be invented, because a channel post and a direct
        // message have no farm. A SEPARATE interface rather than
        // `PushSendPayload` with an optional tenant, precisely so this audit
        // reads an ABSENCE that was decided rather than a field somebody
        // forgot.
        'PersonPushSendPayload',
        // #3307 — see `cadastre-lookup-index` in EXEMPT_JOBS above: the index
        // it builds is global open data, deduplicated by ЕКАТТЕ across every
        // farm that asks, so the ЕКАТТЕ is the whole payload.
        'CadastreLookupIndexJobPayload',
        'CadastreOwnersFetchPayload',
        // #3333 — see `cadastre-folder-map` in EXEMPT_JOBS above.
        'CadastreFolderMapPayload'];

    test('every non-exempt payload interface has tenantId field', () => {
        // Extract all payload interfaces
        const interfacePattern = /export interface (\w+Payload)\s*\{([\s\S]*?)\}/g;
        const violations: string[] = [];

        let match;
        while ((match = interfacePattern.exec(typesSource)) !== null) {
            const name = match[1];
            const body = match[2];

            if (EXEMPT_PAYLOADS.includes(name)) continue;
            if (!body.includes('tenantId')) {
                violations.push(`${name}: missing tenantId field`);
            }
        }

        expect(violations).toEqual([]);
    });
});
