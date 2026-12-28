# 2026-12-28 — A reported photo or voice note is kept as evidence (#3758, part 2)

## Design

```
filing a notice (fileNotice)
  1. ContentReport                                        committed
  2. read the item; a DM only after the participation check
  3. ReportSnapshot: text + media columns, MEDIA_COPY_PENDING
  4. storage.copy(original → dsa-evidence/<id>.<ext>)     ≤ 2 s of the request,
     size checked, then error cleared or MEDIA_COPY_FAILED  then on its own

moderator:  …/notices/{id}/snapshot/media   (keyed door, session door)
  notice → newest snapshot → is the file there → MODERATION_EVIDENCE_OPENED
  {part: 'media'} → bytes, whole, no-store

retention:  dsa-record-retention
  files of the cases due → delete those no other case names → delete the cases
  whose files are gone
```

## Files

| File | Role |
|---|---|
| `prisma/schema/social.prisma` + migration `20261228100000_report_snapshot_media` | Six nullable columns and an index on `ReportSnapshot`, additive |
| `src/app-layer/usecases/trust-safety.ts` | The copy at filing |
| `src/app-layer/usecases/moderation-evidence.ts` | `media` on the reader, and `openNoticeEvidenceMedia` |
| `src/app/api/**/moderation/notices/[noticeId]/snapshot/media/route.ts` | Both doors |
| `src/app-layer/jobs/dsa-record-retention.ts` | Files before rows |
| `src/app/t/[tenantSlug]/(app)/admin/moderation/EvidenceMedia.tsx`, `EvidenceVoiceNote.tsx` | The console |
| `src/lib/security/csp.ts` | `media-src 'self' blob:` |

## Decisions

- **Row first, then file.** A crash between the two leaves a row naming a file
  that is not there, which the reader reports. The other order leaves a private
  photo in storage that nothing names and no retention can find.
- **A bounded wait, not a job.** A local copy of at most 4 MB takes
  milliseconds, so the 2-second limit is for a sick disk. A queue would widen
  the window in which the author can delete the original.
- **Notices about one item share one copy.** Anyone can file without an account,
  at 10 a minute per address, so a copy each would let one photo fill the disk.
  Only a whole copy under a year old is reused, so it is never one retention is
  about to delete.
- **1 GiB of copies per author.** Deleting a photo gives its bytes back to the
  author's own limit and leaves the copy, so posting, reporting and deleting in
  a loop would otherwise grow without end. Counted through the reported rows,
  so no new person column. The cost: somebody who fills it on purpose gets no
  more media copies, only text; the moderator sees `MEDIA_COPY_OVER_LIMIT`.
- **Files before rows in retention**, and a failed delete keeps the case. The
  statement that deletes the cases re-checks this, so a case whose file was not
  handled in the same run is left for the next.
- **No `Range`.** Each request is one entry in the chain; a player fetching
  pieces would write dozens for one viewing.
- **Only channel posts and direct messages.** Exchange listings and messages
  have no media columns. A farm page's pictures are recorded as addresses only,
  as before.
- **Not encrypted, not backed up**, like every uploaded file here.
