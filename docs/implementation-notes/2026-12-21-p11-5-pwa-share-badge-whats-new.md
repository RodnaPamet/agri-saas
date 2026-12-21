# 2026-12-21 — P11.5: Android share target, icon badge, «Какво ново»

**Commit:** P11.5, refs #1202. Squash commit sha is on the PR.

## Design

Android gets the PWA. There is no native Android app. This PR adds three installed-app touches behind one runtime flag, `pwa.app-integration` (default OFF):

```
Android share sheet ──POST multipart──▶ /share-target
                                          │  (public/sw.js answers on the device)
                                          ├─ stash photo in `${CACHE_VERSION}-share`
                                          └─ 303 ──▶ /share ──(1 farm)──▶ /t/{slug}/share
                                                       │(several) pick a farm ┘     │
                                          signed out: Edge → /login?next=/share     │
                                                                                    ▼
                                         ShareClient reads the stash → «Предположение на ИИ»
                                         → POST /api/t/{slug}/photo-hint (existing, scanned)
                                         → discard stash
```

- **The worker answers the share POST.** It is the one non-GET that `public/sw.js` handles. It stores the photo in its own one-entry cache bucket and redirects to a GET page. The bytes never go to a new server route: the landing hands the `File` to the EXISTING `POST /photo-hint`, which already runs `scanOrRefuse`, the flag, the permission, the rate limit and the AI budget. A share therefore follows the same path as a photo taken inside the app.
- **Signed out is handled by construction.** `/share` is a gated page, so the Edge sends the person to `/login?next=/share`. The photo waits in the stash and is still there after sign-in.
- **Server fallback.** `src/app/share-target/route.ts` covers a POST that reaches the network because no worker controls the page. It deliberately does not read the body. Accepting bytes there would create an unscanned upload path. It 303s to `/share?state=lost`, and the page says so.
- **Badge.** `src/lib/pwa/app-badge.ts` sums sources. The bell reports its unread count, so there is no second fetch of the same list. `<AppBadgeSync>` reports the unread rows on the first page of `GET /api/social/inbox` and refetches on a `dm` frame on the shared realtime connection, on route change and on visibility. A zero total calls `clearAppBadge`. Where the API is missing, the badge is a silent no-op. Nothing touches the icon until the flag-gated island mounts. Sign-out resets the badge.
- **«Какво ново».** `src/lib/pwa/whats-new.json` is a checked-in changelog, newest first, with bg and en lines and ISO-date ids. The sheet shows entries newer than the last one this person saw on this device. With no record (first install, or the first day the flag is on), the latest id is recorded silently and nothing is shown.

## Files

| File | Role |
|---|---|
| `public/manifest.webmanifest` | `share_target`: POST multipart to `/share-target`, field `photo`, the three image types the photo hint accepts |
| `public/sw.js` | `isShareTargetPost` / `stashShare`, `SHARE_CACHE` |
| `src/lib/pwa/share-stash.ts` | Page half: read or discard the stash. Mirrors the worker's names |
| `src/lib/offline/client-data-retention.ts` | Routine sweep ages share entries (>1h); a purge (sign-out) deletes the bucket |
| `src/app/share-target/route.ts` | Network fallback that never reads the body |
| `src/app/share/page.tsx` | Farm picker; redirects when there is one farm |
| `src/app/t/[tenantSlug]/(app)/share/*` | Landing: preview, then «Предположение на ИИ» on request |
| `src/components/ag/photo-hint-dialog.tsx` | `sendPhotoHint` extracted so the dialog and the landing share one path |
| `src/lib/pwa/app-badge.ts`, `src/components/pwa/AppBadgeSync.tsx` | The icon badge |
| `src/lib/pwa/whats-new.{ts,json}`, `src/components/pwa/WhatsNewSheet.tsx` | «Какво ново» |
| `src/components/pwa/PwaIntegration.tsx`, `(app)/layout.tsx` | Mounted only when the flag is on |
| `src/lib/feature-flag-keys.ts` | `pwa.app-integration` |

## Decisions

- **Destination: photo → AI hint only** (owner ruling 2026-12-21, option A of three). The hint stores nothing, is already gated and budgeted, and its route already scans. A journal entry is a compliance register and needs its create form to accept a prefilled file. A channel post is a public write. Both remain follow-ups. `accept` lists only the hint's three image types, so Agrent appears in the share sheet for images only. A test ties the list to `PHOTO_HINT_MEDIA`.
- **The manifest is static, so the flag gates the landing, not the share-sheet entry.** With the flag off, Agrent still appears in Android's share sheet, so `/share` renders `<ShareUnavailable>` («Тази функция още не е налична», a way back, the stash discarded) rather than a 404, by owner ruling 2026-12-21. A per-user dynamic manifest was rejected: the manifest is fetched without credentials, and WebAPK updates it on Google's schedule.
- **The hint is sent on request, never automatically.** It spends the farm's AI budget, and the person may have shared to the wrong app.
- **The stash is kept on a failed request.** That way "try again" still has a photo. It is discarded on success or cancel.
- **The badge counts are bounded.** It uses the bell's list plus one inbox page. It is a signal, not a ledger. No new count route was added.
- **"Seen" is per user per device, in localStorage.** An unreadable store never shows the sheet. The alternative was showing it on every launch, because nothing could remember the dismissal.
- **Retention.** The routine sweep ages share entries rather than deleting the bucket whole, because it can run on the very launch the share arrived on.
