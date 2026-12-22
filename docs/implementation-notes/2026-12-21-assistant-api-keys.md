# 2026-12-21 — API keys may use the assistant

**Commit:** `<pending> feat(assistant): allow API keys, bounded by their own scopes`

## Design

`assistant` joins `API_KEY_SCOPE_FAMILIES`, so a key holding `assistant:write`
(the route is a POST) or `*` can ask the assistant. The owner chose this on
2026-12-21 so the scanent red team prober can reach it. It reverses the #2578
exclusion.

The path scope alone would have been a way round every other scope. Any
`:write` scope makes a key an EDITOR, and the assistant's tools read through
usecases that admit an EDITOR. A key scoped to the assistant could have asked
it for the farm's costs. So each tool declares `keyScopes`, and `runTool`
requires `read` on each of them before it runs. A refusal goes back to the
model as a failed tool.

A key acts as the person who created it, so two things stay that person's:

- `search_past_conversations` refuses every key, `*` included.
- The remembered profile is not put in a key's prompt.

## Files

| file | role |
|---|---|
| `src/lib/auth/api-key-scope.ts` | `assistant` is a scopable family |
| `src/app-layer/ai/assistant/tools.ts` | `keyScopes` on every tool, checked in `runTool` |
| `src/app/api/t/[tenantSlug]/assistant/stream/route.ts` | no profile for a key |
| `tests/guards/api-key-scope-families.test.ts` | `assistant` left the exclusions |

## Decisions

- **It spends.** Each question is charged to the farm's monthly AI budget, which
  was the reason for the exclusion. The budget, `ASSISTANT_ASK_LIMIT` and the
  key rate tier still apply; none of them stops a key from using up the month.
- **Existing `*` keys gain this too.** `*` covers every listed family.
- **`photo-hint` stays excluded.** It spends the same way, and the ruling did
  not cover it.
- **The creator's AI consent still applies.** `assertAiConsent` reads the
  person the key acts as.
- **Questions asked by a key are stored as the creator's conversations.** A
  test should use an account of its own.
