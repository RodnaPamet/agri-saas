# 2026-12-25: the assistant's panel on the web

**Issue:** #3903, step 3 (part of #3882)

## Design

```
layout.tsx ── assistant.enabled AND assistant.web, and not a machine operator
   └ AppShell assistant={<AssistantMount/>}     beside <main>
        └ AssistantPanel (its own chunk, at the first opening)
             ├ docked beside the page from 1280px, a Sheet below that
             ├ AnswerTurn          one question and its answer
             └ AssistantComposer   where a question is typed
TopChrome ── AssistantLauncher ┐
palette   ── «Отваряне на асистента» ┴ read panel-state.ts, nothing else
```

It asks and answers. It does not open links, documents or forms, and ignores
them if the stream carries any. Those are steps 4 and 5.

## Decisions

- **Two switches.** `assistant.enabled` serves the phone app already, so alone it
  would show the panel to all of those people at once. `assistant.web` is off
  until an operator adds its row.
- **The button waits for the panel.** It asks `panel-state.ts` whether a panel is
  on the page, so the top bar needs no flag of its own and shows nothing where
  the layout decided against it. That is also what keeps it from a machine
  operator.
- **Closing keeps it mounted.** A question half typed is there the next time. The
  conversation itself is in `store.ts`, so it also outlives `/account`, which is
  outside this layout.
- **Focus.** Opening goes to the text box, closing goes back to the button. When
  the page comes up with the panel already open, the page keeps the focus.
- **The two notes about missing data use the server's own sentences**, and are
  not repeated when the server's notice just said the same.
- **A retry is offered for the last question only**, and not when signed out or
  switched off, where asking again cannot help.
- **«Асистентът да вижда данните на стопанството» is offered in an empty
  conversation** to somebody who has only the first consent: without it the
  example question on the same screen cannot be answered.

## Known limit

At 1280px with the panel open the page is 720px wide while its own rules still
read the window. The pages looked at fit; a wide table scrolls inside its card.
