# Nav vocabulary — the product's nouns

This file is the **single source** for the Bulgarian nouns the product uses for
its own surfaces, and for which i18n keys must carry each one.

It exists because a surface with two names has none. Before P2.6 the exchange
was «Борса» in the sidebar section header, the breadcrumbs and the map legend,
«Пазар» in the sidebar item that actually navigated to it, and
`Борса / Exchange` in the page heading — three spellings of one destination,
across four files, with nothing failing. Trends was «Тренд» where you clicked
it and «тенденции» in every sentence about it.

## How a reversal works

The owner changes a noun **here**. `tests/guards/nav-vocabulary.test.ts` parses
the table below and asserts `messages/bg.json` / `messages/en.json` carry those
nouns at those keys, so CI then names every key to update. It is one file to
decide and a mechanical fix to propagate — the guard does not let the decision
and the catalogue drift apart, which is the property the phase plan is after.

Changing a noun is **not** a key rename. The keys are stable; the values move.

## The table

The guard reads this table. Keep the column order and one row per concept.

- **Concept** — a stable slug, used in guard output only.
- **Bulgarian** / **English** — the canonical noun. The listed keys must hold
  this value EXACTLY in the matching catalogue.
- **Keys** — comma-separated dotted i18n keys.
- **Never** — comma-separated Bulgarian nouns that must not appear as the WHOLE
  value of any key under **Namespaces**. This is what stops the convergence
  from silently reversing one key at a time. Keys pinned by ANY row are exempt,
  which is what lets a namespace be wide: `sidebarNav.` can ban «Борса» for
  **market** because `sidebarNav.exchange` is pinned TO «Борса» above.
- **Namespaces** — comma-separated dotted key prefixes the **Never** list is
  swept over.

| Concept | Bulgarian | English | Keys | Never | Namespaces |
|---|---|---|---|---|---|
| exchange | Борса | Exchange | sidebarNav.exchange, exchange.client.heading, exchange.client.breadcrumbExchange, exchange.myListings.breadcrumbExchange, exchange.myInterests.breadcrumbExchange, exchange.messaging.breadcrumbExchange, exchangeMap.exchangeSuffix | Пазар, Маркет, Пазарът | sidebarNav., exchange., exchangeMap., exchangeFilters. |
| trends | Тенденции | Trends | sidebarNav.trends, trends.title | Тренд, Трендове, Трендът | sidebarNav., trends. |
| market | Пазар | Market | sidebarNav.sectionMarket, trends.news.filters.market, trends.news.categories.market | Борса, Борсата | sidebarNav. |
| location | Блок | Location | journal.colLocation, locations.detail.fallbackTitle, planning.newPlan.location | Локация, Локации, Обект, Обекти, Нива, Ниви, Землище, землище | locations., journal., myWork., backNav., farmTasks., planning., sidebarNav., grain.costs.form.linkKind. |
| locations | Блокове | Locations | farmTasks.fieldLocations, journal.detail.locations, journal.entryModal.fieldLocations, myWork.locations |  |  |
| locationNav | Карта | Map | sidebarNav.location, locations.title, locations.bcLocations, backNav.locations |  |  |
| parcel | Парцел | Parcel | ag.map.parcel, ag.rent.colParcel, ag.rent.fieldParcel, notificationEmail.insuranceLead.parcelLabel, offline.parcelDefault, planning.board.colParcel, planning.detail.parcel, planning.newPlan.parcel | Имот, Имоти | ag.map., ag.rent., ag.parcelHistory., locations., planning., grain.costs.form.linkKind., offline. |
| parcels | Парцели | Parcels | ag.parcelHistory.breadcrumbParcels, locations.colParcels, locations.detail.overviewParcels, locations.detail.parcelsAccordion |  |  |
| channel | Канал | Channel | channels.breadcrumbChannel | Общност, Група, Форум, Разговор | channels., sidebarNav. |
| channels | Канали | Channels | channels.title, channels.breadcrumbCurrent | Общности, Групи, Форум, Разговори | channels. |
| forYou | За Вас | For you | sidebarNav.forYou, channels.forYou.title, channels.forYou.breadcrumbCurrent | Активност, Активността | sidebarNav., channels.forYou. |
| channelNav | Канали | Channel | sidebarNav.channels |  |  |
| library | Вдъхновение | Inspiration | library.title, sidebarNav.library | Библиотека, Книги, Четене | library. |
| hubHome | Начало | Home | hubNav.home |  |  |
| hubField | Поле | Field | hubNav.field |  |  |
| hubConversations | Разговори | Conversations | hubNav.conversations |  |  |
| hubProfile | Профил | Profile | hubNav.profile |  |  |


### The four hub nouns — a TRIAL, not yet the product (ADR 0003)

«Начало», «Поле», «Разговори» and «Профил» name the four hubs of Layout B in
the bottom-bar trial (owner ruling 2026-12-20). They are pinned here so the
trial cannot drift into two spellings, and they leave with Layout B if the
owner picks Layout A. None carries a `Never` list: each word is also ordinary
Bulgarian elsewhere in the product, and sweeping it would ban correct copy.

- **«Разговори» is still not a name for a channel.** The `channels` row bans
  it under `channels.` and that stands: the hub HOLDS the channels and the
  message inbox, and is the broader noun for both. Its key lives under
  `hubNav.`, outside that sweep.
- **«Поле» is the hub, not a Location.** A Location stays «Блок» and its screen
  stays «Карта»; «Поле» is the place in the bar that holds the map, the journal
  and the tasks.
- The paths `/hubs/home`, `/hubs/field`, `/hubs/conversations` and
  `/hubs/profile` are shared verbatim with iOS, like `/exchange` and `/trends`
  in the table below.

### «За Вас» — and why NOT «Активност» (owner ruling 2026-11-14)

P9.7 (#2941) asked for a person-scoped social surface called «Активност», and
registering that word here would have been wrong. Measured before writing the
row: «Активност» / "Activity" is ALREADY the exact label of two entity-scoped
tabs — `assets.tabActivity` and `tasks.detail.tabActivity` — plus a dashboard
chart titled «Активност по задачи».

Both existing uses mean *"this record's history"*: a tab inside one asset, a tab
inside one task. P9.7's surface is the opposite shape — top-level, person-scoped,
and about other people's posts.

**That is this file's problem inverted.** It exists because the exchange was
«Борса» in one place and «Пазар» in another: one destination with several names,
every locale internally consistent, every guard green. Registering «Активност»
here would have been **one name for three unrelated destinations**, which a
reader arrives at the same confusion from the other direction — somebody who
sees «Активност» in the sidebar and «Активност» on a task reasonably expects
them to relate.

The owner's ruling was to leave the two tabs alone and give the social surface
its own noun. «Споменавания» (Mentions) was the runner-up and was rejected as
too narrow: the surface carries replies as well, and a name describing half of
what a surface holds is how it acquires a second name later.

«Активност» is in this row's **Never** list for that reason — so a future PR
reaching for the obvious word fails loudly rather than quietly creating the
third use.

**The list is deliberately only that word, and the first draft was wrong.** It
also reserved «Новини», «Известия» and «Събития» as plausible alternative names
for this surface, and the guard refused it: `sidebarNav.news` is already
«Новини» and `sidebarNav.events` is already «Събития». Reserving those for
«За Вас» would have claimed two other surfaces' legitimate names — the same
one-word-two-surfaces confusion this file exists to prevent, arrived at from the
other direction. A **Never** entry belongs here only when the word is not
already somebody else's name.
## Channels: «Канали», and the recommendation that lost to a measurement

Owner ruling 2026-11-10 (#2939): the surface is **«Канали»**, a sidebar item in
the «Пазар» section.

I had recommended «Общности» on the grounds that «канал» is an irrigation
channel — a ditch — to a Bulgarian farmer, and that this product's vocabulary
is otherwise plain concrete farm nouns («Блокове», «Парцели», «Силози»). The
measurement went the other way and is the reason the ruling stands rather than
being a close call: **six catalogue values contain «канал», five of them P9.3's
own refusals** — `CHANNEL_ARCHIVED` («Този канал е затворен»),
`CHANNEL_BANNED`, `CHANNEL_NOT_A_MEMBER`, `CHANNEL_NOT_FOUND`,
`CHANNEL_SLOW_MODE` — and the sixth was «по друг канал» in an access-review
email, the communication sense (that email went with #3484, so the count is
five today and the measurement is what it was). The irrigation sense appears
nowhere.

So the word already ships as this product's name for this concept, and
renaming the surface would have left five refusals using a noun the nav did
not.

**The `Never` list therefore bans SYNONYMS, not the ditch.** «Общности»,
«Групи», «Форум» and «Разговори» are the words a later surface would drift
toward, and «Разговори» matters most because it sits closest to «Съобщения» —
the exchange's DMs — which is the collision P2.6 and P8.4 were both about. The
irrigation sense needs no entry: it is prose ambiguity rather than a second
name for the destination, and «нива» above already sets the precedent that a
word may stay legal in PROSE while being banned as a key's whole value.

Three rows for one entity, following «Блок»/«Блокове»/`locationNav`: the table
pins ONE value per row and checks both catalogues exactly, and
`sidebarNav.channels` is «Канали»/`Channel` — BG-plural with EN-singular, the
house pattern for a nav item.

## Land: Блок and Парцел, and why five rows for two entities

Owner ruling 2026-10-16 (#1966): **a Location is «блок»**. The web had carried
three words for the one entity — «Локация» (dominant, and a transliteration of
the English), «Обект», and «Нива» — plus a fourth, «землище», which I
introduced once and which is simply wrong: it is the land of a VILLAGE, an
administrative territory, not a farm's grouping of fields.

**The values were already migrated when these rows landed.** Measured
2026-10-23 across `messages/bg/app.json`: zero «Локация», zero «Имот», zero
«землище», zero capitalised «Нива». What was missing was the thing this file
exists for — nothing stopped it reversing one key at a time, which is exactly
how the exchange ended up with three names. The rows are the enforcement, not
the migration.

### «Нива» was the dangerous one, and it is still permitted in prose

«Нива» names a FIELD, while a Location *groups* fields. So a string saying
«Нива» might not have been a wrong word for a Location at all — it might have
been a string genuinely about a **Parcel**, and renaming it would have
relabelled parcel copy as block copy. That separation had to happen before any
rename.

It is banned only as a **whole value** under the listed namespaces. Five
lowercase uses survive on purpose, because «нива» is what a farmer actually
says for a field: `farmTasks.openFieldMap` («Отвори картата на нивата»),
`satelliteImagery.intro` («…всяка нива по сателитен индекс»), and three in the
grain calculator. Those are prose about fields, not labels for the entity.

### «Имот» is the cadastre's word, and `ag.cadastre.` is NOT swept

**имот** is the CADASTRAL unit — поземлен имот, what КАИС registers. Using it
for a farm's worked parcel conflates the legal parcel with the working one, and
this product has both concepts (#299). `grain.costs.form.linkKind.parcel` said
«Имот» when #1966 was filed; it says «Парцел» now.

So the **parcel** row bans «Имот» under the namespaces where the confusion
lived — and deliberately NOT under `ag.cadastre.`, which is the one place a bare
«Имот» would be the right word. Today that subtree uses «Кадастрален
идентификатор» and holds no bare «Имот», so the exclusion costs nothing and
keeps the ban a claim about the surfaces it was measured on. Widening it later
means deciding that the cadastre must spell its own noun differently.

### Why five rows

(The third of them is the destination's name, «Карта», since 2026-11-19 — see
below.)

The table pins one canonical value per row and checks BOTH catalogues exactly,
so singular and plural need separate rows: «Блок»/`Location` and
«Блокове»/`Locations`.

The destination gets a third row, **«Карта»/`Map`** (owner, 2026-11-19): the
sidebar item — which is also the bottom-bar tab, since `BottomTabBar` takes its
label from the nav item — the page heading, its breadcrumb and the way back to
it. The screen is the farm on a map, so it is named for that; the THING on it is
still «блок», and every field label, picker and fact keeps «Блок»/«Блокове».
The phone's tab follows (agrent-ios `AppSurface.locations`), and the path stays
`/locations` because it is the bar order both clients save.

Until then that row was «Блокове»/`Location`, BG-plural with EN-singular, which
is the **house pattern** for nav items rather than a defect:
`sidebarNav.asset` is «Активи»/`Asset` and `sidebarNav.rent` is «Ренти»/`Rent`.
«Карта»/`Map` needs no such split.

### What is NOT a Location

`assets.location` and `assets.locationStructured` stay «Местоположение». That
field is where a machine physically is — a place, free text — not a farm's
block, so it is a different concept wearing a similar English word. #1966 lists
it among the names for Location; it is not one, which is why those keys appear
in no row and `assets.` appears in no namespace.

## Why these three and not two

«Борса» and «Пазар» are both right words and they name **different** things, so
the fix was not "pick one".

- **Борса** is the destination: the cross-tenant exchange at `/exchange` where
  farms post and answer offers. One surface, one noun, everywhere — nav item,
  breadcrumb, page heading, map legend, plan-feature bullet.
- **Пазар** is the sidebar SECTION that holds Борса, Тенденции, Новини and
  Схеми. Those four are market *information*; only the first is the exchange.
  Naming the section «Борса» made the group and one of its members share a
  name, which no other section in the sidebar does (`Зърно` holds no item
  called «Зърно»), and left the exchange itself called «Пазар».
- **Тенденции** is the trends surface at `/trends`. The prose already said
  «тенденции» throughout (`trends.chartAria`, `trends.widget.title`,
  `trends.tabsAriaLabel`); only the two labels you navigate by said «Тренд».

«Пазар» therefore stays legal as a news CATEGORY and in price copy
(«пазарна цена», «пазарни тенденции») — those are the commodity market, not
the exchange. The **Never** sweep is scoped per concept for exactly that
reason: it bans «Пазар» as the whole value of an `exchange*` key, not the word.

## Load-bearing spellings that stay

Some GRC-era or exchange-era names are identifiers rather than copy. Renaming
them breaks persisted state, a wire contract or a stored preference, so they
stay and the reason is written down — the same discipline
`tests/guards/no-legacy-brand.test.ts` applies to the previous brand.

| Spelling | Where | Why it stays |
|---|---|---|
| `id: 'exchange'` | `SidebarNav.tsx` section id | Keys the per-section collapse state in the user's browser. Renaming it re-expands every sidebar. |
| `/exchange`, `/trends` | route paths | In `DEFAULT_BOTTOM_TAB_SUFFIXES` and in `User.bottomTabOrder` rows, shared verbatim with the iOS client. Renaming orphans every saved tab arrangement on both platforms. |
| `complianceMailbox` | `TenantNotificationSettings` column + `/api/t/{slug}/notification-settings` body | A persisted column and a request field. P2.6 reworded its LABEL to «Пощенска кутия за архив»; the field name is a contract. |
| `inflect.celebrate:` | `sessionStorage` dedupe prefix | Already an intentional survivor in `no-legacy-brand.test.ts` — renaming re-fires every celebration. |
| `Exchange`, `Exchange messaging`, `Trends` | OpenAPI tags | Tags group operations for generated clients; renaming one regroups somebody's SDK. The operation SUMMARIES carry the product nouns instead. |
