# 2026-12-22 — Opening a notice's saved copy (#3758, part 1)

Owner ruling on #3758, part 1: "Yes, before launch". Part 2 (photos and voice
notes): `2026-12-28-moderation-evidence-media.md`.

## Design

```
console «Отвори запазеното копие»          script / operator
        │ session (admin.manage +                 │ x-platform-admin-key
        │  assertPlatformSupport)                 │ (platformKeyGate, inline rate limit)
        ▼                                         ▼
/api/t/{slug}/admin/moderation/      /api/admin/moderation/notices/{id}/snapshot
   notices/{id}/snapshot                          │
        └──────────────► openNoticeEvidence ◄─────┘
                          1. ContentReport (select: no reporter)   → 404 MODERATION_NOTICE_NOT_FOUND
                          2. newest ReportSnapshot, via the extended client (decrypts)
                          3. append MODERATION_EVIDENCE_OPENED      → 503 MODERATION_EVIDENCE_UNRECORDED, no text
                          4. captured → body | not_captured → captureError (or NO_SNAPSHOT)
```

## Files

| File | Role |
|---|---|
| `src/app-layer/usecases/moderation-evidence.ts` | The read, the record-first rule, the three answers |
| `src/app/api/admin/moderation/notices/[noticeId]/snapshot/route.ts` | Keyed door |
| `src/app/api/t/[tenantSlug]/admin/moderation/notices/[noticeId]/snapshot/route.ts` | Session door |
| `src/app/t/[tenantSlug]/(app)/admin/moderation/NoticeEvidencePanel.tsx` | The console control |
| `prisma/schema/audit.prisma` + migration `20261222120000_moderation_evidence_opened` | New `PlatformAuditAction` value, additive |
| `src/lib/openapi/paths/moderation-evidence.paths.ts` | Both operations |
| `docs/runbooks/dsa-art-18-criminal-offence.md`, `dsa-moderation-contact.md` | No longer say the copy cannot be read |

## Decisions

- **Record first, withhold on failure.** The opposite of `actOnNotice`, whose
  append is best-effort after commit. A decision has already happened when its
  append runs; a read has not, and an unrecorded read of a private message is
  the thing to prevent. Refusing costs a retry.
- **Recorded whether or not anything was captured**, so "who looked at this
  notice's evidence" has one answer. The console offers the control only where
  a copy exists, so an opening of nothing is a keyed-door event.
- **No text and no subject id in the chain.** `detailsJson` is not encrypted
  and the chain has readers who are not entitled to the content.
- **One notice per request; the queue ships no bodies.** Opening is the
  deliberate, attributed act.
- **Newest snapshot wins** when a capture was retried; `NO_SNAPSHOT` is a
  distinct reason from the capture path's own codes.
- **An undecryptable copy is not a copy.** `readableOrNull` turns a passed-through
  envelope into `not_captured` / `COPY_UNREADABLE`, so `v1:…` is never shown as the
  reported words.
- **Client state only.** The panel uses `apiGet`, not `useTenantSWR`, so the
  text never enters the persistent SWR cache, and «Скрий» drops it.
