# 2026-12-22 — Who a direct message is from

## Design

Before launch, owner ruling: a DM names its sender the way a channel post
does. That means the published display name plus the farm, the farm alone, or
a neutral label. It never uses `User.name`.

- **Shared rules.** `usecases/person-attribution.ts` holds
  `resolvePublishedNames`, `resolveFarmNames` and `resolveActingFarmId`. These
  were lifted out of `channels.ts`, which now delegates to them.
- **Where the farm is stored.** `ConversationParticipant.farmTenantId` is a
  nullable column. It has no index (it is read by `conversationId`) and no
  foreign key (the column stays readable for a soft-deleted farm, whose name
  resolution then drops it, as in channels).
- **When the farm is written.**
  - At open: the opener's farm comes from the `tenantSlug`, and the
    recipient's farm is the farm whose handle was used.
  - On a text or photo send: `recordActingFarmOnce` fills the caller's own
    row only while it is NULL.
- **What is read.**
  - `resolveConversationIdentities(ids)` reads the participants, published
    names and farm names in three statements for the whole set, on the
    privileged client.
  - It feeds `DirectMessageView.sender`, `ConversationView.counterparty` and
    `InboxItem.counterparty`.
- **Web client.** The DM screens render the `channels.authorNameAndFarm`
  join, with `chat.personUnknown` as the neutral fallback. They send the
  current farm's slug on every send.

## Decisions

- **First write wins, per row, by a `farmTenantId: null` guard.**
  - Reopening through another farm's handle must not relabel what was
    already said.
  - Only the caller's own row is written on send or reopen. The recipient's
    farm is written only when the conversation is created.
- **The slug is checked, not trusted.** An ACTIVE membership of a live tenant
  is required, or the call is refused before anything is written. One code
  covers both "not a member" and "no such farm", as in channels.
- **A privileged read after the visibility check**, not a widened RLS arm. The
  participant policy cannot admit the other person's row without querying its
  own table (the P8.1 recursion rule). Ordering the read after the
  check means a blocked caller never reaches it.
- **A deleted DM keeps its sender.** The header names the other person anyway.
  Channels collapse a hidden post's author because nothing else names them
  there.
- **The push stays neutral** ("You have a new direct message"), so it needs
  no rule.
- **Erasure NULLs the farm** in `clearAuthoredMedia`, next to channels'
  `authorTenantId`. A farm name can be a sole trader's own name (OD2).

## Screening changes (same day)

- **Farm name.** A farm is shown by its PUBLISHED public name, the projected
  `FarmBrand.displayName`, via `resolvePublishedFarmNames`. `Tenant.name` is
  used only for a person who has written in the conversation (`farmLabel`'s
  explicit `writerSpokeAsFarm`). Otherwise the farm name is null. The bypass
  reason is `dm-farm-attribution`. Channels are unchanged.
- **Withheld id.** `counterparty.userId` is null while the caller opened the
  conversation and the other person has not written.
  `resolveConversationIdentities` reads who has written with one `groupBy`.
- **Pending deletion.** `resolvePublishedNames` drops people with
  `deletionRequestedAt` set. That covers channels and DMs together.
- **Rollback.** The previous image's erasure does not clear `farmTenantId`.
  After rolling forward again, clear it for accounts erased in between.
