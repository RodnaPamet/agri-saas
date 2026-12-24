# 2026-12-24 — One list of everything the app can do

**Commit:** `<pending> feat(assistant): one list of everything the app can do`

The assistant is to be able to help with every action in the app. Until now
nothing in the repository could say what "every action" is: the routes know
their paths, the pages know their buttons, and the assistant knew the few
things somebody had taught it. This adds the list and the guard that keeps it
complete. The assistant does not read it yet; that is the next change.

## Where things are

| File | Role |
|---|---|
| `src/lib/assistant/actions/areas/*.ts` | The entries, one file per area. Plain data. |
| `src/lib/assistant/actions/types.ts` | What each field means, and which fields are left for later. |
| `src/lib/assistant/actions/exclusions.ts` | Routes and pages no person asks for, each group with its reason. |
| `scripts/lib/app-surface.ts` | Reads every write and download handler from `src/app`. |
| `scripts/generate-assistant-actions.ts` | Writes `src/generated/assistant-actions.json`, which the phone copies. |
| `tests/guards/assistant-actions-complete.test.ts` | The list against the code. |
| `tests/guards/assistant-actions-generated-in-sync.test.ts` | The JSON against the list. |

## You added a route or a page

The guard fails and prints the entry to add. Copy it into the area file, take
the title from the button (with what it acts on, if the button is only a verb),
write two to four ways a farmer would say it, and choose the `way`:

| `way` | When |
|---|---|
| `SCREEN` | Always correct if in doubt. Required (or `FORM`) for deletes, messages to somebody, publications and legal records. |
| `FORM` | There is a form that can be opened already filled in. |
| `CARD` | One tap saves it. The route reads `Idempotency-Key`, or `naturalKey` says why a second send changes nothing. Its routes are named in the guard's `ALLOWED.CARD`. |
| `COMMAND` | It only opens, shows or downloads something, or changes what only this person sees. If that is not a plain read, its routes are named in the guard's `ALLOWED.COMMAND`. |
| `FILE` | It starts with a photo or a file. |

Then `npm run assistant-actions:generate`. If no person ever does it (a
webhook, a tile, a scheduled job), add the route to `exclusions.ts` with the
reason instead. "The assistant should not do this" is not such a reason: that
is an entry with `way: 'SCREEN'`.

## Decisions

- **A route is in exactly one place; a page in at least one.** A route in two
  entries means nobody can say which action it is. A page is where many
  actions are done, so one entry that opens it is enough.
- **The scan uses the compiler.** A handler that is renamed or passed on from
  another file is invisible to a pattern for `export const POST`, and what the
  scan does not see the guard calls complete. `export *` in a route file is
  refused, because what it exports cannot be read from that file.
- **A write is a card or a command only if the guard names it.** The list of
  allowed routes, each with a reason, is in the guard and not in the entry, so
  making something quicker is a line somebody reviews. Deletes, legal records,
  messages, publications, ending an account and changing the state of a job are
  recognised from the route and refused even with such a line.
- **A card can be for less than its route takes.** The parcel route also takes
  the outline and the cadastral number. A comment on the entry says which
  fields the card is for; the change that builds the card has to keep to it.
- **Marking a field as done in an operation is `SCREEN`.** The save also writes
  the diary entry, takes the product out of stock and copies the certificate
  number, which is more than one tap should do unseen.
- **A copy of everything opens its page.** A person's whole account and the
  report of a whole group are `SCREEN`, though a download changes nothing: the
  file leaves the app, and a misheard sentence must not start it.
- **Exclusions name routes one by one.** Only SCIM is left out by prefix. A
  prefix for `/api/admin/` would also hide the first real button added there.
- **`pages-are-reachable` does not count this list as a link**, for the reason
  it gives for the generated route list: the list names every page by design.
