# 2026-12-24 — A farm verified by its УРН (OD76, #3862)

## Design

`FarmIdentityClaim` gains `kind` (`EIK` by default, so every older row and the
previous image's inserts stay ЕИК claims) and `documentSeen`. The `eikHash`
column holds the hash for both kinds; each kind hashes under its own
`LookupKind`, so the same digits never match across kinds, and the existing
partial unique index keeps «one VERIFIED claim per number» for both.

A farm holds at most one claim of each kind, independent of each other. Either
one VERIFIED makes the farm verified.

## Files

| File | Role |
|---|---|
| `src/lib/farm-identity/urn-input.ts` | what a УРН looks like, and the ЕГН refusal |
| `src/app-layer/usecases/farm-identity-claim.ts` | submitting, correcting, the per-farm lock |
| `src/app-layer/usecases/farm-identity-review.ts` | verify, dispute, reopen, the queue |
| `src/app-layer/usecases/farm-claim-notices.ts` | the email to the submitter, the outcome to the owners |
| `src/app/start/FarmWizard.tsx` | the УРН on the name step, for a farm with no ЕИК |
| `…/admin/farm-profile/FarmUrnField.tsx` | submitting and following the УРН |
| `…/admin/farm-claims/FarmClaimsReviewClient.tsx` | the staff console, both kinds |

## Decisions

- **The column was not renamed.** A rename breaks the previous image during a
  rollout, for a name only the usecases see.
- **A waiting number may be corrected by the farm**, of either kind. A УРН has no
  checksum and a mistyped ЕИК can pass its own, so a wrong digit is only found at
  the review, and staff cannot change what was submitted.
- **A confirmed УРН can be withdrawn by staff; a confirmed ЕИК cannot.** The УРН
  rests on an emailed document with no register behind it, so a forged one can
  pass and would then keep out the farmer whose number it is. `reopenFarmClaim`
  puts it back to PENDING, clears `FarmProfile.urn` in the same transaction and
  tells the owners. It is not `disputeFarmClaim`: a reviewer refusing a waiting
  claim from an out-of-date list must not take back a confirmation.
- **ЕГН is searched for inside the text**, across anything but a letter, before the
  value is hashed, and in a reviewer's reason too, which goes to the audit chain. About 1 in 100 ten-digit numbers looks like an ЕГН and is
  refused too; the other direction would store one.
- **Email goes out directly, not through `NotificationOutbox`**, which has no
  Reply-To. A lost email is logged; the bell and the profile still say it.
- **A collision and a refusal read the same to the farm**, so the message never
  says that another farm holds the number.
- **One УРН field on the profile, two uses.** The form saves it for the diary,
  checked or not; a separate button sends it to staff. Two fields for one number
  would ask which one is right.
- **The console reads a refusal from the response body, not through `apiPost`**,
  whose error drops it. Until this change every refusal reached the reviewer as
  «this claim no longer exists», and a test double hid it.
