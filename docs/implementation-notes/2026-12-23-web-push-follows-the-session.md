# 2026-12-23: Web push follows the session

## Design

A browser's push registration now follows the rules a phone's already did:
one person per device, linked to the session that registered it, and removed
when that session is revoked or gone. Both transports share the code
(`claimDevice`, `withoutEndedSessions`). The column existed already
(`PushSubscription.userSessionId`), so there is no migration.

A phone registers again on every launch, and that is what keeps its link
current. A browser has no such moment, so `<PushSessionSync>` supplies one:
when somebody is signed in and the browser holds a subscription, it calls
`POST /api/account/push-device`. A browser with no subscription asks nothing.

## Files

| File | Role |
|---|---|
| `src/lib/notifications/ended-sessions.ts` | what "ended" means, for both senders |
| `src/app-layer/usecases/push-subscription.ts` | `claimDevice`, `syncWebPushDevice` |
| `src/app/api/account/push-device/route.ts` | the launch call |
| `src/components/pwa/PushSessionSync.tsx` | makes it, from the root layout |
| `src/lib/pwa/web-push-device.ts` | the browser's side, including unsubscribe |
| `src/components/pwa/PushOptIn.tsx` | on, off, unknown, and the off switch |
| `src/lib/auth/sign-out.ts` | unsubscribes once the sign-out has gone through |
| `src/lib/realtime/use-realtime.ts` | reopens a stream the browser gave up on |

## Decisions

- **Rows from before the link keep receiving** until that browser next opens
  the app, which links them. Dropping them would have ended alerts for people
  who are not looking at a screen that could say so.
- **An expired web session pauses its row instead of removing it.** A web
  session ends after 14 days however much it is used. From that date nothing is
  sent, whether or not a request has stamped it `policy:expired` yet; the same
  person signing in there resumes it. The concurrency cap is treated the same
  way.
- **A pause ends after 90 days.** The daily retention job then deletes the
  session row, and the web registration with it in the same statement, so
  neither the IP address nor the registration of an abandoned computer is
  kept. The control shows alerts as off when the person returns.
- **A failed sign-out leaves alerts on**, because the person is still signed in.
- **The launch call is person-scoped**, because the machine-operator persona
  cannot reach the farm's push route.
- **The off switch removes one farm's registration** and leaves the browser's
  subscription, which another of the person's farms may be using.
- **An unanswered check shows "can't check"**, since the switch sits on a page
  that is used offline.
- **The stream retries quickly sixteen times, then about once a minute** (changed
  2026-12-24, #3860; it was one doubling pause capped at a minute). The quick
  pauses are random, up to 15 seconds, so tabs closed by one deploy come back
  spread out and soon. The server also refuses with 204 when the channel is off or
  a person is at the stream cap, and `EventSource` cannot tell that from a failed
  deploy, which is what the slow pace is for. There the status is read first, and
  after a 401 or 403 it asks every few minutes: that session is probably over.
