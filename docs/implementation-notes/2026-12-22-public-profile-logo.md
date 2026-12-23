# 2026-12-22 — public-profile logo, consent v3, and photographs off

## Design

Farms upload a LOGO from the web editor, and the consent text says the logo
becomes public. Photographs are not offered. OD53 (2026-12-21,
`docs/adr/0002`) ruled that farm images ship with consent v3. Asked afterwards
whether that text should name the logo and photographs, the owner answered on
2026-12-22: "Only the logo, no photos for now". The v3 wording follows from
that answer.

```
editor ── POST /farm-brand/media ──► scanned, EXIF/GPS stripped, stored (farm-media)
       ── PUT  /farm-brand {logoMediaHash} ──► FarmBrand
                                               │ published?
                                               ▼
        projectionPayload: logo crosses only if consentCoversLogo(v)
                           photos cross only if consentCoversPhotos(v) — never, today
                                               ▼
                                   PublicFarmProfile ─► /api/public/media/{hash}
editor preview ── GET /farm-brand/media/{hash} (owner, by ownership)
```

- **Consent v3** names the logo. `consentCoversLogo` reads the recorded
  `consentTextVersion`, and the one projection writer applies it. A farm
  consented under v1 or v2 stays published with its text only.
- **Photographs are off by one constant**, `FIRST_CONSENT_VERSION_NAMING_PHOTOS
  = null`. While it is null, the projection publishes no photograph under any
  version and `PUT /farm-brand` refuses a non-empty `photoMediaHashes`
  (`FARM_BRAND_PHOTOS_UNAVAILABLE`). Rows already holding photo hashes keep
  them, unpublished.
- **Recording consent reprojects** a published farm, so accepting v3 shows the
  logo straight away. Recording an older text hides it again.
- **The draft carries the logo hash** (to send back on save) and `logoWithheld`
  (a live page is missing its logo because of an older consent).
- **The owner media route** serves this farm's own farm-media uploads to its
  admins. It exists because the public route serves only published hashes.

## Files

| File | Role |
|---|---|
| `src/lib/public-profile/consent.ts` | v3, `consentCoversLogo`, the photographs switch |
| `src/app-layer/projections/public-farm-profile.allowlist.ts` | logo under v3+, no photographs |
| `src/app-layer/usecases/public-farm-profile.ts` | refuses a gallery; consent reprojects; draft gains hashes + `logoWithheld` |
| `src/app-layer/usecases/farm-brand-media.ts` | `readOwnFarmBrandMedia` |
| `src/app-layer/usecases/account-erasure.ts`, `account-suspension.ts` | a deletion request withdraws a sole owner's farm page; the shared helper moved to `public-farm-profile.ts` |
| `src/app/api/t/[tenantSlug]/farm-brand/media/[hash]/route.ts` | the owner preview route |
| `src/app/t/[tenantSlug]/(app)/admin/public-profile/PublicProfileLogoField.tsx` | upload / replace / remove (undo) |
| `src/app/t/[tenantSlug]/(app)/admin/public-profile/PublicProfileClient.tsx` | mounts it, previews through the owner route, withheld notice |
| `messages/{bg,en}/app.json` | consent body names the logo; logo copy; the refusal code |
| `src/lib/openapi/paths/farm-brand.paths.ts` | draft fields, owner route, consent + upload notes, the refusal |
| `src/lib/upload/ingest.ts`, `src/lib/storage/av-scan.ts` | `refuseMultiPage`, `refuseUnservable` (incl. SKIPPED); `servableScanStatuses()` |
| `src/app-layer/usecases/public-farm-media.ts` | the public read selects servable scan statuses only |
| `src/app/api/public/media/[hash]/route.ts` | `public, no-cache` + ETag, 304 after the authorising read |
| `next.config.js` | `images.unoptimized` |
| `scripts/seed-lighthouse-media.mjs`, `.github/workflows/lighthouse.yml` | seed and verify a logo and no photographs |

## Decisions

- **Refuse a gallery, do not store-and-withhold it.** A 200 for a saved
  photograph would tell a client it is on the page. The refusal is whole, so a
  request carrying a logo and a photograph saves neither. `[]` is accepted,
  because clearing stored photographs is a removal.
- **One constant, not a flag.** Turning photographs on needs a consent text
  naming them, which is a code change anyway. A runtime flag could publish
  photographs under an agreement that never mentioned them.
- **The gallery mechanism stays.** Thumbnails, order and the eager first row
  are unchanged and pinned by unit tests that switch the constant on locally.
  The Lighthouse seeder now seeds the logo and no photographs, so the budget
  measures the page the product serves.
- **Enforced in the projection, not in the publish precondition.** Refusing to
  publish under v2 would take every existing page down, or stop it publishing,
  over a logo it may not even have.
- **Numeric version compare, unknown means not covered.** `null` or an
  unparseable string covers nothing, the safe default for a legal record.
- **Consent is not refused for an old version, and IS for a future one.** A
  stale client that shows v2 records v2 truthfully, and the logo stays
  withheld. A version newer than `CONSENT_TEXT_VERSION` is refused
  (`FARM_BRAND_CONSENT_VERSION_UNKNOWN`): recording it would pre-approve
  whatever a future text names.
- **Logo writes run one at a time, and each re-reads the current logo when it
  runs.** A removal's deferred commit and a new logo's save otherwise race,
  and the PUT that lands last decides the page. A removal commits only if the
  logo is still the one removed. A new logo supersedes a pending removal only
  once its save SUCCEEDS: if it fails, the old logo is still public and the
  removal the owner asked for still happens. The pending hash is state (it
  renders) and a ref (the deferred commit reads it).
- **A logo save, a consent confirmation and the eye/indexing toggles re-read
  the draft only** (`refreshDraft`), never the form fields, so text the owner
  has typed and not saved survives them.
- **Both media routes answer `no-cache` with the hash ETag**, the public one
  `public`, the owner one `private`. The name is the content, so a revalidation
  is cheap, but it runs the authorising read first: a withdrawn image answers
  404 rather than a cached copy. `immutable` for a year would have outlived any
  withdrawal.
- **`images.unoptimized: true`.** With Next's optimiser on, `/_next/image`
  fetched `/api/public/media/{hash}` and cached its own copy, which outlived
  the withdrawal of the logo. The optimiser now answers 404 (checked under
  `next start` against a control build with it on).
- **The upload refuses, before any write, what a public page could not show
  safely**: multi-page images (the stripper passes them through unstripped),
  INFECTED, a verdict the download gate refuses, and SKIPPED — nothing scanned
  the bytes, which `scanOrRefuse` already refuses for a public surface.
  Production runs `AV_SCAN_MODE=strict`. Both readers also select only
  servable scan statuses.
- **The logo is published as its thumbnail**, falling back to the original,
  the same mapping photographs use.
- **An erased co-owner is not accountable** for a farm page, beside a
  suspended or leaving one.
- **The upload route has its own rate limit**, `UPLOAD_LIMIT` (120/hour) in
  scope `farm-brand-media-upload` — main's choice from #3818, kept at the merge.
- **The logo leaves public view with the page, in every case.** A moderator
  takedown, a farm soft-delete, the suspension of the farm's last accountable
  owner, and that owner's own deletion request all remove the projection. The
  public media route serves only hashes a projection references. The deletion
  request is new here: `requestAccountDeletionOnTx` now calls the sole-owner
  withdrawal that suspension already used (moved to
  `withdrawPagesWithoutAccountableOwnerOnTx`). Before this, a sole owner's farm
  page stayed public for the 30-day grace period. The bytes stay in the farm's
  storage, because they are farm data and the farm may outlive the person.
- **A takedown with nobody left to answer for the page is audited, in the
  farm's trail.** `FARM_PUBLIC_PAGE_WITHDRAWN`, with `reason`
  (`owner_suspended` / `owner_deletion_requested`) and no person: a co-owner
  reading the farm's record is not told why a colleague left. In a savepoint
  on the caller's transaction, so an audit failure neither undoes the
  suspension nor takes a second connection. Without it the erasure row 30 days
  later (`publicPageUnpublished: false`, true of that run) was the only trace.
- **The withdrawal locks the `FarmBrand` row first**, as `projectFarmBrand`
  does. Unlocked, a publish under a new address committing at the same moment
  left the new public row up with `projectedHandle` cleared, out of reach of
  every later withdrawal. Older than this change; it adds a caller.
- **The draft's `logoUrl` is the thumbnail's URL**, as the page publishes. The
  original's was a 404 on a live page.
- **Cancelling a deletion does not bring the page back**, deliberately; the
  cancel route's spec and the web deletion page now say so, and a live page's consent panel says the
  page STAYS public rather than "before it becomes public".
- **Production has 0 published pages**, so nobody needs re-asking today.

## Rollback

The code before this change publishes `logoMediaHash` and `photoMediaHashes`
whatever the consent says. So before reverting, clear what this change
withholds: every stored photograph, and the logo wherever the consent is older
than v3.

```sql
UPDATE "FarmBrand" SET "photoMediaHashes" = '{}' WHERE cardinality("photoMediaHashes") > 0;
UPDATE "FarmBrand" SET "logoMediaHash" = NULL
 WHERE "logoMediaHash" IS NOT NULL AND "consentTextVersion" IS DISTINCT FROM 'v3';
```

No reprojection is needed: the current projection already holds neither for
those farms, and the reverted code reprojects from the cleared rows on the next
edit. Production held 0 farm brands on 2026-12-22, so this is a procedure, not
a pending task.
