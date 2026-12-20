# 2026-12-20 — P10.5 referrals through Viber

**Commit:** see the PR (`Refs #1201`).

Owner ruling OD28 (ADR 0002): P10 includes referrals through Viber, and **a
referral never joins anyone to anything automatically**. Three further owner
rulings the same day (relayed by the coordinating session) shaped the result:

1. **Two kinds of invitation.**
   - (a) **Mechanisator.** The invitee registers free as a МЕХАНИЗАТОР and the
     access-key gate does not hold them.
   - (b) **Farm owner.** The invitee reaches a welcome page saying an Agrent
     employee will contact them to set up their key. That page collects
     contact details with explicit consent and a privacy-notice link, and
     notifies staff. No tenant is invented for the person.
2. **The inviter's name** is shown on the landing page: their PUBLISHED
   `PersonProfile` name, else no name. It never falls back to `User.name`.
3. **The inviter sees the FARMS** that registered, by their PUBLISHED
   profile/brand name, else a neutral placeholder. Counts are shown too.

The coordinator added a constraint on (a): a mechanisator joins a farm, so
it is a membership grant. It must therefore be single-use and personal, go
through the existing allowlisted invite path, and the UI must make the two
kinds obviously different.

## Design

```
inviter (in a farm)                          invitee (no account)
───────────────────                          ────────────────────
/t/{slug}/invite-farmer
 ├─ FARM OWNER (anyone, flag on)              /r/{code}  (public, noindex)
 │   GET/POST /api/social/referrals            │ live code only (owner's flag)
 │   editable bg message + ShareKitPanel       │ «{published name} Ви кани…»
 │   opens (count) + farms (published names)◄┐ │ beacon → openCount, cookie
 │                                           │ │ form: name · phone · email?
 │                                           │ │       consent ☐ · /privacy
 │                                           │ └─ POST /api/public/referrals/lead
 │                                           │       ReferralLead (global KEK)
 │                                           │             │ every 10 min
 │                                           │      referral-lead-alert → mail
 │                                           │      COUNT to platform OWNER/ADMINs
 │                                           │             ▼
 │                                           │   /t/{platform}/admin/referral-leads
 │                                           │   call · mark contacted · delete
 │                                           │   … staff issue an access key …
 │                                           │   /start → POST /api/me/farms
 │                                           └── attributeReferral(farmTenantId)
 │
 └─ MECHANISATOR (admin.members only)
     email → POST /admin/members {role: MECHANISATOR}   ← the EXISTING staff invite
     personal /invite/{token} via Viber/copy, no QR
     redeemInvite: single-use, email-bound, stamps accessGrantedAt (#3463)
```

There are three tenantless, bypass-only tables in `social.prisma`:

- `ReferralCode`: one per person, an opaque code plus `openCount`.
- `ReferralAttribution`: unique per invitee, and now carries `farmTenantId`.
- `ReferralLead`: the contact details with their consent version, `alertedAt` and `contactedAt`.

## Files

| File | Role |
|---|---|
| `prisma/schema/social.prisma`, migration `20261220200000_p10_5_referrals` | The three tables, `superuser_bypass` only |
| `src/lib/referrals/code.ts` | Code grammar, cookie name and lifetime, `referralUrl` |
| `src/app-layer/usecases/referrals.ts` | Read / mint / open / resolve-live / attribute; farm names; inviter's public name |
| `src/app-layer/usecases/referral-leads.ts` | Submit a lead (sanitised, consent-versioned); console list / mark / delete |
| `src/app-layer/jobs/referral-lead-alert.ts` | Batched count-only mail to the platform tenant's OWNER/ADMINs |
| `src/app/api/social/referrals/route.ts` | The inviter's code, counts and farms, flag-gated |
| `src/app/api/public/referrals/{open,lead}/route.ts` | Anonymous beacon (uniform 204); anonymous lead form (consent required) |
| `src/app/api/t/[tenantSlug]/admin/referral-leads/**` | Console session door: `admin.manage` + `assertPlatformSupport` |
| `src/app/api/me/farms/route.ts` | Attribution after a FIRST farm, with `farmTenantId`, best-effort |
| `src/app/r/[code]/` | Landing page, beacon, `ReferralLeadForm` |
| `src/app/t/[tenantSlug]/(app)/invite-farmer/` | Both invitations; `MechanisatorInvitePanel` for `admin.members` |
| `src/app/t/[tenantSlug]/(app)/admin/referral-leads/` | «Заявки за достъп», linked from the sidebar and the admin hub |
| `src/lib/security/encrypted-fields.ts`, `db/encryption-middleware.ts` | `ReferralLead` contact fields, global KEK |
| `src/lib/privacy/personal-data-registry.ts`, `personal-data-export.ts` | Code and attribution ERASE_AND_EXPORT / DELETE_ROW |

## Decisions

- **The farm-owner invitation grants nothing.** It writes no `TenantMembership`, no `AccessKey` and no `accessGrantedAt`. A `/r/` link is posted in public Viber groups, so anything it unlocked would be unlocked for the whole group. The person leaves a phone number instead, and a human decides on the key.
- **The mechanisator invitation is the existing staff invite, not a new mechanism.**
  - `POST /admin/members` with role `MECHANISATOR` mints a `TenantInvite`.
  - `redeemInvite` burns it on first use and refuses any other email.
  - For MECHANISATOR only, redemption stamps `accessGrantedAt`.
  
  So everything the ruling asked for already existed except a Viber share. The access-key bypass applies to exactly that redemption, and `no-auto-join`'s allowlist already covers the path. The panel adds the share. It has no QR, because a QR is for pinning up, which is the opposite of a personal link.
- **Both live on one page and the copy keeps them apart.** The page has two sections and each states what it does: "does not add anybody to your farm" against "this link is personal: one person, this email, once, 7 days — do not post it in a group". `referrals-grant-nothing` asserts this in both directions.
- **Staff are the platform tenant's ACTIVE OWNER/ADMINs.** That is the population the console route admits and the people who issue keys. It needs no new environment variable, and a lead is filed under no farm. This was the one open fork, and it was put to the coordinator with this as the default. If `PLATFORM_TENANT_SLUG` is unset, the job warns and stamps nothing, so leads alert once it is configured.
- **E-mail AND the bell** (coordinator-approved). Each staff member gets one mail and one in-app notification in the platform farm per run. The bell row carries a per-run dedupe key, and leads are stamped once either one reached somebody.
- **No per-code limit.** The code travels in the body, and a `getBucket` key must come from the URL (the resolver runs before the handler). The per-IP limit of 5/hour, the uniform `{ ok: true }` answer and the batched alert are the controls.
- **The mail carries a count, never a person.** The contact fields are encrypted at rest and a mailbox is outside that boundary. Staff read the console. The alert is batched for `notice-triage-alert`'s reason: the form needs no credential, so a per-lead mail would let anybody choose how often staff mailboxes ring.
- **Consent is recorded, not assumed.** The form has an unticked checkbox and the schema requires the literal `true`. `consentTextVersion` names the wording the person agreed to. The page links to `/privacy`.
- **A stale code on the lead form is dropped, not refused.** The person still asked to be called. Refusing would also make the form a validity oracle.
- **A lead is meant to be deleted.** It is a phone number held only so somebody can ring it. The console offers «потърсен» and then delete, behind Epic 67's undo window.
- **The inviter's name is the PUBLISHED one or none** (ruling 2). It is never `User.name`, which is encrypted and published nowhere. `PersonProfile` has RLS disabled, so `published: true` in the `where` clause is the only thing withholding an unpublished name.
- **Referred farms are named by the PUBLISHED brand or not at all** (ruling 3). A farm's registered name can be a sole trader's own name (OD2), so it never reaches the inviter. The placeholder is «Стопанство (непубликувано)». The registered name was not used, and the coordinator was told why. The list holds at most 50 farms, and its names are fetched in one `in:` read.
- **Opens are counted by the page's SCRIPT.** Viber's link-preview crawler runs none. The beacon answers 204 for every input.
- **The flag is resolved for the code's OWNER**, not the anonymous visitor. A cohort row answers off for a null user.
- **Attribution happens only at a FIRST farm.** It is unique per invitee, never applies to one's own code, and is best-effort: a count must never cost the invitee their farm.
- **Not built:** «Стопанства наоколо», regional disease cards (deferred by OD28), and any reward for inviting.

## Turning it on

The flag row is the owner's act. These are the console calls (they need the platform key; values not shown):

```bash
# Whole deployment:
curl -X PUT "$BASE/api/admin/feature-flags" -H "x-platform-admin-key: $KEY" \
  -H 'content-type: application/json' \
  -d '{"key":"social.referrals","enabled":true,"cohorts":[]}'
# Or a cohort first:
curl -X PUT "$BASE/api/admin/feature-flags" -H "x-platform-admin-key: $KEY" \
  -H 'content-type: application/json' \
  -d '{"key":"social.referrals","enabled":true,"cohorts":["beta"]}'
```

The farm-owner path also needs `PLATFORM_TENANT_SLUG` set, which it is in production (`readyz` reports `platformConsole: reachable`). Otherwise leads are stored but nobody is mailed.

Funnel, read on the database (no ids leave it):

```sql
SELECT count(*) codes, sum("openCount") opened FROM "ReferralCode";
SELECT count(*) registered FROM "ReferralAttribution";
SELECT count(*) leads, count("contactedAt") contacted FROM "ReferralLead";
SELECT name, count(*) FROM "UsageEvent" WHERE name LIKE 'referral_share_%' GROUP BY 1;
```
