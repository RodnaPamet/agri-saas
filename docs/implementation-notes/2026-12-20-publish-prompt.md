# 2026-12-20 — the publish prompt (#2782)

## Design

Owner ruling 2026-12-20: prompt every new farm ONCE to publish its public
profile. Members-only stays the default (OD3) — the prompt asks; it never
publishes on its own.

Two surfaces, one decision:

```
/start wizard ── farm created ── «Публикувайте стопанството си» ─┬─ Publish → 4 farm-brand PUTs
                                                                 └─ Skip    → PUT /farm-brand/prompt
dashboard ── shouldPromptPublicProfile(ctx) ── card ─┬─ Open editor (/admin/public-profile)
                                                     └─ Not now → PUT /farm-brand/prompt
```

`TenantOnboarding.publicProfilePromptDismissedAt` is the "once". Both declines
write it, so skipping in the wizard means the dashboard does not ask again.
The card disappears when the farm is published or the column is set.

## Files

| file | role |
|---|---|
| `prisma/schema/auth.prisma` + migration `20261220140000_…` | the dismissal column (additive, nullable) |
| `src/app-layer/usecases/public-profile-prompt.ts` | `shouldPromptPublicProfile`, `dismissPublicProfilePrompt` |
| `src/app/api/t/[tenantSlug]/farm-brand/prompt/route.ts` | `PUT` dismissal, flag-gated |
| `src/lib/public-profile/publish-client.ts` | the four existing publish calls in the editor's order |
| `src/lib/public-profile/consent.ts` | `CONSENT_TEXT_VERSION`, moved out of the editor so both surfaces record the same version |
| `src/app/start/FarmWizard.tsx`, `page.tsx` | the `publish` step |
| `src/app/t/[tenantSlug]/(app)/dashboard/PublicProfilePromptCard.tsx` | the card |
| `src/app-layer/telemetry/usage-events.ts` | `profile_prompt_shown`, `profile_published` |

## Decisions

- **No new publish path.** The wizard step calls `PUT /farm-brand`,
  `/handle`, `/consent`, `/publication` in that order, exactly like the editor.
  A second path would be a way to publish without a consent record.
- **The step shows exactly what becomes visible and to whom**: the public
  name, the proposed address, and the editor's consent text (which names who
  can see it), with the consent checkbox required before Publish is enabled.
- **The dashboard card links to the editor rather than publishing.** The
  dashboard is not the place to choose an address or read a consent text, and
  the editor already does both.
- **Dismissal is server-side per farm, not localStorage.** The decision is the
  farm's; an owner on a second device must not be asked again.
- **Shown to admins only.** Every `farm-brand` write is `assertCanAdmin`, so a
  prompt to a READER would be a button that 403s.
- **Flag-gated on `social.public-profile`** in the usecase, the route and the
  wizard; a prompt toward a dark surface would advertise it.
- **Funnel counters.** `profile_prompt_shown` is recorded when the wizard step
  or the card is shown (once per mount); `profile_published` on a successful
  publish from either the wizard or the editor. No ids, per the usage-event
  rules.
