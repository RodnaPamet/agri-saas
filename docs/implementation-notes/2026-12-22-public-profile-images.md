# 2026-12-22 — public-profile logo and photos, and consent v3

## Design

Owner ruling 2026-12-22: farms can upload a logo and photos from the web
editor, and the consent text must say that images become public.

```
editor ── POST /farm-brand/media ──► scanned, EXIF/GPS stripped, stored (farm-media)
       ── PUT  /farm-brand {logoMediaHash, photoMediaHashes} ──► FarmBrand
                                                                 │ published?
                                                                 ▼
                       projectionPayload: images cross only if consentCoversImages(v)
                                                                 ▼
                                                     PublicFarmProfile ─► /api/public/media/{hash}
editor preview ── GET /farm-brand/media/{hash} (owner, by ownership)
```

- **Consent v3** names the logo and the photos. `consentCoversImages` reads the
  recorded `consentTextVersion`, and the one projection writer applies it. A
  farm consented under v1 or v2 stays published with its text only.
- **Recording consent reprojects** a published farm, so accepting v3 shows the
  images straight away. Recording an older text hides them again.
- **The draft carries the hashes** (to send back on save) and `imagesWithheld`
  (a live page is missing images because of an older consent).
- **The owner media route** serves this farm's own farm-media uploads to its
  admins. It exists because the public route serves only published hashes.

## Files

| File | Role |
|---|---|
| `src/lib/public-profile/consent.ts` | v3, `consentCoversImages` |
| `src/app-layer/projections/public-farm-profile.allowlist.ts` | withholds both image columns under an older consent |
| `src/app-layer/usecases/public-farm-profile.ts` | consent reprojects; draft gains hashes + `imagesWithheld` |
| `src/app-layer/usecases/farm-brand-media.ts` | `readOwnFarmBrandMedia` |
| `src/app-layer/usecases/account-erasure.ts`, `account-suspension.ts` | a deletion request withdraws a sole owner's farm page; the shared helper moved to `public-farm-profile.ts` |
| `src/app/api/t/[tenantSlug]/farm-brand/media/[hash]/route.ts` | the owner preview route |
| `src/app/t/[tenantSlug]/(app)/admin/public-profile/PublicProfileMediaField.tsx` | upload / remove (undo) / reorder |
| `src/app/t/[tenantSlug]/(app)/admin/public-profile/PublicProfileClient.tsx` | mounts it, previews through the owner route, withheld notice |
| `messages/{bg,en}/app.json` | consent body names images; media copy |
| `src/lib/openapi/paths/farm-brand.paths.ts` | draft fields, owner route, consent + upload notes |

## Decisions

- **Enforced in the projection, not in the publish precondition.** Refusing to
  publish under v2 would take every existing page down, or stop it publishing,
  over images it may not even have. Leaving the images out costs the farm
  nothing it agreed to.
- **Numeric version compare, unknown means not covered.** `v3`, `v4` and later
  cover images. `null` or an unparseable string covers nothing, which is the
  safe default for a legal record.
- **Consent is still not refused for an old version.** A stale client that
  shows v2 records v2 truthfully, and the images stay withheld. Refusing it
  would lose a true record.
- **The removal undo window uses a pending set, not `media`.** The page reloads
  the draft after every save. A reload inside the window would put the photo
  back, and the deferred commit would then save a list that still has it.
- **Owner route caching is `private`.** It sits behind a session, so a shared
  cache must not keep it. It is still immutable, because the name is the
  content.
- **The images leave public view with the page, in every case.** A moderator
  takedown, a farm soft-delete, the suspension of the farm's last accountable
  owner, and that owner's own deletion request all remove the projection. The
  public media route serves only hashes a projection references. The deletion
  request is new here: `requestAccountDeletionOnTx` now calls the
  sole-owner withdrawal that suspension already used (moved to
  `withdrawPagesWithoutAccountableOwnerOnTx`). Before this, a sole owner's farm
  page and its images stayed public for the 30-day grace period. The bytes
  themselves stay in the farm's storage, because they are farm data and the
  farm may outlive the person.
- **Production has 0 published pages**, so nobody needs re-asking today. The
  mechanism exists for the next bump.
