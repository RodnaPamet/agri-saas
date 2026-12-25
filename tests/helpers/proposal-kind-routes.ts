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
};
