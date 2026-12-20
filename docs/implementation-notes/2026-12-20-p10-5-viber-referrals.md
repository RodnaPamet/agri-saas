# 2026-12-20 — P10.5 referrals through Viber

**Commit:** see the PR (`Refs #1201`).

Owner ruling OD28 (ADR 0002): P10 includes referrals through Viber, and **a
referral never joins anyone to anything automatically**. A farmer invites
another farmer to register a farm of THEIR OWN; the invitation is something the
recipient acts on, and nothing else.

## Design

```
inviter (in a farm)                          invitee (no account)
───────────────────                          ────────────────────
/t/{slug}/invite-farmer                      /r/{code}  (public, noindex)
  GET  /api/social/referrals  ─┐               │ renders only for a LIVE code
  POST /api/social/referrals   │ mint once     │ (exists + owner's flag on)
  editable bg message          │               │ script on mount:
  ShareKitPanel (#2772)        │               └─ POST /api/public/referrals/open
    Viber · WhatsApp · native  │                    openCount +1
    copy · QR                  │                    Set-Cookie agrent_referral (30d)
  usage events referral_share_*│                         │
  counts: opened · registered ◄┘                         ▼
                                              /start wizard → /access-key (unchanged)
                                                         │
                                              POST /api/me/farms
                                                hadFarmBefore measured BEFORE create
                                                farm created (unchanged)
                                                attributeReferral(...) best-effort
                                                cookie deleted
```

Two tenantless, bypass-only tables in `social.prisma`: `ReferralCode` (one per
person, opaque 10-char code, `openCount`) and `ReferralAttribution` (unique
`inviteeUserId`, FK to the code, cascade).

## Files

| File | Role |
|---|---|
| `prisma/schema/social.prisma`, migration `20261220200000_p10_5_referrals` | The two tables, `superuser_bypass` only |
| `src/lib/referrals/code.ts` | Code grammar, cookie name/lifetime, `referralUrl` |
| `src/app-layer/usecases/referrals.ts` | Read / mint / open / resolve-live / attribute |
| `src/app/api/social/referrals/route.ts` | The inviter's code and counts, flag-gated |
| `src/app/api/public/referrals/open/route.ts` | Anonymous beacon: count + cookie, uniform 204 |
| `src/app/api/me/farms/route.ts` | Attribution after a FIRST farm, best-effort |
| `src/app/r/[code]/` | The landing page and its beacon |
| `src/app/t/[tenantSlug]/(app)/invite-farmer/` | «Покани земеделец», linked from the sidebar |
| `src/lib/privacy/personal-data-registry.ts`, `personal-data-export.ts` | Both tables classified ERASE_AND_EXPORT / DELETE_ROW; exported |
| `src/app-layer/telemetry/usage-events.ts` | `referral_share_{native,viber,whatsapp,copied}` |
| `src/lib/feature-flag-keys.ts` | `social.referrals`, default OFF |
| `src/lib/security/rate-limit.ts` | `REFERRAL_OPEN_LIMIT` 20/min/IP, `REFERRAL_CODE_LIMIT` 10/h/user |

## Decisions

- **A referral grants nothing.** No `TenantMembership`, no `AccessKey`, no
  `User.accessGrantedAt`. The invitee is held at `/access-key` (#3463) exactly
  like anybody else, and the landing page says so. A link posted in a Viber
  group is public, so any link that unlocked the gate would unlock it for the
  whole group. `referrals-grant-nothing` (source) and the integration suite
  (counts before/after) hold this.
- **The code carries nothing and resolves to nobody.** Ten characters, ~2^49.
  The landing page never names the inviter; the sender's own message, which
  they write, carries their name if they want it to. A page that turned a code
  into a name would make every code a lookup.
- **The inviter learns COUNTS, never who.** «Отворили» and «Регистрирали
  стопанство». Naming who registered would tell a farmer which neighbour
  signed up without that neighbour's say. Both tables deny `app_user`, so
  there is no policy arm that could be widened into a "who" query.
- **Opens are counted by the page's SCRIPT, not on render.** Viber draws a
  link preview for every group member, and its crawler runs no script.
  `openCount` is a funnel number, not a count of people.
- **The beacon is not a validity oracle.** `204` for live, unknown, malformed
  and dead codes alike, and the cookie is set for any well-formed code. The
  PAGE does 404 a non-live code, which makes existence observable there; at
  2^49 that buys an attacker nothing and gives a dead link an honest answer.
- **The flag is resolved for the code's OWNER.** A cohort-gated row answers
  off for a null user, so resolving for the anonymous visitor would 404 every
  link a cohort member shared. It also means switching the flag off kills
  every outstanding link within the flag cache's 30 seconds.
- **Attribution only at a FIRST farm.** `hadFarmBefore` is measured before the
  farm is created; a person adding a second farm was not brought here by the
  link. Unique on the invitee, never one's own code, and best-effort — a
  failure to record a count must never cost the invitee the farm.
- **A cookie, not a query parameter.** The wizard leaves the page for an OAuth
  round-trip, which a parameter does not survive. HttpOnly, SameSite=Lax, 30
  days, deleted on the first farm creation that reads it.
- **One code per person, no regenerate.** A link already forwarded must keep
  working. Erasure deletes the code (killing the link) and its attributions.
- **Person-scoped API, tenant-scoped page.** The code is the person's and the
  same under every farm (`/api/social/referrals`, so the #1655 deletion freeze
  applies); the page sits under `/t/{slug}/` only so the share counters have a
  farm to attach to, like the share kit's.
- **No A6 card.** A printed invitation outlives any decision to switch the
  feature off; the QR is on screen for a farmer showing it at a meeting.
- **Not built:** «Стопанства наоколо» and regional disease cards (OD28 defers
  them), and any reward for inviting.

## Turning it on

The flag row is the owner's act. Console calls (platform key; values not shown):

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

Funnel, read on the database (no ids leave it):

```sql
SELECT count(*) codes, sum("openCount") opened FROM "ReferralCode";
SELECT count(*) registered FROM "ReferralAttribution";
SELECT name, count(*) FROM "UsageEvent" WHERE name LIKE 'referral_share_%' GROUP BY 1;
```
