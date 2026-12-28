# 2026-12-28 — Voice notes recorded on the website

**Issue:** Refs #3857

## Design

The channel composer has a microphone beside the photo button. A press asks for
the microphone and records; a red dot and «0:07 / 2:00» show it. «Готово» or two
minutes end it, «Откажи записа» throws it away. The finished note is listened to
before it is sent, and what is played is the very file that will be sent.

Browsers record WebM or Ogg (Chrome, Firefox) or MP4 (Safari). The page decodes its own
recording with `OfflineAudioContext` and writes one fixed file from the samples:
WAV, mono, 12 000 one-byte µ-law samples a second (`src/lib/channels/voice-note-wav.ts`).

The server takes that one layout and no other WAV. The header follows from the
number of samples, so it is compared byte for byte instead of parsed. The length
is counted from the samples; the caller's `durationMs` is not used for it. The
file is scanned like the others.

## Decisions

- **The conversion is in the browser.** On the server it would need ffmpeg in
  the image, decoding what a stranger sent. Two minutes are 1.44 MB, under the
  existing 1.5 MB, so no limit moved.
- **Not WebM as it is.** Its first bytes are the same as a video's, and iPhones
  do not reliably play it.
- **Not MP3 in the browser.** The usual encoder is LGPL: a licence choice.
- **Not 16-bit WAV.** Two minutes would be over the limit at any usable rate.
- **No place check on this file.** There is nowhere in it for one, and `loci` can
  turn up by chance among a million samples.
- **`media-src 'self' blob:` in the content security policy.** Without it the
  browser refuses to play the note before it is sent (seen in Chromium). Only the
  page itself can make a `blob:` address.
- **Unread counts leave out people the reader blocked**, as the feed does.

## Not checked

Recording in Safari and Firefox: each records in its own usual format, which the
page then reads back. Playing on a real iPhone. Apple lists µ-law among what iOS plays and WAV as a
file that holds it; the file was played in Chromium and read by ffmpeg.
