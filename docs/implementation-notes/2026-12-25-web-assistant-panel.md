# 2026-12-25: the assistant's panel on the web

**Issue:** #3903, steps 3 and 4 (part of #3882)

## Design

```
layout.tsx ── assistant.enabled AND assistant.web, and not a machine operator
   └ AppShell assistant={<AssistantMount/>}     beside <main>
        └ AssistantPanel (its own chunk, at the first opening)
             ├ docked beside the page from 1280px, a Sheet below that
             ├ AnswerTurn          one question and its answer
             │    └ AnswerActions  pages to open and a diary to download
             │         └ open-target.ts  which addresses may be opened
             └ AssistantComposer   where a question is typed
TopChrome ── AssistantLauncher ┐
palette   ── «Отваряне на асистента» ┴ read panel-state.ts, nothing else
```

It asks, answers, opens pages and downloads documents. It does not open prepared
forms, and ignores them if the stream carries any. That is step 5.

## Decisions

- **Two switches.** `assistant.enabled` serves the phone app already, so alone it
  would show the panel to all of those people at once. `assistant.web` is off
  until an operator adds its row.
- **The button waits for the panel.** It asks `panel-state.ts` whether a panel is
  on the page, so the top bar needs no flag of its own and shows nothing where
  the layout decided against it. That is also what keeps it from a machine
  operator.
- **The conversation and the half-typed question are in `store.ts`**, so both
  outlive closing the panel, and `/account`, which is outside this layout. The
  question is not unsaved work: leaving a page never loses it.
- **Focus.** Opening goes to the text box, closing goes back to the button. When
  the page comes up with the panel already open, the page keeps the focus.
- **The two notes about missing data use the server's own sentences**, and are
  not repeated when the server's notice just said the same.
- **A retry is offered for the last question only**, also after «Спри», and not
  when signed out or switched off, where asking again cannot help. It sends the
  page the question was asked from, not the one open now.
- **A refusal is worded here, by its code.** The server translates most of its
  sentences, but not an unexpected error, and never one from the middleware.
- **While docked it sets `--assistant-dock`** on the page. Whatever the app pins
  to the right edge adds it to its offset: the update and offline bars, the
  toasts. A new one must too, or it covers the question box.
- **On a phone the sheet closes when the page changes**, as the menu does. A page
  opened from an answer closes it directly, because the same page with other
  filters has the same path.
- **«Асистентът да вижда данните на стопанството» is offered in an empty
  conversation** to somebody who has only the first consent: without it the
  example question on the same screen cannot be answered.

## Opening pages (step 4)

- **`X-Agrent-Actions: web`** says that every screen with a web page can be opened.
- **Every address is checked against the app's own page list**, though the server
  builds them all: plain path segments, a template that exists, inside this farm
  unless the server says `outsideFarm`, and then never inside any. One that fails
  is not offered.
- **A page opens by itself on an event, not on a state.** The store tells of an
  answer once, at the moment it is complete, and the panel listens while it is on
  the page. So drawing the answer again, or coming back from `/account`, opens
  nothing, and there is no «already opened» mark to keep.
- **It does not open by itself** when the panel is closed, when something is
  unsaved, or when the server added a notice, which the page would hide on a
  phone. The button is there in every case, also after it did open.
- **The focus stays where it is**: in the question box, or on the button pressed.
  The panel stays too, so the person can go on. A live region says which page
  opened, outside the sheet, because the sheet is closing by then.
- **A document is made on a press**, by the route its own screen uses. The
  server's sentence is shown when its code has a text; otherwise the diary's
  «Неуспешно изтегляне на дневника.»
- **The diary's page reads several values from its address.** It handed `type`,
  `status` and `crop` to the database as text, so opening or reloading
  `/journal?type=HARVEST` failed on the server. Choosing a filter by hand never
  asks the server for the page, which hid it.

## Known limits

On a phone, Back with the sheet open changes the page behind it, and the sheet
then closes, as every sheet and dialog of the app does. Catching it needs a
history entry of the panel's own. Removing that entry is asynchronous, so it
would race with the page an answer has just opened, and the lists that read
their filters on `popstate` would hear it as a change. It is worth doing once, in
`Sheet`, and not here.

At 1280px with the panel open the page is 720px wide while its own rules still
read the window. The pages looked at fit; a wide table scrolls inside its card.

Refreshing for an update loads the page anew, so the conversation goes with it.
It is never written to disk.
