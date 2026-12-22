# 2026-12-22 — A moderator can take a public farm page down

Owner ruling 2026-12-21, pre-launch: a PROFILE notice must be actionable
in-product before the national launch.

## Design

```
/f/{handle}  «Сигнализирай за тази страница»  (native <details>, no providers)
     │ POST /api/public/notices  { subjectKind: PROFILE, subjectId: <handle> }
     ▼
captureSnapshot  ── readPublicFarmProfile(handle) ── the PUBLISHED projection only
     ▼
actOnNotice(CONTENT_REMOVED)        one privileged transaction
     ├─ FarmBrand.removedByModerationAt = now      (the HOLD)
     └─ withdrawFarmPublicationOnTx(unpublish: false)  → projection row deleted
     ▼ after commit
resolveContentRecipients(PROFILE) = every ACTIVE OWNER → one Art 17 statement each

restoreRemovedContent  → clear the hold → reprojectFarmBrandOnTx (only if the
                         owner's own switch still says published)

suspendAccountOnTx  ─┐  withdrawFarmPublicationOnTx(unpublish: true)
deleteTenantUnderOrg ┘  on the same transaction
```

`removedByModerationAt` is an override on top of the owner's `published`
switch. While it is set `projectFarmBrand` withdraws instead of projecting (so a
content edit cannot bring the page back) and `setFarmBrandPublication(true)`
refuses `FARM_BRAND_REMOVED_BY_MODERATION`.

## Files

| file | role |
|---|---|
| `prisma/schema/public-profile.prisma` + migration | `FarmBrand.removedByModerationAt` |
| `usecases/public-farm-profile.ts` | the hold in publish/project/share card/draft; `findFarmBrandByPublicHandle`, `withdrawFarmPublicationOnTx`, `reprojectFarmBrandOnTx`; one projection writer shared by owner and restore |
| `usecases/moderation.ts` | `PROFILE` in `REMOVABLE_SUBJECT_KINDS`; remove / state / clear arms; statements to several recipients |
| `usecases/statement-queue.ts` | `resolveContentRecipients` (plural); PROFILE → active owners |
| `usecases/trust-safety.ts` | PROFILE snapshot capture |
| `usecases/account-suspension.ts` | sole-owner farms withdrawn on suspension/termination |
| `usecases/org-tenants.ts` | soft-delete withdraws in the same transaction |
| `usecases/referrals.ts`, `repositories/exchange.ts`, `public-profile-prompt.ts` | readers of `published` respect the hold |
| `components/public-profile/PublicProfileReport.tsx`, `app/f/[handle]/page.tsx` | the report link |
| `farm-brand-media.ts` | `thumbnailsForOriginals` takes an explicit `tenantId` |

## Decisions

- **`CONTENT_REMOVED` / `CONTENT_RESTORED`, not a new action kind.** The
  existing statement copy («Премахнахме съдържанието.») is true of a page, and
  a new kind would be a second spelling of the same act for every consumer
  (restore, the unexplained-decisions view, the Art 17 catalogue).
- **The NOTICE names the handle; the DECISION acts on the FarmBrand id.** The
  handle is the only identifier the public page carries, so it is what a
  notifier files. But acting through it was wrong in two directions (found in
  screening): a rename after the notice turned a takedown into a no-op, and a
  re-claimed handle turned it into a takedown of a different farm, with that
  farm's owners sent the statement. Capture resolves the handle once
  (`projectedHandle` first, then `handle`) and pins the FarmBrand id on
  `ReportSnapshot.resolvedSubjectId`; `resolveNoticeTarget` uses that pin and
  never re-resolves. A page that was not live at capture has no pin and
  refuses `MODERATION_SUBJECT_GONE`. The pin is a snapshot column rather than a
  `ContentReport` column because every column there is reporter-readable.
- **A rename is refused during a hold**, so the address cannot pass to another
  farm while an appeal is open. Turning the page OFF is still allowed, on the
  API and in the editor: a farm may always withdraw its own page.
- **Rollback.** Both migrations are additive. The previous image ignores
  `removedByModerationAt`, so before rolling back, set `published = false` on
  every row where it is set (recording which were true), or those pages
  republish on the next content edit.
- **An override, not a write to `published`.** A restore needs to know whether
  the owner still wants the page up, and the owner must not be able to clear a
  decision they did not make by publishing again.
- **Recipients are every ACTIVE OWNER**, not every member: publishing is an
  owner act, and the statement tells each person in their own language.
- **Suspension withdraws only farms left with no unsuspended owner.** A page is
  the farm's; a co-owner in good standing keeps it up. Lifting the suspension
  does not republish — the owner publishes again deliberately, as with revoked
  sessions.
- **The thumbnail lookup carries an explicit `tenantId`.** The restore reprojects
  on the privileged client, where RLS is bypassed, and #2062's cross-tenant
  thumbnail hazard would otherwise reopen.
- **The report link is a native `<details>` form** with string labels, so `/f`
  ships no Radix, cmdk, toaster or next-intl client runtime
  (`check-public-chunk-payload.mjs`).
