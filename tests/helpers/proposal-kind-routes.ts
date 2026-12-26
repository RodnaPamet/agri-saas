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
    task_comment: 'tasks/[taskId]/comments',
    // A correction is saved where its record lives, one route per subject.
    'change.task': 'tasks/[taskId]',
    'change.diary_record': 'journal/treatments/[treatmentGroupId]/definition',
    'change.expense': 'grain/costs/[costEntryId]',
    'change.product': 'items/[itemId]',
    'change.stock_count': 'inventory/lots/[lotId]/adjust',
    'change.listing': 'exchange/listings/[listingId]',
    // «Борса», insurance and «Оферти» (#3891).
    listing: 'exchange/listings',
    insurance: 'insurance/leads',
    offer_request: 'offers/leads',
    // A message has one route per composer it can open.
    'message.listing': 'exchange/inquiries',
    'message.thread': 'exchange/threads/[threadId]/messages',
    'message.conversation': '/social/conversations/[conversationId]/messages',
    'message.channel': '/social/channels/[channelId]/posts',
    'page_form.machine': 'assets',
    'page_form.service': 'assets/[id]/maintenance',
    'page_form.contract': 'grain/contracts',
    'page_form.delivery': 'grain/contracts/[contractId]/deliveries',
    'page_form.bin': 'grain/bins',
    'page_form.yield': 'grain/yield-records',
    'page_form.season': 'planning/seasons',
    'page_form.crop_plan': 'planning/crop-plans',
    'page_form.variety': 'planning/crop-varieties',
    'page_form.lease': 'leases',
    'page_form.land_owner': 'arenda/owners',
    'page_form.land_property': 'arenda/properties',
    'page_form.block': 'locations',
    'page_form.farm_details': 'admin/farm-profile',
    'page_form.product': 'items',
    'page_form.member_invite': 'admin/members',
    'page_form.member_certificates': 'admin/members/[membershipId]/certificates',
    'page_form.evidence': 'evidence/[id]',
    'page_form.article': 'knowledge',
    'page_form.epord': 'agro/epord-notices',
    'page_form.rent_payment': 'leases/[leaseId]/payments',
    'page_form.diary_entry': 'journal/[id]',
    'page_form.public_page': 'farm-brand',
    'page_form.agri_event': 'admin/agri-events',
    'page_form.promotion': 'admin/promotions',
    'page_form.company': 'admin/companies/[id]',
    'page_form.day_prices': 'admin/market-prices/overrides',
};

/**
 * The file that answers a route of the map. Most are under a farm; a path that
 * starts with `/` belongs to the person, whatever farm is open.
 */
export function routeFileOf(route: string): string {
    const base = route.startsWith('/') ? 'src/app/api' : 'src/app/api/t/[tenantSlug]/';
    return `${base}${route}/route.ts`;
}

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
    task_comment: 'POST …/comments: writing on a task is part of every farm, as making one is.',
    crop_season: 'POST …/crop-seasons: a parcel and its history are part of every farm.',
    insurance: 'POST /insurance/leads: a parcel can be insured on every farm, whatever its modules.',
    offer_request: 'POST /offers/leads: the catalogue of offers is the same for every farm.',
    'message.thread': 'POST …/messages: a conversation already going is answered even after «Борса» is switched off.',
    'message.conversation': 'Personal messages belong to the person; a feature flag guards them, no module.',
    'message.channel': 'Channels belong to the person; a feature flag guards them, no module.',
    'page_form.machine': 'POST /assets: the machines are part of every farm, whatever its modules.',
    'page_form.service': 'POST …/maintenance: a machine\'s services are part of every farm, as the machine is.',
    'page_form.lease': 'POST /leases: rented land is part of every farm, whatever its modules.',
    'page_form.land_owner': 'POST /arenda/owners: the owners of rented land, as the leases are.',
    'page_form.land_property': 'POST /arenda/properties: the owners\' properties, as the leases are.',
    'page_form.block': 'POST /locations: the blocks are part of every farm, whatever its modules.',
    'page_form.farm_details': 'PUT /admin/farm-profile: every farm has its details; the role guards them, no module.',
    'page_form.member_invite': 'POST /admin/members: every farm has its people; the role guards them, no module.',
    'page_form.member_certificates': 'PUT /admin/members/[membershipId]/certificates: as the invitation, the role guards it.',
    'page_form.evidence': 'PUT /evidence/[id]: every farm keeps its documents, whatever its modules.',
    'page_form.article': 'POST /knowledge: every farm has its own library.',
    'page_form.epord': 'POST /agro/epord-notices: the law asks it of every farm that sprays, whatever its modules.',
    'page_form.rent_payment': 'POST …/payments: rented land is part of every farm, whatever its modules.',
    'page_form.public_page': 'PUT /farm-brand: a feature flag guards it, asked before the form is prepared; no module.',
    'page_form.agri_event': 'POST /admin/agri-events: only the platform farm has it, which is asked instead of a module.',
    'page_form.promotion': 'POST /admin/promotions: only the platform farm has it, which is asked instead of a module.',
    'page_form.company': 'PATCH /admin/companies: only the platform farm has it, which is asked instead of a module.',
    'page_form.day_prices': 'PUT …/overrides: only the platform farm has it, which is asked instead of a module.',
};
