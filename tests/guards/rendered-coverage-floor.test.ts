/**
 * Rendered / browser coverage floor — a STAGED UPWARD ratchet.
 *
 * Roadmap-4 made the behavioural-coverage registry an append-only
 * list of named high-risk primitives. What it did NOT do is stop the
 * rendered- and E2E-test *population* from shrinking: a PR could
 * delete a dozen `tests/rendered/` files and every structural
 * ratchet would stay green.
 *
 * This guard is the opposite of the `as any` ratchet. That one is a
 * downward ratchet — debt must only shrink. This is an UPWARD
 * ratchet — real-behaviour verification must only grow:
 *
 *   1. The count of rendered behavioural tests, E2E specs, and
 *      registered high-risk primitives must each stay AT OR ABOVE a
 *      floor. Deleting verification trips CI.
 *   2. A slack sentinel: when the live count runs well above its
 *      floor, the floor MUST be raised in the same PR. That is the
 *      "staged" part — added verification is locked in as the new
 *      minimum, so a later PR cannot silently spend the surplus.
 *
 * Floors only ever move UP. After a PR that adds rendered/E2E tests,
 * raise the matching floor here to the new count.
 *
 * See docs/verification-policy.md and docs/frontend-assurance-model.md.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { baseSha } from '../helpers/ratchet-base';

const ROOT = path.resolve(__dirname, '../..');

/**
 * Coverage floors. UPWARD ratchet — only ever edited higher, in the
 * same PR that adds the tests. History:
 *   • 2026-05-22 — Roadmap-7 P4: established at the post-roadmap-4
 *     population (126 rendered / 36 E2E / 5 registered primitives).
 */
// Bumped 126 → 135 by the edit-columns gear-fix repro test +
// other recent additions across the parity roadmap PRs.
//
// R31 (Bundle 1) — adjusted 135 → 134. The
// `tests/rendered/canvas-help-strip.test.tsx` rendered test
// was retired alongside the `CanvasHelpStrip` component (the
// "one message per state" design verdict moved the onboarding
// affordance into the empty-state hint at canvas-bottom-centre).
// This is the documented exception the rendered-floor ratchet
// explicitly contemplates: "if a test was legitimately merged
// or renamed, account for it." The floor will resume its
// upward-only ratchet from 134 on the next addition.
// Raised 134 → 143 (2026-06-03): button icon-as-child row test +
// accumulated rendered-test gains since the last bump.
// Raised 143 → 152 (2026-06-06): asset/risk modal-field, asset-criticality,
// and asset-KPI-trendline rendered tests.
// Raised 173 → 181 + 36 → 41 (2026-06-16): offline operator PWA harden —
// the offline-field-panel rendered test (cold-reload snapshot + offline
// mark→queue→reconnect→sync) + the offline-field-sync Playwright E2E, plus
// accumulated rendered/e2e gains since the last bump. Locked to the live
// counts so the added real-behaviour verification can't silently regress.
// Raised 41 → 50 (2026-06-17): the QA-depth ag E2E suite — 9 new
// tests/e2e/ag-*.spec.ts (location-import, spray-operation, inventory-
// traceability, harvest-yield, crop-plan, grain-contracts, agro-signals,
// offline-queue, and the parcel/spray-map visual baseline). Locked to the
// live count of 50.
// Raised 181 → 190 (feat/ai-vision): the PestSuggestionCard rendered test
// (tests/rendered/pest-suggestion-card.test.tsx) locks the advisory
// invariants — confidence %, the "not a diagnosis" disclaimer, the
// lab-vs-field caveat, low-confidence flagging, and the absence of an
// "apply" mutation — plus accumulated rendered gains.
// Lowered 190 → 184 when the risk-matrix UI was removed: the deleted
// RiskMatrix component + admin editor took 6 rendered tests with them
// (risk-matrix-{cell,legend,engine,movement,ale-overlay} + admin editor).
// Lowered 184 → 183 in the agricultural-assets rework: the asset CIA
// triad was removed, so `asset-criticality.test.tsx` (the CIA criticality
// component test) was deleted with it.
// Documented downward exceptions; the floor resumes its upward ratchet here.
// Raised 192 → 201 (feat/trends-page): the Trends UI adds rendered coverage —
// trends-prices-tab (loading/empty+operator/ready states + commodity & range
// refetch wiring), trends-page-client (two-tab shell, Prices default),
// market-trends-widget (headline + sparkline + tap-through), plus accumulated
// rendered gains. Locked to the live count of 201.
// Raised 201 → 210 (grain-contracts defect fixes): the contracts list error
// surface adds rendered coverage — grain-contracts-error-state locks that a
// failed list read renders the error copy rather than the "no results" empty
// state (for both an HTTP failure and a network throw), that stale rows
// survive a failed background refetch, and that the multi-select facet still
// goes out comma-joined — plus accumulated rendered gains.
// Raised 219 → 223 (coverage wave 23): the `NewCropPlanModal` and
// `InventoryClient` rendered suites — crop-plan request shaping + inline
// season/crop-type/variety creation + the parcel picker, and the inventory
// cursor accumulator + dual-mode product modal + the receive/adjust
// movement endpoints — plus accumulated rendered gains. Locked to the live
// count of 223.
// Raised 223 → 224 (#464, rendered-suite viewport audit): `viewport-helper`
// locks the jsdom viewport mechanism by EXECUTING it — the `matchMedia` stub
// in `tests/rendered/setup.ts` answers `matches: false` to every query, which
// makes `useMediaQuery` resolve to `mobile`, which makes every
// `<DataTable mobileFallback="card">` render cards and leaves the desktop
// `<table>` branch unreachable. That coupling spans two directories and was
// silently deciding which branch ~223 tests exercised; the suite asserts the
// default resolves to a phone, that each `setViewport` band resolves to its
// device, that `restoreViewport` restores, and that the DataTable branch
// follows.
//
// Raised 224 → 225 (#465, combobox stable accessible name): the
// `combobox-stable-accessible-name` rendered suite locks the trigger's
// accessible NAME to the FormField label — stable across a selection
// change — plus the aria-label > aria-labelledby > selected-text/
// placeholder precedence chain and the axe `button-name` fallback that
// must survive it.
//
// Both landed the same day and each independently raised the floor to 224;
// the conflict resolution is 225, the live count with both suites present.
// Lowered 225 → 223 in the compliance uproot (2026-08-07): four rendered
// suites were deleted alongside the components they verify —
// practice-roi-card, practice-exceptions-panel, test-plan-schedule-section and
// test-dashboard-g2-section. This is the documented exception the ratchet
// contemplates ("if a test was legitimately merged or renamed, account for
// it").
//
// Lowered 223 → 207 in the risk-quantification uproot (2026-08-08). The same
// exception, and the count is exact: 21 suites are gone versus main, and every
// one of them verified a component that no longer exists —
//   risk register / scoring UI (9): risk-assessment-panel, risk-board-page,
//     risk-dashboard-portfolio-honesty, risk-modal-fields,
//     risk-score-explainer-escape, risk-score-explainer-provenance,
//     risk-treatment-plan-card, score-explainer-retry,
//     polish-15-assessment-conflict
//   FAIR / Monte-Carlo (3): fair-calibration-panel, monte-carlo-stage,
//     ale-histogram
//   charts + rails whose only consumer was a risk surface (4):
//     loss-exceedance-reference-lines, sankey-chart, ai-assist-rail,
//     org-drilldown-load-more
//   practice exoskeleton, already accounted for above (4)
//   schemes-disclosure (1) — the certification /schemes page it asserted on
//     was replaced by the support-measures page.
// No surviving component lost its rendered coverage. The floor resumes its
// upward-only ratchet from 207.
//
// Raised 207 → 216 (2026-08-13). Six of the nine are
// `trends-operator-hint.test.tsx`, covering the Prices tab's empty-state hint
// per commodity feed — the branch that told an operator staring at an empty
// urea chart to configure two env vars that cannot produce a urea row.
//
// Lowered 216 → 211 in GRC teardown phase 2 (2026-08-13). Five rendered
// suites lost their subject entirely — every one is a deleted GRC surface,
// and each was verified to have no surviving component to re-point at:
//   audit-cycle-date-range   — the AuditCycle period picker (/audits gone)
//   create-finding-modal     — the Finding create modal (/findings gone)
//   policies-list-columns    — PoliciesClient's column set (/policies gone)
//   traceability-panel-link  \ TraceabilityPanel, the cross-entity link/
//   traceability-panel-undo  / unlink surface, deleted with the component
// The Epic 67 undo-toast contract the two traceability suites also carried
// survives on the other registered sites (see epic-67-rollout-coverage).
// Raised 229 -> 231 by #921. Two suites, both about a write the operator was
// told had succeeded: `offline-conflict-is-not-queued` (a 409-parked journal
// edit reported as 'queued' and closed like a save) and the delete-confirm
// suite already on disk. Raised WITH the tests rather than spending the slack —
// the slack exists for a lag, not as a budget.
// Raised 231 -> 232 by #924 (outbox-first-attempt-idempotency): the first
// online attempt now carries the same Idempotency-Key its replays carry, so a
// response lost after the server committed can no longer duplicate the write.
// Raised 232 -> 233 by #923 (offline-refused-work-banner): a write the server
// refuses is parked instead of destroyed, and the banner is what makes the
// park an improvement rather than a silently stuck row.
// Raised 233 -> 234 by #926 (journal-entry-modal-submit-outcomes): the first
// rendered test to MOUNT JournalEntryModal. #922 fixed a refused edit closing
// the modal like a save and proved it at the hook only — the surface where the
// defect actually lived had no behavioural cover at all.
// Raised 234 -> 235 by #933 (field-panel-failed-enqueue-reverts): a failed
// enqueue used to leave a phantom DONE on screen and in the persisted
// snapshot while telling the operator it had been reverted.
// Raised 235 -> 236 by the parcel-archive page test: the page shipped with
// its STRUCTURE pinned (detail shell, MetaStrip, one primary per file) and
// nothing asserting what a farmer sees. The first run of that test found a
// real defect — the harvest-year rule ("an autumn-sown crop belongs to the
// FOLLOWING year") was passed as `hint`, which FormField renders behind an
// info icon, so the one sentence that decides whether wheat is filed under
// 2025 or 2026 was invisible by default.
// 236 → 237: exchange-messaging-ui covers the two messaging screens. Its
// value is the retraction assertion, which was added with a `body: null`
// fixture, passed, and did NOT redden when the component was mutated to
// `m.body ?? tombstone` — behaviourally identical for that row. The
// fixture is adversarial now (deleted AND carrying a body) so the test
// pins the flag rather than body-nullity.
// 237 → 240: the insurance calculator (#1120). Three files, each carrying its
// own kind of proof rather than three views of one flow — `step-wizard`
// mutation-proves the five primitive fixes one test apiece,
// `insurance-quote-wizard` prices the reference figures on the phone default
// AND desktop, and `insurance-quote-wizard-bg` renders the same flow in
// Bulgarian, which is the app's DEFAULT locale and so the screen most farmers
// actually see.
// 240 → 241: the calculator's accessibility pass (#1122) — axe across all three
// steps on the phone default, the keyboard-only walk, and the live region. It is
// its own file rather than more cases in `insurance-quote-wizard` because the
// dismissal assertions have to force the DESKTOP path: on a phone `Modal` is a
// Vaul drawer whose dismissal jsdom cannot drive, so an Escape assertion there
// passes whether or not the confirm exists.
//
// Raised because this PR ADDS verification, which is what this ratchet asks of a
// PR that adds rendered tests. Nothing here lowers a floor or widens a baseline
// to go green — #1122's brief forbids that, and the two are opposite moves.
// 242 → 243: `swipe-to-close.test.tsx` (P2.5, #1304's sibling) — drag-to-dismiss
// for the nav drawer. The cases that matter are the ones that must NOT fire: a
// vertical scroll that wanders sideways, a pull against the hinge, a touch on a
// closed sheet, an iOS-cancelled touch. All five gesture rules are
// mutation-proved, each reddening exactly one case.
//
// 243 → 244: `account-nav.test.tsx` (P2.7) — the account shell's section
// nav. The shell exists because /account/profile and /account/security were
// two unrelated full-screen pages with no way between them; this nav is that
// way, so both sections present, aria-current rather than colour alone, and
// 44px targets are the properties worth holding.
//
// 244 → 245 (P3.8): `tests/rendered/farm-wizard.test.tsx`. Fourteen cases
// over the six-step registration wizard, pinning the three things the API
// contracts force — the ЕИК check travels in a BODY (a GET would put a
// possible ЕГН in a URL that iOS CFNetwork logs), a valid-looking ЕГН blocks
// the step rather than warning, and step 6 never implies the ЕИК was
// ACCEPTED because `pending_review` is returned unconditionally.
// 249 → 250: `install-hint-server-snapshot.test.tsx` (#1471). The first
// SERVER-rendered test in the repo — the nine existing install-hint cases all
// run where `navigator` exists, so none of them can see a conversion that
// reads a browser global during render.
// 250 → 251: `breadcrumbs-context-identity.test.tsx` (#1471). Every existing
// breadcrumbs guard is a text-level source grep — `breadcrumbs={` appears in
// the file, a page renders the provider — so nothing in the repo rendered
// `BreadcrumbsProvider` and watched what it publishes. The provider's trail
// fell back to a fresh `[]` whenever the stack was empty, which gave the
// context a new value on every render and re-rendered every consumer; the
// trail still DISPLAYED correctly, which is why a grep could never see it.
// Raised to this branch's own live count, measured, not 250 plus a delta.
// 251 → 252: `farm-wizard-session-refresh.test.tsx` (#1738). Creating a farm
// while signed in left the OWNER locked out of it — `memberships` is a JWT
// claim and the Edge gate reads it, not the database, so the token minted
// before the farm existed sent them to `/no-tenant`, a page advising them to
// ask an administrator for an invite. The `jwt` callback's `trigger ===
// 'update'` branch names that exact case and nothing called it. No source grep
// could have seen this: the wizard's code was complete and correct, and the
// missing thing was a request it never made. Raised to this branch's own live
// count, measured.
// 252 → 253: `no-tenant-stale-session.test.tsx` — #1738's SECOND defect, which
// the entry above did not fix. `/no-tenant` serves BOTH tenant-gate refusals
// (`no_tenant_access` and `cross_tenant` both redirect there) and told both the
// same thing: ask an administrator for an invitation. For the person who had
// just created the farm they OWN that is false, and the page had no test of any
// kind — so the wrong sentence was not a regression, it was never checked.
// It can tell them apart because it is a server component and can read
// Postgres, which is the one thing the Edge could not do. Raised to this
// branch's own live count, measured.
//
// Raised 255 -> 257 for the #1740 web form: `journal-treatment-pdf-action`
// (the per-treatment ДНЕВНИК is offered on a folded row and nowhere else, and
// reads RFC 5987's `filename*` so a Cyrillic document keeps its name) and
// `journal-treatment-two-step-form` (the write carries an `Idempotency-Key`,
// which on this route IS the treatment handle — without it a retry after a
// lost answer writes a SECOND treatment into a regulated register, and a
// green typecheck said nothing about it).
//
// 257 is this branch's own measured live count, not 255 + 2: a shared floor
// raised by arithmetic lands wrong whenever another branch merged first.
//
// Raised 257 -> 258 for `modal-single-dialog-title` (#1836): `<Modal>` rendered
// its visually-hidden fallback `Dialog.Title` unconditionally while
// `Modal.Header` rendered another, so 33 of 52 call sites shipped two elements
// carrying the id `aria-labelledby` names — and the 18 that title only the
// header had a hidden «Диалог» sharing that id with the real heading.
//
// 258 is this branch's own measured live count AFTER rebasing onto the main
// that carries #1740's 255 -> 257. Choosing a number before that rebase would
// have been arithmetic against a base that was about to move.
// Raised 261 -> 262 for `lease-payments-staleness` (#1952): the Rent
// editor's settlement log had no staleness guard, so moving straight from
// lease A to lease B left both requests in flight and let the loser paint —
// A's payments inside B's panel, with no lease id in the row shape to reveal
// it. The new file locks in three cases the component had none for.
//
// Raised 262 -> 263 for `modal-seeds-after-paint` (#1968): a MEASUREMENT
// rather than a regression guard. #1730 has 56 `set-state-in-effect`
// directives, 28 without a reason, and #1968 proposes a pattern change on the
// strength of a claim nobody had observed — that seeding form state in an
// effect paints a stale frame. It does: opening a modal for item B directly
// after item A shows A's title for one frame, the wrong record's data.
//
// The file earns its place here by catching something `render`/`rerender`
// structurally cannot. Both wrap updates in `act()`, which flushes passive
// effects, so a test written with them passes whether the seed is early or
// late. `flushSync` leaves `useEffect` queued and the DOM read in that gap is
// the only observation that separates the two worlds — proved by mutating the
// archetype to `useLayoutEffect`, which makes the frame show the CURRENT item
// and the case fail.
//
// 263 is this branch's own measured live count. The guard compares against
// THIS PR's base rather than main's tip, so a peer merging first cannot make
// it fire — but the number still has to be measured rather than derived.
// 266 is this branch's own measured live count, not 265 + 1. The guard compares
// against the PR's BASE rather than main's tip, so a peer landing a rendered
// suite cannot make this fire — but writing it as an arithmetic offset is still
// the thing that goes wrong when two branches each add one and both merge.
// Raised by the farm-task edit gate (#2169), which is a RENDERED suite
// precisely because the sixteen guards naming that component all read source
// text and none of them mounts it.
// 268 is this branch's own measured live count. Raised by
// `public-farm-body.test.tsx` (#2251), which pins which image on `/f/{handle}`
// carries the LCP priority hint. It is a RENDERED suite because the claim is
// about what the browser is told, and that component now names
// `fetchPriority` in several paragraphs of prose explaining the measurement —
// so a source grep would match the comments after the attribute was removed.
//
// Previously 267, raised by `mobile-card-swipe-action.test.tsx` (#2175), which
// covers the platform seam the swipe adds to `MobileCardList` — the card list
// every list page in the product renders, so a regression there is not
// journal-local.
// 269 is this branch's own measured live count, not 268 + 1 — the guard
// itself reports the number, measured against this PR's base (609387062).
// Raised by `journal-treatment-drive-export.test.tsx` (#2019), which covers
// the Google Drive export button. It is a RENDERED suite because the property
// is an ABSENCE: the control must not be drawn unless BOTH halves of the
// server's gate hold — `canAdmin` and the `integrations.google` flag — and
// each half alone yields a button that refuses. A source grep cannot tell a
// rendered absence from a conditional nobody evaluates, and the file's own
// docblock names both halves in prose, so a text matcher would find them after
// the condition was removed.
//
// 269 → 270 for `google-card-calendar-sync.test.tsx` (#2020). Rendered rather
// than a guard because two fields of the sync's response are CONTRACTS and the
// question is whether they reach the screen: `partial` means the sync declined
// to delete anything (the source read was truncated) and `skippedEdited` means
// events the farmer had edited were left alone. A plain "Calendar updated"
// over either is a claim about a clean run that did not happen — and each
// "no warning shown" case is paired with one that DOES warn, because a
// never-warning implementation satisfies the negative half alone.
// 270 is this branch's own measured live count against base 0b47fdc95
// (269 files → 270), not a projected total.
// 271 -> 272 (#2671): `assistant-memory-card`. «Какво помни асистентът» on
// the web — the flag-off person seeing NOTHING and the honest empty state are
// the two behaviours a reasonable implementation gets wrong, and both are the
// COMMON case while the feature is dark.
// 272 -> 273 (#2695): `assistant-conversations-card`. The EXCHANGES half of
// «Какво помни асистентът» on the web. Its load-bearing test is that the
// delete-all copy says the PROFILE POINTS survive — two controls on one
// screen with different scopes, and the copy is the only thing that tells
// them apart.
// 273 -> 274 (#2664): `promotions-leaflet-read.test.tsx` — the console
// half of the leaflet read. The route shipped in #2709 with zero client
// callers, so the four cases are the first coverage of that flow at all:
// the control exists, the unreadable-offer count reaches the screen,
// accepting a proposal leaves `pppRegistrationNo` EMPTY, and the server's
// refusal is shown rather than collapsed into one local string.
//
// Banked here because this ratchet is UPWARD and I had assumed it was a
// floor that adding only helps. It is not: a gain left unbanked is a gain
// that can silently regress, which is the whole point of the staging.
//
// 274 -> 275 (#2797): `chat-primitives.test.tsx` — P8.3's day pill, bubble,
// divider, timeline and composer, 38 cases. The ones worth banking are not
// the renders: the Europe/Sofia day cut asserted with an instant whose UTC
// and Sofia days DIFFER (a `toISOString().slice(0, 10)` rewrite passes every
// other case in the file), the ≤30-node budget re-asserted after three
// prepends of 200 rows because a chat timeline is the only surface here that
// grows at the TOP, and the long-press gesture driven under a coarse
// `matchMedia` — a branch jsdom's always-false stub leaves dead, which is how
// the #449 tooltip touch regression shipped green.
//
// 275 -> 276 (#2798): `p8-4-dms-in-exchange-messaging.test.tsx` — the merged
// inbox and the DM conversation, 20 cases. Two are banked for a reason beyond
// the count: the DM half is asserted to be fetched with `?source=dm` (without
// it the screen renders some exchange threads twice, from two audiences that
// disagree about who may see a colleague's negotiation), and the read cursor
// is asserted FROZEN across a poll whose `lastReadAt` has moved past the
// unread message — with a control that a caught-up reader gets no divider, so
// "always on" cannot satisfy the freeze.
// 283 -> 284 (#2941): `channel-digest-card.test.tsx` — the digest switch,
// which IS the entry point for P9.7 stage C. Banked for the REVERT rather
// than for the count: the switch is optimistic, so a failed write must flip
// it BACK, and a switch that stays flipped reports an opt-in the column does
// not hold — the person then never receives a digest and has no reason to
// suspect why. Both directions are asserted, so a hard-coded
// `setOptIn(false)` in the catch cannot satisfy the case.
// 284 -> 285 (#3081): `zarnoborsa-parser.test.tsx` — the price parser, run
// under jsdom because `extractZarnoBorsaRows` is written against the DOM and
// is stringified into a headless Chromium by the job. So this sits in the
// rendered population for a reason unlike every entry above it: not because a
// component renders, but because the BROWSER is the runtime, and running the
// function here means the tests exercise what the page executes rather than a
// Node-side twin that can drift from it.
//
// Banked for two cases in particular. The paywall gate, which cannot be a
// date check — the fixtures carry a legitimately old row on a logged-in page,
// so "old date" is true both when locked out and when a market has not
// traded. And the thousands-comma parse, where blind stripping would read a
// European decimal comma as a HUNDREDFOLD larger price, silently, in a figure
// the grain calculator uses.
// Lowered 281 → 280: `automation-suggestions-rail.test.tsx` went with
// «Процеси» (#3470). A LOSS, recorded as one — the component it rendered has
// been mounted nowhere since phase 1 deleted the page, so the suite was
// asserting about a component no route could reach, but it is still one fewer
// rendered test and the floor says so rather than keeping slack.
// 280 → 278 (#3484): `access-reviews-list` and `access-review-detail` went
// with the access-review surface. Also a loss, and a sharper one — both were
// REAL rendered tests of a page a person could open, unlike the rail. They
// are gone because the page is, which is the only reason this floor may fall.
// 278 → 279 (#3525): `nitrate-zone-card.test.tsx` — the parcel's nitrate-zone
// card, banked for the two things it must never do: draw `outside` as a pass,
// and show the farmer's own statement where the map has answered.
// 279 → 280 (#3529): `nitrate-zone-sheet-line.test.tsx` — the map sheet's
// zone line, banked for the legend appearing ONLY when the map draws a part.
// 280 → 281 (A3): `inventory-trace-evidence.test.tsx`, the lot trace evidence page.
// 281 → 282 (#3521): `land-rules-card.test.tsx` — «Какво важи», banked for
// an unknown input never reading as "does not apply".
// 282 → 283 (#3521): `water-strips-card.test.tsx` — the water card, banked
// for never naming a strip width before the slope is known.
// 283 → 284 (#3539): `slope-sheet-line.test.tsx` — the slope's number on
// the map and its details behind «i», banked for an unknown never reading flat.
// 284 → 285 (#3576): `landscape-features-section.test.tsx` — ДЗЕС 8
// features in the map sheet, banked for delete going through the undo toast.
// 285 → 286 (#3540): `seu-export-dialog.test.tsx` — the СЕУ pack's preview,
// banked for naming every parcel ДФЗ would refuse.
// 286 → 287 (#3597): `street-slope-card.test.tsx` — the street slope card,
// banked for searching on submit only and for the surface-model caveat.
// 287 → 288 (2026-12-19): `download-fanfare.test.tsx` — the first download of
// the day plays inflect's «all evidence is current» rain, banked for once a
// day and no toast.
// 288 → 289 (#3630): `fb-select-panel.test.tsx` — the web ФБ select panel,
// banked for adding by search and downloading with the selection in the body.
// 292 → 293 (#3078): `agri-events-console.test.tsx` — the owner events
// console, banked for Sofia wall-clock times and delete through the undo window.
// 290 → 292 (#2772): `share-kit-panel.test.tsx` and
// `listing-share-button.test.tsx` — the share kit, banked for every channel
// carrying one message and for a listing share refused when PAST_DUE.
// 293 → 294 (ADR 0003): `nav-trial-card.test.tsx` — the bottom-bar trial's
// layout switch, banked for reverting the choice when the write is refused.
// 294 → 296 (#2782): `farm-wizard-publish-step.test.tsx` and
// `public-profile-prompt-card.test.tsx` — the publish prompt, banked for a
// skip that is remembered and a card that never publishes on its own.
// 296 → 297 (#3636): `land-owners-page.test.tsx` — the «Аренда» owners and
// heirs register, banked for the duplicates flag and the holders panel.
// 297 → 298 (#1201, P10.8): `photo-hint-dialog.test.tsx` — the AI photo hint,
// banked for the «Предположение на ИИ» label and an honest «cannot tell».
// Lowered 298 → 297 when the automatic `classify-photo` job was retired
// (owner ruling 2026-12-20, P10.8 follow-up): `pest-suggestion-card.test.tsx`
// went with the card it rendered, which nothing mounts any more. The
// on-demand photo hint above is what replaced it.
// 297 → 298 (#3656): `task-library-modal.test.tsx` — the task library,
// banked for «Празна задача» above the ranked list and the choice handed on.
// 301 → 302 (OD33, #3675): `age-declaration` — the /confirm-age form and the
// /accept-terms declaration, each at both viewports.
// 298 → 301 (P11.5, #1202): `pwa-app-badge-sync`, `pwa-share-landing` and
// `pwa-whats-new-sheet` — the icon badge, the share-target landing and the
// «Какво ново» sheet, each at both viewports.
// 302 → 303 (#3664): `farm-markers` — a reader cannot add, a writer's hold
// posts the held point, and removal goes through the undo window; at both
// viewports.
// 303 → 304 (#3636, rent by owner): `rent-year-page` — «Рента за година»,
// EUR and kg side by side, the kg in EUR only at the farm's price, the
// payments note and what could not be counted; a reader gets no price field.
// 304 → 305 (P11.9): `moderation-queue-already-decided` — a decision on a
// notice already decided refreshes the queue and says so, not a generic error.
// 305 → 306 (AI consent): `ai-consent-gate` — the consent question before the
// first AI request, at both viewports.
// 305 → 306 (P10.4): `home-blocks.test.tsx` — the person blocks on «Табло»,
// banked for an `off` block rendering nothing and `unavailable` never reading
// as an empty list, at both viewports.
// Lowered 306 → 305 before that, when the bottom-bar trial was retired (owner
// ruling 2026-12-21): `nav-trial-card.test.tsx` went with the layout switch it
// rendered, which nothing mounts any more.
// 306 → 307: `channel-post-safety-and-media` — «Сигнализирай», «Блокирай
// потребителя» and attachments on channel posts, at both viewports.
// 307 → 308: `referral-landing-open-registration` — `/r/{code}` leads to
// `/start` once registration is open nationally, and back on a rollback.
// 308 → 312 (P11.9): `use-write-key`, `role-switches-hide-controls` (a control a custom role
// switched off is not drawn), `org-drilldown-needs-permission` and
// `tenant-picker-entra-gate`, each at both viewports.
// 308 → 309: `warning-explanation-errors` — «Обясни» says offline, timeout,
// a rate limit and a bare 502 in Bulgarian, waits for the server's chain, and
// sends one request on a double tap.
// 313 → 314: `moderation-notice-evidence` — a moderator opens a notice's saved
// copy once, recorded first, and the queue shows a decision's action id.
// 314 → 315: `field-briefing-consent-reask` — the «Табло» briefing asks again
// after a refusal and invites the second AI switch with its own words.
// 315 → 316: `not-found-offers-sign-out` — the 404 page offers a signed-in
// person a way to sign out.
// 316 → 317: `mfa-enrol-page-remove` — «Remove» is not offered to a machine
// operator, and a refused removal says so, at both viewports.
// 317 → 319 (sole-owner handover, owner decision 2026-12-22):
// `account-delete-section` — the deletion screen: the notice's own wording, a
// farm handed over or explicitly left before the confirm step, the typed word,
// and the pending state with its cancel; and `account-data-export` —
// «Изтеглете данните си»: the file under the server's name, one request per
// press, and the rate-limit, failure and signed-out lines, at both viewports.
// 319 → 320: `ai-consent-refusal-asks-again` — a server refusal for lack of AI
// consent makes the next press ask, on every surface that sends to the provider.
// 320 → 323: numbers, form options and dates, each rendered in BOTH languages
// (#3854, #3855, #3864).
// 323 → 324: `push-opt-in` — the alerts switch shows the server's answer for
// this person and farm, and switches off.
// 324 → 326: `account-safety` — a person's own notices and blocks, with a failed
// load never read as «nothing»; and `exchange-thread-person-block` — the header
// offers to lift a PERSON block, never confused with the farm's.
// 326 → 328 (#3741): `sign-in-method-list` — adding, moving and removing Google
// and Apple; `relay-account-notice` — who is told they may have an account.
// 328 → 329 (#3741): `passkey-list-refusals` — what the passkey list says when
// the server asks for a new sign-in, or keeps the last way in.
// 329 → 330: `upload-refusal-sentence` — a refused upload shows the server's
// sentence on every form that sends a file, at both viewports.
// 330 → 331: `ledger-integrity-client` — lots below zero read as missing
// deliveries, never as a balance somebody changed; a real drift stays an alarm.
// 331 → 332: `journal-record-stock-lines` — each product of a diary record says
// what it took from the stock, or why it took nothing.
// 332 → 333: `count-dialog` — counting the shelf shows what was on the books
// beside what was counted, and says from which day the diary deducts.
// 333 → 334: `farm-profile-stale-save` — the farm profile is saved against the
// version it was filled from, and a stale one says so instead of overwriting.
// 334 → 335: `assistant-form-start` — a form the assistant filled says so,
// saves nothing by itself, and keeps what a correction did not name.
// 329 → 330 (#3864): `for-you-dates-follow-the-language` — «За Вас» dates its
// rows in the reader's language.
// 330 → 332 (#3861): `exchange-farm-search` and `message-farm` — farms above the
// offers, and «Пиши» opening a conversation only when pressed.
// 332 → 333 (#3860): `notification-preferences-card` — a choice that was not
// stored goes back, and quick changes are stored in order.
// 338 → 339: `journal-harvest-output-only-when-recorded` — the harvest fields
// are offered only where the server acts on them.
// 339 → 340: `inventory-lot-window-switch` — a lot's window never shows another
// lot, and a trace that failed to load is never an empty genealogy.
// 340 → 341: `offline-conflict-banner-harvest` — a harvest that has its lot is
// not shown as an edit somebody else overtook.
// 333 → 334 (#3857): `channel-questions-and-answers` — a question, its answers
// and «Решено», with one sentence for a refusal on both screens.
// 333 → 334 (#3857): `channels-unread-mute-search` — what is unread and muted,
// when a channel is marked read, «Без известия», and the search.
// 333 → 334 (#3857): `dm-photo-quote-card-delete` — the photo, the quote, the
// link card and «Изтрий» in a direct conversation.
// 342 → 343 (#3903): `filter-context-follows-address` — a link filters a list
// that is already open, and two quick changes never jump back.
// 342 → 343 (#3903): `unsaved-changes` — what counts as an unsaved form: open
// windows on both surfaces, the message box, the deliveries sheet, and the
// parcel sheet.
// 353 → 354: `swr-saved-lists-hydration` — a list saved on the phone does not
// contradict the HTML the server sent, and still shows without the network.
// 355 → 356 (#3903): `assistant-past-conversations` — an old conversation read
// and continued, and never another one behind it.
// 356 → 357 (#3897): `trends-opens-on-a-crop` — the prices open on the crop asked for.
// 357 → 358 (#3903): `assistant-dictation` — no microphone before the person
// agreed, none left open, and nothing said is lost with the signal.
// 358 → 359 (#4007): `treatment-stock-use` — the store before and after, and
// an unknown price that is never 0.
// 359 → 360 (#4012): `soil-analyses` — a figure keeps the unit of its report.
// 359 → 360: `explained` — a folded explanation opens, closes and names its title.
// 360 → 361: `onboarding-tour-on-a-phone`.
// 366 → 367 (#3865): `usage-client-versions` — an unreadable counter is not zero.
// 366 → 367 (#2938): `channel-prices-today-strip` — the price above a channel is
// the one on «Тенденции», and there is no strip without one.
// 366 → 367 (#3785): `moderation-channel-ban` — banning and lifting from «Сигнали».
// 366 → 368 (#3859): `dm-read-receipts` — «Видяно» and what counts as read;
// `dm-react-and-edit` — both over the real cache, and with no signal.
// 366 → 367 (#3863): `moderation-unexplained-decisions` — a decision nobody was
// told about is listed, and reaches the form that explains it.
// 367 → 368: `listing-prices-strip` — no strip on «Табло» without an offer.
// 366 → 368 (#3879): `labels-and-counts-in-both-languages` and `crash-copy` —
// what a screen counts and names, and an error page with no message provider.
// 366 → 369 (#3858): `channel-mentions`, `channel-settings-console` and
// `channel-helpful` — naming a person, slowing or closing a channel, «Полезно».
// 366 → 367 (#3684): `share-to-diary` — a shared photo records nothing by
// itself, and follows the entry the person saved.
// 367 → 368 (#3685): `share-to-channel` — nothing is posted before a question
// that names the channel is answered.
// 381 → 382 (#3879): `decimals-in-both-languages` — a decimal comma on «Климат»,
// the soil card and a file's size.
// 382 → 383 (#3879): `areas-and-stock-in-both-languages` — areas on the map and
// in the diary, stock, a channel offer, and a file that is too big.
// 383 → 384 (#4079): `dm-waiting-for-signal` — a message with no signal waits in
// the page, goes once, and is never sent for somebody else.
// 384 → 385 (#3636): `art70-page` — what the application leaves empty is said
// before the download, and no parcel is marked for the farmer.
// 385 → 386: `login-passkey-another-device` — the login page asks the browser
// for the code another device scans.
// 386 → 387: `parcel-sheet-flowering`, the note about a crop in flower on a phone.
// 388 → 389: the farm's sprayer, asked beside the spraying hours (#4120).
// 389 → 390: `inventory-lot-documents`, the files of a lot in its window.
const RENDERED_TEST_FLOOR = 391;
// Raised 287 → 288 for `filter-search-no-replace-on-mount.test.tsx` (#1700):
// an unchanged search writes no URL. The filter dropdown forwards its empty
// search on mount and the toolbar debounces it by 250ms into `setSearch`,
// which called `router.replace` on the SAME list URL — so a row double-click
// inside that quarter-second started `router.push(detail)` and the late
// replace superseded it, losing the navigation with no error. That is the
// row double-click flake the E2E router probe caught in the act. Banked on
// BOTH viewports, because the suite drives the hook through `FilterToolbar`,
// whose presentation switches on the media query.
// Raised 286 → 287 for `mfa-challenge-remints-session.test.tsx` (#3186): a
// correct web MFA challenge re-mints the session instead of looping back to
// the challenge page.
// Raised 285 → 286 for `channels-card-text.test.tsx` (#3063): a channel card's
// `url` became a real anchor in the feed, and the extraction it is testing was
// forced by a mutation — with the url logic inlined in the feed client,
// removing the client's contribution left the rendered suite 7 of 7 green,
// because the link rendered fine from a hand-built prop and nothing checked
// that anything ever built one. Raised to this branch's own live count,
// measured, not a projected total.
// Raised 264 → 265 for `price-overrides-console.test.tsx` (#1587): the «Цени»
// console, where every dangerous outcome is a shape the server would accept —
// a stale price re-asserted as today's, a comma silently dropped, a per-litre
// figure typed against a per-tonne label. Raised to this branch's own live
// count, measured, not a projected total.
// Raised 246 -> 247 for `field-operation-panel-if-match.test.tsx` (#1370):
// the online map panel marked prescription lines with no `If-Match`, a
// silent last-write-wins on a row that stamps a regulatory date. Raised to
// this branch's own live count, measured, not a projected total.
// Raised 245 → 246 for `farm-wizard-a11y.test.tsx` (P3.10): the axe sweep
// of the registration wizard, one pass per step because a wizard renders
// one step at a time. Raised to this branch's own live count, not a
// projected total — a shared floor nudged ahead of reality fails for
// whoever merges second.
// Lowered 55 → 54 in the risk-quantification uproot (2026-08-08).
// `ai-risk-assessment.spec.ts` and `new-risk-modal.spec.ts` were both
// wholly about the deleted register; the specs that merely REFERENCED a
// risk route were edited rather than deleted, and one of them —
// ciso-portfolio.spec.ts's AUDITOR read-only invariant — was repointed to the
// practices page because the assertion is about the ROLE, not the entity.
// Net: 56 → 54. The floor resumes its upward-only ratchet from 54.
//
// Lowered again 54 → 52 once CI's E2E job produced a real signal for the
// first time since the seed was repaired. Two more specs were asserting on
// surfaces this PR deleted, so they had no subject left:
//   frameworks.spec.ts    — drove `/t/<slug>/frameworks` (the certification
//                           catalogue UI), which is gone; only the
//                           `GET /frameworks` API it never called survives.
//   practice-tests.spec.ts — drove the test-of-practice plan/run UI
//                           (`#create-test-plan-btn`, `#test-plan-*`),
//                           deleted with the practice exoskeleton.
// Everything else that merely REFERENCED a dead route was repointed, not
// deleted, and so still counts: core-flow's steps D-F moved from Risk onto
// Asset, and mobile/horizontal-drift dropped three risk rows from its path
// table.
//
// Lowered 52 → 44 in GRC teardown phase 2 (2026-08-13). Eight specs drove
// deleted routes end-to-end with no surviving half:
//   practices, create-practice-modal, practice-toggle-pills,
//   practices-filter-epic53  — /practices and its modals
//   policies, vendors                  — /policies, /vendors
//   audit-readiness, reporting         — /audits/{cycles,packs} + the
//                                        anonymous /audit/shared/<token>
//                                        page, all deleted
// Fourteen more that merely REFERENCED a dead route were EDITED and still
// count — data-table-platform, entity-detail-layout, epic54-crud-smoke,
// filters, search-affordances, core-flow, auth, a11y, responsive,
// tooltip-and-copy, ciso-portfolio and the three ex-`practice-*` specs
// (now asset-edit-modal / asset-evidence / entity-detail-activity-tab) whose
// surviving halves were re-pointed at /assets and /journal.
//
// NOTE the two prose claims above this line that the teardown falsified:
// `entity-detail-layout`'s representative surface is no longer Practice
// (re-pointed again), and `reporting.spec.ts` no longer "kept its
// audit-cycle scenario" — it is deleted, its last remaining test having
// driven the freeze→share→anonymous-view journey that is now gone.
//
// Upward-only from 44.
// 61 → 62: `insurance-quote.spec.ts` (#1122) — the calculator's real POST on a
// phone, and "Request sent" surviving a RELOAD, which is the whole reason
// `listInquiredParcelIds` exists and the one thing no rendered test can show.
// Tagged `@mobile`, so it runs on both phone projects and not on desktop, where
// `.tap()` would fail for want of `hasTouch`.
//
// 62 → 63: `theme-first-paint.spec.ts` (P2.4, #1304) — the chosen theme is on
// the page at the FIRST paint, measured at 4x CPU throttle. It records every
// `data-theme` write against the `first-contentful-paint` entry, which is the
// only way to see a flash: an assertion that the correct theme ENDS UP applied
// passes just as well when an effect applied it one frame late. No rendered
// test can show this — jsdom has no paint.
//
// Raised because this PR ADDS a spec. Nothing here lowers a floor to go green.
//
// 65 → 66 (A3): `ag-inventory-trace-evidence.spec.ts` — opens a lot's trace
// page from the modal and checks its evidence labels in a real browser.
//
// 66 → 67: `ag-inventory-delivery.spec.ts` — «Нова доставка» from a phone, from
// a product the farm did not have to the stock and the purchase it records.
//
// 67 → 68: `mobile/trace-evidence.spec.ts` — the season label stays inside its
// card at 360 px in Bulgarian. jsdom has no layout, so only a browser can say.
//
// 68 → 69 (#3903): `assistant-panel.spec.ts` — the assistant beside the page,
// an unsaved form in a window, and the sheet of a phone.
const E2E_SPEC_FLOOR = 69;
const REGISTRY_FLOOR = 5;

/**
 * Every matching file under `rel`, RECURSIVELY.
 *
 * `readdirSync` is not recursive, and that mattered (#994): Playwright's
 * `testDir` is `./tests/e2e`, so it runs every spec beneath it — but this
 * floor counted only the top level. Measured before the fix: 47 counted
 * against 61 present, so the 13 specs in `tests/e2e/mobile/` and the 1 in
 * `tests/e2e/security/` were invisible to the ratchet. Every one of them
 * could have been deleted without moving it, including the offline-eviction,
 * offline-photo and 44px touch-target specs that cover the operator's actual
 * device.
 *
 * `tests/rendered` has no subdirectories, so its count is unchanged at 235;
 * the hole was live only for e2e.
 */
function countFiles(rel: string, suffix: string): number {
    const walk = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
            const full = path.join(dir, e.name);
            return e.isDirectory() ? walk(full) : [full];
        });
    return walk(path.join(ROOT, rel)).filter((f) => f.endsWith(suffix)).length;
}

function registrySize(): number {
    const src = fs.readFileSync(
        path.join(ROOT, 'tests/guards/behavioural-coverage-registry.test.ts'),
        'utf8',
    );
    return (src.match(/primitive:\s*'/g) ?? []).length;
}

// `baseSha` moved to `tests/helpers/ratchet-base.ts` (#1228) so the
// breaking-change gate uses the SAME resolution rather than a second copy
// that drifts — the reason `scripts/lib/coverage-groups.mjs` holds jest's
// group algorithm once. Its docblock carries the rationale for preferring
// CI's explicit sha over `merge-base --fork-point`.

/**
 * The same population `countFiles` counts, as it was at `sha`.
 *
 * `git ls-tree` WITHOUT `-r` on purpose: `countFiles` uses `readdirSync`,
 * which is not recursive, so a recursive count here would compare two
 * different populations and produce a delta out of thin air. Measured today:
 * `tests/e2e` is 47 non-recursive and 61 recursive — the 14 specs under
 * `tests/e2e/mobile` and `tests/e2e/security` are invisible to this floor
 * (tracked separately in #994, deliberately NOT changed here).
 */
function countFilesAt(sha: string, rel: string, suffix: string): number | null {
    try {
        // `-r` to match `countFiles` above, which is recursive since #994.
        // These two MUST agree: the delta is (head - base), so counting the
        // head recursively and the base flat would report 14 phantom new e2e
        // specs on the very PR that widened it.
        const out = execFileSync('git', ['ls-tree', '-r', '--name-only', sha, `${rel}/`], {
            cwd: ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        return out.split('\n').filter((f) => f.trim().endsWith(suffix)).length;
    } catch {
        return null;
    }
}

/** A floor constant as it read at `sha`, so the DELTA can be compared. */
function floorAt(sha: string, name: string): number | null {
    try {
        const src = execFileSync('git', ['show', `${sha}:tests/guards/rendered-coverage-floor.test.ts`], {
            cwd: ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        const m = src.match(new RegExp(`const ${name} = (\\d+);`));
        return m ? Number(m[1]) : null;
    } catch {
        return null;
    }
}

describe('rendered / browser coverage floor — staged upward ratchet', () => {
    const rendered = countFiles('tests/rendered', '.test.tsx');
    const e2e = countFiles('tests/e2e', '.spec.ts');
    const registry = registrySize();

    it.each([
        ['rendered behavioural tests', rendered, RENDERED_TEST_FLOOR],
        ['E2E specs', e2e, E2E_SPEC_FLOOR],
        ['registered high-risk primitives', registry, REGISTRY_FLOOR],
    ])('%s count (%d) stays at or above its floor (%d)', (label, count, floor) => {
        if (count < floor) {
            throw new Error(
                `${label}: count ${count} fell below the floor ${floor}. ` +
                    `Real-behaviour verification must not shrink — restore ` +
                    `the deleted test(s), or, if a test was legitimately ` +
                    `merged/renamed, account for it. This floor only moves up.`,
            );
        }
        expect(count).toBeGreaterThanOrEqual(floor);
    });

    describe('the floor moves with the gain THIS PR introduces (#914)', () => {
        /**
         * The old rule fired on `count - floor > slack`, i.e. on the slack MAIN
         * had accumulated. A PR that added tests and did not bump the floor was
         * GREEN; the red landed later on whoever happened to cross the
         * threshold — frequently a PR that added no rendered tests at all.
         * #912 is the worked example: it had to raise the floor because main
         * went red on debt created by three earlier PRs that all passed.
         *
         * The signal arrived at someone other than the cause, which is this
         * repo's recurring shape.
         *
         * Firing on the PR's own delta fixes the attribution BY CONSTRUCTION:
         *   - a PR that adds tests without bumping goes red in its own CI,
         *     first time, every time;
         *   - a PR that adds none can never go red for someone else's
         *     omission;
         *   - nobody is forced to rebase because a peer merged, because the
         *     assertion never references main's absolute count. That is why
         *     this is not simply `slack = 0`, which would redden every
         *     in-flight test-adding PR the moment any other one merged, and
         *     churn on a guard is how guards get waived.
         */
        const base = baseSha();

        it('the counting helpers actually work — control on the delta below', () => {
            // selector-teeth proved this was needed: gutting `countFilesAt`,
            // `floorAt` or `baseSha` to null landed in the "no base" path, and
            // the delta check then passed having compared nothing. All three
            // SURVIVED every mutation. The degradation that keeps local runs
            // working is the same shape as a vacuous pass, so the helpers have
            // to be exercised against something that ALWAYS resolves.
            //
            // HEAD is that thing, and asserting equality with the live counts
            // does double duty: it pins the ls-tree/readdirSync equivalence
            // this check depends on. `ls-tree` without `-r` must agree with
            // `readdirSync` exactly, or every delta is noise.
            // Always true, and enough to kill a gutted helper: null/undefined
            // fails both of these.
            expect(countFilesAt('HEAD', 'tests/rendered', '.test.tsx')).toBeGreaterThan(0);
            expect(countFilesAt('HEAD', 'tests/e2e', '.spec.ts')).toBeGreaterThan(0);
            expect(floorAt('HEAD', 'RENDERED_TEST_FLOOR')).toBeGreaterThan(0);
            expect(floorAt('HEAD', 'E2E_SPEC_FLOOR')).toBeGreaterThan(0);

            // The EQUIVALENCE — ls-tree at HEAD agreeing exactly with the
            // working tree — only holds when the tree is clean, so it is
            // asserted only then. The first version asserted it
            // unconditionally and failed on any UNCOMMITTED floor edit, which
            // is precisely the change this guard tells you to make ("raise it
            // in THIS PR"). CI never saw it because CI's tree is committed;
            // the only people it punished were the ones following the
            // instruction.
            const dirty = execFileSync('git', ['status', '--porcelain'], {
                cwd: ROOT,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
            }).trim();
            if (dirty === '') {
                expect(countFilesAt('HEAD', 'tests/rendered', '.test.tsx')).toBe(rendered);
                expect(countFilesAt('HEAD', 'tests/e2e', '.spec.ts')).toBe(e2e);
                expect(floorAt('HEAD', 'RENDERED_TEST_FLOOR')).toBe(RENDERED_TEST_FLOOR);
                expect(floorAt('HEAD', 'E2E_SPEC_FLOOR')).toBe(E2E_SPEC_FLOOR);
            }
        });

        it('a base commit is resolvable in this repository', () => {
            // Gutting `baseSha()` to null makes every assertion below inert
            // while staying green, so "no base" cannot be treated as an
            // acceptable resting state here. Both CI contexts can resolve one
            // (the guards step is handed RATCHET_BASE_SHA; the selector-teeth
            // job checks out with fetch-depth: 0), and so can any clone with
            // an `origin/main`.
            expect(baseSha()).toMatch(/^[0-9a-f]{7,40}$/i);
        });

        it('the base commit was resolved — otherwise nothing below is checked', () => {
            // A skip that looks like a pass is the defect this guard family
            // exists to catch, so absence is REPORTED, and in CI it is fatal.
            if (!base) {
                const detail =
                    'no base commit: RATCHET_BASE_SHA is unset and `git merge-base origin/main HEAD` ' +
                    'failed (a shallow clone has no merge-base). The per-PR delta check below did NOT run.';
                if (process.env.RATCHET_DELTA_REQUIRE_BASE === '1') {
                    throw new Error(
                        `${detail}\n  CI sets RATCHET_BASE_SHA and needs history (fetch-depth: 0), ` +
                            `so here this is a configuration failure, not an environment fact.`,
                    );
                }
                console.warn(`[rendered-coverage-floor] ${detail}`);
            }
            expect(true).toBe(true);
        });

        it.each([
            ['RENDERED_TEST_FLOOR', 'tests/rendered', '.test.tsx', rendered, RENDERED_TEST_FLOOR],
            ['E2E_SPEC_FLOOR', 'tests/e2e', '.spec.ts', e2e, E2E_SPEC_FLOOR],
        ])('%s rises by at least what this PR adds', (name, dir, suffix, headCount, headFloor) => {
            if (!base) return; // reported by the test above
            const baseCount = countFilesAt(base, dir as string, suffix as string);
            const baseFloor = floorAt(base, name as string);
            if (baseCount === null || baseFloor === null) {
                // The base RESOLVED but its objects are not readable — the
                // shallow-clone case, where `RATCHET_BASE_SHA` names a commit
                // the local repo never fetched. Silently returning here would
                // be a vacuous pass WITH the require-flag on, which is the
                // exact hole this guard is about, so it is fatal in CI.
                const detail =
                    `${name}: base ${base.slice(0, 9)} is set but unreadable ` +
                    `(count=${baseCount}, floor=${baseFloor}) — the delta was NOT checked.`;
                if (process.env.RATCHET_DELTA_REQUIRE_BASE === '1') {
                    throw new Error(
                        `${detail}\n  Deepen the checkout (fetch-depth: 0) so the base commit is present.`,
                    );
                }
                console.warn(`[rendered-coverage-floor] ${detail}`);
                return;
            }

            const gained = (headCount as number) - baseCount;
            if (gained <= 0) return; // removals are covered by the floor test above

            const raised = (headFloor as number) - baseFloor;
            if (raised < gained) {
                throw new Error(
                    `${name}: this PR adds ${gained} ${suffix} file(s) under ${dir} ` +
                        `(${baseCount} → ${headCount}) but raises the floor by only ${raised} ` +
                        `(${baseFloor} → ${headFloor}).\n` +
                        `  Raise ${name} to ${baseFloor + gained} in THIS PR so the added ` +
                        `verification is locked in as the new minimum.\n` +
                        `  Measured against ${base.slice(0, 9)} — your PR's base, not main's ` +
                        `current tip, so a peer merging cannot make this fire.`,
                );
            }
            expect(raised).toBeGreaterThanOrEqual(gained);
        });
    });

    it('the floors are a genuine population, not a vacuous zero', () => {
        // Guards against the whole ratchet being neutered to 0/0/0.
        expect(RENDERED_TEST_FLOOR).toBeGreaterThan(100);
        expect(E2E_SPEC_FLOOR).toBeGreaterThan(20);
        expect(REGISTRY_FLOOR).toBeGreaterThanOrEqual(5);
    });
});
