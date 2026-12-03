/**
 * Zod schemas for automation-rule API input (Workflow Automation Epic 1).
 *
 * The action config is a discriminated union keyed on `actionType`, mirroring
 * `AutomationActionConfig` in `src/app-layer/automation/types.ts`. The trigger
 * filter stays a permissive record at Epic 1 (flat equality map); Epic 4
 * replaces it with the recursive FilterGroup DSL.
 */
// The EXTENDED zod, required by `schema-openapi-zod-import` once anything in
// this file calls `.openapi()` — which #3080 does, to document the automation
// request bodies. Same runtime zod; `.openapi()` is the only addition.
import { z } from '@/lib/openapi/zod';
import { AutomationActionType, AutomationRuleStatus } from '@prisma/client';
import { httpsUrl } from '@/lib/schemas/url';

const Name = z.string().min(1, 'Name is required').max(200).transform((s) => s.trim());
const OptionalDescription = z
    .union([z.string().max(2000).transform((s) => s.trim()), z.null()])
    .optional();

// ─── Action config (discriminated union) ────────────────────────────

export const NotifyUserConfig = z.object({
    userIds: z.array(z.string().min(1)).min(1, 'Select at least one recipient'),
    message: z.string().min(1).max(2000),
    /**
     * Reaches `<Link href={n.linkUrl}>` in the notifications bell
     * (`notifications-bell.tsx:357`). This is the ONLY producer that can put
     * an absolute URL in that column: all ten in-repo producers write relative
     * in-app paths (`/t/<slug>/farm-tasks/<id>`, …), and production agrees —
     * 3660 notification rows carry a link, 0 of them absolute.
     *
     * A relative path is what this field wants and `z.string().url()` rejected
     * one, so the operator-typed form was already the odd one out. Pinning the
     * scheme narrows it; ACCEPTING a relative path is a separate change and is
     * not in this diff.
     */
    linkUrl: httpsUrl().optional(),
}).openapi('AutomationNotifyUserConfig');

export const CreateTaskConfig = z.object({
    title: z.string().min(1).max(300),
    severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
    assigneeUserId: z.string().optional(),
    linkEntityType: z.string().optional(),
    linkEntityIdField: z.string().optional(),
}).openapi('AutomationCreateTaskConfig');

export const UpdateStatusConfig = z.object({
    entityType: z.enum(['Risk', 'Task', 'Practice', 'Issue']),
    field: z.string().min(1),
    toStatus: z.string().min(1),
}).openapi('AutomationUpdateStatusConfig');

export const WebhookConfig = z.object({
    /**
     * `checkWebhookUrl` already refuses a non-https webhook at execution time
     * (`webhook-safety.ts:56`), so the loose schema was not permissive — it
     * was CONTRADICTING the runtime, accepting a rule at save time that could
     * only ever fail when it fired. The pin makes the two agree and moves the
     * refusal to where the operator is looking.
     *
     * Note this is the scheme half only. The SSRF half — private addresses,
     * `.internal`, cloud metadata — stays in `checkWebhookUrl`, which needs
     * DNS and cannot live in a zod schema.
     */
    url: httpsUrl(),
    method: z.enum(['POST', 'PUT', 'PATCH']).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    secretRef: z.string().optional(),
}).openapi('AutomationWebhookConfig');

// VR-7 — invoke a sub-flow group's entry rule.
export const InvokeSubflowConfig = z.object({
    targetGroupId: z.string().min(1),
}).openapi('AutomationInvokeSubflowConfig');

/**
 * A rule's `(actionType, actionConfig)` pair must agree. We validate the
 * config shape against the declared action type via `superRefine` so a
 * NOTIFY_USER rule can't ship a webhook config.
 */
const ACTION_CONFIG_BY_TYPE = {
    NOTIFY_USER: NotifyUserConfig,
    CREATE_TASK: CreateTaskConfig,
    UPDATE_STATUS: UpdateStatusConfig,
    WEBHOOK: WebhookConfig,
    INVOKE_SUBFLOW: InvokeSubflowConfig,
} as const;

/**
 * The five action configs as one union, for the OPENAPI RESPONSE shapes only.
 *
 * Deliberately NOT used as the `actionConfig` field type on the request
 * schemas: those keep `z.record(z.string(), z.unknown())` plus the
 * `superRefine` pairing above, because a union would STRIP keys the five
 * object schemas do not declare and a write path that quietly drops part of a
 * stored config is a worse defect than a loose request contract. The
 * `superRefine` already refuses a config that does not satisfy the schema
 * `actionType` selects, so the union adds no refusal — only stripping.
 *
 * On a read it is exact: whatever is stored passed that check, so it satisfies
 * one of the five.
 */
export const AutomationActionConfigSchema = z
    .union([
        NotifyUserConfig,
        CreateTaskConfig,
        UpdateStatusConfig,
        WebhookConfig,
        InvokeSubflowConfig,
    ])
    .openapi('AutomationActionConfig', {
        description:
            'Shape depends on the rule\'s `actionType`. The pairing is enforced on '
            + 'write: a NOTIFY_USER rule carrying a webhook config is a 400.',
    });

// Filter DSL v2 (Epic 4) — a recursive FilterGroup, OR the legacy flat
// equality map for backward compatibility. The evaluator (filters.ts)
// narrows by structure at read time.
const FilterCondition = z
    .object({
        field: z.string().min(1),
        operator: z.enum(['eq', 'neq', 'in', 'not_in', 'gt', 'lt', 'contains']),
        value: z.union([
            z.string(),
            z.number(),
            z.boolean(),
            z.array(z.string()),
        ]),
    })
    .openapi('AutomationFilterCondition', {
        description: 'One leaf comparison against a field of the event payload.',
    });

/**
 * Recursive group: conditions may be leaf conditions or nested groups.
 *
 * **The `.openapi()` NAME on the lazy is load-bearing, not decoration.** Once
 * this schema became reachable from a registered component (#3080 documents
 * the automation request bodies), an UNNAMED `z.lazy` made the OpenAPI
 * generator recurse until `RangeError: Maximum call stack size exceeded` —
 * there is no `$ref` to terminate on, so it inlines the group inside itself
 * for ever. Naming it turns the self-reference into a ref back to the
 * component. Do not remove the name, and do not add a new recursive schema
 * here without one.
 */
type FilterGroupShape = {
    logic: 'AND' | 'OR';
    conditions: Array<z.infer<typeof FilterCondition> | FilterGroupShape>;
};
const FilterGroup: z.ZodType<FilterGroupShape> = z
    .lazy(() =>
        z.object({
            logic: z.enum(['AND', 'OR']),
            conditions: z.array(z.union([FilterCondition, FilterGroup])),
        }),
    )
    .openapi('AutomationFilterGroup', {
        description:
            'A boolean group over leaf conditions and nested groups. Arbitrarily '
            + 'deep; the evaluator narrows by structure at read time.',
    });

const LegacyFlatFilter = z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean()]),
);

const TriggerFilter = z.union([FilterGroup, LegacyFlatFilter]).nullable().optional();

// PR-E — time-based trigger schedule (for triggerEvent === 'SCHEDULE').
const ScheduleConfig = z
    .object({
        kind: z.literal('DATE_RELATIVE'),
        target: z.enum(['Evidence']),
        offsetDays: z.number().int().min(0).max(365),
    })
    .nullable()
    .optional();

// SLA (Epic 5) + chain (Epic 7) fields — shared by create/update.
const SlaFields = {
    slaWindowMinutes: z.number().int().min(1).max(525600).nullable().optional(),
    slaReminderMinutes: z.number().int().min(1).max(525600).nullable().optional(),
    slaBreachActionType: z.nativeEnum(AutomationActionType).nullable().optional(),
    slaBreachConfig: z.record(z.string(), z.unknown()).nullable().optional(),
    nextRuleId: z.string().min(1).nullable().optional(),
    nextRuleDelay: z.number().int().min(0).max(525600).nullable().optional(),
    elseRuleId: z.string().min(1).nullable().optional(),
    scheduleConfig: ScheduleConfig,
};

export const CreateAutomationRuleSchema = z
    .object({
        name: Name,
        description: OptionalDescription,
        triggerEvent: z.string().min(1, 'Trigger event is required'),
        triggerFilter: TriggerFilter,
        actionType: z.nativeEnum(AutomationActionType),
        actionConfig: z.record(z.string(), z.unknown()),
        status: z.nativeEnum(AutomationRuleStatus).optional(),
        priority: z.number().int().min(0).max(1000).optional(),
        ...SlaFields,
    })
    .superRefine((val, ctx) => {
        const schema = ACTION_CONFIG_BY_TYPE[val.actionType];
        const res = schema.safeParse(val.actionConfig);
        if (!res.success) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['actionConfig'],
                message: `Invalid config for ${val.actionType}: ${res.error.issues[0]?.message ?? 'invalid'}`,
            });
        }
    })
    .openapi('AutomationRuleCreateRequest', {
        description:
            '`actionConfig` is a free-form object HERE and a discriminated union in '
            + 'effect: `superRefine` validates it against the schema `actionType` '
            + 'selects, so a NOTIFY_USER rule carrying a webhook config is a 400 on '
            + '`actionConfig`. The five shapes are listed on the create operation.',
    });

export const UpdateAutomationRuleSchema = z
    .object({
        name: Name.optional(),
        description: OptionalDescription,
        triggerEvent: z.string().min(1).optional(),
        triggerFilter: TriggerFilter,
        actionType: z.nativeEnum(AutomationActionType).optional(),
        actionConfig: z.record(z.string(), z.unknown()).optional(),
        status: z.nativeEnum(AutomationRuleStatus).optional(),
        priority: z.number().int().min(0).max(1000).optional(),
        ...SlaFields,
    })
    .superRefine((val, ctx) => {
        // Only validate config when BOTH type and config are present together
        // (a partial update of just `priority` carries neither).
        if (val.actionType && val.actionConfig) {
            const res = ACTION_CONFIG_BY_TYPE[val.actionType].safeParse(val.actionConfig);
            if (!res.success) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['actionConfig'],
                    message: `Invalid config for ${val.actionType}: ${res.error.issues[0]?.message ?? 'invalid'}`,
                });
            }
        }
    })
    .openapi('AutomationRuleUpdateRequest', {
        description:
            'Every field optional. The `(actionType, actionConfig)` agreement is '
            + 'checked only when BOTH are present, so a PUT changing one of them '
            + 'alone is accepted and the pair can be left inconsistent — send both '
            + 'together when changing either.',
    });

/**
 * The detail sheet's quick practices (Epic 2): the enable/disable toggle and
 * the priority stepper. Heavier reconfiguration — trigger, action, filter,
 * SLA, chain — goes through `UpdateAutomationRuleSchema` on PUT.
 *
 * The `refine` is what makes an empty body a 400 rather than a no-op that
 * answers 200 with the rule unchanged.
 */
export const PatchAutomationRuleSchema = z
    .object({
        status: z.enum(['ENABLED', 'DISABLED']).optional().openapi({
            description:
                'The toggle. Only these two values — a rule is moved to DRAFT or '
                + 'ARCHIVED by other routes, not by this one.',
        }),
        priority: z.number().int().min(0).max(1000).optional().openapi({
            description: 'Higher runs first when several rules match one event.',
            example: 100,
        }),
    })
    .refine((v) => v.status !== undefined || v.priority !== undefined, {
        message: 'Provide status or priority',
    })
    .openapi('AutomationRulePatchRequest', {
        description: 'At least one of `status` or `priority`. Both may be sent together.',
    });

/**
 * Dry run. An ABSENT `sampleData` is not an empty payload: the usecase falls
 * back to the rule's own most recent trigger payload, and only then to `{}`.
 * So a dry run with no body answers about real traffic.
 */
export const DryRunAutomationRuleSchema = z
    .object({
        sampleData: z
            .record(z.string(), z.unknown())
            .optional()
            .openapi({
                description:
                    'A synthetic event payload to evaluate the filter against. Omit to '
                    + "replay the rule's most recent trigger payload instead.",
            }),
    })
    .openapi('AutomationDryRunRequest');

/**
 * The operator interrupt. A literal rather than an enum of one, because the
 * next verb on this route would be a different shape — not another string.
 */
export const CancelAutomationExecutionSchema = z
    .object({
        action: z.literal('cancel').openapi({
            description: 'The only accepted value.',
        }),
    })
    .openapi('AutomationExecutionCancelRequest');

/** Import a pre-built template as a DRAFT rule. */
export const UseAutomationTemplateSchema = z
    .object({
        templateId: z.string().min(1).openapi({
            description: 'An `id` from `GET /automation/templates`.',
            example: 'tpl_overdue_task_escalate',
        }),
    })
    .openapi('AutomationTemplateUseRequest');

export type CreateAutomationRuleBody = z.infer<typeof CreateAutomationRuleSchema>;
export type UpdateAutomationRuleBody = z.infer<typeof UpdateAutomationRuleSchema>;
