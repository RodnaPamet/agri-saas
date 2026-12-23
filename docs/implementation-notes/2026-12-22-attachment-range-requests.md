# 2026-12-22 — HTTP Range on channel and DM attachments

## Design

Both attachment egress routes — `GET /api/social/channel-posts/{postId}/attachment`
and `GET /api/social/messages/{messageId}/photo` — streamed the whole object
with a 200 and no `Content-Length`. A browser plays a voice note served that
way but cannot seek in it (measured in Chrome while reviewing #3763), and iOS
Safari opens audio with a `Range: bytes=0-1` probe and expects a 206.

```
route ── access checks (usecase) ──▶ StoredAttachment { mime, sha256, sizeBytes, open(range?) }
                                         │
                                         ▼
                         rangedObjectResponse(req, { size, open }, headers)
                              200 whole · 206 one range · 416 past the end · HEAD: no body
```

The usecases no longer open a stream. They return `open(range?)` and the size
recorded at upload (`attachmentBytes`; only a row without it asks storage
`head`), so nothing is read until the route knows which bytes it will send,
and a HEAD or a 416 reads nothing.

## Files

| File | Role |
|---|---|
| `src/lib/http/byte-range.ts` | `parseByteRange` + `rangedObjectResponse`, the one helper both routes call |
| `src/lib/storage/{types,local-provider,s3-provider}.ts` | `readStream(key, range?)`, inclusive like HTTP |
| `src/app-layer/usecases/channel-media.ts` | `StoredAttachment`, `storedAttachment()`; `readChannelAttachment` returns it |
| `src/app-layer/usecases/direct-message-photos.ts` | `readDirectPhoto` returns the same shape |
| both route files | answer through the helper; headers unchanged |
| `src/lib/openapi/paths/helpers.ts` | one Range paragraph and the 206/416 responses for both operations |

## Decisions

- **Single range only.** Several ranges, or a malformed header, get the whole
  object — RFC 9110 permits ignoring `Range`, and no player sends more than
  one. A multipart/byteranges body would be code with no caller.
- **`bytes=5-2` is ignored, not 416** — the RFC calls it invalid, and an
  invalid header is ignored; only a start past the end is unsatisfiable.
- **No route exports `HEAD`.** Next runs the GET handler for HEAD with
  `req.method === 'HEAD'`, and `read-tiers-count-head` holds own-HEAD exports at
  zero, so the helper checks the method instead.
- **Access first, always.** The helper takes only `size` and `open`, which a
  caller has only after the usecase's checks passed, so a refused caller gets
  the same 404 with or without `Range`.
- **The S3 half is untested here.** No S3 provider test exists in the repo and
  production runs the local provider; the S3 change passes the inclusive range
  verbatim as S3's own `Range` parameter.
