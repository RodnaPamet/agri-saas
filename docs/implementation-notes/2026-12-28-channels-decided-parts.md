# 2026-12-28 — channels: the decided parts that were never built

**Commits:** five, one per part, `Refs #3858`

## Design

| Part | Where it lives |
|---|---|
| Six topic channels (OD17) | `scripts/channels/seed-channels.ts`, key prefix `topic:`, kind `TOPIC`; directory group «Теми» |
| Suggestions | `channel-suggestions.ts`; `GET /api/social/channels?tenantSlug=` adds `suggested` to each row |
| Mentions | `channel-mentionable.ts`; `GET /api/social/channels/{id}/mentionable?q=`; the composer's `@` list and reply-by-name |
| Slow mode, closing | `channel-controls.ts`; `/api/t/{slug}/admin/moderation/channels`; «Канали» in the moderation console |
| «Полезно» | `setHelpful` in `channels.ts`; `PUT`/`DELETE …/channel-posts/{id}/helpful`; `helpful` on every post |

## Decisions

- **`topic:` and not `input:`.** An `input:` channel receives generated price and
  news cards. Whether #субсидии or #пазар should is not decided, so a `topic:`
  channel gets none.
- **Suggestions are a flag on the directory, not a second route.** One read, one
  list to keep right, and a client that ignores the field is unaffected.
- **The lookup answers names people published and nothing else.** The write path
  still accepts any unbanned member's id: a client that already has an id (the
  author of a post) needs no lookup. A blocked person who is named anyway is not
  notified; that filter was there already.
- **`PUT` and `DELETE` for «Полезно»**, not a toggle: a retry after a lost answer
  must not undo the press.
- **No «Полезно» on your own post**, so the number means other people.
- **Each settings change is audited after the commit, best-effort**, as every
  other moderation entry is (#1619).

## Operating it

After the image is live: `docker compose exec app node dist/seed.mjs channels`.
Until then the six channels do not exist; everything else works without it.
