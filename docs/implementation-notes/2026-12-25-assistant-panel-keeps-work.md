# 2026-12-25 — the assistant's panel loses no work and records nothing twice

Refs #3903, #3898. Repairs to the panel of #3958 after its review.

## Decisions

- **What would be lost** is `hasUnsavedChanges()` (what a form reports) OR a
  field typed in and still on the page, for the forms that report nothing. A
  window over the page counts: an answer can come while one is open.
- **Nothing opens without a press** when something would be lost or the panel
  was closed. The turn says so and its button stays. The same holds for an
  attached file on its way to «Документи».
- **The panel cannot know that a form was saved.** So it marks what was opened
  and says «ако сте я записали…», and does not hide the button. A draft's id is
  not an `Idempotency-Key`: the person may correct the form before saving it.
- **An invoice is asked about before it is read** (owner, 2026-12-25): reading
  keeps the file on the farm. The other forms keep nothing, so they go on by
  themselves.
- **An invoice is read once per attached file.** Reading keeps it, so a second press shows the same lines, and a retry after a failed
  reading sends the id of the copy already kept.
- **A waiting file carries the page it is for**, because the page being left is
  still on the screen, and listening, when the file is handed over.
- **The server's sentence is shown only for a code with an entry in `errors.`**
  The rest arrive in English (`RATE_LIMITED`, `INTERNAL`).
- `--assistant-dock` is the room the docked panel takes. Whatever is fixed to
  the right edge of the window on a computer adds it to its offset.
- `FILE_TOO_LARGE` no longer names the cap: it travelled in bytes, and most
  sites send no number at all.
