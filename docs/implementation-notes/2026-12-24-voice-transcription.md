# 2026-12-24 — Dictation: a recording to Bulgarian text

**Commit:** `<pending> feat(voice): dictation endpoint, off by default (#3901, #3902)`

**The switch `assistant.voice` must stay OFF until two things are confirmed in
writing: the processor agreement with Google covers Speech-to-Text, and the
recordings are processed and stored only in the EU. Neither is confirmed today.**

**2026-12-26: the owner confirmed both, and it is on for their own farm** (cohort
`voice-owner-farm`). Other farms: add the person to the cohort, or empty the cohorts
of the flag for everybody; the farm's own switch and each person's agreement stay.

**Later that day (owner):** dictation is on by default and open to every farm; a farm
can turn it off. The answers are read by Google's Chirp 3 HD voice «Sulafat» and no
longer by the phone's own, behind a second switch of the farm, `aiVoiceEnabled`, off
until turned on (`POST /assistant/speak`). The consent text moved to
2026-12-27; an agreement to 2026-12-24 still covers dictation.

## Design

`POST /api/t/{slug}/assistant/transcribe` takes a recording of up to 60 seconds
and 1 MB, sends it to Google Chirp 3 and returns the text. The person corrects
the text before anything uses it. The endpoint never calls the assistant and
writes no record.

Four switches stand in front of it, and all must be on:

1. `assistant.enabled` and `assistant.voice`, for the installation. Off is a 404.
2. The farm's own switch, `TenantModuleSettings.voiceEnabled`, off until an owner
   or admin turns it on at `/api/t/{slug}/admin/voice`.
3. The person's agreement to the assistant (`/api/account/ai-consent`).
4. The person's agreement to send their voice (`/api/account/voice-consent`),
   with its own version. Withdrawing works from the next request.

**What goes to Google.** The recording, and a list of names so they are heard
right: the farm's blocks, parcels, products, crops and the PEOPLE who work in
it, at most 300 entries. With the person's second AI switch off only unit words
go («евро», «декара»). The privacy notice and the consent screen must name this
list before the switch goes on.

**What we keep.** One `AiUsageEvent` row (seconds, cost, a random id) and one log
line (container, bytes, seconds, latency, outcome). Never the sound, the text or
the names, also when the call fails: Google's error body can repeat them, so
only a kind and a status leave the client.

**The allowance.** 30 minutes a day for a person over all their farms, 20 hours a
month for a farm, on the farm's clock. A whole minute is reserved in the
database under a lock before the call, then set to what was billed, or given
back when the call failed.

**60 seconds, when the length is not known.** A length in the file's header is
checked first. MP3, WEBM and a streamed MP4 may have none; then the 1 MB cap
bounds them, Google refuses more than a minute in this call, and more than a
minute billed is refused and still counted.

## Operator steps

1. In a Google Cloud project with billing, enable the Speech-to-Text API.
2. Accept the data processing terms for that project and keep them in writing.
   Leave the "data logging" program of Speech-to-Text off.
3. Create a service account with `roles/speech.client` and
   `roles/serviceusage.serviceUsageConsumer`, and nothing else.
4. Put its JSON key, on one line, in `SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY`. The
   project is read from the key. The EU address is fixed in the code. Unset or
   unreadable, the endpoint answers "not available" and the app runs as before.
5. Add the `FeatureFlag` row `assistant.voice`, DISABLED. Enable it only after the
   confirmations above, the privacy notice and the consent screen are in place.
6. Turn the farm switch on for the farms that asked.

## Files

| file | role |
|---|---|
| `src/lib/speech/` | neutral interface, Google client, token, container check, limits |
| `src/app-layer/usecases/voice-transcription.ts` | one recording: checks, call, error mapping, log line |
| `src/app-layer/usecases/voice-allowance.ts` | reserve, settle, release |
| `src/app-layer/usecases/voice-hints.ts` | the names sent with the sound |
| `src/app-layer/usecases/voice-settings.ts` | the farm switch |
| `src/lib/legal/voice-consent.ts` | the person's agreement |
| `src/lib/openapi/paths/voice.paths.ts` | the contract a phone is built from |

## Decisions

- **No automatic second company.** If Google fails the person is told. Another
  service means another agreement and another consent version.
- **The reservation is in the database, not Redis.** The token budget goes on
  without a reservation when Redis is away; minutes paid to a second company
  should not.
- **403 for a spent allowance, not 429.** It matches `AI_BUDGET_EXCEEDED`, and a
  client retries a 429 in seconds.
- **A caller who hangs up after the sound was sent is still counted.** Google has
  heard it. A failed call is not.
- **A whole minute is always reserved**, because the length in a header is the
  caller's word. So the last part-minute of an allowance cannot be used, and a
  crash mid-call leaves one minute counted.
- **Withdrawing the AI agreement clears the voice one.** Otherwise agreeing to AI
  again later would bring the microphone back unasked.
- **`uncertain` is usually empty.** Chirp 3 gives no confidence per word for this
  request. Empty does not mean certain, so a client must always show the text.

**Three voices (owner, 2026-12-26):** Sulafat and Kore (women), Charon (a man),
chosen per farm beside the switch (`aiVoiceName`, `src/lib/speech/voices.ts`).
