import { ACCOUNT_ACTIONS } from './areas/account';
import { DIARY_ACTIONS } from './areas/diary';
import { DOCUMENTS_ACTIONS } from './areas/documents';
import { FARM_ACTIONS } from './areas/farm';
import { GRAIN_ACTIONS } from './areas/grain';
import { GUESTS_ACTIONS } from './areas/guests';
import { KNOWLEDGE_ACTIONS } from './areas/knowledge';
import { MACHINES_ACTIONS } from './areas/machines';
import { MAP_ACTIONS } from './areas/map';
import { MARKET_ACTIONS } from './areas/market';
import { MESSAGES_ACTIONS } from './areas/messages';
import { ORGANISATION_ACTIONS } from './areas/organisation';
import { PLANNING_ACTIONS } from './areas/planning';
import { PLATFORM_ACTIONS } from './areas/platform';
import { RENT_ACTIONS } from './areas/rent';
import { STOCK_ACTIONS } from './areas/stock';
import { TASKS_ACTIONS } from './areas/tasks';
import type { AssistantAction } from './types';

export type { ActionWay, AssistantAction } from './types';

/** One file per area, so two changes that add actions rarely meet in one file. */
export const ACTIONS_BY_AREA: Readonly<Record<string, readonly AssistantAction[]>> = {
    tasks: TASKS_ACTIONS,
    diary: DIARY_ACTIONS,
    map: MAP_ACTIONS,
    grain: GRAIN_ACTIONS,
    stock: STOCK_ACTIONS,
    planning: PLANNING_ACTIONS,
    rent: RENT_ACTIONS,
    machines: MACHINES_ACTIONS,
    documents: DOCUMENTS_ACTIONS,
    knowledge: KNOWLEDGE_ACTIONS,
    market: MARKET_ACTIONS,
    messages: MESSAGES_ACTIONS,
    account: ACCOUNT_ACTIONS,
    farm: FARM_ACTIONS,
    platform: PLATFORM_ACTIONS,
    organisation: ORGANISATION_ACTIONS,
    guests: GUESTS_ACTIONS,
};

export const ASSISTANT_ACTIONS: readonly AssistantAction[] = Object.values(ACTIONS_BY_AREA).flat();
