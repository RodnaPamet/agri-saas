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

The moderation console has no people lookup and does not show a suspension's
reason. A command in the app image answers both. Run it on the VM with the
address you verified in step 1:

```
cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml exec app node dist/ops.mjs lookup-suspended --email <address>
```

It only reads, and it never prints the address.

| it prints | meaning |
|---|---|
| `account: …` and `reason: …` | the id to suspend or reinstate with, and the reason as it was recorded |
| `This account is not suspended.` | the address is registered and this runbook does not apply |
| `No account is registered with this address.` | ask which address they signed up with |
| `account: …` and `No readable reason is recorded…` | ask the person for the «Основание:» / "Why:" line of the statement they were sent, in a reply from the registered address. If they were sent none, the decision is on the moderation console under «Решения без изложение на мотивите»: ask the moderator who took it |
| `Failed: …` | the command could not run. This is **not** "no such account": stop and escalate to the owner |

Do not reimplement the lookup hash or the decryption in a shell one-off, and
never run SQL against an encrypted column (`email`, `name`,
`ModerationAction.rationale`): a hand-rolled match that misses reads as "no
such account".

## 3. Decide what the suspension should be

**A. The suspension was wrong, or an appeal is upheld.** Lift it ("Reinstate
access" in the console, or `DELETE /api/admin/moderation/suspensions` with
the platform key and `{ "userId": … }` in the body). The person can then sign
in, set up the code at `/t/{slug}/security/mfa` and cancel from
`/account/security`. A self-requested erasure is left alone by the lift, so
they still have to press cancel themselves. Done.

**B. The suspension stands.** Agree a short window with the person (say, an
hour) and:

1. Lift the suspension as in A. It emails them that they can use their account
   again, so tell them first that this is only for the agreed window.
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
