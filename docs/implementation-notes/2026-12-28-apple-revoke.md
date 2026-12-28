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
| `retrying` | Apple did not answer. The server tries again once a day, five tries in all. | It will be ended in the next days; if Agrent is still in the list after a week, remove it by hand. |
| `by_hand` | No code, not configured, wrong Apple ID, or Apple refused the code. | Today's manual instructions. |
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

The person signs in with Apple again within 30 days. Apple shows its first-time
sheet, and the server finds the account by the same Apple user id. Nothing new
for the phone.
