# Runbook — opening registration nationally (P11.8, #1202, OD29)

The launch opens registration to all of Bulgaria at once. It is one console
call, and so is going back. The automatic return is in
[`launch-rollback.md`](launch-rollback.md).

## What the launch switches

Exactly two flags (owner ruling 2026-12-21). The list is `LAUNCH_KEYS` in
`src/app-layer/usecases/launch.ts`:

| flag | before | at launch |
|---|---|---|
| `auth.open-registration` | absent (off) | on, for everybody |
| `social.referrals` | on, cohort `referrals-owner` | on, for everybody |

While `auth.open-registration` is on, a new account is let in without an access
key, and its `User.accessGrantedAt` is stamped as if it had spent one. A
rollback therefore stops NEW arrivals only: everybody who joined while it was
open keeps access.

Every other social flag was already on for everyone and is deliberately NOT a
launch key. A rollback must never take away a feature people already had.
`tests/guards/launch-rollback-shape.test.ts` holds both lists.

`FEATURE_FLAGS_FORCE_OFF` is not involved and nothing here can touch it.

## Calling the console

All calls run on the VM. The key is read from the env file into a shell
variable and passed to curl on stdin, so it appears in no command line, no
process list and no terminal output. Never `echo` it.

```bash
gcloud compute ssh agrent --zone europe-west1-b
# on the VM:
KEY=$(sudo sed -n 's/^PLATFORM_ADMIN_API_KEY=//p' /opt/agrent/.env)
api() {  # api METHOD PATH [JSON]
  printf 'x-platform-admin-key: %s\n' "$KEY" \
    | curl -sS -X "$1" -H @- -H 'content-type: application/json' \
        ${3:+--data "$3"} "https://app.agrent.bg$2"; echo
}
```

## Launch-day checklist

0. **HARD PRECONDITION — the controller is named (OD39) and the social
   features are disclosed (OD45).** Do not open the launch until ALL of these
   hold; if any does not, stop here:
   - «Агрент ООД» is entered in the Търговски регистър, and every
     placeholder in `docs/compliance/after-registration.md` is filled;
   - `https://app.agrent.bg/privacy` names Агрент ООД as the controller (the
     `PRIVACY_CONTROLLER_*` vars were switched AND the container recreated —
     see that file; a deploy alone does not pick them up);
   - `https://app.agrent.bg/terms` names Агрент ООД as the provider, in
     «С кого се договаряте» (the Terms read the same `PRIVACY_CONTROLLER_*`
     vars since #3845, so this follows from the line above once the
     container is recreated);
   - **the Terms version moved with the name** (#3846): the build carries a
     new `TERMS_VERSION` and every earlier version in
     `RETIRED_TERMS_VERSIONS` (`src/lib/legal/terms.ts`), deployed together
     with the switch of `PRIVACY_CONTROLLER_*` to Агрент ООД. `/terms` shows
     the new version under its title. Without it, everybody stays recorded as
     having accepted a version that named no provider, and nobody is asked;
   - the privacy notice describes the social features (OD45): PR #3757 is
     merged and deployed — it is merged only once the owner and the lawyer
     approve its text — and `https://app.agrent.bg/privacy` shows the
     sections on direct messages (including that the operator can read
     them), channels, public farm pages, invitations, moderation and backups.
   Read the pages in a browser; a value present in `.env`, or a merged PR, is
   not proof the running container serves it.

   These two — the controller named, the social features described — are the
   compliance preconditions. A deputy moderator and the lawyer's review of the
   whole compliance PACK are known gaps closed after launch (OD40;
   `docs/compliance/gaps.md` G-16, G-17) and do NOT block this step. The two
   sit side by side without contradiction: OD40 is about the pack, while
   OD45's text is what every new user reads, so its approval does block.

   **The iPhone app is published in the App Store (OD80, owner ruling
   2026-12-26, replacing OD75).** Published, not only approved: open its App
   Store page on an iPhone that was never a tester, install it and sign in. A
   build that is "Ready for Distribution" but not released yet does not count.
1. **The build carries P11.8.** `api GET /api/admin/launch` answers `200`
   with `launch.state: "closed"`. A 404 means the image is older.
2. **The SLOs are readable.** `curl -sS https://app.agrent.bg/api/readyz`
   shows `capabilities.socialSlo` with `delivery`, `moderationQueue` and
   `apiErrors`. `insufficient`/`empty` is normal before traffic; `breached`
   is a reason to wait.
3. **Choose dry run or enforce, and record it.** Enforce is what an absent row
   means, but create the row anyway so `/api/readyz`'s flag capability stops
   listing it as missing and the choice is on record:
   `api PUT /api/admin/feature-flags '{"key":"launch.rollback-dry-run","enabled":false,"cohorts":[],"description":"P11.8: ON = guard logs and mails only"}'`.
   To watch the guard for a while without it acting, send the same call with
   `"enabled":true`, and set it back to `false` before relying on it.
   `api GET /api/admin/launch` shows `guard.mode`.
4. **The rehearsal has been done** (see `launch-rollback.md`). The chain then
   holds a rehearsal `LAUNCH_OPENED` / `LAUNCH_ROLLED_BACK` pair, and staff
   received the "closed by hand" mail.
5. **Sign-up is Google and Apple only, and bot protection is recorded.**
   Read `https://app.agrent.bg/start` in a private window: it offers
   sign-up with Google and with Apple and has no password field (OD71). A
   password field there means the build or the configuration predates that
   ruling; stop.

   Then record Turnstile. It does NOT stop the launch by itself: since OD71
   (#3874) new accounts come only through Google or Apple, which never reach
   Turnstile, so it guards only the password registration path, closed to new
   sign-ups. A missing key is set and the container recreated (not a deploy).
   On the VM, by name only, never the values:
   `cd /opt/agrent && sudo docker compose -f docker-compose.vm.yml exec -T app printenv | sed -n 's/^\(TURNSTILE_SECRET_KEY\|TURNSTILE_SITEKEY\)=.*/\1 PRESENT/p'`
   prints both names, and
   `curl -sS https://app.agrent.bg/api/auth/ui-config` shows a non-null
   `turnstileSitekey`. A success logs nothing, so the log cannot settle this.
6. **Open it.** First take the baseline: run `weekly-connected-farms.sql` once,
   as in [`weekly-connected-farms.md`](weekly-connected-farms.md), and keep the
   figures. The 90-day target is read against them. Then:
   `api POST /api/admin/launch '{"mode":"launch"}'` → `201`,
   `launch.state: "open"`, `launch.snapshot` holding the two rows above.
7. **Verify the flags:** `api GET /api/admin/feature-flags` shows both launch
   keys `enabled: true, cohorts: []`. The flag cache is invalidated by the
   write, so a flip is visible within 30s at worst.
8. **Verify a real sign-up:** a fresh account lands in the app, not on
   `/access-key`.
9. **Watch:** `api GET /api/admin/launch` every few minutes in the first hour;
   `guard.streak` above 0 means a breach is being counted.
10. **Say what is new.** The build carries a «Какво ново» entry for what people
    will notice (see below).

Opening twice is refused (`409 LAUNCH_ALREADY_OPEN`).

## Afterwards

- Weekly: [`weekly-connected-farms.md`](weekly-connected-farms.md). Target:
  300 farms a week within 90 days.
- Once, between day 30 and day 60: [`farm-work-budget.md`](farm-work-budget.md)
  (OD58).

## With each release people will notice: «Какво ново»

Add one entry at the TOP of `src/lib/pwa/whats-new.json`, in the same pull
request or in one just after it: today's date as `id`, the same lines in `bg`
and `en`, short, in the words the screens use. Without a new entry nobody is
shown anything. It is shown only while `pwa.app-integration` is on for the
person. Somebody who has already opened Agrent on that device sees, once, every
entry added since; on a first visit from a device nothing is shown. A
«Механизатор» is never shown it: they cannot open the screens it is about.

Write only what is on for everybody. A feature behind a flag waits until
`api GET /api/admin/feature-flags` shows its row `enabled: true, cohorts: []`.

## The AI photo hint: the owner opens it

«Предположение на ИИ» (`ai.photo-hint`) is not one of the two launch flags: the
launch does not open it and a rollback does not close it. By the
owner's ruling of 2026-12-21 (#1202) it is on for the owner's cohort only.
Android offers Agrent in the share sheet for photos to everybody who installed
it, so until this step the others are not offered the hint for a shared photo;
they can still send it to the diary or to a channel, where they may write there.

Only the owner decides this. Nothing switches it by itself. When they do:

1. `api GET /api/admin/feature-flags`, and write down the row's `enabled`
   and `cohorts`.
2. `api PUT /api/admin/feature-flags '{"key":"ai.photo-hint","enabled":true,"cohorts":[]}'`.
   An empty `cohorts` means everybody, except the role «Механизатор», who has
   no access to the knowledge screens it belongs to.
3. With an account outside the cohort that is not a «Механизатор», open
   «Дневник», press «Подсказка по снимка», agree to AI if asked, and send a
   photo of a crop: an answer comes back, or it says that it cannot tell.
4. Add a «Какво ново» entry. Not before this step.

What limits its cost: 10 photos an hour a person, the farm's monthly AI
allowance and the ceiling for all farms together. Each person is asked for
their agreement to AI first.

To take it back, send the call of step 2 with the `enabled` and `cohorts` from step 1.
