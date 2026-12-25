/**
 * Where each assistant proposal is SAVED: the route the person's own form posts
 * to, after they have checked the draft. The assistant calls none of these.
 *
 * One map for the two guards that need it — that a kind has a mounted form
 * (`assistant-proposes-but-never-writes`), and that the tool preparing it asks
 * for the module that route asks for (`assistant-tools-go-through-usecases`).
 */
export const PROPOSAL_KIND_ROUTE: Record<string, string> = {
    treatment: 'journal/treatments',
    activity: 'journal/activities',
    // The body `CreateCostEntrySchema` validates; the phone books a
    // proposed expense through its batch twin, `grain/costs/batch`.
    cost: 'grain/costs',
    // «Нова доставка» (2026-12-24), on the web and on the phone.
    stock_receipt: 'inventory/receipts',
    // Daily field work (#3891). The last three are posted under one parcel.
    task: 'farm-tasks',
    field_note: 'agro/parcels/[parcelId]/comments',
    weeds: 'agro/parcels/[parcelId]/weed-observations',
    crop_season: 'agro/parcels/[parcelId]/crop-seasons',
    task_close: 'tasks/[taskId]/status',
    // A correction is saved where its record lives, one route per subject.
    'change.task': 'tasks/[taskId]',
    'change.diary_record': 'journal/treatments/[treatmentGroupId]/definition',
    'change.expense': 'grain/costs/[costEntryId]',
    'change.product': 'items/[itemId]',
    'change.stock_count': 'inventory/lots/[lotId]/adjust',
};

/**
 * The routes of one kind, each under its own name: a kind has one, and
 * `change` has one per record it can correct. None at all for a kind nobody
 * recorded, which is what both guards look for.
 */
export function routesOfKind(kind: string): readonly (readonly [name: string, route: string])[] {
    return Object.entries(PROPOSAL_KIND_ROUTE).filter(([name]) => name === kind || name.startsWith(`${kind}.`));
}

/**
 * Kinds whose route asks for NO module, each with why that is right. Tasks and
 * parcels are part of every farm, so there is nothing for the tool to ask
 * first. A route that gains a gate makes its line here stale, and the guard
 * fails until the tool asks for the same module.
 */
export const UNGATED_KINDS: Readonly<Record<string, string>> = {
    task: 'POST /farm-tasks: tasks are part of every farm, whatever its modules.',
    field_note: 'POST …/comments: a parcel and its notes are part of every farm.',
    weeds: 'POST …/weed-observations: a parcel and its weeds are part of every farm.',
    'change.task': 'PATCH /tasks/[taskId]: a task is part of every farm, corrected or not.',
    task_close: 'POST …/status: closing a task is part of every farm, as making one is.',
    crop_season: 'POST …/crop-seasons: a parcel and its history are part of every farm.',
};
