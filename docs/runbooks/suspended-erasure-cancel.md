# Cancelling the erasure of a suspended account when the code page is out of reach

**When:** someone writes to the privacy contact because `/suspended` told them
it cannot cancel their account deletion. This happens when a farm they belong
to requires an authenticator code and they never set one up. Setting one up
happens inside the farm, and a suspended account cannot reach the farm, so the
page has no way to stop the erasure by itself.

**Deadline:** the erasure runs on the date `/suspended` shows (30 days after
the request, `DELETION_GRACE_DAYS`). Answer before that date. After the sweep
has run, nothing in this runbook can reverse it.

There is **no operator verb that cancels someone else's erasure**, on purpose.
Cancelling is the person's own decision (`DELETE /api/account/deletion` on
their own session). This runbook opens a way for them to make it. It does not
make it for them.

## 1. Verify the sender

- Reply **only** to the address registered on the account. Never act on a
  message from another address, however convincing. If it came from a
  different address, ask them to write from the registered one.
- Ask them to confirm by replying from that address. The reply is the proof:
  it shows they hold the mailbox that can already reset the password.
- Do not paste their address or name into an issue, a commit or this
  repository.

## 2. Find the account and the suspension's reason

The moderation console has no people lookup and does not show a
suspension's reason, so neither comes from there.

- **The account id.** Ask the person whether they have it: it is `account.id` in
  a data export (`/account/security`, «Изтеглете данните си») they
  may have downloaded before the suspension. A suspended session cannot
  download one now.
- **Without an id, stop and escalate to the owner.** Finding an account by its
  email needs the app's lookup hash, and the shipped image carries no command
  that computes it. Do not reimplement the hash or the decryption in a shell
  one-off, and never run SQL against an encrypted column (`email`, `name`,
  `ModerationAction.rationale`): a hand-rolled match that misses reads as "no
  such account".
- **The reason.** The suspension sent the person a statement of reasons at
  their registered address; its «Основание:» / "Why:" line is the reason as it was
  recorded. Ask them to quote it in their reply from that address.

## 3. Decide what the suspension should be

**A. The suspension was wrong, or an appeal is upheld.** Lift it ("Reinstate
access" in the console, or `DELETE /api/admin/moderation/suspensions` with
the platform key and `{ "userId": … }` in the body). The person can then sign
in, set up the code at `/t/{slug}/security/mfa` and cancel from
`/account/security`. A self-requested erasure is left alone by the lift, so
they still have to press cancel themselves. Done.

**B. The suspension stands.** Agree a short window with the person (say, an
hour) and:

1. Lift the suspension as in A.
2. Ask them to sign in, set up the code at `/t/{slug}/security/mfa`, then
   cancel at `/account/security`. Their reply is the confirmation.
3. Suspend again with the original reason ("Suspend access" in the
   console, or `POST /api/admin/moderation/suspensions`). This revokes their
   sessions again. It is a new decision: it records its own moderation action
   and queues its own statement of reasons, so word the reason for the person
   who will read it. The original decision stays in the `moderation` chain of
   `PlatformAuditLog`.

If they do not act within the window, suspend again anyway (step 3). The
erasure then proceeds as they originally asked.

## What not to do

- Do not clear `deletionRequestedAt` with SQL on the VM. It bypasses the
  audit chain and the listing restore that cancelling performs
  (`cancelAccountDeletion`), so their listings would stay hidden with nothing
  recording why.
- Do not lower a farm's MFA policy to make this work. That farm's security is
  not the operator's to change.
