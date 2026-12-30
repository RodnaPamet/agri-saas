# 2026-12-30: «Известия» on «Табло», and its page repaired

Owner, 2026-12-30: the notifications on the home screen, as «Ново от МЗХ» is on
the iPhone: only the last one, with the title opening the list.

## Design

`useNotificationList` is one SWR entry for the card and the page. The bell keeps
its own list; `notifications-sync` tells each side when the other marked a row
read, or the bell would be wrong for up to five minutes.

## What was wrong with the page

- It showed each row's text and never its title or link.
- «Маркирай като прочетено» sent PATCH to a route that has only PUT, so it
  always failed and the row turned unread again (the bell was fixed in #3277).
- A failed read put the error object where the list goes and broke the page.

The iPhone half is agrent-ios#1010.
