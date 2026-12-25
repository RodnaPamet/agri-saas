# 2026-12-24: A create runs once per key

## Design

Pressing «Запази» twice, or sending again after a lost answer, used to make two
records on most forms. A create now remembers the client's `Idempotency-Key`
in its own transaction (`IdempotentRequest`), and a second send with the same
key answers with the record the first one made.

The record is read again rather than stored, so no copy of anyone's data sits
beside the key. A key is kept for 90 days; each create removes up to 50 older
ones.

## Files

| File | Role |
|---|---|
| `src/lib/db/create-once.ts` | `createOnceInTenantContext`, `answerToRepeat` |
| `src/lib/http/idempotency-key.ts` | reads the header, `IDEMPOTENCY_KEY_REUSED` |
| `src/lib/http/request-digest.ts` | what counts as the same request |
| `src/lib/openapi/paths/helpers.ts` | `createsOnce`, which documents it |
| `src/lib/hooks/use-write-key.ts` | `post`, which sends the key from a web form |

## Decisions

- **The key is optional.** An older phone sends none and works as before.
- **Same key, other content: refused with 409.** So is a repeat whose record was
  deleted since. Answering either with the stored record would tell a person
  something was saved that was not.
- **A table with its own `clientMutationId` keeps it.** One create never has two
  mechanisms.
- **Work before the transaction asks first.** A listing past its limit, or a
  notice whose source is down, must not refuse a repeat of a create that went
  through (`answerToRepeat`).
- **A web form keeps its key until the answer arrives**, and drops it on
  `IDEMPOTENCY_KEY_REUSED`, so a form is never stuck.
- **A map marker's key lives until its photo is on.** The marker and the photo
  are two requests; a second press after the photo failed must not leave two
  markers.

## Not converted

- Products: the name is unique in a farm already.
- Tasks: `clientMutationId`.
- Data streams: the answer carries a secret shown once, which cannot be repeated.
- Inquiries and offer requests: a farm has one per listing and one per offer
  (unique in the database), and the message goes out after the record is made.
  A second send makes nothing and sends nothing; it answers 409 «already sent».
- Evidence files: step 8 of the plan (#3894).

## Added 2026-12-25

Articles, promotions and events. The last two belong to no farm; the platform
farm that sends them keeps the key. The keyed door for events
(`/api/admin/agri-events`) has no farm, so it takes no key.
