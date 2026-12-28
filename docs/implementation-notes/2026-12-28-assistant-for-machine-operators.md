# 2026-12-28 — A small assistant for the МЕХАНИЗАТОР role

Refs RodnaPamet/agrent-ios#915, #3882.

## Design

The role is confined by the address of a request (`isOperatorAllowedPath`). The
assistant answers on one address and reads through its tools, and the usecases
behind those tools admit this role: `assertCanRead` refuses no role. So opening
`/assistant/stream` opens everything unless something else says no.

What says no is a list of its own, `operator-scope.ts`:

- six tools: their tasks, a comment on one of them, the blocks of land, field risk
  (two), and opening a screen;
- seven screens: their tasks, the map, field risk and «Профил».

`runTool` and `toolDefsFor` choose the list from the role in the request, not
from anything the caller passes. `openScreen` asks again, because a page can be
opened for an answer without the model asking for one.

Off until the flag `assistant.mechanisators` is on. `assistant.enabled` has to
be on too, and `assistant.voice` for the voice. The website keeps no assistant
for this role (owner, 2026-12-26).

## Decisions

- **Allowlist, separate definitions.** The farm's `list_farm_tasks` takes
  arguments that widen it, and its description names other registers. The
  operator's version has neither. Field risk is the farm's own tool unchanged.
- **The assignee is checked twice**, in the query and on the rows. An id that is
  a colleague's answers exactly as one that does not exist.
- **A prompt of its own.** The farm's names costs, prices, stock and an insurance
  partner. The prompt is not the control; it makes the refusal short.
- **A custom role does not lift it.** `getTenantCtx` marks the request
  (`confinedOperator`) from the membership, as the lockdown does.
- **`AssistantConversation.operatorScope`.** A person who was an editor and is
  now an operator holds conversations whose answers carry prices. An operator
  continues only those begun as one, and any other role only the rest, or a price
  told in between would come back. A new one starts, as for an unknown id.
- **Remembered points stay**, also those from another role or farm: they are the
  person's own words about themselves.
  Searching past conversations is not on the list, for the reason above.
- **The names sent with a recording** are the blocks, parcels and crops, without
  products and people.
- **Reading an attached file stays closed**: it prepares records this role may
  not write.

## Undo

Turn `assistant.mechanisators` off: the three addresses refuse the role again
within the flag cache's 30 seconds. The migration only adds a column.
