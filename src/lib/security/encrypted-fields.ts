/**
 * # Performance expectations (Epic B.1 — pinned by perf test)
 *
 * Measured in `tests/unit/encryption-middleware.perf.test.ts`. These
 * are the numbers that matter for production sizing — reach for the
 * runbook (`docs/epic-a-security.md` cross-references this layer) if
 * a regression investigation needs them.
 *
 * | Scenario                                     | Observed | Threshold |
 * |----------------------------------------------|---------:|----------:|
 * | Raw `encryptField` / `decryptField`          |  <10 µs |     100 µs|
 * | Single-row detail (3 fields)                 |  <0.1 ms|       5 ms|
 * | List of 100 rows × 2 encrypted fields        |   ~3 ms |      50 ms|
 * | List + 10 nested comments per row (1000 ops) |  ~16 ms |     120 ms|
 * | Write with nested `createMany` of 50         | ~0.8 ms |      80 ms|
 * | Walk 100 rows of a NON-encrypted model       |  <0.5 ms|      15 ms|
 * | Middleware overhead vs raw decrypt (100×2)   |     17% |      100% |
 *
 * **Expected overhead:** ~15–20% above bare AES-GCM cost on realistic
 * list workloads. The traversal + per-value guard (`isEncryptedValue`)
 * fits comfortably inside the headroom of a typical request, and the
 * fast-path early-exit on nodes with no manifest field names means
 * included `User` / `Tenant` / framework-library relations cost
 * almost nothing (a single `Set.has` per node).
 *
 * **Where encryption overhead is acceptable:**
 *   - Every tenant-scoped API route — decryption of N×M fields per
 *     response is bounded by the network-response-size budget, which
 *     dominates the total latency.
 *   - Background jobs (compliance digest, evidence expiry sweeps) —
 *     they tolerate higher per-row cost because they don't affect
 *     request latency.
 *   - PDF exports — one-shot, operator-tolerant.
 *
 * **Where it should be watched:**
 *   - Very large list pages (10k+ rows) — paginate, don't fetch all.
 *     Current cursors in `@/lib/pagination` already cap at 100.
 *   - Dashboards that aggregate across an encrypted column — don't.
 *     Move aggregation to a plaintext analytics column (e.g.
 *     `Risk.score` / `Risk.status`) per the manifest's "fields
 *     explicitly excluded" section.
 *
 * # Epic B.1 — Encrypted field manifest.
 *
 * Lists business-content fields that the Prisma encryption middleware
 * (`src/lib/db/encryption-middleware.ts`) encrypts at rest. The manifest
 * drives encrypt-on-write and decrypt-on-read; no other code path
 * should consult these columns without going through the middleware.
 *
 * Pattern: **in-place encryption**. Unlike the PII middleware
 * (`src/lib/security/pii-middleware.ts`) which uses dual `*Encrypted`
 * sibling columns, the Epic B business-content fields are encrypted
 * into the same column that holds the plaintext today.
 *
 *   - No schema change required to ship the middleware. Existing
 *     rows stay plaintext until their next update (at which point the
 *     middleware rewrites them as ciphertext).
 *   - The one-shot backfill migration (later Epic B phase) iterates
 *     every row and `encryptField()`s each listed field in place.
 *   - Every ciphertext begins with a `v1:` / `v2:` version prefix (see
 *     `encryption.ts`). The READ path uses `isEncryptedValue()` so
 *     plaintext left over from a rollout passes through. The WRITE path
 *     does NOT trust the prefix (#3204): it skips only a value the
 *     extension itself wrote into the same args object, so a pasted
 *     envelope is encrypted like any other text — see
 *     `encryption-middleware.ts` → "Idempotency".
 *
 * **Fields DELIBERATELY NOT in this manifest:**
 *   - PII fields (email, name, phone, tokens) — already handled by
 *     `pii-middleware.ts` with the dual-column convention.
 *   - `Policy.description`, `Evidence.content` — searched via
 *     `contains` LIKE in their repositories. A product decision on
 *     whether to sacrifice substring search for encryption is still
 *     pending. If ever added here, the PolicyRepository /
 *     EvidenceRepository search branches must be removed in the
 *     same PR.
 *   - Operational keys (status, category, severity, FKs, dates) —
 *     load-bearing for filters, joins, and indexes.
 *   - Global library tables (Framework, Clause, PolicyTemplate,
 *     QuestionnaireTemplate) — no tenant-specific content, zero
 *     breach value.
 *   - `AuditLog.*` — append-only hash-chained audit trail. Encrypting
 *     would break `entryHash` integrity; investigation needs
 *     plaintext anyway. The other side of that: a value declared HERE
 *     never enters the trail. `audit-redact.ts` reads this manifest.
 *
 * **Per-tenant keys (later Epic B phase):** the manifest shape is
 * stable across that change; only the envelope emitted by
 * `encryptField()` grows a `<tenantKeyId>` slot. The version prefix
 * in the ciphertext discriminates — readers keep working.
 */

/**
 * Map from Prisma model name → list of string fields to encrypt.
 * Field names match the Prisma schema exactly.
 *
 * Adding a new field requires:
 *   1. Append to the list here.
 *   2. Verify it's not used in a `contains` / `startsWith` /
 *      `orderBy` in any repository. If it is, either move the
 *      repository off the search (preferred) or skip this field.
 *   3. Extend `tests/unit/encryption-middleware.test.ts` with a
 *      write-then-read round-trip assertion for the new field.
 *   4. Backfill existing rows as a follow-up migration before the
 *      next tenant writes to the column.
 */
export const ENCRYPTED_FIELDS: Readonly<Record<string, readonly string[]>> = {
    // ─── Company (promotions #12) ──────────────────────
    //  A supplier's PUBLIC identity (name / eik / websiteUrl / logoUrl)
    //  stays plaintext — the name renders in every tenant's offers feed
    //  and the ЕИК is commercial-register data. What is encrypted is the
    //  named individual behind the account: their name, work email and
    //  phone are personal data, and `notes` is support free-text that
    //  routinely mentions people.
    //
    //  NOTE: `Company` is GLOBAL (no tenantId), so it encrypts under the
    //  global KEK via GLOBAL_KEK_MODELS in encryption-middleware — NOT
    //  under whichever tenant happens to be in context. See the comment
    //  there for why binding this to the platform tenant would be a trap.
    Company: ['contactName', 'contactEmail', 'contactPhone', 'notes'],

    // ─── FarmDocument («Документи», #2495) ─────────────
    //  A document TITLE is routinely «Договор аренда <фамилия>.pdf» — third
    //  party personal data in a column — and the library is designed to hold
    //  lease contracts. The list is newest-first, so nothing needs to sort or
    //  search on it server-side, which is what makes encrypting it cheap.
    //
    //  Not sufficient on its own, and #2497 is the other half: the uploaded
    //  FILENAME used to sit in `FileRecord.pathKey` and in the on-disk path.
    //  That is fixed — keys are `<uuid>.<ext>` now — and the residue is
    //  `FileRecord.originalName`, still plaintext, tracked there.
    //
    //  Nullable because a DELETED tombstone CLEARS it (owner ruling): expiry
    //  is policy and the farm's index earns the name, while a manual delete is
    //  a person's intent and keeping it would preserve for good the one field
    //  encrypted BECAUSE it names third parties.
    FarmDocument: ['name'],

    // ─── Promotion leads (promotions #12) ──────────────
    //  The farmer's free-text request. It routinely names the farm, the
    //  field and what they are short of, and it is written expressly to
    //  be forwarded to a third-party supplier — so it is both personal
    //  data and commercially sensitive.
    //
    //  NOTE: unlike `Company` above, this is NOT in `GLOBAL_KEK_MODELS`.
    //  The row is written inside the INQUIRING tenant's context, so it
    //  encrypts under that tenant's DEK and keeps per-tenant key
    //  isolation — the message belongs to the farmer, not the platform.
    //  The consequence is deliberate and must be honoured by any future
    //  reader: a lead digest running outside that tenant cannot decrypt
    //  it, and has to resolve each lead's tenant context first.
    // ─── Exchange messages (#1222) ─────────────────────
    //  A two-party conversation: the inquiring farm and the listing
    //  owner both read every message in the thread. It was ALREADY being
    //  encrypted before this entry existed — not by decision, but by the
    //  `'*'` fan-out in `encryption-middleware.ts`, which matches field
    //  NAMES across the whole manifest and so caught `body` because
    //  `TaskComment: ['body']` puts that name in the flat set.
    //
    //  The consequence was a live break: the fan-out encrypts under the
    //  WRITER's tenant DEK, and `listThreadMessages` reads in the VIEWING
    //  party's context, so each side read its own messages as text and the
    //  other side's as `v2:…`. Measured on production: both messages on
    //  the only thread were written by one tenant, so the recipient could
    //  read neither.
    //
    //  Listed here to make the encryption a decision rather than an
    //  accident — business free text written by a farmer, consistent with
    //  Task.description / TaskComment.body / Contract.terms. The KEY is the
    //  separate half: `ExchangeMessage` is in `GLOBAL_KEK_MODELS`, because a
    //  row two tenants must read cannot live under either one's DEK.
    ExchangeMessage: ['body'],

    //  P8.1 (#2795) — a direct message between people. Business free text a
    //  farmer wrote, so it is encrypted for the same reason
    //  `ExchangeMessage.body` above is, and the KEY is the same separate
    //  half: `DirectMessage` is in `GLOBAL_KEK_MODELS`, because a row two
    //  PEOPLE must read cannot live under either one's farm's DEK — and
    //  these rows have no tenant at all.
    //
    //  Narrowing stops DECRYPTION too: dropping this declaration later
    //  makes every stored message unreadable to everyone, with no error and
    //  no log. Measure with `npm run preflight:fanout` before any change.
    // `linkTitle` / `linkDescription` join `body` here in the SAME diff as
    // their columns and their sanitiser, which is what
    // `sanitize-rich-text-coverage` requires: declaring a field encrypted
    // creates an obligation to sanitise it BY NAME at its write path, and a
    // schema-only stage has no write path to satisfy that in.
    //
    // They are encrypted for `body`'s reason — what somebody chose to SHARE in
    // a private conversation is as revealing as what they typed about it — and
    // they are additionally UNTRUSTED REMOTE TEXT, which is a separate problem
    // the usecase solves: encryption is not sanitisation (D.2).
    //
    // `attachmentKey` stays ABSENT on its own merits: an opaque storage key is
    // not content, which is the call `FileRecord.pathKey` already makes, and
    // encrypting one would make the egress route decrypt on every byte served.
    //
    // `linkUrl` stays absent too, and that one is a JUDGEMENT rather than a
    // category: it is third-party-chosen, it is what the two text columns are
    // ABOUT, and it is as revealing as they are. It is plaintext because the
    // inbox preview and any future unfurl cache read it without a tenant in
    // scope, and because a URL is the one part of a card the recipient was
    // always going to see in full. Revisit it with the preview image (#2855).
    DirectMessage: ['body', 'linkTitle', 'linkDescription'],

    PromotionLead: ['requestMessage'],

    // P10.5 §1b — the contact a would-be farm owner left so staff can call
    // them about an access key. Personal data of somebody with no account;
    // global KEK (see `GLOBAL_KEK_MODELS`).
    ReferralLead: ['contactName', 'contactPhone', 'contactEmail'],

    // The diary kept three years from an erased farm: a whole register, with
    // the farm's ЕИК and people's certificate numbers. Global KEK, because the
    // farm's own key no longer exists.
    FarmDiaryArchive: ['farmName', 'pdfBase64'],

    // The company's name beside an ЕИК claim (OD21). Public in itself, but it
    // leads back to the number the claim deliberately keeps only as a hash.
    // Staff read it in each farm's own context.
    FarmClaimRegisterEntry: ['name'],

    // ─── Tenant security settings ──────────────────────
    //  Epic C.4 — audit-stream HMAC secret. URL stays plaintext so DBAs
    //  can audit which tenants are forwarding to which SIEM without
    //  holding the decryption key.
    TenantSecuritySettings: ['auditStreamSecretEncrypted'],

    // ─── Finding ───────────────────────────────────────
    //  Findings are audit artifacts — attacker value if leaked is high.

    // ─── Evidence / review ─────────────────────────────
    //  Evidence.content omitted — searched via EvidenceRepository.
    EvidenceReview: ['comment'],

    // ─── Policy ────────────────────────────────────────
    //  Policy.description omitted — searched via PolicyRepository.
    //  The high-value target (the policy body itself) lives on
    //  PolicyVersion; encrypting it defends the real secret without
    //  breaking the list-page search UX.

    // ─── Vendor ────────────────────────────────────────

    // ─── Tasks + comments ──────────────────────────────
    //  WorkItemRepository searches `title` + `key` only — `description`
    //  is safe to encrypt.
    Task: ['description', 'resolution'],

    // ─── Assistant memory (#2671) ──────────────────────
    //  A turn's content is what a farmer typed — questions about their own
    //  operation, and the assistant's answers about it. Personal content, and
    //  the most candid text in the product: people ask an assistant things
    //  they would not put in a form.
    //
    //  `AssistantTurn` is TENANT-SCOPED and stays on the per-tenant DEK.
    //  Exactly one farm reads a conversation's turns, so per-tenant key
    //  isolation is achievable — and `GLOBAL_KEK_MODELS` forbids adding a
    //  tenant-scoped model precisely because it would throw that isolation
    //  away.
    AssistantTurn: ['content'],

    //  `AssistantMemoryFact` is the opposite case and IS in
    //  `GLOBAL_KEK_MODELS`: no `tenantId`, per PERSON, read while any of their
    //  farms is open. A per-tenant DEK would make the profile silently
    //  unreadable the moment they switched farms — the `ContentReport.detail`
    //  case, not the `PromotionLead` one.
    //
    //  `sourceQuote` is encrypted for a stronger reason than `text`: it is the
    //  person's VERBATIM sentence, kept server-side as the evidence that makes
    //  "the latest statement wins" and "a deleted point is never re-learned"
    //  checkable. `text` is model-extracted and constrained; the quote is raw.
    AssistantMemoryFact: ['text', 'sourceQuote'],
    TaskComment: ['body'],
    // Farmer-authored free text about a field, exactly like the line above and
    // for the same reason: it can name people, prices or disputes. Tenant-scoped,
    // so it decrypts under the farm's own DEK — which is why every read of it
    // happens inside `runInTenantContext` and never through a privileged client
    // (#2723). Deliberately NOT in `GLOBAL_KEK_MODELS`: exactly one farm writes
    // and reads these.
    ParcelComment: ['body'],

    // ─── Agriculture — БАБХ farm-record ────────────────
    //  ЕИК (company ID) + УРН on the one-per-tenant farm profile. Sensitive
    //  identifiers printed on the ДНЕВНИК; encrypted at rest. The row is
    //  fetched by tenantId only (never searched by these columns), so
    //  in-place encryption is safe — no `contains`/`orderBy`.
    //
    //  `egn` was the third entry until #2257 dropped the column (owner ruling
    //  2026-10-24). Removing a name from this manifest normally risks
    //  ORPHANING ciphertext, because the `'*'` fan-out matches field NAMES
    //  across the whole file and narrowing stops the middleware DECRYPTING as
    //  well as encrypting — see the #1222 note below. It does not here:
    //  `egn` was a column on FarmProfile and on no other model, and the
    //  column itself is gone in the same change, so there is no table left
    //  holding a `v2:` value under that name.
    FarmProfile: ['eik', 'urn'],

    // ─── Land administration — lease counterparty PII ──
    //  The landlord's name (and ЕИК when they're a legal entity) is
    //  personal data about a third party the farm contracts with — often a
    //  private individual. Encrypted in place: no read site does
    //  `contains` / `startsWith` / `orderBy` on either column, and the rent
    //  roll's per-lessor grouping was moved OUT of raw SQL into the usecase
    //  layer precisely because ciphertext can't GROUP BY (see
    //  `getRentRoll`). Raw SQL bypasses the decryption extension, so any
    //  future `$queryRaw` MUST NOT select these columns.
    ParcelLease: ['lessorName', 'lessorEik'],
    // The «Аренда» register's people (#3636): third parties named on a farm's
    // land records — the `ParcelLease.lessorName` reasoning. No ЕГН is stored.
    LandOwner: ['fullName', 'address', 'phone', 'notes'],
    // A rent payout (#3636): the name of whoever took the money in the
    // owner's place, and the farmer's note about it.
    OwnerRentPayout: ['receivedBy', 'note'],
    // A farm's map marker note (#3661) — farm free text, like a journal note.
    FarmMarker: ['note'],
    // A farm's task template (#3656) — its description is copied from, and
    // copied into, `Task.description`, which is encrypted.
    TaskTemplate: ['description'],

    // ─── Compliance audits (model: Audit, not AuditLog) ────

    // ─── Epic G-4 access review campaigns — GONE (#3484) ───
    //  `AccessReview.description` and `AccessReviewDecision.notes` were here,
    //  and both models are dropped: 0 rows in production, and no sidebar ever
    //  offered the page. No ciphertext existed to strand, so this removal is
    //  the safe direction of the ordering rule below — the dangerous one is
    //  narrowing a field that HAS stored ciphertext.
    //
    //  The reason the entries existed is worth keeping, because it is about
    //  the fan-out rather than about these models: `notes` appears on four
    //  other models, so the write path would have encrypted the column
    //  whatever this manifest said, and without an explicit entry the READ
    //  path would not have known to decrypt it. A model that carries a field
    //  name another model declares is not optional here.

    // ─── Enterprise-grain — marketing contracts + yield ────
    //  The NEGOTIATED free text on a grain contract is the most
    //  commercially sensitive content a producer holds — leaked
    //  pricing terms move a market. The numeric magnitudes
    //  (volumeTonnes, pricePerTonne) stay plaintext so the portfolio
    //  rollups can SUM them; only the narrative is encrypted:
    //    - Contract.terms — full negotiated contract terms.
    //    - Contract.pricingNotes — pricing basis / premium rationale.
    //    - YieldRecord.valuationNotes — commercial valuation commentary
    //      on a harvest production record.
    //  All three field names are unique to these two models, so the
    //  manifest entry is the sole reason the middleware encrypts them
    //  (no incidental cross-model name collision).
    Contract: ['terms', 'pricingNotes'],
    YieldRecord: ['valuationNotes'],

    // ─── Enterprise-grain — the cost register ──────────────
    //  CostEntry.description carries the free text on a cost — settlement
    //  terms, what a payment covered, and (on a PAYROLL-category row) who
    //  was paid for what. That is personal as well as commercial detail,
    //  so it is encrypted at rest. `description` is a field name shared
    //  with several other models (Finding, Vendor, VendorEvidenceBundle —
    //  and AccessReview until #3484) — this entry is what makes the middleware treat
    //  CostEntry.description as encrypted; every other model's
    //  `description` is unaffected.
    //
    //  Two columns are DELIBERATELY absent:
    //    • `amount` is Decimal. Listing it here would fail SILENTLY — the
    //      middleware skips every non-string value without logging, so a
    //      reviewer reading only this manifest would believe the figure is
    //      protected when nothing happens at all. It is also SUMmed in-DB.
    //    • `supplier` stays plaintext on purpose. Encryption bans
    //      `contains` / `startsWith` / `orderBy` on a column and makes
    //      GROUP BY useless (randomised AES-GCM gives one group per row),
    //      which would foreclose the supplier filter and any typeahead. A
    //      supplier's name on an invoice is not the commercial detail this
    //      manifest exists to protect. It is still sanitised on write.
    CostEntry: ['description'],

    // ─── #1222: the `'*'` fan-out's reach, now DECLARED ────────────────
    //
    //  Every entry below was ALREADY being encrypted before this change, by
    //  accident. `encryption-middleware.ts`'s `'*'` fan-out matches field
    //  NAMES across the whole manifest and cannot tell models apart, so a
    //  model absent from this file got a column encrypted because some
    //  unrelated model declared a field of the same name. Measured: 18
    //  (model, field) pairs, and `ExchangeListing.description` was encrypted
    //  because `Task`, `AccessReview` and `CostEntry` each declared a
    //  `description` — three unrelated models deciding a fourth model's fate.
    //  (`AccessReview` went in #3484; the measurement is what it was at the
    //  time, and the mechanism is unchanged.)
    //
    //  The fan-out is narrowed in the same change, which is why these have to
    //  be here: narrowing stops the middleware DECRYPTING a non-manifest
    //  model as well as encrypting it, so a field left undeclared with
    //  ciphertext in it becomes unreadable to everyone, with no error and no
    //  log. Declaring first and narrowing second is not a style preference;
    //  the reverse order is a silent data loss. Production holds ciphertext on
    //  three of these (`LogEntry.notes` 3×v2, `Location.description` 1×v2,
    //  `FeatureFlag.description` 1×v1), so the wrong order has live victims.
    //
    //  ONE rule decided which of the 18 land here and which land in
    //  `DELIBERATELY_PLAINTEXT`, and it is mechanical rather than taste:
    //
    //    declare if the field HOLDS CIPHERTEXT on production, or if its write
    //    path ALREADY SANITISES it; otherwise plaintext, recorded.
    //
    //  Holding ciphertext forces the hand — narrowing an undeclared field
    //  orphans its rows. Already sanitising makes declaring FREE: the D.2
    //  guardrail (`sanitize-rich-text-coverage`) requires every encrypted
    //  business-content model to be classified, so a field with no sanitiser
    //  would otherwise buy a `KNOWN_UNCOVERED` entry on a ratchet that is
    //  supposed to trend to zero, in exchange for protecting zero rows.
    //
    //  Measured per field with `npm run preflight:fanout`; the sanitiser
    //  bindings are `crop-planning.ts:99,149` (sanitizePlainText),
    //  `parcel-history.ts::cleanNotes` and `journal.ts:253,433`
    //  (sanitizeRichTextHtml). Two fields hold ciphertext and are NOT
    //  sanitised — `Location.description` and `FeatureFlag.description` — so
    //  they are declared and carry honest `KNOWN_UNCOVERED` entries. That debt
    //  is PRE-EXISTING: both were already encrypted and already unsanitised,
    //  and the guard could not see them only because they were not in this
    //  manifest.
    CropPlan: ['notes'],
    CropType: ['notes'],
    CropVariety: ['notes'],
    Location: ['description'],
    LogEntry: ['notes'],
    ParcelCropSeason: ['notes'],
    ParcelSoilAnalysis: ['notes'],
    ParcelWeedObservation: ['notes'],
    Planting: ['notes'],
    Season: ['notes'],

    //  `FeatureFlag` is the one global table in that set that must stay
    //  encrypted, and it is here because of what production actually holds: a
    //  `v1:` row, not a `v2:` one. The model has no `tenantId`, so a
    //  platform-admin write resolved no tenant DEK and the value landed under
    //  the GLOBAL KEK. Narrowing would orphan it exactly as a `v2:` row would
    //  — which is why the pre-flight counts BOTH envelopes, and why counting
    //  only "misplaced v2" would have missed this one.
    //
    //  It is in `GLOBAL_KEK_MODELS` as well, which `global-kek-models-covers-
    //  tenantless` requires: no `tenantId` plus encrypted means the key has to
    //  be one every reader shares. Here every reader is a platform admin, so
    //  the KEK is not a compromise — it is the only correct key.
    FeatureFlag: ['description'],

    //  ── P5.1 trust & safety (#1553) ──
    //
    //  Three free-text columns, all about a PERSON and all written to be read
    //  by a third party. Per this manifest's own rule they are declared per
    //  `(model, field)` and never reach the `'*'` fan-out by collision.
    //
    //  All three models are also in `GLOBAL_KEK_MODELS`, which
    //  `global-kek-models-covers-tenantless` requires of a tenantless
    //  encrypted model — and here it is the only correct key rather than a
    //  compromise. Every reader is either a platform admin (no tenant context
    //  exists; the credential is an API key) or, for `ContentReport.detail`,
    //  the reporter reading their own row through `runInUserContext`, which
    //  deliberately sets NO tenant. No single tenant's key can serve either.
    //
    //  This is NOT the `PromotionLead` case, which is tenantless, encrypted,
    //  and deliberately left on a per-tenant DEK because exactly one farm
    //  reads it. These have no such tenant to name.
    ContentReport: ['detail'],
    ModerationAction: ['rationale'],
    StatementOfReasons: ['bodyRendered'],
    // P5.2 (#1593). The captured evidence of a notice. For a MESSAGE subject
    // this is private conversation, which is the whole reason it lives on a
    // platform-only table rather than as a reporter-readable column.
    ReportSnapshot: ['body'],
    // P5.5b (#1596). The model's stated reason for a notice's shadow score.
    // Encrypted because that reasoning QUOTES the notice: asked why it scored
    // something highly, a model answers by citing the text — so this column
    // holds the notifier's free text at one remove.
    NoticeScore: ['rationale'],

} as const;

/** Set of model names with at least one encrypted field. Fast-path check. */
export const ENCRYPTED_MODELS: ReadonlySet<string> = new Set(
    Object.keys(ENCRYPTED_FIELDS),
);

/**
 * Union of every encrypted field name across every model in the
 * manifest. Used by the middleware's fan-out path to short-circuit
 * node traversal: if a node has no keys that intersect this set, it
 * contains no encrypted fields and we can skip the per-model
 * iteration entirely.
 *
 * Correctness note: multiple models share some field names
 * (`description` appears on Finding + Vendor + VendorEvidenceBundle;
 * `notes` on four models). The fan-out path does NOT distinguish
 * which model a nested node belongs to — it relies on the flat set
 * to gate whether decryption is even possible on this node. The
 * per-value `isEncryptedValue()` gate then decides whether to actually
 * decrypt. Plaintext fields that happen to share a name with an
 * encrypted field on another model (e.g. `Risk.description` — not in
 * the manifest) are safe: they don't have the `v1:` prefix so the
 * decrypt is skipped.
 */
/**
 * Fields that carry a manifest field NAME but are deliberately NOT encrypted.
 *
 * The sibling of `DELIBERATELY_TENANT_DEK` in `encryption-middleware.ts`: both
 * say "deliberately not the default for this shape", so neither silence can be
 * read as an oversight. Without this map, narrowing the `'*'` fan-out would
 * leave these plaintext by DEFAULT, and #1222 is precisely the cost of a
 * default nobody chose — these were encrypted by accident before, and would be
 * plaintext by accident after.
 *
 * ## Keyed `Model.field`, not by model
 *
 * Unlike `DELIBERATELY_TENANT_DEK`, which is model-keyed because a model's DEK
 * serves all of its fields, plaintext-versus-encrypted is a PER-FIELD call. A
 * non-manifest model could carry two manifest-named fields and want different
 * answers for each, and a model-keyed map would exempt the second one silently.
 * Measured today: none of the 18 affected models carries two such fields, so
 * the hole is latent rather than live — which is the cheaper moment to close it.
 *
 * ## What an entry is a CLAIM about
 *
 * That the field holds nothing warranting encryption at rest, AND that the
 * database it will run against holds no ciphertext for it. The second half is
 * not inferable from the code: `scripts/count-fanout-encrypted.ts` is how it
 * was checked, and every entry here was measured at zero `v1:` and zero `v2:`
 * on production before being added. An entry whose field later acquires
 * ciphertext is a bug this map cannot catch — the pre-flight is what catches
 * it, which is why it is a committed script rather than a one-off query.
 */
export const DELIBERATELY_PLAINTEXT: Readonly<Record<string, string>> = {
    //  Prod: 0 rows (P9.1 is schema-only). A channel post is addressed to a
    //  GROUP and is meant to be widely read — the opposite of the two message
    //  models beside it, both of which ARE encrypted under the global KEK
    //  because a two-party row under either party's DEK is unreadable by the
    //  other. Here there is no second party to lock out.
    //
    //  The deciding reason is SEARCH. P9.7 (#2941) requires channel posts
    //  searchable, and an encrypted column cannot be searched without a second
    //  plaintext copy — which would become the real store, with nothing
    //  guarding it. So the choice is not "encrypt or not" but "one plaintext
    //  column, or one encrypted column plus an unguarded plaintext index".
    //
    //  It is still SANITISED at its write path, which does not exist yet:
    //  `RICH_TEXT_COVERAGE` gains its `ChannelPost` entry in the PR that adds
    //  the writer, exactly as P8.6's link-card columns had to (#2800), because
    //  `SEAM_COVERED` verifies a seam that exists rather than promising one.
    'ChannelPost.body': 'Addressed to a group and meant to be widely read; P9.7 requires it searchable, and an encrypted column needs a second plaintext copy to search, which would be the real store with nothing guarding it.',

    //  Prod: 0 rows. A public agricultural-events feed — the whole point is
    //  that every tenant reads it, and it carries no farm's private data.
    'AgriEvent.description': 'Platform-wide public events feed; no tenant owns a row and nothing in it is private.',

    //  Prod: 0 rows. An `eik` is a Bulgarian company registration number from
    //  a PUBLIC register. `ParcelLease.lessorEik` IS encrypted, deliberately —
    //  but that is a third party named on one farm's lease, which is personal
    //  data about an identifiable counterparty. A row in the cadastre owners
    //  table is the public register itself, and КАИС import only keeps
    //  legal-entity owners precisely because individuals are masked.
    'CadastreOwner.eik': 'Company registration number from a public register; individual owners are masked at import (see CLAUDE.md cadastre ownership).',

    //  Prod: 3 rows, 0 encrypted. The usecase groups this with `commodity` and
    //  `sellerDisplayName` and calls all three PUBLIC free text in one comment
    //  — every tenant browsing the exchange reads them. The other two are
    //  plaintext because they carry no manifest name; encrypting one of three
    //  fields the code treats as one group was incoherent whichever way it was
    //  cut. Plaintext also keeps a future description search possible, which
    //  encryption would foreclose.
    'ExchangeListing.description': 'Public listing copy read by every tenant, grouped in-code with two plaintext siblings as PUBLIC free text.',

    //  Prod: 0 rows. Marketing copy the platform shows to tenants. Same shape
    //  as AgriEvent: written to be read by everyone.
    'Promotion.body': 'Platform marketing copy shown to all tenants; nothing tenant-private in it.',

    // ── Tenant-scoped, but zero ciphertext AND no sanitiser ───────────
    //
    //  These TWO are tenant-scoped, so a per-tenant DEK WOULD work for them —
    //  unlike the four above, where encryption was incoherent on its face.
    //  They are plaintext for a different reason: production holds zero
    //  ciphertext for each, so declaring them would protect no existing row.
    //
    //  THERE WERE FOUR until #3470 phase 3. `AutomationRule.description` and
    //  `ProcessMap.description` were the other two; their models are dropped,
    //  so the entries went with them rather than being kept as a claim about
    //  tables that do not exist. The notes they carried are worth one
    //  sentence each, because both were corrected once already (#3273): the
    //  rule description WAS sanitised at its usecase, and the process-map one
    //  genuinely was not.
    //
    //  This block also said "none of their write paths sanitises the field",
    //  and that was FALSE for two of the four it then covered (#3273).
    //  Measured 2026-11-27: `AssetMaintenance.description` ARE sanitised at
    //  its usecase; `TenantCustomRole.description` is not. The per-entry
    //  notes below say which is which.
    //
    //  The clause mattered because it was doing work in the argument. Since
    //  declaring a field encrypted creates a sanitisation obligation, "no
    //  sanitiser" is what made declaring cost a `KNOWN_UNCOVERED` entry on a
    //  ratchet meant to trend to zero. Where a field already sanitises, that
    //  cost is NOT there and the only remaining reason is the zero-row count
    //  plus the configuration/farm-content split below — still sufficient,
    //  and weaker than it read.
    //
    //  The clause mattered because it was doing work in the argument. Since
    //  declaring a field encrypted creates a sanitisation obligation, "no
    //  sanitiser" is what made declaring cost a `KNOWN_UNCOVERED` entry on a
    //  ratchet meant to trend to zero. For the two that already sanitise,
    //  that cost is NOT there and the only remaining reason is the zero-row
    //  count plus the configuration/farm-content split below — still
    //  sufficient, and weaker than it read.
    //
    //  Note which way the false clause pointed: unsanitised AND plaintext is
    //  the worse pair, so it read as a risk somebody had weighed and accepted
    //  when it was a risk that did not exist.
    //
    //  Both are configuration rather than farm content, which is what
    //  makes that trade comfortable. If any later carries farmer free text,
    //  the correct move is to WIRE A SANITISER and declare it — in that order,
    //  and in its own change.
    'AssetMaintenance.description':
        'Maintenance-record description; 0 encrypted rows on prod. SANITISED — '
        + '`createAssetMaintenance` passes it through `sanitizePlainText` before the '
        + 'repository write, which is what `prisma/schema/assets.prisma` has always '
        + 'said. This entry claimed the opposite until #3273.',
    'TenantCustomRole.description':
        'RBAC role description — configuration an admin types once, 0 encrypted rows, '
        + 'and it is read back into a permissions UI rather than a farm record. Also '
        + 'unsanitised (`usecases/custom-roles.ts` has no sanitiser reference), which '
        + 'this entry never claimed either way and now states.',
};

export const ALL_ENCRYPTED_FIELD_NAMES: ReadonlySet<string> = new Set(
    Object.values(ENCRYPTED_FIELDS).flat(),
);

/**
 * Fast check: does this node contain any key that could possibly be
 * an encrypted field? Used by the middleware to skip the traversal
 * entirely when a node (or nested included relation) has no
 * manifest-visible fields.
 */
export function nodeHasAnyEncryptedFieldKey(
    node: Record<string, unknown>,
): boolean {
    for (const key of Object.keys(node)) {
        if (ALL_ENCRYPTED_FIELD_NAMES.has(key)) return true;
    }
    return false;
}

/**
 * Returns the encrypted-field list for a model, or `undefined` if
 * the model has no encrypted fields. Callers MUST NOT mutate the
 * returned array.
 */
export function getEncryptedFields(
    modelName: string | undefined,
): readonly string[] | undefined {
    if (!modelName) return undefined;
    return ENCRYPTED_FIELDS[modelName];
}

/** Predicate — is this model in the manifest? */
export function isEncryptedModel(modelName: string | undefined): boolean {
    return modelName !== undefined && ENCRYPTED_MODELS.has(modelName);
}
