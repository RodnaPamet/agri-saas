# ADR 0003 — The bottom bar: a two-layout trial before OD9 is decided

**Status:** RETIRED (owner ruling 2026-12-21, ADR 0002 OD52). Not adopted:
the bottom bar is kept as it is, and the trial code (the `nav.hub-trial`
flag's surfaces and the `/hubs/*` pages) is removed by agri-saas PR #3745.
Nothing below is a live decision; it is kept as the record of the trial.

**Refs:** #1201 (P10), #1203 (roadmap index), ADR 0002 OD9 ("decide the five
tabs only from usage data"), OD14 (the beta cohort).

## Context

OD9 deferred the five bottom-bar tabs to measurement. The measurement now
exists, but it is thin. The owner ruled to put both candidate layouts on real
phones rather than argue from it.

### The evidence, and its limits

Production screen opens over 49 days, from `UsageEvent` (P0.5):

| Screen | Opens |
|---|---|
| Карта (`/locations`) | 351 |
| Дневник (`/journal`) | 293 |
| Борса (`/exchange`) | 274 |
| Калкулатор (`/grain/calculator`) | 260 |
| Табло (`/dashboard`) | 225 |
| Задачи (`/farm-tasks`) | 106 |

The numbers have three limits. Anyone quoting them should state all three:

1. **Three users.** All three are owners or admins. None is a field worker,
   a MECHANISATOR or a farmer who joined through the social surfaces. The
   ranking says what three managers opened, not what a farm does.
2. **The social screens were not tracked.** Channels, «За Вас» and the
   message threads were not in `USAGE_SURFACES` for this window. A sibling
   session is adding them now. So Layout B's two social hubs have no evidence
   for or against them. Their absence from the table is a gap in the
   instrument, not low usage.
3. **The window is the default bar.** For most of those 49 days, everyone
   saw `/dashboard`, `/farm-tasks`, `/locations`, `/journal`, `/exchange` in
   the bar. A screen in the bar is one tap away, and a screen outside it is
   two or three. The counts measure the bar as much as the need. The
   Калкулатор count stands out because the calculator was NOT in the default
   bar.

## The two layouts

### Layout A, "by usage" (`USAGE`)

The five most-opened screens, in rank order:

| Slot | Tab | Path |
|---|---|---|
| 1 | Карта | `/locations` |
| 2 | Дневник | `/journal` |
| 3 | Борса | `/exchange` |
| 4 | Калкулатор | `/grain/calculator` |
| 5 | Табло | `/dashboard` |

Everything else, including Задачи, goes to the menu. Every tab is an existing
screen with an existing nav item. The bar is resolved through
`resolveBottomTabs` against the live, gated nav, as it is today. A gated-out
tab therefore drops out. For example, Калкулатор is absent for a farm without
the GRAIN module, and the bar then shows four tabs.

### Layout B, "social hubs" (`HUBS`)

| Slot | Tab | Path | What it holds |
|---|---|---|---|
| 1 | Начало | `/hubs/home` | Табло, Новини, Тенденции |
| 2 | Поле | `/hubs/field` | Карта, Дневник, Задачи |
| 3 | Борса | `/exchange` | the exchange, unchanged |
| 4 | Разговори | `/hubs/conversations` | Канали, За Вас, the message inbox (`/exchange/threads`, P8.4) |
| 5 | Профил | `/hubs/profile` | the account, security, farm settings, and the layout switch |

The four hubs are **launcher pages**: one screen of large links to the
screens they hold, each filtered against the same gated nav the sidebar
renders. They do not embed those screens. That is deliberate for round one:
the trial compares where things live, not new screens. Whether Начало should
render the dashboard inline is a round-two question.

**A hub tab is active on every screen it holds.** On `/journal` in Layout B,
Поле is lit, not nothing. That is what makes a hub read as a place. The rule
is the LONGEST matching prefix. `/exchange/threads` belongs to Разговори even
though it also starts with Борса's `/exchange`.

**A hub with nothing to offer is not shown.** If none of a hub's screens is
in the caller's gated nav, the tab drops out. Профил is always shown, because
the account pages are not gated. A Разговори tab for a farm with channels off
and the exchange module off would lead to an empty launcher.

## The flag

One runtime flag, **`nav.hub-trial`**, default OFF, cohort-gated. It is
resolved per request by `isFeatureEnabled` on the server, and for iOS through
the `featureFlags` map on `/api/auth/me` (the P0.9 route). There is no
`NEXT_PUBLIC_*` switch. That would be inlined at build time and need an image
to flip.

- **Outside the cohort, nothing changes.** The bar resolves exactly as it
  does today, from `User.bottomTabOrder` or the defaults.
- **Inside the cohort**, the bar is one of the two layouts. Which one is the
  person's own choice (below).
- **The four hub pages answer 404 when the flag is off** for the caller. A
  hub URL found in a browser history therefore cannot outlive the trial as a
  half-surface.
- **`FEATURE_FLAGS_FORCE_OFF=1`** ends the trial for everyone within one
  request, like every other flag.

### Choosing A or B on the device

The choice is a **per-person setting, stored on `User.navTrialLayout`**
(`USAGE` | `HUBS`, nullable). It is shown **only to the cohort**:

- on web, on `/account/profile` (reachable in both layouts) and on the
  Профил hub;
- on iOS, in the app's own settings.

Two other designs were rejected:

- **Two flags, one cohort each.** Switching would need the platform admin key
  and a console call per round, and the owner could not compare the layouts on
  one phone in one afternoon.
- **A device-local setting** (localStorage, `UserDefaults`). The owner uses
  both the web and the phone, so the two would disagree about which layout is
  under test. The stored column is the same answer on every client, which is
  the argument `bottomTabOrder` already made.

`null` means "never chose" and renders **Layout A**. A is the smaller change
from today's bar, so a cohort member who never opens the setting gets the
less surprising round first.

`PUT /api/account/nav-trial` writes the column. It refuses with a 404 when
the flag is off for the caller, so a person outside the cohort cannot record
a choice they will never see. `/api/auth/me` returns
`user.navTrialLayout`: the effective layout (`USAGE` or `HUBS`) when the flag
is on for the caller, and `null` when it is off. A client therefore needs only
one field to decide whether to draw a trial bar and which one. The flag in
`featureFlags` agrees with it by construction.

The column is exported in the Art 15 download beside `bottomTabOrder`. It is
a preference the person set, about nobody else.

## Stored tab orders

`User.bottomTabOrder` is shared with iOS, and a saved arrangement must never
be lost or stranded. The rules:

1. **The trial never writes `bottomTabOrder`.** No code path that renders or
   switches a trial layout touches it.
2. **While the trial is on, the saved order is NOT applied.** It is not
   changed either. The layout under test replaces the bar's resolution, and
   the stored value stays as it was.
3. **When the flag goes off**, for one person or for everyone, the next render
   resolves the bar from the stored value exactly as before. A person who had
   a custom arrangement gets it back unchanged. A person with `null` gets the
   defaults. A person with `[]` gets no web bar, as today.
4. **The tab editors keep editing the saved order** during the trial. An edit
   made then takes effect when the trial ends. The web has no in-app editor
   today. The iOS editor must say, while the trial is on, that its
   arrangement applies after the trial.
5. **Hub paths never enter `bottomTabOrder`.** If one were written anyway, by
   a newer client or by hand, the resolver already handles it: an id that
   resolves to no gated nav item is dropped, and a list where nothing
   resolves falls back to the defaults. Outside the trial a hub path is not a
   nav item, so it can only drop. A hub path cannot strand anybody.

Turning the flag on and off is therefore a pure render switch, in both
directions, with no migration of anybody's data.

## Vocabulary

Начало, Поле, Разговори and Профил are new product nouns. Each has a row in
`docs/nav-vocabulary.md` pinning its key under `hubNav.`.

- **Разговори** is already in the `Never` list for the `channels` row: a
  channel is not «Разговори». That still holds. The hub HOLDS channels and the
  message inbox, and is the broader noun for both. Its key lives under
  `hubNav.`, outside the `channels.` sweep.
- **Поле** is the hub, not a Location. A Location stays «Блок», and its
  screen stays «Карта». «Поле» names the place in the bar that holds the map,
  the journal and the tasks.

The path strings `/hubs/home`, `/hubs/field`, `/hubs/conversations` and
`/hubs/profile` are shared verbatim with iOS, like `/exchange` and `/trends`.
They are new paths under their own segment, not renames of existing ones. The
P2.6 rule against renaming a path that sits in saved arrangements is untouched.

## Turning it on (for the owner)

Turning it on takes the platform admin key and three calls. See the PR
description for the exact requests. The rollout order is:

1. Add both users to the cohort `nav-hub-trial` (by user id).
2. Upsert the flag `nav.hub-trial` with `enabled: true` and
   `cohorts: ["nav-hub-trial"]`.
3. Check `GET /api/admin/feature-flags/cohorts` and confirm the cohort has
   2 members. A flag naming an empty cohort reads as live and is off for
   everyone.

Ending the trial is the same upsert with `enabled: false`. Nothing else needs
cleaning up. The `navTrialLayout` values can stay, and the column is dropped
with the losing layout in the follow-up.

## Consequences

- Telemetry: the hub pages are new surfaces. Round one needs them in
  `USAGE_SURFACES`, or the trial cannot be measured. That file is being edited
  by a sibling session, and this change leaves it alone.
- The decision this trial feeds is still OD9's: the owner picks after two
  rounds, and the follow-up ADR states which layout and why.
