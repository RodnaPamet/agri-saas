# 2026-12-23 — Google and Apple on an existing account

**Issue:** #3741 (owner ruling 2026-12-23: before the national launch)

## Design

A person with an account who signs in with Apple and «Hide My Email» gets a
second, empty account, because the relay address matches nobody. Four parts:

- **Connect.** `/account/security` on the web, and the same routes for the
  phone. Two proofs, joined by a `SignInLinkAttempt` row:
  1. the session: it was opened in the last 15 minutes, owes no farm a second
     factor, and is not a farm single sign-on session;
  2. the provider: state, PKCE and nonce for the browser, a server-issued nonce
     for the phone's Apple sheet.

  The provider's answer yields a one-time code. Only the session that started
  the attempt can spend it, so the callback itself never attaches anything.
- **Move.** An identity that already opens another account moves only if that
  account is empty, after the person agrees. The empty account is closed with
  the ordinary erasure request. Nothing is merged.
- **Remove.** Not the last way in. Every other session is signed out.
- **Guide.** A notice for a new relay account on `/access-key` and
  `/accept-terms`, a rewritten hint on `/no-tenant`, one sentence beside the
  Apple button, and `newRelayAccount` in the phone's Apple sign-in answer.

```
web    POST connect -> provider -> /api/auth/callback/{p} -> /account/security?connect_code
phone  POST connect -> launchUrl (Google) -> callback -> redirectUri?connect_code
phone  POST connect -> Apple sheet -> POST connect/apple -> code
all    POST connect/complete {code, move?}
```

## Files

| File | Role |
|---|---|
| `src/app-layer/usecases/sign-in-methods.ts` | list, start, answer, complete, remove |
| `src/app-layer/usecases/empty-account.ts` | is there anything in this account |
| `src/lib/auth/connect/provider-answer.ts` | authorize URL, code exchange, id token |
| `src/lib/auth/connect/browser.ts` | the browser cookie and the way back |
| `src/app/api/auth/[...nextauth]/route.ts` | tells our callback from NextAuth's |
| `src/app/account/security/SignInMethodList.tsx` | the web screen |

## Decisions

- **NextAuth's callback address is reused.** It is the only one registered with
  Google and Apple, so no console change is needed. Our state is prefixed and
  NextAuth's is an encrypted JWT, so the two cannot be confused.
- **Apple on the web asks for no scope.** Apple then answers by GET, which a
  `Lax` cookie travels with. The address is not needed.
- **"Recent sign-in" is the age of the `UserSession` row.** A refresh keeps the
  row, so it does not count. Nothing new is stored, and it works for every way
  of signing in.
- **"Empty" is derived from the erasure registry**, over every column that can
  name a person. A new table counts as content until it is listed in
  `NOT_CONTENT`, so forgetting one refuses a move rather than losing work. A
  farm the person has left counts too.
- **The account's own address must be proven first**, for the reason
  `first-address-proof` retires older ways in when an address is proven.
- **A suspended or closed account keeps its identity.** Moving it would undo the
  sanction.
- **A refusal does not spend the code**, because it throws inside the
  transaction that spends it. That is what lets «move it?» reuse the code.
- **Passkey changes ask for a recent sign-in**, like the other sign-in methods.
  Saving one is allowed for the life of its challenge on top, because the device
  has already made it. Released iPhone builds show their usual «Passkey не беше
  добавен» for this refusal, without the reason.
- **A pending invitation to the other account's address refuses the move**, with
  its own code. Accepting it for the surviving account was the alternative, but
  the inviter chose an address, and only they can say the other one is as good.
- **`removePasskey` now refuses the last way in** as well, under the same lock.
- **Microsoft does not count as a way in**, since its button is hidden. It can
  still be removed.
- **Removing a provider with the account's own address is not permanent**: the
  next sign-in with it matches the address and connects it again. The screen
  says so.
- **Invitations on the phone's Apple sign-in** are looked up by the account's
  address, not Apple's. The two can differ now.

## Rollback

Revert, or pin the previous image. The table and the audit actions are additive,
and a connected provider is an ordinary `Account` row the old code signs in
with. Accounts already closed stay closed: their owner can cancel within 30 days
only if the account has another way in.
