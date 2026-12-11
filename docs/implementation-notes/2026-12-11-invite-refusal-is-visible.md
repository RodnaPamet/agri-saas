# 2026-12-11 — a refused invite is visible, on both invite surfaces

**Commits:** `1cb5d90df fix(invites): a refused invite is visible instead of
vanishing (#3491)` — the farm invite; and this change, the organization twin
(#3490).

One note for the pair, because the second half is the first half's design
applied one surface over, and the interesting part is what the twin forced that
the original did not.

## Design

Both redeemers claim the invite BEFORE they check the signed-in address:

```
redeemInvite / redeemOrgInvite
  Step 1  updateMany { acceptedAt: null, … } → data: { acceptedAt: now }   ← the burn, standalone commit
  Step 2  re-read the row
  Step 3  invite.email === session.email ?  no → 403
```

Step 1 committing first is deliberate and stays: a leaked link cannot be
recycled. The consequence is that a mismatch leaves a row that READS as an
acceptance — and both lists filtered `acceptedAt: null`, so the row left the
members screen entirely. The inviter saw no pending invite and no new member,
and nothing anywhere said why. The only durable trace was a 403 in a response
nobody keeps.

Four pieces per surface, in this order:

1. **Record it** — `refusedAt` + `refusedReason`, additive and nullable.
   Best-effort: the refusal is the SECURITY outcome and must not become
   conditional on a bookkeeping write, so a failed update logs and the 403
   still happens.
2. **Audit it** — `MEMBER_INVITE_REFUSED` (farm, a plain string action) and
   `ORG_INVITE_REFUSED` (org, an `OrgAuditAction` value, hence a migration on
   that side only). The payload carries the expected DOMAIN and neither
   address.
3. **Return it** — `(acceptedAt: null AND not expired) OR refusedAt != null`,
   with a `status` derived server-side.
4. **Render it** — one `StatusBadge` per row with a derived variant.

## The asymmetry worth not tidying up

An EXPIRED invite still vanishes. That is not an inconsistency left behind: an
expired invite merely ran out of time and nothing was taken from anybody, while
a refusal means a real person followed a real link and was turned away and the
invite is burnt, so there is something to do about it. The refused branch
likewise carries NO expiry clause — hiding the refusal after seven days would
take the explanation away exactly when somebody asks why their colleague never
got in.

`revokedAt: null` stays at the TOP level of the `where`, outside the `OR`: a
revoked invite is gone whichever branch would otherwise match it, and moving it
inside resurrects a refused-then-revoked row.

## Files

| file | role |
| --- | --- |
| `src/lib/invites/invited-domain.ts` | the DOMAIN-not-the-address disclosure rule, four call sites |
| `src/lib/invites/delivery-token.ts` | `'email.bounced'` → `'BOUNCED'`, both lists |
| `src/lib/invites/status-badge.ts` | the three-state priority order, both screens |
| `src/app-layer/usecases/tenant-invites.ts` | farm: record, audit, widen, derive `status` |
| `src/app-layer/usecases/org-invites.ts` | org: the same, plus the `include` → `select` fix |
| `src/app/invite/[token]/page.tsx`, `src/app/invite/org/[token]/page.tsx` | the domain-only notice |
| `src/app/t/[tenantSlug]/(app)/admin/members/invite-status.ts` | façade keeping #3491's test and page unchanged |
| `src/app/org/[orgSlug]/(app)/members/MembersTable.tsx` | the org status column |
| `tests/guards/invite-refusal-reasons-are-mapped.test.ts` | a written reason has copy, now in BOTH namespaces |

## Decisions

- **The org list leaked a live credential, and the twin is what found it.**
  `listPendingOrgInvites` used a bare `include`, which returns every scalar —
  and `token` is one of them. #1450 had done this for `TenantInvite` and never
  reached here. Worse here than there: `members/page.tsx` does
  `JSON.parse(JSON.stringify(invites))` into a client component, so every
  pending invite's live token was serialised into a page's RSC payload.
  `PendingInviteRow` declares no `token`, which is what made it invisible — the
  `JSON.parse` boundary is `any`, so the type describes what the component
  READS and says nothing about what crosses the wire. **A declared row type is
  not a projection.**

- **Three derivations converged, each of which the twin turned into a pair.**
  The domain had THREE spellings by the time it was looked at: the farm
  preview's `includes('@') ? slice(lastIndexOf…)`, and `email.split('@')[1]` in
  each audit row. A disclosure rule with two spellings is #1664's shape, where
  the divergence is a disclosure rather than a wrong sentence. The delivery
  token's second copy would additionally have been in a CLIENT component, which
  is the wrong layer for provider vocabulary. The badge's deliverable is the
  priority order (REFUSED is terminal and beats a delivery failure; both can be
  true at once), so one assertion now covers both screens.

- **The farm module stayed as a façade** rather than its callers being
  repointed. `invite-status.ts` exists because `app-router-module-exports`
  refused those exports on `page.tsx`, and keeping its name and its `Invite`
  type meant #3491's unit test and page were untouched by the move.

- **The reason column is a STRING and the guard is what makes that honest.**
  The set is ours and closed, so a second reason should cost a catalogue entry
  rather than a migration — only safe if something fails when the entry is
  forgotten. Key parity cannot see it: a key missing from BOTH locales is
  perfectly balanced. The population is derived from `refusedReason: '<TOKEN>'`
  writes under `src/app-layer/`, comments blanked.

- **That guard now requires copy in BOTH namespaces, per locale, and
  over-covers on purpose.** The scan cannot tell which usecase a token belongs
  to, and the screens read `admin.members` and `org.members`. A reason only one
  invite kind can produce therefore costs the other screen an entry. The
  alternative is a map from usecase file to subtree — a second place to forget,
  and the thing a derived population exists to avoid.

- **The endpoint was widened, not only the screen.** The org page reads the
  usecase directly, so a screen-only fix would have left
  `GET /api/org/{orgSlug}/invites` — the one a second client reads — still
  unable to say why an invite will never be accepted.

- **The invite pages name the DOMAIN and never the address** (owner ruling
  2026-12-11). Both pages are public and a token gets forwarded, so the full
  address would tell a stranger who was invited; the domain is enough to
  recognise which of your own mailboxes was meant. The notice renders whenever
  the accept control is not ready, which covers the signed-OUT reader — who is
  one click from burning the invite and previously saw nothing at all.

- **No inverse script, on either side.** The columns are additive and nullable
  so the previous image ignores them, and `ALTER TYPE ADD VALUE` is
  forward-compatible, which `OrgAuditAction`'s own docblock records as the house
  decision.
