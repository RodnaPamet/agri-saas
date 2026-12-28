# 2026-12-24 — web push switch and notification choice on the profile

**Issue:** #3860

## Design

Two cards on `/account/profile`, both person-scoped because that page has no
farm in its path and a machine operator cannot reach the farm push route.

**The switch** (`PushAlertsCard`). `PushSubscription` stays one row per
(farm, person, browser). `PUT /api/account/push-device` writes one row in every
farm of the caller, all with one endpoint. A farm's own push reads its farm's
row, so each farm reaches the browser; a message or a mention is sent once per
ENDPOINT by `sendWebPushToPerson`, so it arrives once. `DELETE` removes them.
The field page's `PushOptIn` uses the same hook (`usePushAlerts`) and the same
route with a `farmId`, so the two read and write the same rows. Rows carry the
session that wrote them, which is what makes signing out stop them.

**The choice** (`NotificationPreferencesCard`,
`GET`/`PUT /api/account/notification-preferences`) stores
`UserNotificationPreference`, which every push decision already read.

| | Farm push (task, alert; «Борса», rent and grain deadlines since #2929) | Message, mention, reply | 07:15 digest | Email, in-app list |
|---|---|---|---|---|
| Immediately | yes; 22:00–06:00 held until 06:00 | yes; same hold | only with the digest switch | unaffected |
| Once a day | no | no | yes, mentions and replies only | unaffected |
| Off | no | no | no | unaffected |

The two middle columns have no farm, so the strictest choice across the
person's CURRENT farms applies.

## Decisions

- **"Once a day" did not work before this.** `channel-digest` picked those
  people and `person-push-send` then refused the push as `digest-only`. The
  payload now says `isDigest`, which skips that one refusal; "off" and quiet
  hours still apply.
- **Only current farms count**, in `resolvePersonDelivery` and the digest's
  population. A farm switched off and then left would otherwise have silenced
  a person's messages with nowhere to undo it.
- **The 06:00 summary is filed per farm.** One browser now holds every farm's
  row, and a tag of the night alone let the second farm's summary replace the
  first on the screen. Messages and channels have a third summary of their own.
- **The field page falls back to the farm's own route** on `MFA_REQUIRED`: a code
  owed to another farm holds every person route, and this switch is about one.
- **A farm joined later is not registered by itself.** Nothing stores "every
  farm", so it cannot be told apart from a farm switched off on the field page.
  The card names the missing farms and adds them on a press. Doing it
  automatically needs a stored intent, which is a schema change.
- `POST /api/t/{tenantSlug}/push-subscriptions` is unchanged: the phone uses it.
