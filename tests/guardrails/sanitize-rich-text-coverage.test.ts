/**
 * Guardrail: Epic C.5 / D.2 — rich-text sanitiser coverage (structural).
 *
 * ─── Why this is structural, not a numeric floor ────────────────────
 *
 * The previous incarnation kept a hand-curated list of usecases plus
 * `SANITISER_COVERAGE_FLOOR = 8` — a MINIMUM. That was a weak signal:
 * the floor went green while the real coverage drifted to 15 sanitised
 * usecases, and — worse — a *new* rich-text write path could land with
 * no sanitiser and the floor-of-8 would never notice (the eight known
 * entries were all still present). "At least N" cannot prove
 * completeness.
 *
 * This version derives the rich-text inventory from an authoritative,
 * already-maintained registry: `ENCRYPTED_FIELDS` in
 * `src/lib/security/encrypted-fields.ts`. Epic B REQUIRES every
 * business-content text field to be listed there (it drives
 * encrypt-on-write / decrypt-on-read). So:
 *
 *   - every encrypted business-content model IS a rich-text surface;
 *   - this guardrail asserts every such model is CLASSIFIED — either
 *     `RICH_TEXT_COVERAGE` (a usecase sanitises it),
 *     `NON_RICH_TEXT_MODELS` (the encrypted value is not user-supplied
 *     rich text — e.g. a generated secret), or `KNOWN_UNCOVERED`
 *     (a real, named gap, ratcheting to zero);
 *   - a NEW encrypted model — which a new rich-text field forces into
 *     `ENCRYPTED_FIELDS` — that is in NONE of the three buckets fails
 *     this test. That is the completeness guarantee the floor lacked.
 *
 * Server-side sanitisation must run BEFORE the row is persisted:
 * render-time sanitisation alone leaves the row dangerous to PDF
 * export, audit-pack share links, and SDK consumers reading it
 * verbatim.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ENCRYPTED_FIELDS } from '@/lib/security/encrypted-fields';
import { collectSourceFiles } from '../helpers/collect-files';

const REPO_ROOT = path.resolve(__dirname, '../..');

type Sanitizer = 'sanitizeRichTextHtml' | 'sanitizePlainText' | 'sanitizePolicyContent';

/**
 * Encrypted-content model → the usecase file(s) that route its
 * user-supplied free text through a sanitiser before the repository
 * write, and the sanitiser they are expected to use.
 *
 * Keyed by Prisma model name (matching `ENCRYPTED_FIELDS`). When a new
 * encrypted business-content model lands, add it here (or to one of
 * the two exclusion maps below) — the completeness test fails until
 * every `ENCRYPTED_FIELDS` model is classified.
 */
const RICH_TEXT_COVERAGE: Readonly<
    Record<string, { usecases: readonly string[]; sanitizer: Sanitizer }>
> = {
    // P5.4a (#1595). `StatementOfReasons.bodyRendered` is the Art 17 text as
    // DELIVERED, and `queueStatement` sanitises it on the way in.
    //
    // P5.1 put this in KNOWN_UNCOVERED arguing the honest fix was sanitising
    // at the rationale write path, since the body merely EMBEDS the rationale
    // — "until P5.4 does that, rendering cannot be trusted to be clean".
    // P5.4a does both, in one module and one PR, so the transitive argument is
    // moot: each is sanitised where it is written.
    //
    // #1667 moved `queueStatement` to `statement-queue.ts` so
    // `account-suspension.ts` could reach it without closing an import cycle.
    // THIS GUARD CAUGHT THE MOVE — it is the write path that matters, not the
    // module that happened to hold it, and a sanitiser named in the wrong file
    // is a sanitiser nobody is checking.
    StatementOfReasons: {
        usecases: ['src/app-layer/usecases/statement-queue.ts'],
        sanitizer: 'sanitizePlainText',
    },
    // #2671. Promoted out of KNOWN_UNCOVERED by the live-writer assertion, on
    // schedule — #2683 put it there with the note that the memory API PR
    // "should move this to RICH_TEXT_COVERAGE rather than linger", and this
    // is that PR. Third time the mechanism has fired as designed.
    //
    // `editRememberedPoint` is the only path a PERSON writes this text, and it
    // sanitises before the update. The extraction path writes `text` too and
    // is model-generated into a constrained shape — but it will arrive in a
    // later PR, and when it does it owes this list its own entry rather than
    // inheriting this one.
    AssistantMemoryFact: {
        usecases: ['src/app-layer/usecases/assistant-memory.ts'],
        sanitizer: 'sanitizePlainText',
    },
    // P5.4a (#1595). `ModerationAction.rationale` is moderator-authored free
    // text about a person, and it is the SOURCE of the Art 17 statement sent
    // to them — so an unsanitised value propagates into a delivered message
    // rather than staying in a queue nobody reads.
    //
    // Moved out of KNOWN_UNCOVERED by this PR, which is what the live-writer
    // assertion below demanded the moment `prisma.moderationAction` gained a
    // writer. Second time that mechanism has fired on schedule.
    ModerationAction: {
        usecases: ['src/app-layer/usecases/moderation.ts'],
        sanitizer: 'sanitizePlainText',
    },
    // P5.2 (#1593). `ContentReport.detail` is the notifier's own words on a DSA
    // Art 16 notice, and it arrives from an ANONYMOUS public caller as well as
    // a signed-in one — the highest-risk free-text input in the product, since
    // there is no account to hold accountable.
    //
    // ONE usecase, and it is the only write seam by construction rather than
    // by belief: the table has no `app_user` INSERT policy arm, so nothing
    // outside the privileged path can write it at all, and `fileNotice` is the
    // only privileged writer. That is a stronger guarantee than the Task entry
    // above has — but it is a guarantee about the DATABASE, so if a second
    // privileged writer ever appears it must be added here. RLS does not stop
    // a second `prisma.contentReport.create`.
    ContentReport: {
        usecases: ['src/app-layer/usecases/trust-safety.ts'],
        sanitizer: 'sanitizePlainText',
    },
    // `Task.description` / `Task.resolution` are written from FOUR places, not
    // one — field-operation
    // review writes `resolution` via `WorkItemRepository.setStatus` directly
    // (bypassing `setTaskStatus`), and the retention job interpolates a
    // user-supplied evidence title into `description` with no request context
    // upstream to have sanitised it. Listing only `task.ts` is what let the
    // file-level check below pass for two years while both columns went raw.
    //
    // `usecases/issue.ts` was listed here too until #1479 retired it. It
    // wrote the SAME `Task.description` / `TaskComment.body` columns
    // through the same repository, so its removal narrows the declared
    // path set without narrowing the COLUMNS this guard covers — the
    // surviving `task.ts` entry reaches the identical write seams. A
    // deletion from this list is otherwise exactly how the two-year gap
    // above happened, so: shrink it only when the path is gone, never
    // when it is merely believed redundant.
    Task: {
        usecases: [
            'src/app-layer/usecases/task.ts',
            'src/app-layer/usecases/field-operation.ts',
            'src/app-layer/jobs/retention-notifications.ts',
        ],
        sanitizer: 'sanitizePlainText',
    },
    TaskComment: {
        usecases: ['src/app-layer/usecases/task.ts'],
        sanitizer: 'sanitizePlainText',
    },
    // `ParcelComment.body` (2026-11-06) — a note about the FIELD, tied to no
    // task. Same shape as its `TaskComment` sibling directly above and written
    // by the same file: `addParcelComment` does `sanitizePlainText(body)`
    // before the insert, and it sanitises BEFORE the blank check, because the
    // sanitiser trims and a body of three spaces must be refused rather than
    // stored as ''.
    //
    // RICH_TEXT_COVERAGE rather than NON_RICH_TEXT_MODELS: this is
    // user-supplied free text reaching a sanitiser at the usecase, which is
    // exactly what this registry tracks. The other bucket is for an encrypted
    // value that is not user text at all — a generated secret, or a filename
    // label like `FarmDocument.name`.
    //
    // There is ONE write seam and it is the only one there can be: the POST
    // route is the single caller, and the delete does not touch `body`.
    ParcelComment: {
        usecases: ['src/app-layer/usecases/task.ts'],
        sanitizer: 'sanitizePlainText',
    },
    // `ExchangeMessage.body` (#1222) — chat between two farms, and the single
    // write seam is `sendThreadMessage`, which does
    // `sanitizePlainText(body).trim()` before the insert. Sanitisation matters
    // more here than almost anywhere in the product: it is text one tenant
    // writes and ANOTHER tenant's browser renders, which the schema comment
    // calls out as "the highest-risk surface in any product".
    //
    // Encrypted under the GLOBAL KEK rather than a tenant DEK — see
    // `GLOBAL_KEK_MODELS` in encryption-middleware.ts. A two-party row cannot
    // live under either party's key.
    ExchangeMessage: {
        usecases: ['src/app-layer/usecases/exchange-messaging.ts'],
        sanitizer: 'sanitizePlainText',
    },
    // Lease counterparty PII — sanitised at the single `mapLeaseData` write
    // seam that both create and update route through.
    ParcelLease: { usecases: ['src/app-layer/usecases/parcel-lease.ts'], sanitizer: 'sanitizePlainText' },
    // «Аренда» owners and heirs (#3636): name, address, phone and notes,
    // each through `sanitizePlainText` in the usecase's `clean`.
    LandOwner: { usecases: ['src/app-layer/usecases/land-owners.ts'], sanitizer: 'sanitizePlainText' },
    // Who took a rent payout, and its note (#3636).
    OwnerRentPayout: { usecases: ['src/app-layer/usecases/rent-payouts.ts'], sanitizer: 'sanitizePlainText' },
    FarmMarker: { usecases: ['src/app-layer/usecases/farm-markers.ts'], sanitizer: 'sanitizePlainText' },
    TaskTemplate: { usecases: ['src/app-layer/usecases/task-templates.ts'], sanitizer: 'sanitizePlainText' },
    // Supplier contact PII + support notes (#12) — sanitised at the single
    // `sanitizeCompanyInput` seam that both create and update route through,
    // mirroring ParcelLease's `mapLeaseData`.
    Company: { usecases: ['src/app-layer/usecases/company.ts'], sanitizer: 'sanitizePlainText' },
    // The farmer's free-text offer request (#12). One write path only —
    // `createPromotionLead` — and it sanitises before the row is created, so
    // the ciphertext the supplier's digest later decrypts is already clean.
    PromotionLead: {
        usecases: ['src/app-layer/usecases/promotions.ts'],
        sanitizer: 'sanitizePlainText',
    },
    // P10.5 §1b — a would-be farm owner's contact (name, phone, email) from
    // the anonymous referral form. One write path, `submitReferralLead`, which
    // sanitises before the row is created; the platform console renders it.
    ReferralLead: {
        usecases: ['src/app-layer/usecases/referral-leads.ts'],
        sanitizer: 'sanitizePlainText',
    },
    // RQ3-6 — loss-event narrative + reviewer justification; sanitised
    // at the single createLossEvent write seam before the Epic B
    // middleware persists them.
    // RQ2-1/RQ2-2 — score-change justification narrative; sanitised
    // at the single recordScoreEvent write seam.
    // Enterprise-grain — Contract.terms / Contract.pricingNotes and
    // YieldRecord.valuationNotes are encrypted at rest (Epic B manifest)
    // AND sanitised at the usecase boundary before the write, so every
    // downstream renderer (PDF / share link / SDK) that decrypts them sees
    // safe content.
    Contract: { usecases: ['src/app-layer/usecases/contract.ts'], sanitizer: 'sanitizePlainText' },
    YieldRecord: { usecases: ['src/app-layer/usecases/yield-record.ts'], sanitizer: 'sanitizePlainText' },
    // CostEntry.description is encrypted at rest and sanitised at the write
    // seam. `supplier` is NOT encrypted (it must stay filterable) but is
    // sanitised by the same call — encryption and sanitisation answer
    // different questions, and every renderer that shows a supplier name
    // deserves the same protection as one that shows a description.
    CostEntry: { usecases: ['src/app-layer/usecases/cost-entry.ts'], sanitizer: 'sanitizePlainText' },
    // БАБХ farm-record — FarmProfile.eik/urn are encrypted at rest (Epic B
    // manifest) AND sanitised at the upsertFarmProfile write seam before the
    // middleware persists them, so every renderer that decrypts them (the
    // ДНЕВНИК PDF) sees safe content.
    // TWO write paths since P3.9. `eik` moved out of the profile usecase
    // entirely (#1352): it is written only by the staff verification path,
    // which is the sole legitimate source for a company number nobody at the
    // farm may self-assert.
    FarmProfile: {
        usecases: [
            'src/app-layer/usecases/farm-profile.ts',
            'src/app-layer/usecases/farm-identity-review.ts',
        ],
        sanitizer: 'sanitizePlainText',
    },

    // ─── #1222: declared because they were ALREADY sanitised ──────────
    //
    // These eight arrived in `ENCRYPTED_FIELDS` with the fan-out narrowing.
    // They were already being encrypted (by field-name collision, not by
    // decision) and are now declared — and declaring was FREE for exactly
    // these, because their write paths already sanitise the field. That is the
    // rule the narrowing used: declare a field if it holds ciphertext or is
    // already sanitised, plaintext otherwise. The ones with neither went to
    // `DELIBERATELY_PLAINTEXT` rather than buying a ratchet entry each to
    // protect zero rows.
    //
    // `crop-planning.ts` sanitises `notes` at both its write seams
    // (`:99` on create, `:149` on update) and writes all five of these models.
    CropPlan: { usecases: ['src/app-layer/usecases/crop-planning.ts'], sanitizer: 'sanitizePlainText' },
    CropType: { usecases: ['src/app-layer/usecases/crop-planning.ts'], sanitizer: 'sanitizePlainText' },
    CropVariety: { usecases: ['src/app-layer/usecases/crop-planning.ts'], sanitizer: 'sanitizePlainText' },
    Planting: { usecases: ['src/app-layer/usecases/crop-planning.ts'], sanitizer: 'sanitizePlainText' },
    Season: { usecases: ['src/app-layer/usecases/crop-planning.ts'], sanitizer: 'sanitizePlainText' },
    // `parcel-history.ts` routes both through its own `cleanNotes` helper,
    // which calls `sanitizePlainText` — the repo-local-helper shape this
    // guard resolves transitively rather than pushing into an exemption.
    ParcelCropSeason: { usecases: ['src/app-layer/usecases/parcel-history.ts'], sanitizer: 'sanitizePlainText' },
    ParcelSoilAnalysis: { usecases: ['src/app-layer/usecases/parcel-soil-analysis.ts'], sanitizer: 'sanitizePlainText' },
    ParcelWeedObservation: { usecases: ['src/app-layer/usecases/parcel-history.ts'], sanitizer: 'sanitizePlainText' },
    // `LogEntry.notes` is the one of the eight using the HTML sanitiser:
    // journal notes are rich text by design (`journal.ts:253` on create,
    // `:433` on update), unlike the plain-text `notes` above. It also holds
    // the most ciphertext of the 18 on production (3 rows), so it had to be
    // declared regardless — the sanitiser only made it free.
    LogEntry: { usecases: ['src/app-layer/usecases/journal.ts'], sanitizer: 'sanitizeRichTextHtml' },
    // These two held ciphertext but had NO sanitiser, so declaring them would
    // have bought a `KNOWN_UNCOVERED` entry each — tripling a ratchet whose
    // own comment says "if this grows, the diff is the conversation". Wiring
    // the sanitiser was about ten lines and left the ratchet at 1, which is
    // the better trade: the debt was ~10 lines of work, not a policy question.
    // ── AssistantTurn (the conversation window, #2671a) ─────────────
    //
    // The ROUTE, not `assistant-conversation.ts`, and that is the whole
    // reasoning: `sanitizePlainText` is applied where the value is DERIVED —
    // once, before both the model message and the stored turn — so the two
    // stay byte-identical and a later recall (#2695) cannot compare a quote
    // against text the model never saw. A defensive second call inside
    // `recordTurn` would read as the safer choice and would corrupt any text
    // carrying an escaped entity: the function decodes `&amp;` LAST, on
    // purpose, so `&amp;lt;` is `&lt;` on one pass and `<` on two.
    //
    // Mutation-proved both ways: removing the two calls from the route fails
    // the field-level assertion AND the dangling-import one.
    AssistantTurn: {
        usecases: ['src/app/api/t/[tenantSlug]/assistant/stream/route.ts'],
        sanitizer: 'sanitizePlainText',
    },
    Location: { usecases: ['src/app-layer/usecases/location.ts'], sanitizer: 'sanitizePlainText' },
    FeatureFlag: { usecases: ['src/app-layer/usecases/feature-flag-admin.ts'], sanitizer: 'sanitizePlainText' },
    // P8.2 (#2796) — direct messages. Moved out of KNOWN_UNCOVERED by the PR
    // that gave the column a writer, which is what that bucket's
    // self-expiring design is for: the live-writer assertion went red on
    // `prisma.directMessage.create` the same run this route landed, exactly
    // as it did for ContentReport, AssistantMemoryFact and AssistantTurn.
    //
    // `sanitizePlainText` rather than `sanitizeRichTextHtml`: a DM is a
    // farmer's typed message, not markup, and the plain-text sanitiser also
    // TRIMS since #1825 — so a whitespace-only message is refused rather than
    // stored, which is the repo's standard blank check.
    //
    // Sanitised at the USECASE and not at a renderer, per C.5, and here the
    // reason is concrete rather than by analogy: the stored row is read back
    // by the counterparty, by a P5.2 report snapshot if somebody reports the
    // message, and by the Art 15 export. Three readers.
    DirectMessage: { usecases: ['src/app-layer/usecases/direct-messages.ts'], sanitizer: 'sanitizePlainText' },
};

/**
 * Encrypted models whose encrypted field is NOT user-supplied rich
 * text — sanitisation does not apply. Each carries a written reason.
 */
const NON_RICH_TEXT_MODELS: Readonly<Record<string, string>> = {
    FarmClaimRegisterEntry:
        'A company name copied from the public register for the staff console. ' +
        'No request supplies it; the only source is `RegisteredCompany`, which ' +
        'an operator command fills, and React renders it as text.',
    FarmDiaryArchive:
        'The diary kept from an erased farm: a PDF this product printed, in ' +
        'base64, and a copy of the farm name already stored on `Tenant`. No ' +
        'request writes either; the only writer is the erasure job.',
    FarmDocument:
        'FarmDocument.name is a document TITLE — a single-line label a person ' +
        'types or that arrives as a filename, never markup. It is encrypted ' +
        'because it routinely names a third party («Договор аренда ' +
        '<фамилия>.pdf»), which is a privacy reason rather than a rich-text ' +
        'one, and those are different axes: every ENCRYPTED_FIELDS model lands ' +
        'in this suite, but only the ones holding user HTML belong in ' +
        'RICH_TEXT_COVERAGE. It still gets `sanitizePlainText` at the usecase ' +
        'when the upload route lands (#2495 step 2) — which also trims, so a ' +
        'whitespace-only title is refused rather than stored. Not KNOWN_UNCOVERED: ' +
        'that bucket is for a real gap, and a plain-text label passing through ' +
        'the plain-text sanitiser is not one.',
    ReportSnapshot:
        'ReportSnapshot.body is content the SERVER captured from its own ' +
        'tables, not text a client sent — P5.2 ignores client-supplied ' +
        'snapshot text entirely, which is what "the report snapshot is ' +
        'captured server-side" means. It is sanitised where it was WRITTEN ' +
        '(a listing description, an exchange message), so sanitising the ' +
        'capture would double-escape content whose sanitiser already ran, ' +
        'and would silently alter the evidence a regulator may ask about.',

    TenantSecuritySettings:
        'auditStreamSecretEncrypted is a system-generated HMAC secret, ' +
        'never user-supplied free text — there is nothing to sanitise.',

    NoticeScore:
        'NoticeScore.rationale is MODEL-authored (P5.5b, #1596): no client ' +
        'can write this column, and the only writer is a scheduled job. The ' +
        'user text it quotes arrives already sanitised — ContentReport.detail ' +
        'goes through sanitizePlainText on the P5.2 write path, so the quoted ' +
        'source carries no markup to begin with. Nothing renders it either: ' +
        'shadow mode means no request path reads a score at all, which is ' +
        'held by notice-score-is-shadow-only plus a bypass-only RLS policy. ' +
        'Sanitising here would therefore alter the record of what the model ' +
        'actually said, which is the one thing a human evaluating the scorer ' +
        'needs — the ReportSnapshot argument. IF a human-facing evaluation ' +
        'surface is ever built, it sanitises at ITS usecase (C.5) and this ' +
        'entry should be revisited in the same change.',
};

/**
 * Real, named coverage gaps — encrypted business-content models whose
 * write path is not yet proven to sanitise. This is a RATCHET: it must
 * trend to zero. Each entry carries a written reason + a ratchet
 * target. A new entry here is a deliberate, reviewed admission — not a
 * place to silently park new rich-text surfaces.
 */
const KNOWN_UNCOVERED: Readonly<Record<string, string>> = {
    // ── P5.1 trust & safety (#1553) ──
    //
    // All three are UNCOVERED by construction rather than by oversight, and
    // the distinction is the reason they are here rather than in
    // NON_RICH_TEXT_MODELS: P5's standing rule ships these tables one release
    // BEFORE the code that writes them, so there is no write usecase to name
    // in RICH_TEXT_COVERAGE yet. Claiming coverage would be false; claiming
    // "not user rich text" would be worse, because it would exempt them
    // permanently and every one of these three IS user-authored free text.
    //
    // Each entry names the PR that must move it, so the gap closes with the
    // first writer instead of outliving it. ContentReport was the first to
    // move: P5.2 made it a live writer, the live-writer assertion below went
    // red on exactly that, and it is now in RICH_TEXT_COVERAGE. The mechanism
    // worked one PR after it was written, which is the only evidence that
    // kind of design ever gets.
    // ── Assistant memory (#2671) ──
    //
    // Here for exactly the reason the P5.1 note above gives, and that
    // precedent is why this entry is cheap to justify: #2683 ships these
    // tables one release BEFORE any writer, so there is no usecase to name in
    // RICH_TEXT_COVERAGE. Claiming coverage would be false and claiming "not
    // user rich text" would be worse, because both columns ARE user-authored
    // free text and the exemption would outlive the gap.
    EvidenceReview:
        'EvidenceReview.comment (reviewer rationale) is encrypted at ' +
        'rest but its write path is not yet registered with a ' +
        'sanitiser. Ratchet target: identify the write usecase and ' +
        'either register it in RICH_TEXT_COVERAGE (if it already ' +
        'sanitises) or wire sanitizePlainText into it.',
};


/**
 * ─── Why a FILE-level check was not enough ──────────────────────────
 *
 * The `imports AND calls` test below asks whether a usecase file mentions a
 * sanitiser ANYWHERE. `task.ts` did — for a task-link `note` and a comment
 * `body` — so `Task` reported covered while `Task.description` and
 * `Task.resolution`, the two columns actually named in `ENCRYPTED_FIELDS`,
 * went to the database exactly as typed. Green for as long as the entry
 * existed. The file-level test is kept (a dangling import is still worth
 * catching) but it is no longer the guarantee.
 *
 * This is the guarantee: every FIELD in `ENCRYPTED_FIELDS[model]` must show a
 * sanitised binding by name. Three shapes are accepted, which between them
 * cover every idiom in the repo:
 *
 *   (a) `description: sanitizePlainText(input.description)` / `x = san(...)`
 *   (b) `sanitizePlainText(body)` — the field is the sanitiser's ARGUMENT
 *   (c) `const safe = sanitizePlainText(v)` … `notes: safe` — via an alias
 *
 * A repo-local helper counts as a sanitiser if it transitively calls one of
 * the three real ones — `company.ts::sanitizeOptional` is the canonical case,
 * and refusing to resolve it would have pushed five real fields into an
 * exemption list for no gain.
 */
const REAL_SANITISERS: readonly Sanitizer[] = [
    'sanitizePlainText',
    'sanitizeRichTextHtml',
    'sanitizePolicyContent',
];

/**
 * Fields whose sanitisation is real but structurally invisible — the write
 * goes through a whole-input seam that never names the field. Each entry
 * names the seam, and the test VERIFIES that seam exists and calls a real
 * sanitiser, so this cannot be used as a silent opt-out.
 */
const SEAM_COVERED: Readonly<
    Record<string, { seam: string; fieldList: string; reason: string }>
> = {
    // `FarmProfile.eik` is NOT seam-covered any more, deliberately. It left
    // the `norm`/PROFILE_FIELDS reduce when it stopped being tenant-editable
    // (#1352), and its new write path in `farm-identity-review.ts` names the
    // field beside a real `sanitizePlainText` call — so the field-level
    // detector covers it directly and a seam exemption would be weaker.
    //
    // Keeping the old entry would have been the worse failure: it asserted
    // "'eik' is listed in PROFILE_FIELDS, so the seam covers it", and `eik`
    // IS still in PROFILE_FIELDS — that list is now the READ shape. The
    // exemption would have stayed green while the write path it described no
    // longer existed.
    'FarmProfile.urn': {
        seam: 'norm',
        fieldList: 'PROFILE_FIELDS',
        reason:
            'upsertFarmProfile builds its write object by reducing the ' +
            'PROFILE_FIELDS constant through `norm`, which sanitises. The ' +
            'field name never appears beside a sanitiser call because the ' +
            'seam covers every field generically — which is stronger than ' +
            'per-field, not weaker. УРН is the holding’s registration ' +
            'number — encrypted beside eik because it identifies a named ' +
            'producer to the state. This entry used to describe the seam by ' +
            'reference to FarmProfile.egn, which #2257 removed; the seam is ' +
            'unchanged, it just has one fewer field passing through it.',
    },
};

/** Sanitiser names usable in `src`: the three real ones + verified local helpers. */
function resolveSanitisers(src: string): string[] {
    const set = new Set<string>(REAL_SANITISERS);
    const defs = [...src.matchAll(/(?:function|const)\s+(sanitize\w+)\b[\s\S]{0,900}?\n\}/g)];
    // Fixpoint: sanitizeCompanyInput → sanitizeOptional → sanitizePlainText.
    for (let pass = 0; pass < 3; pass++) {
        for (const d of defs) {
            if ([...set].some((n) => new RegExp(String.raw`\b${n}\s*\(`).test(d[0]))) {
                set.add(d[1]);
            }
        }
    }
    return [...set];
}

/** The binding shape that sanitises `field` in `src`, or null if there is none. */
function findFieldBinding(src: string, field: string): string | null {
    const S = `(?:${resolveSanitisers(src).join('|')})`;
    if (new RegExp(String.raw`\b${field}\s*[:=][^;\n]*\b${S}\s*\(`).test(src)) {
        return 'assigned from a sanitiser call';
    }
    if (
        new RegExp(
            String.raw`\b${S}\s*\(\s*(?:[\w$]+(?:\??\.[\w$]+)*\.)?${field}\b`,
        ).test(src)
    ) {
        return 'passed as the sanitiser argument';
    }
    for (const m of src.matchAll(
        new RegExp(String.raw`(?:const|let)\s+([\w$]+)\s*=[^;\n]*\b${S}\s*\(`, 'g'),
    )) {
        if (new RegExp(String.raw`\b${field}\s*[:=]\s*${m[1]}\b`).test(src)) {
            return `bound via the sanitised alias \`${m[1]}\``;
        }
    }
    return null;
}

const fileExists = (rel: string) => fs.existsSync(path.join(REPO_ROOT, rel));
const readFile = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

/**
 * Prisma operations that can put UNSANITISED text into a column.
 *
 * `delete`/`deleteMany` are absent deliberately: removing a row writes no
 * content. So are the reads.
 */
const PRISMA_WRITE_OPS = [
    'createManyAndReturn', 'createMany', 'create',
    'updateManyAndReturn', 'updateMany', 'update',
    'upsert',
] as const;

/**
 * Files that WRITE through a model accessor, as opposed to merely naming it.
 *
 * This REPLACED a broad `sourceFilesReferencing`, which matched any mention
 * of the accessor. The live-writer assertion was its only caller, and the
 * assertion asks a narrower question than that helper answered: its own
 * rationale is "an unsanitised column nothing WRITES is not the same risk as
 * one a route writes today", and a READ cannot create unsanitised content.
 *
 * I first kept both, with a comment saying the broad one "stays for its other
 * callers". It had none — the narrowing left it with zero — and the
 * `Selector teeth` gate reported it within the hour: with no caller, gutting
 * it to `return []` broke no assertion, which is precisely what a dead
 * selector is. Deleted rather than kept, because a helper in a guard file
 * reads as a live mechanism.
 *
 * P8.1 (#2795) is what exposed the difference. It ships `DirectMessage` with
 * no write path — the table arrives one release before its writer — and then
 * adds `prisma.directMessage.findMany` to the Art 15 export, because the
 * privacy registry classifies the column `ERASE_AND_EXPORT` and an export must
 * cover whatever the registry erases. Under the broad detector that read
 * registered as a live writer and the assertion failed, reporting a
 * sanitisation gap that cannot exist: nothing can put text into that column
 * yet.
 *
 * KNOWN LIMIT, stated rather than papered over: a write performed through
 * another model's NESTED relation (`prisma.evidence.update({ data: { reviews:
 * { create: … } } })`) never names this accessor and is invisible here. The
 * broad detector only caught such a case when the file happened to mention the
 * accessor for some other reason, so this is a narrower version of a gap that
 * was already there rather than a new one. The floor below is what keeps an
 * empty scan from reading as "no writers".
 */
function sourceFilesWritingVia(accessor: string): string[] {
    // Collection goes through `collectSourceFiles` rather than a local
    // directory walk, which `file-collection-is-not-silently-empty` requires
    // and which CI caught being skipped: a hand-rolled collector can be gutted
    // to return `[]` with every assertion built on it still green. The `floor`
    // is the part that matters here — an empty corpus would report every entry
    // as having no writer, which is the exact direction this check must not
    // fail in.
    const files = collectSourceFiles({
        roots: ['src'],
        extensions: ['.ts', '.tsx'],
        exclude: (rel) => rel.startsWith('src/generated/'),
        // ~2100 at the time of writing; a floor well below it separates
        // "nothing writes this" from "nothing was examined".
        floor: 1500,
    });
    const pattern = new RegExp(
        `\\.${accessor}\\s*\\.\\s*(?:${PRISMA_WRITE_OPS.join('|')})\\s*\\(`,
    );
    return files.filter((full) => pattern.test(fs.readFileSync(full, 'utf8')));
}

describe('rich-text sanitiser coverage — structural completeness', () => {
    it('every encrypted-content model is classified (the completeness guarantee)', () => {
        // A new rich-text field forces its model into ENCRYPTED_FIELDS
        // (Epic B requirement). If that model is in none of the three
        // buckets, it is an unclassified rich-text surface — fail.
        const classified = new Set([
            ...Object.keys(RICH_TEXT_COVERAGE),
            ...Object.keys(NON_RICH_TEXT_MODELS),
            ...Object.keys(KNOWN_UNCOVERED),
        ]);
        const unclassified = Object.keys(ENCRYPTED_FIELDS).filter(
            (m) => !classified.has(m),
        );
        if (unclassified.length > 0) {
            throw new Error(
                [
                    `Encrypted business-content model(s) not classified for`,
                    `rich-text sanitiser coverage:`,
                    ...unclassified.map((m) => `  - ${m}`),
                    ``,
                    `Each ENCRYPTED_FIELDS model is a rich-text surface. Add`,
                    `it to RICH_TEXT_COVERAGE (with the sanitising usecase),`,
                    `NON_RICH_TEXT_MODELS (if the value is not user rich`,
                    `text), or KNOWN_UNCOVERED (a real gap, with a reason).`,
                ].join('\n'),
            );
        }
    });

    it('detects an unclassified new encrypted model (regression proof)', () => {
        // Simulate a new rich-text field landing on a new model — Epic B
        // forces it into ENCRYPTED_FIELDS. With no classification entry
        // it must be flagged: this is the bypass the old numeric floor
        // could not catch.
        const classified = new Set([
            ...Object.keys(RICH_TEXT_COVERAGE),
            ...Object.keys(NON_RICH_TEXT_MODELS),
            ...Object.keys(KNOWN_UNCOVERED),
        ]);
        const withNewModel = { ...ENCRYPTED_FIELDS, NewlyAddedRichTextModel: ['body'] };
        const unclassified = Object.keys(withNewModel).filter(
            (m) => !classified.has(m),
        );
        expect(unclassified).toEqual(['NewlyAddedRichTextModel']);
    });

    it('no classification entry references a model absent from ENCRYPTED_FIELDS (no stale)', () => {
        const stale = [
            ...Object.keys(RICH_TEXT_COVERAGE),
            ...Object.keys(NON_RICH_TEXT_MODELS),
            ...Object.keys(KNOWN_UNCOVERED),
        ].filter((m) => !(m in ENCRYPTED_FIELDS));
        expect(stale).toEqual([]);
    });

    it('NON_RICH_TEXT_MODELS + KNOWN_UNCOVERED each carry a written reason', () => {
        for (const reason of [
            ...Object.values(NON_RICH_TEXT_MODELS),
            ...Object.values(KNOWN_UNCOVERED),
        ]) {
            expect(reason.trim().length).toBeGreaterThan(20);
        }
    });

    it('KNOWN_UNCOVERED is a ratchet — it should trend to zero', () => {
        // Not a hard cap — but a visible reminder. If this grows, the
        // diff is the conversation. Was 1 (EvidenceReview), 4 after P5.1
        // (#1553) added three tables with no write path, now 3: P5.2 moved
        // ContentReport out, and 1 since P5.4a moved BOTH ModerationAction and
        // StatementOfReasons — back to where it stood before P5.1. Lowered
        // each time rather than left high, because slack a later regression
        // can spend is the thing a ratchet exists to refuse.
        //
        // 3 since #2683, and this is the conversation the comment above asks
        // for. Assistant memory adds `AssistantTurn` and
        // `AssistantMemoryFact` for exactly the P5.1 reason — tables one
        // release before any writer — so both are the "nothing writes it"
        // kind rather than the `EvidenceReview` kind, and the live-writer
        // assertion below is what keeps that honest rather than this number.
        //
        // Back to 2, as that note promised: the memory API PR's
        // `editRememberedPoint` tripped the live-writer assertion and
        // `AssistantMemoryFact` moved into RICH_TEXT_COVERAGE. Lowered in the
        // same diff rather than left at 3, because slack a later regression
        // can spend is the thing a ratchet exists to refuse.
        //
        // Back to 1, and the live-writer assertion said so rather than
        // anybody remembering: #2671a's `recordTurn` is the writer the note
        // below was waiting for, and CI tripped on it the same run the window
        // landed. The entry moved into RICH_TEXT_COVERAGE against the stream
        // ROUTE — see the reasoning there for why not the usecase.
        //
        // 1 is `EvidenceReview`, which is the other KIND of entry: a real gap
        // with a live writer, not a table shipped one release ahead of its
        // writer. Lowered in the same diff rather than left at 2, because
        // slack a later regression can spend is the thing a ratchet exists to
        // refuse.
        //
        // 2 since P8.1 (#2795), and this is the conversation the note at the
        // top asks for. `DirectMessage` is the P5.1 KIND — a table shipped one
        // release before any writer — so it adds no slack a regression could
        // spend: the live-writer assertion below is what will trip the moment
        // #2796 adds a send usecase, which is the same mechanism that moved
        // ContentReport, AssistantMemoryFact and AssistantTurn out. Raised by
        // exactly one, for one named entry, rather than to a round number.
        //
        // And back to 1 one PR later, which is the mechanism reporting its own
        // success: #2796 added `prisma.directMessage.create`, the live-writer
        // assertion went red on that exact call the same run, and the entry
        // moved into RICH_TEXT_COVERAGE against the usecase. Lowered in the
        // same diff rather than left at 2, because slack a later regression
        // can spend is the thing a ratchet exists to refuse.
        expect(Object.keys(KNOWN_UNCOVERED).length).toBeLessThanOrEqual(1);
    });

    it('no KNOWN_UNCOVERED entry has a LIVE writer — the teeth the cap lost', () => {
        // Raising the cap from 1 to 4 would otherwise have bought slack a
        // later regression could spend, so the teeth move here, onto the
        // distinction that made the raise defensible in the first place.
        //
        // An unsanitised column nothing writes is not the same risk as one a
        // route writes today. The three P5.1 entries are the former — P5's
        // rule ships those tables one release BEFORE any writer, so there is
        // no usecase to register in RICH_TEXT_COVERAGE and no way to reach
        // the column. `EvidenceReview` is the latter, and it is the real gap
        // the ratchet is about.
        //
        // This also makes the P5.1 entries SELF-EXPIRING rather than a
        // promise in a comment: the moment P5.2 lands
        // `POST /api/public/notices` and touches `prisma.contentReport`, the
        // live count becomes 2 and this fails until the entry moves to
        // RICH_TEXT_COVERAGE with its sanitiser. Which is exactly when that
        // work should be forced.
        // WRITES, not references — see `sourceFilesWritingVia`. A read of an
        // unsanitised column (P8.1's Art 15 export of `DirectMessage`) is not
        // the risk this assertion is about, and counting it reported a gap
        // that cannot exist while nothing can write the column.
        const withLiveWriter = Object.keys(KNOWN_UNCOVERED).filter((model) => {
            const accessor = model.charAt(0).toLowerCase() + model.slice(1);
            return sourceFilesWritingVia(accessor).length > 0;
        });

        // A positive control, because an empty result here would otherwise be
        // indistinguishable from a scanner that found nothing at all:
        // `EvidenceReview` DOES have a live writer and must be detected.
        expect(withLiveWriter).toContain('EvidenceReview');
        expect(withLiveWriter).toHaveLength(1);
    });


    // ─── The FIELD-level guarantee ──────────────────────────────────
    //
    // This is the test that would have caught `Task.description` /
    // `Task.resolution`. It asks about the columns named in
    // ENCRYPTED_FIELDS, not about whether the file says "sanitize" once.

    const fieldEntries = Object.entries(RICH_TEXT_COVERAGE).flatMap(
        ([model, { usecases }]) =>
            (ENCRYPTED_FIELDS[model as keyof typeof ENCRYPTED_FIELDS] ?? []).map(
                (field: string) => [model, field, usecases] as const,
            ),
    );

    it('control: every declared usecase path EXISTS, so `fileExists` selects', () => {
        // The selector this whole block rests on. `fileExists` filters which
        // usecase files get read; if it returned false for everything, `src`
        // would be the empty string and every "is sanitised by name" assertion
        // below would pass VACUOUSLY — the guard reporting full coverage while
        // reading nothing.
        //
        // Mutating `fileExists` to return nothing SURVIVED the selector-teeth
        // audit, which is exactly that: a selector with no control. This is the
        // control. It also catches the ordinary case of a usecase being renamed
        // or moved, which would silently empty the source for that model rather
        // than failing.
        const declared = [
            ...new Set(
                Object.values(RICH_TEXT_COVERAGE).flatMap(({ usecases }) => usecases),
            ),
        ];
        expect(declared.length).toBeGreaterThan(0);

        const missing = declared.filter((u) => !fileExists(u));
        if (missing.length > 0) {
            throw new Error(
                `RICH_TEXT_COVERAGE names usecase file(s) that do not exist:\n` +
                    missing.map((m) => `  ${m}`).join('\n') +
                    `\n\nThe field assertions read these files. A path that does not ` +
                    `resolve does not fail — it contributes an empty string, and every ` +
                    `assertion over it passes. Update the path, or remove the model.`,
            );
        }

        // And the files must have CONTENT: an existing but empty file is the
        // same vacuum by another route.
        for (const u of declared) {
            expect(readFile(u).length).toBeGreaterThan(0);
        }

        // The OTHER half, and the half that was missing. Everything above
        // proves `fileExists` can say YES. A selector that always says yes
        // selects nothing — which is why the audit's mutation returned a
        // TRUTHY value (`{}`) rather than false, and why replacing the
        // implementation with `() => ({})` passed every assertion above.
        //
        // So: prove it can say NO.
        expect(fileExists('src/app-layer/usecases/__definitely-not-a-real-file__.ts')).toBe(false);
        expect(fileExists(declared[0])).toBe(true);
    });

    it('every RICH_TEXT_COVERAGE model declares at least one field to check', () => {
        // Guard the guard: if ENCRYPTED_FIELDS ever stopped yielding fields
        // for these models, `fieldEntries` would be empty and every
        // assertion below would pass vacuously.
        expect(fieldEntries.length).toBeGreaterThanOrEqual(
            Object.keys(RICH_TEXT_COVERAGE).length,
        );
    });

    it.each(fieldEntries)(
        '%s.%s is sanitised by name at its write path',
        (model, field, usecases) => {
            const key = `${model}.${field}`;
            const src = usecases
                .filter((u) => fileExists(u))
                .map((u) => readFile(u))
                .join('\n/* ── next usecase ── */\n');

            const seam = SEAM_COVERED[key];
            if (seam) {
                // An exemption is only honoured if the seam it names is real
                // AND sanitises. Otherwise it is just a way to turn the test
                // off, which is the failure mode this whole file exists for.
                const sans = resolveSanitisers(src);
                const seamBody = src.match(
                    new RegExp(String.raw`\b${seam.seam}\s*=[\s\S]{0,600}?\n\s*\};`),
                )?.[0];
                if (!seamBody) {
                    throw new Error(
                        `SEAM_COVERED[${key}] names a seam \`${seam.seam}\` that ` +
                            `no longer exists in ${usecases.join(', ')}. Either the ` +
                            `seam was renamed (update the entry) or it was removed ` +
                            `(the field is now unsanitised).`,
                    );
                }
                if (!sans.some((n) => new RegExp(String.raw`\b${n}\s*\(`).test(seamBody))) {
                    throw new Error(
                        `SEAM_COVERED[${key}]: seam \`${seam.seam}\` no longer calls ` +
                            `a sanitiser. ${field} is written unsanitised.`,
                    );
                }
                if (!new RegExp(String.raw`\b${seam.fieldList}\b[\s\S]{0,600}?'${field}'`).test(src)) {
                    throw new Error(
                        `SEAM_COVERED[${key}]: '${field}' is not listed in ` +
                            `\`${seam.fieldList}\`, so the seam does not cover it.`,
                    );
                }
                return;
            }

            const binding = findFieldBinding(src, field);
            if (!binding) {
                throw new Error(
                    `${key} is an ENCRYPTED_FIELDS column with NO sanitised binding ` +
                        `in its declared write path(s):\n` +
                        usecases.map((u) => `  - ${u}`).join('\n') +
                        `\n\n` +
                        `Encryption protects the value at rest; it does nothing for ` +
                        `the PDF export, audit-pack share link or SDK consumer that ` +
                        `decrypts and renders it. Sanitise at the usecase, before the ` +
                        `repository write — one of:\n` +
                        `  ${field}: sanitizePlainText(input.${field})\n` +
                        `  ${field} = sanitizePlainText(${field})\n` +
                        `  const safe = sanitizePlainText(v); … ${field}: safe\n\n` +
                        `If the write goes through a whole-input seam that never ` +
                        `names the field, add a SEAM_COVERED entry (the seam is ` +
                        `verified, not trusted).`,
                );
            }
            expect(binding).toEqual(expect.any(String));
        },
    );

    it('the field-level detector fails when a real sanitise is removed (mutation proof)', () => {
        // Without this, "every field is bound" could be a detector that
        // matches anything. Take the ACTUAL source that covers
        // Task.description, delete only that call, and require a MISS.
        const real = readFile('src/app-layer/usecases/task.ts');
        expect(findFieldBinding(real, 'description')).not.toBeNull();

        // BOTH sites must go — `createTask` and `updateTask` each sanitise
        // `description`, and leaving either one is (correctly) still a hit.
        const mutated = real.replace(
            /sanitizePlainText\((\w+\.description)\)/g,
            '$1',
        );
        const removed = real.split('sanitizePlainText(').length -
            mutated.split('sanitizePlainText(').length;
        expect(removed).toBe(2); // the mutation must have applied, to both sites
        expect(findFieldBinding(mutated, 'description')).toBeNull();
    });

    it('SEAM_COVERED entries carry a written reason', () => {
        for (const { reason } of Object.values(SEAM_COVERED)) {
            expect(reason.trim().length).toBeGreaterThan(20);
        }
    });

    it('no SEAM_COVERED entry references a field absent from ENCRYPTED_FIELDS', () => {
        const stale = Object.keys(SEAM_COVERED).filter((key) => {
            const [model, field] = key.split('.');
            const fields: readonly string[] =
                ENCRYPTED_FIELDS[model as keyof typeof ENCRYPTED_FIELDS] ?? [];
            return !fields.includes(field);
        });
        expect(stale).toEqual([]);
    });

    const coverageEntries = Object.entries(RICH_TEXT_COVERAGE).flatMap(
        ([model, { usecases, sanitizer }]) =>
            usecases.map((u) => [model, u, sanitizer] as const),
    );

    it.each(coverageEntries)(
        '%s — %s imports AND calls %s',
        (model, relPath, sanitizer) => {
            if (!fileExists(relPath)) {
                throw new Error(
                    `RICH_TEXT_COVERAGE[${model}] references a missing file: ` +
                        `${relPath}. If the usecase moved, update the path.`,
                );
            }
            const src = readFile(relPath);
            const importRe = new RegExp(
                String.raw`import\s+\{[^}]*\b${sanitizer}\b[^}]*\}\s+from\s+['"]@/lib/security/sanitize['"]`,
            );
            if (!importRe.test(src)) {
                throw new Error(
                    `${relPath} (rich-text writer for ${model}) does not ` +
                        `import { ${sanitizer} } from '@/lib/security/sanitize'. ` +
                        `Server-side sanitisation must run before the repository ` +
                        `write.`,
                );
            }
            const withoutImport = src.replace(src.match(importRe)?.[0] ?? '', '');
            if (!new RegExp(String.raw`\b${sanitizer}\s*\(`).test(withoutImport)) {
                throw new Error(
                    `${relPath} imports ${sanitizer} but never calls it — ` +
                        `a dangling import is a silent bypass for ${model}.`,
                );
            }
        },
    );
});

/**
 * P11.9 — PUBLIC plaintext fields, registered by hand.
 *
 * Everything above is derived from `ENCRYPTED_FIELDS`, so a field that is
 * deliberately NOT encrypted is outside its inventory — and the public farm
 * profile is plaintext precisely because it is published. Those fields are
 * the MOST exposed free text in the product (an anonymous, indexable page, the
 * A6 card, share messages), so they are held to the same field-level rule
 * here: each must be bound to a sanitiser at its write path, by name, with
 * the same detector.
 *
 * Hand-registered rather than derived, because "user-supplied, public,
 * plaintext" is not a property the schema records. A new public text column
 * on one of these models belongs here in the same diff.
 */
const PUBLIC_PLAINTEXT_COVERAGE: Readonly<
    Record<string, { usecases: readonly string[]; schemaFile: string; fields: readonly string[] }>
> = {
    FarmBrand: {
        usecases: ['src/app-layer/usecases/public-farm-profile.ts'],
        schemaFile: 'prisma/schema/public-profile.prisma',
        fields: ['displayName', 'tagline', 'about', 'oblast', 'crops'],
    },
};

describe('public plaintext fields are sanitised at the usecase (P11.9)', () => {
    const entries = Object.entries(PUBLIC_PLAINTEXT_COVERAGE).flatMap(([model, e]) =>
        e.fields.map((field) => [model, field, e] as const),
    );

    it('the registry selects something, and every usecase file exists', () => {
        expect(entries.length).toBeGreaterThanOrEqual(5);
        for (const [, , e] of entries) {
            for (const u of e.usecases) expect(fileExists(u)).toBe(true);
        }
    });

    it.each(entries)('%s.%s is still a column of the model (no stale entry)', (model, field, e) => {
        const schema = readFile(e.schemaFile);
        const body = schema.match(new RegExp(String.raw`model ${model} \{([\s\S]*?)\n\}`))?.[1] ?? '';
        expect(body.length).toBeGreaterThan(0);
        expect(body).toMatch(new RegExp(String.raw`\n\s*${field}\s+String`));
    });

    it.each(entries)('%s.%s is bound to a sanitiser at its write path', (_model, field, e) => {
        const src = e.usecases.map((u) => readFile(u)).join('\n');
        expect(findFieldBinding(src, field)).not.toBeNull();
    });

    it('CONTROL: the detector misses a field once its sanitiser call is removed', () => {
        const real = readFile('src/app-layer/usecases/public-farm-profile.ts');
        const mutated = real.replace(/sanitizePlainText\(input\.about\)/g, 'input.about');
        expect(mutated).not.toBe(real);
        expect(findFieldBinding(mutated, 'about')).toBeNull();
    });
});
