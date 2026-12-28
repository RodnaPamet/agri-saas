# Runbook — notifying a suspected criminal offence (DSA Art 18)

> **DRAFT for the owner and their lawyer (OD10). Not legal advice.** Every
> line marked **TO CONFIRM** is a question for the lawyer, not a fact.
> Refs #3678 (gap G-13 in `docs/compliance/gaps.md`).

## The duty, in one paragraph

A hosting provider that becomes **aware of information giving rise to a
suspicion that a criminal offence involving a threat to the life or safety of a
person or persons has taken place, is taking place or is likely to take
place** must **promptly** inform the law-enforcement or judicial authorities of
the Member State(s) concerned, and provide **all relevant information
available**. If the Member State concerned cannot be identified with reasonable
certainty, inform the authorities of the Member State where the provider is
established (Bulgaria), or Europol, or both. The duty applies whatever the
provider's size (`docs/compliance/dsa-size-determination.md`).

It is narrower than "anything illegal": an illegal listing or a defamatory post
is handled through the normal notice flow. This runbook is for a **threat to
life or safety** — a credible threat to kill or harm, a plan to attack, child
sexual abuse material. **TO CONFIRM (lawyer):** whether someone saying they
are about to harm THEMSELVES falls under Art 18; until answered, call 112 if
the danger is immediate and follow this runbook.

## There is no code path, on purpose

Moderation (`src/app-layer/usecases/moderation.ts`) has no "notified the
police" outcome, and none is proposed: how often this happens is expected to be
rarely or never, and a button that sends data to an authority is a surface
someone can press by mistake. The procedure is manual.

**The evidence the product keeps is limited.** A notice gets a
`ReportSnapshot` of the reported item when it is filed: its text, and the photo
or voice note of a channel post or direct message. Open it from the
«Сигнали» console with «Отвори запазеното копие» on the notice, or with
`GET /api/admin/moderation/notices/{noticeId}/snapshot` and the platform key
(#3758). Every opening is recorded in the `moderation` chain of the platform
audit log — who, and which notice, never the text — and if that record cannot
be written the copy is not shown; retry. The copy is what the server captured
when the notice arrived, so it still reads after the live item was edited,
retracted or removed. The photo or voice note has its own button and its own
record, or `…/snapshot/media` with the key. Two limits: it can be missing (the
console says so and gives the reason — the original was already gone, storage
refused, or the notice is older than 2026-12-28), and uploaded files are not in
the backups, so save it anyway.

## What to do

1. **Danger now? Call 112 first.** If a person may be harmed in the next hours,
   the emergency number comes before everything below, including reading the
   rest of this page.
2. **Decide whether it is in scope.** Threat to life or safety, and a suspicion
   a reasonable person would hold — not proof. When in doubt, notify: the duty
   is triggered by suspicion, and the cost of an unnecessary notification is far
   smaller than the cost of a missed one.
3. **Preserve before acting, AT ONCE.** Before removing anything, save the
   content as the reporter saw it. How depends on where it is:
   - **Any kind:** open the saved copy from the console and save what it
     shows, with its capture time, and the photo or voice note if it has one.
     If it says there is no saved copy, note the reason it gives.
   - **A listing or a channel post** is also visible to any signed-in user:
     open it and download every photo or voice note.
   - **A direct message or an exchange message** has no operator route that
     opens it live. If its photo was not saved, ask the reporter for the file.

   Note the subject's id and kind (from the notice), the timestamps, and the
   account and farm it belongs to. Keep this in the operator's private records,
   never in the repository or its issue tracker. If the account has asked to be
   deleted, the erasure sweep runs after the 30-day grace period, **there is no
   legal hold, and an operator cannot cancel an erasure the person asked
   for** (see "Open items"), so the content may be gone within that window.
4. **Notify the authority.** **TO CONFIRM (lawyer):** which authority receives
   it in Bulgaria and through which channel — candidates are the МВР (the
   cybercrime unit of ГДБОП) and the прокуратура. Send:
   - what you saved in step 3;
   - when, and where on the platform (listing, channel post, direct message);
   - the account(s) involved: the identifiers we hold for them, and only what
     is relevant to the suspicion (data minimisation still applies; the legal
     basis for sending it is GDPR Art 6(1)(c));
   - why we suspect an offence, in a sentence.
   If the people involved are clearly outside Bulgaria, **TO CONFIRM
   (lawyer):** whether to notify that country's authority directly, Europol, or
   both.
5. **Then moderate.** Act on the content through the console as for any notice
   (`CONTENT_REMOVED`, `ACCOUNT_SUSPENDED`, …), so the decision and its
   statement of reasons are recorded. **A direct message cannot be removed**
   (owner ruling 2026-11-08): for a DM the remedy is suspending the sender's
   account. **Use `ACCOUNT_SUSPENDED`, NOT `ACCOUNT_TERMINATED`, while the
   evidence must be kept:** a termination queues the account's erasure, which
   runs after the 30-day grace period and cannot be cancelled by the person
   (`moderation.ts`, the `ACCOUNT_TERMINATED` branch). Terminate later, once
   the authority no longer needs the data. **TO CONFIRM (lawyer):** whether the
   statement of reasons may be delayed or limited so as not to warn a suspect
   while an investigation is open.
6. **Record that you notified.** Until there is a place in the product for it,
   keep a dated note — which authority, when, by whom, what was sent, the
   reference they gave — in the operator's private records, **never** in this
   public repository or its issue tracker.

## Open items

- **No legal hold for an erasure the PERSON asked for.** Nothing stops
  `account-erasure-sweep` erasing an account an authority has asked us to
  preserve when the person requested the deletion themselves: only they can
  cancel it. An erasure started by a moderator's termination CAN be stopped:
  lifting the suspension (`liftSuspension` in `account-suspension.ts`) clears it in the same
  update. If a preservation request ever arrives for a self-requested
  deletion, it needs an engineer and a direct database change, so open an
  issue for a hold mechanism at once.
- **The authority and channel** (step 4) and the **statement-of-reasons
  question** (step 5) wait on the lawyer (#3743).
