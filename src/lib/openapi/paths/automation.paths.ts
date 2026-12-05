/**
 * Workflow automation — rules, their firings, and the two ways to fire one by
 * hand (#3080).
 *
 * Nine paths, fourteen operations.
 *
 * Writing this surface up turned up seven defects — #3295 through #3301 — all
 * filed rather than patched at the time, because #3080 documents what the API
 * does, and a spec that described the intended behaviour of seven broken
 * things would be the more expensive mistake.
 *
 * All seven are FIXED now, #3301 last, and each is still named on the
 * operation or the field it affects — as corrected history rather than as a
 * warning, because the shape of each one is the reason the description reads
 * the way it does. Do not read a `#32xx` reference here as a live defect; read
 * the sentence.
 *
 * Five things are contract rather than formatting.
 *
 * ── A request says `triggerFilter`; a response says `triggerFilterJson` ──
 *
 * Every write on this surface takes `triggerFilter`, `actionConfig`,
 * `slaBreachConfig` and `scheduleConfig`. Every read answers
 * `triggerFilterJson`, `actionConfigJson`, `slaBreachConfigJson` and
 * `scheduleConfigJson` — the rule routes return the Prisma row verbatim, and
 * those are its column names. A client that round-trips a rule by sending back
 * what it read changes nothing, silently: the four `*Json` keys are not
 * request fields and `UpdateAutomationRuleSchema` is not strict, so they are
 * stripped. This is the single most likely way to misuse this API.
 *
 * ── Three authorization tiers across fourteen operations ──
 *
 * `src/app-layer/automation/policies.ts` draws three lines, not one:
 *
 *   · reading anything      → `canRead`   (rules, history, live feed, analytics)
 *   · firing a rule by hand → `canWrite`  (dry-run, re-trigger, cancel)
 *   · changing a rule       → `canAdmin`  (create, update, patch, delete)
 *
 * A manual re-fire sits one tier BELOW editing, deliberately — replaying an
 * existing configuration is lower-risk than authoring one.
 *
 * The history policy LOOKS like a fourth tier and is not: it tests
 * `canRead || canAudit`, and `computePermissions` grants `canAudit` only to
 * AUDITOR (which is above READER, so `canRead` is already true) or to ADMIN and
 * above. So the second clause admits nobody the first refuses, and this surface
 * has no AUDITOR-specific access. The policy's own docblock reads as though it
 * does.
 *
 * ── The executions feed is scoped by id, not validated by it ──
 *
 * `GET /rules/{id}/executions` filters `{ tenantId, ruleId }`. It never reads
 * the rule, so an id that does not exist — or belongs to another farm — is an
 * empty page, never a 404. Tenant-safe, and indistinguishable from a rule that
 * has not fired.
 *
 * ── The trigger payload is redacted at EVERY exit, since #3298 ──
 *
 * `listRuleExecutions` ran a PII blocklist over the snapshotted payload while
 * `PATCH /executions/{id}` and the dry-run's `sampleData` fallback returned
 * the same bytes unscrubbed — so the blocklist was bypassable by asking a
 * different route for the same record. Neither of those sits behind a higher
 * privilege bar than the scrubbed feed, so it was never a privilege boundary:
 * the control was simply absent on two of the three paths out.
 *
 * The cancel response is now a SHAPE (`id`, `status`, `completedAt`) rather
 * than the row, which also takes `errorStack` off the wire, and the dry run
 * scrubs the fallback it echoes. A caller's OWN `sampleData` is echoed as
 * sent, and evaluation uses the unscrubbed bytes either way, so `matches`
 * stays truthful about what the rule would really do.
 *
 * ── Two figures in the analytics payload used to mislead, and no longer do ──
 *
 * `executions[].date` bucketed on UTC dates rather than the farm's day, so a
 * firing just after local midnight was charted on the day before (#3296). It
 * is the `Europe/Sofia` day now, the same boundary as the rest of the
 * product.
 *
 * `slaBreaches` was counted by substring-matching another job's English error
 * prose and is a column since #3295.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import {
    CreateAutomationRuleSchema,
    UpdateAutomationRuleSchema,
    PatchAutomationRuleSchema,
    DryRunAutomationRuleSchema,
    CancelAutomationExecutionSchema,
    UseAutomationTemplateSchema,
    AutomationActionConfigSchema,
} from '@/app-layer/schemas/automation.schemas';
import { codedErrorResponses, op } from './helpers';

const TAGS = ['Automation'];

const RULE_404 = 'No such automation rule on this farm.';

const ADMIN_403 =
    'Requires ADMIN. Changing a rule is gated above reading one and above '
    + 'firing one, because a rule can create tasks, mutate statuses and POST to '
    + 'a webhook on the farm\'s behalf.';

const WRITE_403 =
    'Requires ADMIN or EDITOR. Firing a rule by hand replays an existing '
    + 'configuration, so it sits one tier below authoring one.';

const READ_403 = 'Requires a role that can read this farm.';

const HISTORY_403 =
    'Requires a role that can read this farm. The policy also accepts an audit '
    + 'capability, which on this platform no role holds without `canRead`, so '
    + 'the bar is the same as for reading the rules themselves.';

// ─── Shared enums ──────────────────────────────────────────────────

const RuleStatus = z.enum(['DRAFT', 'ENABLED', 'DISABLED', 'ARCHIVED']);
const ExecutionStatus = z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED']);
const ActionType = z.enum([
    'NOTIFY_USER',
    'CREATE_TASK',
    'UPDATE_STATUS',
    'WEBHOOK',
    'INVOKE_SUBFLOW',
]);

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ description: 'The farm whose automation this is.' }),
});

const RuleParams = TenantParams.extend({
    id: z.string().openapi({ description: 'The automation-rule id.' }),
});

const ExecutionParams = TenantParams.extend({
    id: z.string().openapi({ description: 'The automation-execution id.' }),
});

// ─── The rule row ──────────────────────────────────────────────────

const AutomationRuleSchema = z
    .object({
        id: z.string(),
        tenantId: z.string(),
        name: z.string().openapi({
            description: 'Unique per farm — a colliding name is a 409 from the database.',
        }),
        description: z.string().nullable(),
        triggerEvent: z.string().openapi({
            description:
                'The event this rule subscribes to. A free-form string, not an enum, '
                + 'so a new event needs no migration — the canonical catalogue lives '
                + 'at `src/app-layer/automation/events.ts` and typos are caught at the '
                + 'PRODUCER, never here. `SCHEDULE` is the one reserved value: it makes '
                + 'the rule time-based and `scheduleConfigJson` load-bearing.',
            example: 'TASK_STATUS_CHANGED',
        }),
        triggerFilterJson: z.unknown().nullable().openapi({
            description:
                'The filter the dispatcher evaluates before the action fires. `null` '
                + 'matches every event of this type. Two shapes are accepted and both '
                + 'stay supported: a recursive `{ logic, conditions }` group, and the '
                + 'legacy flat equality map (`{ severity: "CRITICAL" }`). The evaluator '
                + 'narrows by structure at read time. Sent as `triggerFilter`.',
        }),
        actionType: ActionType,
        actionConfigJson: AutomationActionConfigSchema.openapi({
            description:
                'The stored config, as one of the five action shapes — whatever is here '
                + 'passed the write-time pairing check against `actionType`, so the '
                + 'union is exact on a read. Sent as `actionConfig`.',
        }),
        status: RuleStatus,
        priority: z.number().int().openapi({
            description:
                'Higher runs first when several rules match one event. Ties are broken '
                + 'by `createdAt`.',
        }),
        executionCount: z.number().int().openapi({
            description:
                'A cheap dashboard counter bumped by the dispatcher. **Not** the source '
                + 'of truth — the execution rows are. Nothing reconciles the two.',
        }),
        lastTriggeredAt: z.string().datetime().nullable(),
        slaWindowMinutes: z.number().int().nullable().openapi({
            description:
                'Maximum minutes between an execution starting and resolving before it '
                + 'counts as a breach. `null` means no SLA.',
        }),
        slaReminderMinutes: z.number().int().nullable().openapi({
            description:
                'Reminder lead time before a breach. **Reserved** — the monitor reads '
                + 'the column and no reminder fan-out exists, so setting it has no '
                + 'observable effect today.',
        }),
        slaBreachActionType: ActionType.nullable(),
        slaBreachConfigJson: z.unknown().nullable(),
        nextRuleId: z.string().nullable().openapi({
            description:
                'Chained workflow: the rule to fire after this one **succeeds**. A '
                + 'depth-first cycle guard on write refuses a loop with a 400.\n\n'
                + 'Success-gated since #3301 (owner ruling 2026-12-05). Until then the '
                + 'schema comment said "after this rule succeeds" and neither '
                + 'dispatcher gated on it — the chain followed the FILTER verdict, so '
                + 'a rule whose condition matched and whose webhook answered 500 took '
                + 'this edge exactly as if it had worked, and the next step ran '
                + 'assuming a notification nobody got.\n\n'
                + 'A failed action is now TERMINAL: nothing downstream runs, and the '
                + '`FAILED` execution is what an operator finds. It does NOT fall to '
                + '`elseRuleId` — see that field.',
        }),
        nextRuleDelay: z.number().int().nullable().openapi({
            description:
                'Minutes to wait before firing `nextRuleId`. It rides the PASS edge '
                + 'only — an `elseRuleId` advance is immediate, and a failed step '
                + 'fires nothing.',
        }),
        elseRuleId: z.string().nullable().openapi({
            description:
                'The ELSE branch. When this rule is reached THROUGH A CHAIN and its own '
                + 'filter does not match the payload, the chain follows this instead of '
                + '`nextRuleId` and this rule\'s action is skipped. Two limits: the '
                + 'top-level dispatcher never reads it (a non-matching rule is filtered '
                + 'out before an execution exists, so a condition-fail edge on a '
                + 'top-level rule is dead), and it is cycle-checked on write.\n\n'
                + 'Both write routes set it since #3299 — they accepted it and '
                + 'dropped it, so the ELSE branch was configurable only by drawing a '
                + 'condition-fail edge on a process map.\n\n'
                + 'It is the CONDITION\'s fail edge and never the ACTION\'s (#3301). A '
                + 'step whose action failed stops the chain rather than coming down '
                + 'here, because a rule downstream of this edge is written to handle a '
                + 'false condition and cannot tell that from a broken action if both '
                + 'arrive the same way.',
        }),
        scheduleConfigJson: z.unknown().nullable().openapi({
            description:
                'Time-based trigger config, for `triggerEvent: "SCHEDULE"` only. Shape '
                + '`{ kind: "DATE_RELATIVE", target: "Evidence", offsetDays }` — the '
                + 'sweep fires the rule `offsetDays` before the target\'s due date. '
                + '`Evidence` is the only surviving target; the ControlException and '
                + 'ControlTestPlan ones went with the compliance teardown.\n\n'
                + 'Writable since #3299. Nothing in the product wrote this column '
                + 'before — both write routes accepted the field and dropped it, and '
                + 'the canvas sync does not set it — so the sweep that reads it never '
                + 'found a row and a `SCHEDULE`-triggered rule could not be built at '
                + 'all.\n\n'
                + 'Whether such a rule then FIRES is a separate matter: the sweep '
                + 'looks for `Evidence` rows whose `retentionUntil` falls in the due '
                + 'window, and a farm with no evidence carrying a retention date has '
                + 'nothing for it to find.',
        }),
        subFlowGroupId: z.string().nullable().openapi({
            description:
                'The enclosing canvas sub-flow group\'s `ProcessNode.nodeKey`, when this '
                + 'rule belongs to one. No foreign key — the group node lives in a '
                + 'process map, not a constrainable table.',
        }),
        createdByUserId: z.string().nullable(),
        updatedByUserId: z.string().nullable(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
        deletedAt: z.string().datetime().nullable().openapi({
            description:
                'Soft delete. Archiving sets this AND `status: ARCHIVED` together, so '
                + 'the two are redundant by construction rather than independent. An '
                + 'archived rule stops firing and its history survives.',
        }),
    })
    .openapi('AutomationRule', {
        description:
            'The stored row, verbatim. Note the four `*Json` keys: the matching '
            + 'REQUEST fields drop that suffix, and sending the read shape back to a '
            + 'write silently changes nothing.',
    });

// ─── Executions ────────────────────────────────────────────────────

const ExecutionHistoryItemSchema = z
    .object({
        id: z.string(),
        ruleId: z.string(),
        triggerEvent: z.string(),
        status: ExecutionStatus,
        triggeredBy: z.string().openapi({
            description:
                'What caused the fire: `event` for normal dispatch, `manual` for an '
                + 'admin replay, `schedule` for the time-based sweep.',
            example: 'event',
        }),
        durationMs: z.number().int().nullable(),
        errorMessage: z.string().nullable(),
        outcome: z.unknown().nullable().openapi({
            description:
                'Action output — created task ids, notified user ids, a webhook status. '
                + 'Shape mirrors the rule\'s `actionType`. This is the row\'s '
                + '`outcomeJson`, renamed by the projection.',
        }),
        triggerPayload: z.record(z.string(), z.unknown()).openapi({
            description:
                'The matched event payload, **redacted**. Any key whose name contains '
                + '`email`, `password`, `secret`, `token`, `ssn`, `apikey` or `api_key` '
                + '(case-insensitive) is replaced with the string `[redacted]`; the key '
                + 'itself remains. A non-object payload answers `{}`.\n\n'
                + 'Every route that returns this payload applies the same blocklist '
                + 'since #3298 — two siblings used to return the bytes unredacted, '
                + 'which made the redaction here a false reading of the surface.',
        }),
        createdAt: z.string().datetime(),
        completedAt: z.string().datetime().nullable(),
    })
    .openapi('AutomationExecutionHistoryItem');

const ExecutionPageSchema = z
    .object({
        items: z.array(ExecutionHistoryItemSchema),
        nextCursor: z.string().nullable().openapi({
            description:
                'The last item\'s id when a further page exists, else `null`. Pass it '
                + 'as `cursor`; the server skips it, so pages do not overlap.',
        }),
    })
    .openapi('AutomationExecutionPage');

/*
 * `AutomationExecutionSchema` — the whole row — was DELETED in #3298, and with
 * it the published `AutomationExecution` component.
 *
 * It described one response: `PATCH /executions/{id}`, which returned
 * `recordCompletion`'s `db.automationExecution.update()` verbatim. That is
 * exactly what the fix stops — the row carried `triggerPayloadJson`
 * unscrubbed and `errorStack`, the one field here with file paths in it — so
 * the component now describes a response nothing returns.
 *
 * Removing a published component is a breaking change and is acknowledged as
 * one. Keeping it referenced from somewhere would be the worse option: a
 * schema in the document that no operation answers is a promise to a client
 * that reads it.
 */

const LiveExecutionSchema = z
    .object({
        id: z.string(),
        ruleId: z.string(),
        ruleName: z.string().openapi({
            description:
                'The rule\'s name, or the literal `(deleted rule)` when the join misses. '
                + 'Server-authored English, not a translated string.',
        }),
        triggerEvent: z.string(),
        status: ExecutionStatus,
        triggeredBy: z.string(),
        createdAt: z.string().datetime(),
    })
    .openapi('AutomationLiveExecution');

const LiveFeedSchema = z
    .object({
        running: z.array(LiveExecutionSchema).openapi({
            description: 'In-flight executions (`RUNNING` only), newest first, at most 100.',
        }),
        recent: z.array(LiveExecutionSchema).openapi({
            description:
                'The activity tail across every status, newest first, at most 50. It is '
                + 'NOT disjoint from `running` — a RUNNING execution recent enough '
                + 'appears in both arrays.',
        }),
    })
    .openapi('AutomationLiveFeed');

// ─── Dry run / re-trigger ──────────────────────────────────────────

const DryRunResultSchema = z
    .object({
        matches: z.boolean().openapi({
            description:
                'Whether the rule\'s filter admits the payload. Nothing is created and '
                + 'no action fires either way — there is no execution row to look for '
                + 'afterwards.',
        }),
        sampleData: z.record(z.string(), z.unknown()).openapi({
            description:
                'The request\'s `sampleData` when one was sent, echoed as sent — your '
                + 'own bytes. With no body it is the rule\'s most recent real trigger '
                + 'payload, **redacted** with the same blocklist as the history feed '
                + '(else `{}`).\n\n'
                + 'The fallback was verbatim until #3298, so an empty-bodied dry run '
                + 'echoed production data back. EVALUATION still uses the unscrubbed '
                + 'payload, so `matches` describes what the rule would really do — a '
                + 'filter keyed on an `email` field reports its true result even '
                + 'though the echo shows `[redacted]`.',
        }),
        triggerEvent: z.string().openapi({
            description: 'The rule\'s own trigger event, echoed so the caller can confirm it.',
        }),
    })
    .openapi('AutomationDryRunResult');

const ReTriggerResultSchema = z
    .object({
        enqueued: z.literal(true).openapi({
            description:
                'Always `true` — the operation answers 202 on a successful enqueue and '
                + 'an error otherwise, so this field carries no information and is kept '
                + 'for wire compatibility.',
        }),
        ruleId: z.string(),
        stableKey: z.string().openapi({
            description:
                'The dedup handle minted for this replay, `manual-<ms>-<random>`. It is '
                + 'deliberately unique per call, so a re-trigger is NOT idempotent: two '
                + 'calls fire the rule twice. Use it to correlate the resulting '
                + 'execution.',
            example: 'manual-1764201600000-482910337',
        }),
    })
    .openapi('AutomationReTriggerResult');

// ─── Analytics ─────────────────────────────────────────────────────

const AnalyticsSchema = z
    .object({
        totalRules: z.number().int().openapi({
            description: 'Rules not archived. Counted over the whole farm, not the window.',
        }),
        enabledRules: z.number().int(),
        windowDays: z.number().int().openapi({
            description:
                'The window actually applied, after clamping `days` to 1-365. A caller '
                + 'that asked for 400 gets 365 here rather than a 400 response.',
        }),
        executions: z
            .array(
                z.object({
                    date: z.string().openapi({
                        description:
                            'The bucket\'s calendar date in the FARM\'s day, '
                            + '`YYYY-MM-DD` — `Europe/Sofia`, the same day boundary the '
                            + 'chat timeline, the digest and the ДНЕВНИК use.\n\n'
                            + 'It was the UTC date until #3296, so a firing between '
                            + 'local midnight and 02:00 (03:00 in summer) was charted '
                            + 'on the previous day and the last bucket was always cut '
                            + 'at 02:00 rather than at midnight. The zone is a '
                            + 'product-wide constant because there is no timezone '
                            + 'column on a farm; `calendar-day-key.ts` is the one place '
                            + 'to thread a per-tenant zone through when one lands.',
                        example: '2026-11-27',
                    }),
                    succeeded: z.number().int(),
                    failed: z.number().int(),
                    skipped: z.number().int(),
                }),
            )
            .openapi({
                description:
                    'Ascending by date, and **sparse** — a day with no executions has no '
                    + 'entry rather than a zero row. `PENDING` and `RUNNING` executions '
                    + 'are counted in no bucket, so the three numbers need not sum to '
                    + 'that day\'s firings.',
            }),
        topRules: z
            .array(
                z.object({
                    ruleId: z.string(),
                    name: z.string().openapi({
                        description: 'Or the literal `(deleted rule)` when the rule is gone.',
                    }),
                    count: z.number().int(),
                    successRate: z.number().int().openapi({
                        description:
                            'An integer PERCENTAGE, 0-100 — not a fraction. Rounded, so '
                            + 'the rates across rules do not reconcile exactly against '
                            + 'the counts.',
                    }),
                }),
            )
            .openapi({
                description:
                    'The ten most-fired rules in the window, descending by `count`. A '
                    + 'rule with no executions in the window is absent, so this is not a '
                    + 'projection of the rule list.',
            }),
        slaBreaches: z.number().int().openapi({
            description:
                'Executions the SLA monitor found past their rule\'s window, counted '
                + 'from `AutomationExecution.slaBreachedAt` — a COLUMN, since #3295.\n\n'
                + 'It was derived by substring-matching the error message for `SLA '
                + 'window`, which is the English sentence the monitor writes. Nothing '
                + 'coupled the two, so rewording it — or translating it, which this '
                + 'product does to displayed copy as a matter of course — would have '
                + 'taken this figure to 0 for every farm with nothing failing, and a '
                + 'breach counter reading zero is indistinguishable from a farm with no '
                + 'breaches. It also counted an unrelated error that happened to quote '
                + 'those words, and stopped counting a breach as soon as a later '
                + 'completion overwrote the message.\n\n'
                + 'Executions that predate the column read as unbreached: a backfill '
                + 'from the substring would have carried that matching\'s own false '
                + 'positives into the column.',
        }),
        avgDurationMs: z.number().int().openapi({
            description:
                'Mean over executions that recorded a duration, rounded. `0` when none '
                + 'did — indistinguishable from a genuine zero.',
        }),
        errorRate: z.number().int().openapi({
            description:
                'FAILED as an integer percentage of the executions considered, rounded. '
                + '`0` over an empty window.',
        }),
        totalExecutions: z.number().int().openapi({
            description:
                'Executions **considered**, not executions that happened: capped at '
                + '5,000. When `truncated` is true this is exactly 5000 and every other '
                + 'figure here is computed over that newest slice only.',
        }),
        truncated: z.boolean().openapi({
            description:
                'True when the window held more than 5,000 executions. Read it before '
                + 'reading any other number — the payload is otherwise a confident '
                + 'answer about a subset.',
        }),
    })
    .openapi('AutomationAnalytics');

// ─── Templates ─────────────────────────────────────────────────────

const AutomationTemplateSchema = z
    .object({
        id: z.string().openapi({ example: 'tpl_overdue_task_escalate' }),
        name: z.string(),
        description: z.string(),
        trigger: z.string().openapi({
            description: 'The `triggerEvent` the imported rule will carry.',
        }),
        filter: z.record(z.string(), z.unknown()).nullable(),
        actionType: ActionType,
        actionConfig: AutomationActionConfigSchema.openapi({
            description:
                'Copied verbatim into the imported rule, `{{...}}` tokens included — '
                + 'those are runtime template variables and are NOT resolved at import '
                + 'time, so a value here may be a placeholder rather than a real id.',
        }),
        tags: z
            .array(z.enum(['practice', 'task', 'issue', 'notify', 'webhook']))
            .openapi({ description: 'Facets for the picker.' }),
    })
    .openapi('AutomationTemplate', {
        description:
            'A pre-built starter rule. Static, trusted, in-process content — no '
            + 'database read, and identical for every farm.',
    });

export function registerAutomationPaths(registry: OpenAPIRegistry): void {
    // ─── Rules ─────────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/automation/rules',
        operationId: 'listAutomationRules',
        summary: 'List automation rules',
        description:
            'Every rule on the farm, highest `priority` first and newest first within '
            + 'a priority.\n\n'
            + '**Unpaginated and unbounded** — there is no `take`, so a farm with many '
            + 'rules receives all of them in one response. The practical bound is the '
            + 'unique `(tenantId, name)` constraint and nothing else.\n\n'
            + 'Archived rules are excluded unless `includeDeleted=true`, which any '
            + 'role that can read the farm may pass — it is not admin-gated here, '
            + 'unlike the same filter on assets and evidence.',
        tags: TAGS,
        params: TenantParams,
        query: z.object({
            status: RuleStatus.optional().openapi({
                description: 'Exact match on one status.',
            }),
            triggerEvent: z.string().optional().openapi({
                description: 'Exact match on the event name. No prefix or wildcard support.',
            }),
            actionType: ActionType.optional(),
            includeDeleted: z.enum(['true', 'false']).optional().openapi({
                description:
                    'The STRING `true` includes archived rules. Any other value — '
                    + '`false`, `1`, absent — excludes them.',
            }),
        }),
        success: {
            status: 200,
            description: 'The farm\'s rules.',
            schema: z.array(AutomationRuleSchema),
        },
        extraResponses: codedErrorResponses({ 403: READ_403 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/automation/rules',
        operationId: 'createAutomationRule',
        summary: 'Create an automation rule',
        description:
            'Creates the rule and writes an `AUTOMATION_RULE_CREATED` audit entry.\n\n'
            + '`status` defaults to `DRAFT`, so a created rule does not fire until it '
            + 'is enabled — send `ENABLED` explicitly to arm it on creation.\n\n'
            + '**`actionConfig` is validated against `actionType`.** The pair must '
            + 'agree or the response is a 400 on `actionConfig`:\n\n'
            + '· `NOTIFY_USER` — `{ userIds: string[] (≥1), message, linkUrl? }`. '
            + '`linkUrl` must be `https:` and is the only producer on this platform '
            + 'that can put an absolute URL in a notification row.\n'
            + '· `CREATE_TASK` — `{ title, severity?, priority?, assigneeUserId?, '
            + 'linkEntityType?, linkEntityIdField? }`.\n'
            + '· `UPDATE_STATUS` — `{ entityType, field, toStatus }`.\n'
            + '· `WEBHOOK` — `{ url (https), method?, headers?, secretRef? }`. The '
            + 'scheme is pinned here; the SSRF policy (private addresses, cloud '
            + 'metadata, per-hop redirect checks) runs at fire time and can still '
            + 'refuse a rule this accepts.\n'
            + '· `INVOKE_SUBFLOW` — `{ targetGroupId }`.\n\n'
            + '`name` and `description` are sanitised as plain text, which trims them '
            + '— a whitespace-only name is a 400.\n\n'
            + '**`elseRuleId` and `scheduleConfig` are honoured since #3299.** The '
            + 'handler forwards fields by name and omitted those two, so sending them '
            + 'was a success that did less than it was asked — the ELSE branch was '
            + 'settable only by drawing a condition-fail edge on a process map, and '
            + 'nothing anywhere wrote a schedule config. '
            + '`automation-rule-handlers-forward-every-field` now holds the property '
            + 'the enumeration keeps breaking: every key the schema accepts is named '
            + 'in the handler.',
        tags: TAGS,
        params: TenantParams,
        body: CreateAutomationRuleSchema,
        success: {
            status: 201,
            description: 'The created rule.',
            schema: AutomationRuleSchema,
        },
        extraResponses: codedErrorResponses({
            400: 'Malformed body, or an `actionConfig` that does not match `actionType`.',
            403: ADMIN_403,
            409:
                '`CONFLICT` — another rule on this farm already carries that '
                + '`name`. Retrying the same body never succeeds; change the name. '
                + 'Distinct from `STALE_DATA`, which means re-read and retry.',
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/automation/rules/{id}',
        operationId: 'getAutomationRule',
        summary: 'Read one automation rule',
        description:
            'Returns the rule whether or not it is archived — this read carries no '
            + '`deletedAt` filter, so a client holding the id of an archived rule can '
            + 'still open it. The collection read hides it by default.',
        tags: TAGS,
        params: RuleParams,
        success: { status: 200, description: 'The rule.', schema: AutomationRuleSchema },
        extraResponses: codedErrorResponses({ 403: READ_403, 404: RULE_404 }),
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/automation/rules/{id}',
        operationId: 'updateAutomationRule',
        summary: 'Reconfigure an automation rule',
        description:
            'A partial update: every field is optional and an omitted field is left '
            + 'alone. Sending `null` for a nullable field clears it.\n\n'
            + '**The `(actionType, actionConfig)` agreement is checked only when both '
            + 'are present.** Changing `actionType` alone leaves the stored config '
            + 'describing the old action, and the rule then fails when it fires. Send '
            + 'both together.\n\n'
            + '**Chain edges are cycle-checked** — BOTH of them since #3299, by '
            + 'exploring forward from the new edge up to 100 hops; a loop back to this '
            + 'rule is a 400. It followed `nextRuleId` alone, which was adequate while '
            + 'this route could not set an ELSE edge. The dispatcher\'s chain-depth '
            + 'limit is NOT a substitute: it caps the damage rather than refusing the '
            + 'rule, so the caller would get a 200 and the loop would run to the cap '
            + 'on every fire.\n\n'
            + '`elseRuleId` and `scheduleConfig` are honoured here too (#3299); they '
            + 'were accepted and discarded.\n\n'
            + 'Writes an `AUTOMATION_RULE_UPDATED` audit entry.',
        tags: TAGS,
        params: RuleParams,
        body: UpdateAutomationRuleSchema,
        success: { status: 200, description: 'The updated rule.', schema: AutomationRuleSchema },
        extraResponses: codedErrorResponses({
            400:
                'Malformed body, an `actionConfig` mismatching a co-sent `actionType`, '
                + 'or a `nextRuleId` that would create a chain cycle.',
            403: ADMIN_403,
            404: RULE_404,
            409:
                '`CONFLICT` — another rule on this farm already carries that '
                + '`name`. Retrying the same body never succeeds; change the name. '
                + 'Distinct from `STALE_DATA`, which means re-read and retry.',
        }),
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/automation/rules/{id}',
        operationId: 'patchAutomationRule',
        summary: 'Toggle a rule, or restack it',
        description:
            'The detail sheet\'s two quick controls. Deliberately narrower than PUT: '
            + 'only `status` and `priority`, and `status` only between `ENABLED` and '
            + '`DISABLED` — moving a rule to `DRAFT` is a PUT and archiving it is a '
            + 'DELETE.\n\n'
            + 'At least one of the two is required; an empty body is a 400 rather than '
            + 'a 200 that changed nothing.\n\n'
            + '**Both fields together are two writes, not one.** `priority` is applied '
            + 'first, then the toggle, and the toggle\'s row is what comes back — so '
            + 'the response reflects both. They are not atomic: a failure between them '
            + 'leaves the priority changed and the status not. Each write audits '
            + 'separately (`AUTOMATION_RULE_UPDATED`, then `AUTOMATION_RULE_ENABLED` '
            + 'or `_DISABLED`).\n\n'
            + '**An archived rule cannot be toggled** — the 404 covers that case as '
            + 'well as a missing id, so the two are indistinguishable.',
        tags: TAGS,
        params: RuleParams,
        body: PatchAutomationRuleSchema,
        success: {
            status: 200,
            description: 'The rule after both writes.',
            schema: AutomationRuleSchema,
        },
        extraResponses: codedErrorResponses({
            400: 'Neither `status` nor `priority` was sent, or a value is out of range.',
            403: ADMIN_403,
            404: 'No such rule on this farm, or it has been archived.',
        }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/automation/rules/{id}',
        operationId: 'archiveAutomationRule',
        summary: 'Archive an automation rule',
        description:
            '**A soft delete, not a delete.** The rule stops firing — `status` becomes '
            + '`ARCHIVED` and `deletedAt` is stamped, together — and every execution '
            + 'row it produced survives for audit. There is no un-archive: `PATCH` '
            + 'refuses an archived rule and `PUT` cannot clear `deletedAt`.\n\n'
            + 'Writes an `AUTOMATION_RULE_ARCHIVED` audit entry — and only when an '
            + 'archive actually happened.\n\n'
            + '**A repeat DELETE is a 404**, since #3297. It answered `200` with a '
            + 'body of `null` and wrote a second audit entry claiming an archive that '
            + 'did not happen: the usecase guarded on a read with no `deletedAt` '
            + 'clause, so an already-archived rule was found and the 404 never fired, '
            + 'while the archive itself answered null and nothing checked it. The '
            + 'audit row was the serious half — the hash chain was intact around a '
            + 'false claim.\n\n'
            + 'So this is not idempotent, deliberately: the second call tells you '
            + 'nothing changed rather than implying it did.',
        tags: TAGS,
        params: RuleParams,
        success: {
            status: 200,
            description: 'The archived rule. Never `null` — see #3297.',
            schema: AutomationRuleSchema,
        },
        extraResponses: codedErrorResponses({ 403: ADMIN_403, 404: RULE_404 }),
    });

    // ─── Firing a rule by hand ─────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/automation/rules/{id}/dry-run',
        operationId: 'dryRunAutomationRule',
        summary: 'Evaluate a rule\'s filter without firing it',
        description:
            'Answers whether the rule WOULD match a payload. Nothing is created: no '
            + 'execution row, no action, no audit entry, no counter bump. Safe on an '
            + 'ENABLED rule.\n\n'
            + 'Works on a rule in any status, archived included — unlike re-trigger, '
            + 'which requires `ENABLED`.\n\n'
            + '**An omitted `sampleData` is not an empty payload.** The server falls '
            + 'back to the rule\'s most recent real trigger payload, and only then to '
            + '`{}`, so a dry run with no body reports on production traffic — and '
            + 'echoes it back unredacted (#3298). Send `{ "sampleData": {} }` to '
            + 'evaluate against an explicitly empty payload instead.',
        tags: TAGS,
        params: RuleParams,
        body: DryRunAutomationRuleSchema,
        success: {
            status: 200,
            description: 'The verdict and the payload it was reached on.',
            schema: DryRunResultSchema,
        },
        extraResponses: codedErrorResponses({ 403: WRITE_403, 404: RULE_404 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/automation/rules/{id}/re-trigger',
        operationId: 'reTriggerAutomationRule',
        summary: 'Replay a rule by hand',
        description:
            'Enqueues a dispatch targeting this rule alone, replaying its most recent '
            + 'execution\'s payload so a configured filter behaves as it did '
            + 'originally. With no prior execution the payload is `{}`, which an '
            + 'existing filter will usually reject — the fire is still enqueued and '
            + 'the resulting execution is `SKIPPED`.\n\n'
            + '**The action really runs.** This is not a dry run: tasks are created, '
            + 'notifications sent, webhooks POSTed. `POST .../dry-run` is the '
            + 'side-effect-free question.\n\n'
            + '**Not idempotent, and deliberately not.** The dedup key is minted per '
            + 'call from the clock and a random number, so two calls fire the rule '
            + 'twice — the dispatcher\'s own deduplication does not protect a retried '
            + 'request. There is no `Idempotency-Key` on this route.\n\n'
            + 'Only an `ENABLED` rule may be replayed; `DRAFT`, `DISABLED` and '
            + '`ARCHIVED` are a 400.',
        tags: TAGS,
        params: RuleParams,
        success: {
            status: 202,
            description:
                'The dispatch is enqueued. **202, not 200** — the rule has not fired '
                + 'yet, and whether it succeeded is only visible in the execution feed '
                + 'afterwards.',
            schema: ReTriggerResultSchema,
        },
        extraResponses: codedErrorResponses({
            400: 'The rule is not `ENABLED`.',
            403: WRITE_403,
            404: RULE_404,
        }),
    });

    // ─── Executions ────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/automation/rules/{id}/executions',
        operationId: 'listAutomationRuleExecutions',
        summary: 'One rule\'s firing history',
        description:
            'Cursor-paginated, newest first. The trigger payload is redacted on this '
            + 'route and on no other (#3298).\n\n'
            + '**The rule id scopes the query; it does not validate it.** The filter is '
            + '`{ tenantId, ruleId }` and the rule is never read, so an id that does '
            + 'not exist or belongs to another farm answers an empty page with '
            + '`nextCursor: null` — never a 404, and indistinguishable from a rule '
            + 'that has not fired.\n\n'
            + 'Executions are append-then-complete: a row is written on fire and '
            + 'updated once on completion, never afterwards and never deleted. An '
            + 'archived rule keeps its history.',
        tags: TAGS,
        params: RuleParams,
        query: z.object({
            limit: z.coerce.number().int().min(1).max(100).optional().openapi({
                description: 'Page size. Defaults to 25, clamped to 1-100.',
            }),
            cursor: z.string().optional().openapi({
                description:
                    'A `nextCursor` from a previous page. An id that is not on this '
                    + 'rule yields an empty page rather than an error.',
            }),
            status: ExecutionStatus.optional(),
        }),
        success: {
            status: 200,
            description: 'One page of history.',
            schema: ExecutionPageSchema,
        },
        extraResponses: codedErrorResponses({ 403: HISTORY_403 }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/automation/executions/live',
        operationId: 'listLiveAutomationExecutions',
        summary: 'The operator monitor feed',
        description:
            'Two bounded, newest-first lists across every rule: what is in flight, and '
            + 'a recent tail. Each entry carries the rule\'s NAME, which the per-rule '
            + 'history does not.\n\n'
            + '**Poll it; there is no stream.** This is a plain GET with no SSE '
            + 'channel, no ETag and no `Cache-Control`, so a monitor refreshes by '
            + 'asking again.\n\n'
            + 'Takes no parameters — no window, no status filter, no pagination. The '
            + 'caps (100 running, 50 recent) are the whole bound.\n\n'
            + 'A cancelled execution stays `SKIPPED` here since #3300 — it used to '
            + 'appear as an ordinary success, because the dispatcher overwrote the '
            + 'cancellation when it finished.',
        tags: TAGS,
        params: TenantParams,
        success: { status: 200, description: 'The live feed.', schema: LiveFeedSchema },
        extraResponses: codedErrorResponses({ 403: HISTORY_403 }),
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/automation/executions/{id}',
        operationId: 'cancelAutomationExecution',
        summary: 'Cancel an in-flight execution',
        description:
            'The operator interrupt. Marks the execution `SKIPPED` with '
            + '`errorMessage: "Cancelled by operator"` and an `outcomeJson` of '
            + '`{ cancelled: true, cancelledBy: <userId> }`, and stamps `completedAt`.\n\n'
            + '**What it does depends on whether the work has started, and the '
            + 'difference is worth knowing before you rely on it** (#3300, owner '
            + 'ruling 2026-12-05):\n\n'
            + '  · a `PENDING` execution is genuinely STOPPED. The dispatcher claims '
            + 'each row with a `PENDING`-predicated write before acting, so a '
            + 'cancelled row is never claimed and its action never runs.\n'
            + '  · a `RUNNING` execution is RECORDED, not interrupted. No signal '
            + 'reaches the worker — no cancellation token, no job removal — so a '
            + 'handler already running runs to completion and its side effects land: '
            + 'the task is created, the notification sent, the webhook POSTed. What '
            + 'changes is that the row keeps `SKIPPED` and `cancelledBy` instead of '
            + 'being relabelled.\n\n'
            + 'Until #3300 neither held. The claim\'s predicate existed and its result '
            + 'was discarded, so a cancelled-while-pending action ran anyway; and the '
            + 'dispatcher closed every execution with an unconditional update, so the '
            + 'common case — an operator watches a slow execution in the live monitor '
            + 'and cancels it — ended reading `SUCCEEDED` with `errorMessage: null` '
            + 'and the operator\'s outcome replaced. `cancelledBy` is the only record '
            + 'of who intervened and it was the field overwritten.\n\n'
            + 'Only `PENDING` and `RUNNING` executions may be cancelled; anything '
            + 'already resolved is a 400 `EXECUTION_NOT_IN_FLIGHT`. So cancelling is '
            + 'not idempotent — a second call refuses — and that refusal now means '
            + 'one thing rather than two, since a cancellation is no longer silently '
            + 'discarded.\n\n'
            + '**The response is a shape, not the row** — `id`, `status` and '
            + '`completedAt`, which is what a monitor needs to show the cancellation '
            + 'took. It was the raw row until #3298, including the unredacted trigger '
            + 'payload and the server stack trace.\n\n'
            + 'A row that disappears between the eligibility check and the update now '
            + 'answers the same 400 rather than a `200` with a `null` body — the shape '
            + 'forced that, and the broader null-body class is #3297.',
        tags: TAGS,
        params: ExecutionParams,
        body: CancelAutomationExecutionSchema,
        success: {
            status: 200,
            description: 'Enough to show the cancellation took.',
            schema: z
                .object({
                    id: z.string(),
                    status: ExecutionStatus,
                    completedAt: z.string().datetime().nullable(),
                })
                .openapi('AutomationExecutionCancelled'),
        },
        extraResponses: codedErrorResponses({
            400:
                '`EXECUTION_NOT_IN_FLIGHT` — the execution is not `PENDING` or '
                + '`RUNNING`. Raised both when that is already true and when the row '
                + 'resolves between the check and the update, because the remedy does '
                + 'not depend on which: nothing was cancelled. Coded in #3298 — it '
                + 'was English developer prose, which reaches a Bulgarian operator '
                + 'verbatim.',
            403: WRITE_403,
            404: 'No such execution on this farm.',
        }),
    });

    // ─── Analytics ─────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/automation/analytics',
        operationId: 'getAutomationAnalytics',
        summary: 'Automation analytics for a window',
        description:
            'The Analytics tab\'s whole payload in one read: rule counts, a daily '
            + 'series, the top-fired rules, SLA breaches, mean duration and error '
            + 'rate.\n\n'
            + '**Read `truncated` first.** Executions are fetched bounded at 5,000 and '
            + 'bucketed in process, so a busy window answers confidently about its '
            + 'newest 5,000 firings and says so in that one field.\n\n'
            + 'Three figures are not what their names suggest, and each is described '
            + 'on the field: `executions[].date` buckets on UTC rather than the farm\'s '
            + 'day until #3296 and is the farm\'s day now, `slaBreaches` counts the '
            + '`slaBreachedAt` column since #3295 (it was a substring match on '
            + 'another job\'s error prose), '
            + 'and `totalExecutions` is the number considered rather than the number '
            + 'that happened.\n\n'
            + 'Gated at `canRead`, the same bar as every other read on this surface.',
        tags: TAGS,
        params: TenantParams,
        query: z.object({
            days: z.coerce.number().int().min(1).max(365).optional().openapi({
                description:
                    'Window length in days back from now. Defaults to 30. A value '
                    + 'outside 1-365 is a 400 from the query parser; a value inside it '
                    + 'is clamped again in the usecase, so `windowDays` in the response '
                    + 'is the authority. The window is a rolling interval of hours, not '
                    + 'calendar days.',
                example: 30,
            }),
        }),
        success: { status: 200, description: 'The aggregate.', schema: AnalyticsSchema },
        extraResponses: codedErrorResponses({
            400: '`days` is not an integer in 1-365.',
            403: READ_403,
        }),
    });

    // ─── Templates ─────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/automation/templates',
        operationId: 'listAutomationTemplates',
        summary: 'List the starter rule templates',
        description:
            'Static in-process content — no database read, no tenant scoping, and the '
            + 'same list for every farm. The `{tenantSlug}` in the path is there for '
            + 'authorization only.\n\n'
            + 'A template is not a rule: nothing here has an `AutomationRule` behind '
            + 'it until it is imported.',
        tags: TAGS,
        params: TenantParams,
        success: {
            status: 200,
            description: 'Every template.',
            schema: z.array(AutomationTemplateSchema),
        },
        extraResponses: codedErrorResponses({ 403: READ_403 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/automation/templates',
        operationId: 'createAutomationRuleFromTemplate',
        summary: 'Import a template as a draft rule',
        description:
            'Creates a real rule from the template through the ordinary create path, '
            + 'so the same policy, the same `actionConfig` validation and the same '
            + '`AUTOMATION_RULE_CREATED` audit entry apply.\n\n'
            + '**Always `DRAFT`** — the template\'s own status is not honoured, by '
            + 'design: the farm reviews and enables explicitly. Arming it is a '
            + 'subsequent PATCH.\n\n'
            + 'The rule takes the template\'s `name` verbatim, so **importing the same '
            + 'template twice is a 409** on the unique `(tenantId, name)` constraint. '
            + 'Rename the first import before repeating one.\n\n'
            + '`actionConfig` is copied verbatim, `{{...}}` tokens included — they are '
            + 'runtime variables and are not resolved here. A template whose config '
            + 'does not satisfy its own `actionType` is a 400 at import rather than at '
            + 'fire time.',
        tags: TAGS,
        params: TenantParams,
        body: UseAutomationTemplateSchema,
        success: {
            status: 201,
            description:
                'The created DRAFT rule.',
            schema: AutomationRuleSchema,
        },
        extraResponses: codedErrorResponses({
            400: 'Malformed body, or the template\'s config fails validation.',
            403: ADMIN_403,
            404: 'No template carries that `templateId`.',
            409:
                '`CONFLICT` — a rule on this farm already carries the template\'s '
                + 'name, which is what importing the same template twice does. Rename '
                + 'the first import rather than retrying.',
        }),
    });
}
