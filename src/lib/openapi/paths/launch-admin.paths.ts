/**
 * The launch console (P11.8, #1202, OD29): open registration nationally, and
 * close it again by hand. Platform-key gated, like the flag console it writes
 * through. See `docs/runbooks/launch.md` and `docs/runbooks/launch-rollback.md`.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { OpenLaunchBody, RollbackLaunchBody } from '@/app-layer/schemas/launch.schemas';
import { op } from './helpers';
import { SocialSloVerdictSchema } from './social-slo.schema';

const TAGS = ['Platform operations'];
const PLATFORM_KEY = [{ platformAdminKey: [] }];

const GATE_REFUSALS = {
    401: { description: 'A key was supplied and did not match. RAW body `{ "error": "Unauthorized" }`.' },
    503: {
        description:
            '`PLATFORM_ADMIN_API_KEY` is UNSET, so the endpoint is unavailable: not an '
            + 'authentication failure.',
    },
} as const;

const FlagSnapshot = z
    .object({
        key: z.string(),
        exists: z.boolean().openapi({
            description: 'False when no row existed before the launch. A rollback leaves such a flag OFF.',
        }),
        enabled: z.boolean(),
        cohorts: z.array(z.string()),
    })
    .openapi('LaunchFlagSnapshot');

const LaunchMode = z.enum(['launch', 'rehearsal']).openapi({
    description:
        '`launch` widens `auth.open-registration` and `social.referrals` (owner ruling '
        + '2026-12-21). `rehearsal` widens only `launch.rehearsal`, which gates nothing, so '
        + 'the snapshot, chain, restore and email path can be exercised in production with no '
        + 'user-visible effect.',
});

const LaunchState = z
    .object({
        state: z.enum(['open', 'closed']),
        mode: LaunchMode.optional().openapi({ description: 'Present when `state` is `open`.' }),
        openedAt: z.string().datetime({ offset: true }).optional(),
        snapshot: z.array(FlagSnapshot).optional().openapi({
            description: 'The pre-launch rows a rollback restores. Present when `state` is `open`.',
        }),
        lastRolledBackAt: z.string().datetime({ offset: true }).nullable().optional().openapi({
            description: 'Present when `state` is `closed`: the newest `launch` chain entry, if any.',
        }),
    })
    .openapi('LaunchState');

const GuardStatus = z
    .object({
        mode: z.enum(['dry_run', 'enforce']).openapi({
            description:
                '`dry_run` while the `launch.rollback-dry-run` flag is on: a breach is logged '
                + 'and mailed, and nothing changes. Absent flag means `enforce`.',
        }),
        streak: z.number().int().nullable().openapi({
            description:
                'Consecutive breached readings so far. NULL when Redis cannot be read, in which '
                + 'case the guard trips on the FIRST breached reading.',
        }),
        tripAfterReadings: z.number().int(),
        verdict: SocialSloVerdictSchema.openapi({
            description: 'The same social SLO verdict `/api/readyz` reports as `capabilities.socialSlo`.',
        }),
    })
    .openapi('LaunchGuardStatus');

export function registerLaunchAdminPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/admin/launch',
        operationId: 'readLaunchState',
        summary: 'The launch state and what the rollback guard would do now',
        description:
            'Read-only. The state comes from the newest entry in the `launch` platform audit '
            + 'chain, which is also where the pre-launch snapshot lives.',
        tags: TAGS,
        security: PLATFORM_KEY,
        success: {
            status: 200,
            description: 'The launch state and the guard status.',
            schema: z.object({ launch: LaunchState, guard: GuardStatus }),
        },
        extraResponses: { ...GATE_REFUSALS },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/launch',
        operationId: 'openLaunch',
        summary: 'Open the launch, or a rehearsal of it',
        description:
            'Appends `LAUNCH_OPENED` with a snapshot of the launch keys FIRST, then turns each '
            + 'key on for everybody through the flag console\'s own write path. `mode` has no '
            + 'default, so a typo cannot open the real launch.\n\n'
            + 'Re-opening after a rollback is this same call; the guard never re-opens. '
            + '`FEATURE_FLAGS_FORCE_OFF` is not reachable from here.',
        tags: TAGS,
        security: PLATFORM_KEY,
        body: OpenLaunchBody,
        success: {
            status: 201,
            description: 'The launch is open.',
            schema: z.object({ launch: LaunchState }),
        },
        extraResponses: {
            ...GATE_REFUSALS,
            400: { description: '`mode` absent or not `launch` / `rehearsal`.' },
            409: { description: '`LAUNCH_ALREADY_OPEN`: roll the open one back first.' },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/launch/rollback',
        operationId: 'rollbackLaunch',
        summary: 'Close the launch by hand',
        description:
            'Restores the snapshot taken when the launch opened, appends '
            + '`LAUNCH_ROLLED_BACK` with `reason`, and mails platform staff. People who joined '
            + 'while it was open keep their access. Answers 200 with `rolledBack: false` when '
            + 'nothing is open, so a retry after a lost response is harmless.',
        tags: TAGS,
        security: PLATFORM_KEY,
        body: RollbackLaunchBody,
        success: {
            status: 200,
            description: 'What was restored, and how many staff were mailed.',
            schema: z.object({
                result: z.object({
                    rolledBack: z.boolean(),
                    mode: LaunchMode.optional(),
                    restored: z.array(FlagSnapshot).optional(),
                    reason: z.literal('not_open').optional(),
                }),
                notified: z.number().int(),
            }),
        },
        extraResponses: { ...GATE_REFUSALS, 400: { description: '`reason` absent or empty.' } },
    });
}
