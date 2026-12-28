# 2026-12-28: a share from Android goes where the person chooses

Refs #3684, #3685. Builds on `2026-12-21-p11-5-pwa-share-badge-whats-new.md`.

## Design

`/t/{slug}/share` used to have one destination, the AI photo hint. It now offers
up to three, and shows each only to somebody who may use it.

| Destination | Shown when | How it is written |
|---|---|---|
| AI hint | a photo, `ai.photo-hint`, `knowledge.view` | as before |
| New diary entry | a photo, write access, `JOURNAL` on, not past-due restricted | the diary's treatment form, then `POST /journal/{id}/files` |
| Channel post | `social.channels`, in at least one channel, not banned | the feed's `useChannelSend`: `/posts`, or `/media` with a photo |

There is no new route and no new upload path. The worker still only stashes.

## Decisions

- **The diary form is the treatment form.** Since #1740 «Нов запис» on the web is
  the three-step treatment form and nothing else, so that is "the ordinary form".
  It has no notes field, so shared text does not go into the diary.
- **The photo follows the entry.** A treatment writes one entry per parcel. The
  photo goes on the entry the diary row opens. `listPaginated` gained an `id`
  tiebreak so that this is always the same one.
- **An entry waiting for a connection does not get the photo.** There is no entry
  id to attach it to yet. The page says so instead of holding the photo.
- **Text travels in a header of the one stash entry.** One entry, one stamp, so
  the hour, the sign-out purge and the sweep apply without change, and an old
  page still reads the photo. Each field is cut at 8000 characters, twice what a
  post holds, so a cut text always reads as too long.
- **`accept` was not widened.** #3685 suggested it. The hint and a channel both take
  exactly JPEG, PNG and WebP, so a wider list would offer files with nowhere to go.
- **An old worker** stashes a photo without text (read as before) and answers a
  share of text alone with `state=empty`. The page then says to accept the new
  version and share again.

## Undo

Turn `pwa.app-integration` off, or revert the two commits. There is no migration.
