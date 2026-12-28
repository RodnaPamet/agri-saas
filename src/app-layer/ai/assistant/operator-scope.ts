/**
 * What the assistant is for a МЕХАНИЗАТОР (agrent-ios#915): their own tasks,
 * the map, field risk and «Профил». Nothing else.
 *
 * ## Why this has a file of its own
 *
 * Everywhere else this role is confined by the ADDRESS of a request
 * (`isOperatorAllowedPath`). The assistant's tools run behind ONE address and
 * call usecases, and almost every usecase admits this role: `assertCanRead`
 * refuses no role there is. So once `/assistant/stream` lets a machine operator
 * in, the address protects nothing, and what does is this list:
 *
 *   · it is an ALLOWLIST. `ASSISTANT_TOOLS` is never consulted for this role,
 *     so a tool added there tomorrow does not exist here until it is written
 *     into `operator-tools.ts`;
 *   · it is asked of the REQUEST (`isConfinedOperator(ctx)`), where tools are
 *     offered and again where one is run. No caller passes it, so none forgets.
 */
import type { RequestContext } from '@/app-layer/types';
import { codedForbidden } from '@/lib/errors/types';
import { isFeatureEnabled } from '@/lib/feature-flags';

/** The tools this role has. `operator-tools.ts` defines each of them. */
export const OPERATOR_TOOL_NAMES = [
    'list_farm_tasks',
    'propose_task_comment',
    'list_blocks',
    'analyze_block_risk',
    'parcel_risk_trend',
    'open_screen',
] as const;
export type OperatorToolName = (typeof OPERATOR_TOOL_NAMES)[number];

/** The screens `open_screen` may open for them. */
export const OPERATOR_SCREEN_KEYS = [
    'tasks.open',
    'tasks.open-one',
    'map.open',
    'map.open-block',
    'map.open-parcel',
    'map.risk',
    'account.open',
] as const;
const SCREENS: ReadonlySet<string> = new Set(OPERATOR_SCREEN_KEYS);

export function isOperatorScreen(key: string): boolean {
    return SCREENS.has(key);
}

/**
 * Whether this request is a machine operator's.
 *
 * The role itself, or `confinedOperator`, which `getTenantCtx` sets from
 * `isOperatorMembership`: a custom role can give an operator's membership
 * another effective role, and the lockdown holds them all the same.
 */
export function isConfinedOperator(ctx: Pick<RequestContext, 'role' | 'confinedOperator'>): boolean {
    return ctx.confinedOperator === true || ctx.role === 'MECHANISATOR';
}

/**
 * Refuses a machine operator until the owner turns this on. The same refusal
 * they had before it existed, and nothing at all for any other role.
 */
export async function assertAssistantOpenToRole(ctx: RequestContext): Promise<void> {
    if (!isConfinedOperator(ctx)) return;
    if (await isFeatureEnabled('assistant.mechanisators', ctx.userId)) return;
    throw codedForbidden('OPERATOR_SCOPE', 'This screen is not available to a machine operator.');
}
