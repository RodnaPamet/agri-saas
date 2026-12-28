# 2026-12-28 — Banning one person from one channel

**Commits:** `feat(moderation): read and explain a channel ban, before anything writes one`,
then `feat(moderation): ban a person from one channel, and lift it` (Refs #3785)

## Design

`ChannelMembership.bannedAt` had a policy, a trigger, a refusal to leave and a
notice on screen since P9.1/P11.9, and nothing that wrote it.

```
notice about a channel post
  undecided  -> decision CHANNEL_BANNED                       (post stays up)
  ACTIONED   -> POST   …/moderation/channel-bans {reportId}   (second action, same case)
  any        -> DELETE …/moderation/channel-bans {actionId}   (CHANNEL_BAN_LIFTED)

each: bannedAt + ModerationAction in one transaction
      -> `moderation` chain entry -> statement to the author, naming the channel
```

## Files

| File | Role |
|---|---|
| `src/app-layer/usecases/channel-bans.ts` | ban, lift, and the state the queue shows |
| `src/app/api/{admin,t/[tenantSlug]/admin}/moderation/channel-bans/route.ts` | the two doors |
| `src/app/t/[tenantSlug]/(app)/admin/moderation/ChannelBanPanel.tsx` | the console control |
| `src/app-layer/usecases/statement-queue.ts`, `statement-body.ts` | the «Канал:» line |
| `src/app-layer/jobs/dsa-record-retention.ts` | a ban in force holds its case |
| migration `20261228200000_channel_ban` | three enum values |

## Decisions

- **Nobody types an account.** A post has one author and one channel, so there is
  nothing to judge, and a body with a user id could ban somebody no notice named.
- **A second action, not a second decision.** A notice is decided once. Without
  the added ban, removing a post would have used up the only chance to ban.
  Refused on an undecided notice (that ban is a decision) and on a REJECTED one
  (its reporter was told no measure was taken).
- **`latestAction` skips the ban kinds** where the notice has another decision:
  «Възстанови» needs the removal's id.
- **A ban on somebody who left creates the row that carries it**, marked by
  `joinedAt = bannedAt`. It is not counted, and the lift deletes it, or lifting a
  ban would join a person to a channel they had left.
- **The ban is one `INSERT … ON CONFLICT`**, and leaving is a delete conditional
  on `bannedAt IS NULL`, so leaving at that instant does not lose the ban. The
  author's `User` row is locked first: an erasure takes the same lock and then
  replaces the id, and a ban that had waited for it would bring the id back.
- **A ban's id lifts that ban only.** Once it was lifted, its id does nothing, so
  an old tab cannot end a later ban and record the lift on the wrong case.
- **Lifting, or adding a ban to a decided notice, is not a review of the post**,
  so it does not stop the automatic hide. Deciding a notice with a ban is one: a
  moderator read the post and left it up, also when the notice is the one that hid
  it automatically.
- **The ban is written before its action row.** It waits for the author's lock, and
  an action dated before that wait looked already lifted by a lift that held it.
- **Decided notices are listed newest first**, with «Покажи още». Oldest first put
  a notice decided a minute ago beyond the fiftieth, and with it both the ban and
  the lift.
- **No digest push about a channel the person is banned from**, as with the
  immediate push. «За Вас» still lists it, because reading is not taken away.
- **Erasure ends the hold on the record.** An erased account has nobody to appeal.

## Two images, and undo

The change ships as two images. The first can READ a ban: the enum values, the
letters, and a dispatch where one unreadable decision fails alone. The second
writes them.

**Once a ban exists, roll back to the first image and not further.** An older
Prisma client throws on a row of a kind it does not know. One undelivered ban
letter there stops every statement of reasons, and «С решение» does not open.

On the first image a ban stays in force, its letters still go out, and nobody can
lift it. So lift first the bans that should not outlive the rollback. The enum
values and rows stay; Postgres does not drop enum values.
