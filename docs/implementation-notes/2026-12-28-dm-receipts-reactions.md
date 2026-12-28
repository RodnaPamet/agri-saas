# 2026-12-28 — «Видяно», reactions, editing and direct writing

**Issue:** #3859 (server and web; the phone half is separate)

## Design

A receipt is two columns on the reader's participant row: the newest message
from the other person that was passed, and when, by the server's clock.
`POST …/read` writes them only while `receiptsShared` holds, and
`readConversation` asks `receiptsShared` again before it returns anything. The
other person's row is not visible to a session, so both halves read privileged,
after the visibility check.

A member of a verified farm gets a conversation that starts ACCEPTED. That is
the whole mechanism: the insert policy and the send path already know what
ACCEPTED means.

Reactions and editing are the web half of routes that existed. A change is
applied to the SWR page and to the older pages held in state, because an older
page is never fetched again.

## Files

| File | Role |
|---|---|
| `usecases/direct-messages.ts` | receipts, direct opening |
| `lib/account/read-receipts.ts`, `api/account/read-receipts` | the switch |
| `account/profile/ReadReceiptsCard.tsx` | the switch on the web |
| `components/chat/use-newest-in-view.ts` | shared with channels |
| `components/chat/reaction-picker.tsx`, `edit-message-dialog.tsx` | web controls |
| `lib/ios/app-site-association.ts` | `/m/*` withdrawn |

## Decisions

- **Not `lastReadAt`.** It moves on every visit and would disclose when somebody
  was last online.
- **Turning the switch on later reveals nothing read while it was off.**
- **The switch covers direct messages only.** Exchange threads show no receipts.
- **Verified means the farm the person writes as.** Without a farm named, or as
  another farm of theirs, it is a request like anybody's.
- **A conversation opened directly stays open if the verification is later
  withdrawn.** The other person can block, as in any conversation.
- **No receipt in such a conversation until the other person writes.** They had
  no request to accept, so nothing they did says they agreed to it.
- **`/m/*` withdrawn rather than served.** Nothing makes such a link.
- **Nothing is pushed for a receipt, a reaction or an edit.** The other person's
  screen shows it at its next read, within 30 seconds on the web.
