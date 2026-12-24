import type { AssistantAction } from './types';

export type { ActionWay, AssistantAction } from './types';

/** One file per area, so two changes that add actions rarely meet in one file. */
export const ACTIONS_BY_AREA: Readonly<Record<string, readonly AssistantAction[]>> = {};

export const ASSISTANT_ACTIONS: readonly AssistantAction[] = Object.values(ACTIONS_BY_AREA).flat();
