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
  The Lighthouse seeder still measures the six-photograph page, which keeps the
  LCP budget measuring the heavier page.
- **Enforced in the projection, not in the publish precondition.** Refusing to
  publish under v2 would take every existing page down, or stop it publishing,
  over a logo it may not even have.
- **Numeric version compare, unknown means not covered.** `null` or an
  unparseable string covers nothing, the safe default for a legal record.
- **Consent is still not refused for an old version.** A stale client that
  shows v2 records v2 truthfully, and the logo stays withheld.
- **A removal commits only if the logo is still the one removed.** A logo
  uploaded inside the undo window must not be cleared by its predecessor's
  removal. The pending hash is state (it renders) and a ref (the deferred
  commit reads it), because the page reloads the draft after every save.
- **Owner route caching is `private`.** It sits behind a session, so a shared
  cache must not keep it. It is still immutable, because the name is the
  content.
- **The logo leaves public view with the page, in every case.** A moderator
  takedown, a farm soft-delete, the suspension of the farm's last accountable
  owner, and that owner's own deletion request all remove the projection. The
  public media route serves only hashes a projection references. The deletion
  request is new here: `requestAccountDeletionOnTx` now calls the sole-owner
  withdrawal that suspension already used (moved to
  `withdrawPagesWithoutAccountableOwnerOnTx`). Before this, a sole owner's farm
  page stayed public for the 30-day grace period. The bytes stay in the farm's
  storage, because they are farm data and the farm may outlive the person.
- **Production has 0 published pages**, so nobody needs re-asking today.
