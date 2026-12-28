# 2026-12-28 — deleting an account ends the Sign in with Apple link

Refs #3881.

## Phone contract

Everything here is an addition. A build that sends no body gets the answer it
gets today plus fields it ignores.

### 1. Ask whether the Apple sheet is worth showing

`GET /api/account/deletion` (bearer, same gates as `POST`)

```json
{ "appleLink": { "connected": true, "canEndInApp": true, "canEndOnWeb": true } }
```

Show Apple's sheet only when `connected` AND `canEndInApp`. In every other case,
including 404/405 from an older server or a failed request, delete exactly as
today and keep today's instructions on screen. Never hold the deletion back for
this answer.

### 2. Ask Apple for a code

After the person has confirmed the deletion, run
`ASAuthorizationAppleIDProvider().createRequest()` (no scopes) and take
`credential.authorizationCode` (UTF-8 text). Apple's code is single-use and valid
for **five minutes**, so send it at once. If the person cancels the sheet, or it
fails, send the request WITHOUT the field: the deletion goes ahead.

The Apple ID has to be the one connected to the account. Another one is answered
`by_hand` and nothing is ended.

### 3. Send it with the deletion

`POST /api/account/deletion`

```json
{ "appleAuthorizationCode": "c1a2b3…" }
```

The body and the field are optional. The answer has one new field for the phone:

```json
{
  "requested": true, "alreadyRequested": false,
  "erasesAt": "2027-01-27T10:00:00.000Z", "graceDays": 30, "sessionsRevoked": 2,
  "appleLink": "ended", "appleConfirmUrl": null
}
```

| `appleLink` | What happened | What the phone shows |
|---|---|---|
| `ended` | Apple confirmed. | The link is ended. NO manual instructions. |
| `retrying` | Apple took the code but did not confirm the end of the link. The server tries again once a day, five tries in all. | It will be ended in the next days; if Agrent is still in the list after a week, remove it by hand. |
| `by_hand` | No code, not configured, wrong Apple ID, or Apple refused the code or could not be reached to check it (there is then no token to try again with). | Today's manual instructions. |
| `not_connected` | The account has no Apple sign-in. | What is shown today. |
| anything else, or missing | An older or newer server. | Treat as `by_hand`. |

- **Any 2xx means the deletion is recorded**, whatever `appleLink` says. It is
  committed before Apple is called.
- A bad value in the field never refuses the deletion; it reads as absent.
- The answer can take up to about 15 seconds while Apple is slow. Use a request
  timeout of at least 30 seconds, and treat a lost answer as today («unknown,
  sign in and check»).
- Sending a code again while a deletion is already pending is allowed
  (`alreadyRequested: true`) and ends the link again. That is for a person who
  signed in with Apple during the 30 days and did not cancel: signing in makes
  the link anew.
- `appleConfirmUrl` and the request field `appleConfirmOnWeb` belong to the
  website. Ignore the first, never send the second.
- Never log the code.

### 4. The revoked notification

Ending the link makes iOS post `ASAuthorizationAppleIDProvider.credentialRevokedNotification`,
and `getCredentialState(forUserID:)` answers `.revoked`. React by signing out
locally. After a deletion the person is already signed out, so it must do nothing
twice.

### 5. Restoring the account

The person signs in with Apple again within 30 days, as today. Apple may show its
first-time sheet. The server finds the account by Apple's user id. Nothing new
for the phone, but on the screen of a PENDING deletion show the manual
instructions with the condition the website uses: «Ако сега влязохте с Apple,
връзката с Agrent отново е активна. Ако не отмените изтриването, премахнете я
сами: …».

## Design

**When: at the request, right after it is committed, and not at the erasure.**
Apple's code works for five minutes, so Apple has to be asked at the request in
either design. Ending the link only on day 30 would mean keeping a live
credential for a month, and a person could not be told whether it worked. A
person who restores the account loses nothing: the `Account` row with Apple's
user id stays until the erasure, every session was ended anyway, and they sign in
with Apple again.

**The deletion does not wait for Apple.** The request commits, then Apple is
asked, with 7 seconds for each of two calls. Nothing after the commit can throw.

**Storing.** Apple's refresh token is stored only when Apple did not confirm:
encrypted, in `AppleLinkRevocation`, one row a person. The daily
`account-erasure-sweep` tries again, five tries in all with the first. The row is
deleted when Apple confirms, after the last try, when the deletion is cancelled
and at the erasure. It is also deleted when the Apple identity moves to the
person's other account (#3741): the link is that account's way in from then on. A
later try is made only while the deletion is still asked for, so a row that
outlived a cancel ends nothing. It is in the personal-data registry as
`ERASE_ONLY`.

**The code must belong to this account.** The Apple user id in Apple's answer is
compared with the one connected to the account. Otherwise a code from another
Apple ID would end somebody else's link, and "ended" would be untrue here.

**Two clients.** A code from the iPhone app is used with the bundle id, and a code
from the website with the Services ID, both as `client_id` and as `sub` of the
client secret. No `redirect_uri` for the phone, because its request had none.

**The website** has no Apple code at hand, so it asks for one last confirmation:

1. `POST /api/account/deletion` with `appleConfirmOnWeb: true` records the
   deletion and answers with a single-use address of ours, good for ten minutes.
2. The page signs out and opens it. It sets the browser cookie of #3741 and goes
   to Apple. Only that browser can bring the answer back.
3. The callback exchanges the code, revokes, and lands on `/login`, which says
   the deletion is recorded and how the link ended.

A person who refuses at Apple, or closes the page, still has the deletion. They
were told beforehand that they then remove the link by hand.

**Not configured** (any of the values below missing): no question at Apple, no
call, and today's instructions stay on screen.

## What the key is for

`src/env.ts` has two separate sets. `APPLE_TEAM_ID`, `APPLE_KEY_ID`,
`APPLE_PRIVATE_KEY`, `APPLE_SERVICES_ID` and `APPLE_BUNDLE_ID` are Sign in with
Apple; `APNS_*` is push. Both keys are the same kind of `.p8` file at Apple, with
a checkbox for each service, so the code cannot show whether the `APPLE_KEY_ID`
key is allowed to sign Sign in with Apple requests. A key without it is answered
`invalid_client`. Until now the key was used for the website only; the phone's
sign-in needs no key, so the pairing of this key with the BUNDLE id has never
been exercised.

What the owner has to check, in the Apple developer account (role Account Holder
or Admin), under Certificates, Identifiers & Profiles:

1. **Keys** → the key whose Key ID equals `APPLE_KEY_ID` → **Edit**. The box
   for Sign in with Apple has to be ticked, and the key has to be associated with
   the iPhone app's App ID as the primary App ID (or the primary App ID it is
   grouped with). If only push is ticked, tick this one too, or make a new key:
   Apple allows two for each primary App ID. Apple's help does not name the
   button that shows the associated App ID, so its name is not given here.
2. **Identifiers** → the App ID equal to `APPLE_BUNDLE_ID`. «Sign in with Apple»
   has to be on.
3. **Identifiers** → Services IDs → the one equal to `APPLE_SERVICES_ID`. It has
   to be tied to the same primary App ID, with the return address
   `https://app.agrent.bg/api/auth/callback/apple` (already so if signing in with
   Apple works on the website).
4. The Team ID of the account equals `APPLE_TEAM_ID`.
5. All five `APPLE_*` values are set for the `app` AND the `worker` container (the
   worker makes the later tries). A new value needs the container recreated.

The proof is one real deletion with a test account: the answer says `ended`, and
Agrent is gone from the Apple Account's Sign in with Apple list. A failure is one
log line, `apple-link.refused`, with Apple's error word: `invalid_client` points
at 1, 2 or 4, `invalid_grant` at a code that was late, used, or for another
client.

## Files

| File | Role |
|---|---|
| `src/lib/auth/apple-revoke.ts` | The two calls to Apple |
| `src/app-layer/usecases/apple-link.ts` | When to end the link, the web step, the later tries |
| `src/lib/auth/apple-client-secret.ts` | A client secret for either client id |
| `src/lib/auth/connect/*`, `usecases/sign-in-methods.ts` | The browser round trip of #3741, reused |
| `src/app/api/account/deletion/route.ts` | The contract above |
| `src/app-layer/jobs/account-erasure-sweep.ts` | Runs the later tries first |
| `prisma/migrations/20261229140000_apple_link_revocation` | The table, and one more attempt channel |

## Decisions

- **No new job.** The later tries run in the daily erasure sweep, so a missing
  schedule cannot leave a token behind.
- **The phone's identity token is read, not verified by signature.** It arrives
  straight from Apple over TLS in answer to our request, which OpenID Connect
  Core 3.1.3.7 allows. Issuer and audience are checked.
- **Apple answers 200 for a token that was already invalid**, so `ended` can also
  mean "it was over already". That is the same outcome for the person.
- **Only a deletion the person asks for.** An account closed by a moderator, or an
  empty one closed by moving its sign-in to another account, has no Apple code,
  and in the second case the link must stay. Disconnecting Apple under
  «Сигурност» does not end the link at Apple either, as before.
- **Not confirmed in Apple's text:** that the user id is the same after a revoke
  and a new sign-in. Apple calls it a stable identifier (TN3159) but does not say
  so for this case. If it changed, a restored person signing in with a shared
  address would still be matched by address; one with a hidden address would
  not. A web search shows an answer on Apple's developer forum (thread 734836)
  saying the id and the private address stay the same for one developer account;
  the page itself could not be opened on 2026-12-28. Check it with the test
  account before relying on it.
- **Server-to-server notifications** (`consent-revoked`, `account-deleted`) are
  not handled.
- The privacy notice says nothing about Apple's link and nothing in it became
  untrue, so it is unchanged. The register of processing names the new row.

## Rollback

Revert, or pin the previous image. The table is additive and the old code does
not read it. A row still waiting would then stay
until the new code runs again. To remove it by hand: `DELETE FROM "AppleLinkRevocation";`.

## Sources

All read on 2026-12-28 at developer.apple.com.

- TN3194, Handling account deletions and revoking tokens for Sign in with Apple
  (published 2025-10-03):
  /documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple
- Token revocation: /documentation/signinwithapplerestapi/revoke-tokens
- Token validation: /documentation/signinwithapplerestapi/generate-and-validate-tokens
- Creating a client secret:
  /documentation/accountorganizationaldatasharing/creating-a-client-secret
- TN3107, Resolving Sign in with Apple response errors (updated 2024-01-16):
  /documentation/technotes/tn3107-resolving-sign-in-with-apple-response-errors
- TN3159, Migrating Sign in with Apple users for an app transfer
- Guideline 5.1.1(v), account deletion:
  /help/app-review/guideline-reference/5-1-1-account-deletion
- Create a Sign in with Apple private key:
  /help/account/capabilities/create-a-sign-in-with-apple-private-key/
- Revoke, edit, and download keys:
  /help/account/keys/revoke-edit-and-download-keys/
- Group apps for Sign in with Apple:
  /help/account/capabilities/group-apps-for-sign-in-with-apple/
