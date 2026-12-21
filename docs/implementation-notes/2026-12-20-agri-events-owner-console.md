# 2026-12-20 — The AgriEvent owner console («Каталог на събитията»)

**Refs:** #3078 (and #2938's EVENT card kind, #1200's events catalogue)

## Design

The global `AgriEvent` catalogue had a complete keyed write API since #15
(`POST|PATCH|DELETE /api/admin/agri-events`, behind `PLATFORM_ADMIN_API_KEY`)
and **zero rows in production**, because adding one meant holding the key and
composing a request by hand. P9.4's EVENT channel card therefore reported
`dormant: true` every night. That is the #2844 shape: a mechanism nothing
offers to a person.

Owner ruling 2026-12-20: events are entered **by hand** by the owner or the
moderation deputy. Nothing is seeded, scraped or AI-extracted, and no example
event goes anywhere it could render as platform data. So the deliverable is a
screen, and the screen needs a door a browser can use: the second-door pattern
from farm-claims (#2963).

```
browser ── session ──▶ /api/t/{slug}/admin/agri-events[/{eventId}]
                         requirePermission('admin.manage')   ← audited floor
                         assertPlatformSupport(ctx)          ← the gate (404 elsewhere)
                         actor = { kind: 'user', userId }    ← from the session
script ─── key ──────▶ /api/admin/agri-events[/{id}]
                         platformKeyGate(req) → actor = platform-key:<gen>
                                  │
                                  ▼
              usecases/agri-events.ts  (sanitizePlainText, coded errors,
                                        log actorRef = moderatorRefFor(actor))
```

The page is `/t/{platform}/admin/agri-events`. It uses `EntityListPage` with an
upcoming/past toggle, a `Modal` form (DatePicker + a Sofia wall-clock time for
start and end), and delete through `useToastWithUndo`. It is linked from the
sidebar and the admin hub, on the platform tenant only.

## Files

| File | Role |
|---|---|
| `src/app/api/t/[tenantSlug]/admin/agri-events/route.ts` | Session door: GET list, POST create |
| `src/app/api/t/[tenantSlug]/admin/agri-events/[eventId]/route.ts` | Session door: PATCH, DELETE |
| `src/app/api/admin/agri-events/route.ts`, `[id]/route.ts` | Keyed door, now through `platformKeyGate`, attributing to the key generation |
| `src/app-layer/usecases/agri-events.ts` | `listAgriEventsForConsole`; sanitising, coded errors and actor logging on every write |
| `src/app-layer/schemas/agri-event.schemas.ts` | `agriEventBodyErrorCode`, which maps a zod failure to a code the client can translate |
| `src/lib/calendar-day-key.ts` | `farmWallClockToInstant` / `farmWallClockOf`, `WALL_TIME_PATTERN` |
| `src/app/t/[tenantSlug]/(app)/admin/agri-events/*` | Page, console client, form modal |
| `src/lib/security/route-permissions.ts` | `admin.manage` rule for the session paths |
| `src/lib/openapi/paths/agri-events-admin.paths.ts` | Spec for the four session operations |
| `SidebarNav.tsx`, `admin/page.tsx` | The ways in, platform tenant only |
| `messages/{bg,en}/app.json` | `agriEventsConsole.*`, nav and hub labels, three `errors.AGRI_EVENT_*` |

## Decisions

- **Times are Europe/Sofia wall-clock, never the browser's zone.** The owner
  types «09:00». Converting through `new Date(y, m, d, 9)` would be right on a
  laptop in Sofia and wrong on the deputy's anywhere else. The conversion reads
  the zone offset twice, so it is correct on both DST switch days. A missing
  end date means a one-day event that ends at the end time on its start day,
  which is when it should drop out of every farm's «upcoming».
- **Attribution goes to the log, not to a column.** `AgriEvent` has no
  `createdBy`, and adding one would be a schema change for a two-person
  catalogue. The usecase logs `actorRef = moderatorRefFor(actor)`, which is
  `user:<id>` for the session door and `platform-key:<generation>` for the
  keyed one. The log field is deliberately not named `reviewedBy`: no review
  happens.
- **Delete is a real delete and the undo window is the whole recovery.** The
  window hides the row locally rather than editing the SWR cache, so a
  background revalidation cannot bring it back before the DELETE is sent. A 404
  on commit counts as done (another tab or the deputy got there first). Any
  other failure restores the row.
- **The form modal mounts only while open, keyed on the event id.** That
  replaces a re-seed effect, which needed an `eslint-disable` and would have
  raised the suppression ceiling. A list refetch while the modal is open cannot
  overwrite what the owner is typing.
- **The list is bounded.** Upcoming is capped at 100 and past at 50 (max 100),
  both newest-relevant first. Past uses the same "has ended" predicate as the
  public read's complement, so an in-progress event is upcoming, not past.
- **The keyed door stays.** Scripts and the deputy's tooling keep working, and
  now share `platformKeyGate` with every other keyed route (#3423).
