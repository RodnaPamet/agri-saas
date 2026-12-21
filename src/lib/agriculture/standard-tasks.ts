/**
 * The task library's 50 standard tasks (agri-saas #3656; owner, 2026-12-21:
 * «build a library of standard tasks — spraying, fertilizing, sowing,
 * reaping — the farmer … chooses a standard task and only adjusts the
 * details», then «make them 50», sorted from most to least used).
 *
 * ORDER IS THE RANKING: most often used first, by how often an arable farm
 * meets each in a season. Each names a key of the farm-task-type catalogue
 * (`farm-task-types.ts`), so a task made from it is typed like any other,
 * and an operation type where the task is a field operation with products.
 * The words live in `messages/*` under `taskLibrary.standard.<key>` — the
 * web and the phone read the same text through `GET …/task-templates`.
 */
import type { FieldOperationType } from '@prisma/client';

export interface StandardTask {
    readonly key: string;
    readonly farmTaskType: string;
    readonly operationType: FieldOperationType | null;
}

export const STANDARD_TASKS: readonly StandardTask[] = [
    { key: 'SPRAY', farmTaskType: 'PEST_CONTROL', operationType: 'SPRAY' },
    { key: 'SPRAYER_WASH', farmTaskType: 'CLEANING', operationType: null },
    { key: 'CROP_SCOUTING', farmTaskType: 'SCOUTING', operationType: null },
    { key: 'REFUELLING', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'HAUL_PRODUCE', farmTaskType: 'HARVESTING', operationType: null },
    { key: 'TILLAGE', farmTaskType: 'TILLAGE', operationType: null },
    { key: 'FERTILIZE', farmTaskType: 'FERTILIZING', operationType: 'FERTILIZE' },
    { key: 'SOWING', farmTaskType: 'SEEDING', operationType: 'SEED' },
    { key: 'HARVEST', farmTaskType: 'HARVESTING', operationType: null },
    { key: 'WEIGHBRIDGE', farmTaskType: 'RECORD_KEEPING', operationType: null },
    { key: 'GRAIN_MOISTURE', farmTaskType: 'STORAGE', operationType: null },
    { key: 'LOAD_FOR_SALE', farmTaskType: 'STORAGE', operationType: null },
    { key: 'RECEIVE_DELIVERY', farmTaskType: 'STORAGE', operationType: null },
    { key: 'MACHINE_SERVICE', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'STORED_GRAIN_CHECK', farmTaskType: 'STORAGE', operationType: null },
    { key: 'TYRES_CHECK', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'NOZZLES_CHECK', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'MACHINE_REPAIR', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'MACHINE_CLEANING', farmTaskType: 'CLEANING', operationType: null },
    { key: 'GRAIN_CLEAN_DRY', farmTaskType: 'STORAGE', operationType: null },
    { key: 'PEST_TRAPS', farmTaskType: 'SCOUTING', operationType: null },
    { key: 'PPP_PACKAGING', farmTaskType: 'CLEANING', operationType: null },
    { key: 'STOCKTAKE', farmTaskType: 'RECORD_KEEPING', operationType: null },
    { key: 'STORE_DISINFECT', farmTaskType: 'CLEANING', operationType: null },
    { key: 'CALIBRATION', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'GRAIN_SAMPLING', farmTaskType: 'RECORD_KEEPING', operationType: null },
    { key: 'ROLLING', farmTaskType: 'TILLAGE', operationType: null },
    { key: 'MULCHING', farmTaskType: 'MULCHING', operationType: null },
    { key: 'WEAR_PARTS', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'MOW_MARGINS', farmTaskType: 'INFRASTRUCTURE', operationType: null },
    { key: 'RODENT_CONTROL', farmTaskType: 'PEST_CONTROL', operationType: null },
    { key: 'SEASON_PREP', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'WINTERISE', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'GPS_SETUP', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
    { key: 'DITCHES', farmTaskType: 'INFRASTRUCTURE', operationType: null },
    { key: 'YARD_UPKEEP', farmTaskType: 'INFRASTRUCTURE', operationType: null },
    { key: 'GRAIN_FUMIGATION', farmTaskType: 'STORAGE', operationType: null },
    { key: 'SUBSOILING', farmTaskType: 'TILLAGE', operationType: null },
    { key: 'RESEEDING', farmTaskType: 'SEEDING', operationType: 'SEED' },
    { key: 'COVER_CROP', farmTaskType: 'COVER_CROP', operationType: 'SEED' },
    { key: 'MANURE', farmTaskType: 'SOIL_AMENDMENT', operationType: 'FERTILIZE' },
    { key: 'STONE_PICKING', farmTaskType: 'INFRASTRUCTURE', operationType: null },
    { key: 'SOIL_SAMPLES', farmTaskType: 'SOIL_SAMPLE', operationType: null },
    { key: 'LIMING', farmTaskType: 'SOIL_AMENDMENT', operationType: 'FERTILIZE' },
    { key: 'IRRIGATION', farmTaskType: 'IRRIGATION', operationType: null },
    { key: 'SAFETY_BRIEFING', farmTaskType: 'RECORD_KEEPING', operationType: null },
    { key: 'RENT_PAYMENT', farmTaskType: 'RECORD_KEEPING', operationType: null },
    { key: 'CROP_INSURANCE', farmTaskType: 'RECORD_KEEPING', operationType: null },
    { key: 'SUBSIDY_APPLICATION', farmTaskType: 'RECORD_KEEPING', operationType: null },
    { key: 'MOT_INSPECTION', farmTaskType: 'EQUIPMENT_MAINTENANCE', operationType: null },
];
