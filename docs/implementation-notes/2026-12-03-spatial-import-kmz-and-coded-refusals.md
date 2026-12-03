# 2026-12-03 — Spatial import: the body limit, KMZ, and coded parse refusals

Issue #3309. The phone is about to make the boundary upload more prominent, and
three things in it were broken in ways a farmer would meet.

## Design

```
phone ──POST multipart──▶ Next proxy body copy ──▶ route ──▶ stage + enqueue
                          (truncates past                │
                           proxyClientMaxBodySize)       │ Content-Length > ceiling → 413
                                                          ▼
                     worker: parseSpatialFile ── coded SpatialLimitError
                                │                        │
                                ▼                        ▼
                       complexity / topology      registry lifts code ─▶ stamp ─▶ poll
                                                   (failedCode, failedParams)
```

**1. The body limit.** Next copies the request body for the middleware and
hands the route only the first `experimental.proxyClientMaxBodySize` bytes.
`src/middleware.ts` matches every `/api` path, and the default is 10 MB exactly
— the GeoJSON/KML cap. A file just under the cap plus its multipart framing was
cut short, `req.formData()` threw, and the farmer got a 500. `next.config.js`
now sets the limit to the largest cap plus 64 KB (`SPATIAL_UPLOAD_MAX_BODY_BYTES`).
A body over that is still truncated, so the route refuses it on its
`Content-Length` before parsing, with the same `SPATIAL_UPLOAD_TOO_LARGE`, and
no `format` param, because the file was never read.

The route's docblock and inline comment said the cap was checked "before the
body is buffered". It never was: `req.formData()` buffers first. Both comments
and two spec descriptions said so. All four are corrected.

**2. KMZ.** A `.kmz` is a ZIP. It was decoded as UTF-8 text and given to the XML
parser, so every one failed. The parser now tells a KMZ from KML by its ZIP
signature, unzips it with jszip (already used for the shapefile `.prj`), and
reads `doc.kml`, else the first `.kml` entry, skipping macOS metadata. The
unpacked KML is held to the KML cap, and the bytes are counted as they inflate.

**3. Coded refusals.** `SpatialParseError` carried no code, so every parse
refusal reached the poll as `failedCode: null`, which the phone shows as "server
error". Parse refusals are now `SpatialLimitError`s with these codes:

| code | params | when |
|---|---|---|
| `SPATIAL_FILE_UNREADABLE` | `format` | not GeoJSON / KML / a ZIP for the format (valid JSON that is not GeoJSON and valid XML that is not KML included), no shapefile in the ZIP, or geometry too malformed to read |
| `SPATIAL_KMZ_NO_KML` | — | a KMZ archive with no `.kml` |
| `SPATIAL_NO_POLYGONS` | `skipped` | GeoJSON / KML / a shapefile with no polygons: points and lines when `skipped` > 0, an empty layer when it is 0 |
| `SPATIAL_COORDINATES_OUT_OF_RANGE` | — | neither WGS84 degrees nor Bulgarian cadastre metres |
| `SPATIAL_UPLOAD_TOO_LARGE` | `sizeBytes`, `limitBytes`, `format` | a KMZ whose KML is over the KML cap once unpacked |
| `UNSUPPORTED_FILE_TYPE` | `allowed` | unreachable through the route, which 415s first |

## Files

| file | role |
|---|---|
| `next.config.js` | `experimental.proxyClientMaxBodySize` = 10 MB + 64 KB |
| `src/lib/spatial/limits.ts` | `SPATIAL_UPLOAD_MAX_BODY_BYTES`, `assertUploadBodyWithinLimit`, `uploadTooLargeError` |
| `src/lib/spatial/parse.ts` | KMZ reader, coded refusals, catch-all, BOM strip, shape check, JSON-is-GeoJSON and XML-is-KML checks |
| `src/app/api/t/[tenantSlug]/locations/[id]/spatial-import/route.ts` | Content-Length refusal; corrected comments |
| `src/app-layer/jobs/spatial-import.ts` | docblock: the unpack cap and the parse codes |
| `src/lib/openapi/paths/locations.paths.ts` | the new poll codes; corrected "before buffering" and "replaces" |
| `tests/guards/import-job-failures-are-coded.test.ts` | `parse.ts` in `POLLED_SOURCES`; the phone's codes pinned by name; any uncoded `throw new <Class>(` refused, not only `Error` |

## Decisions

- **The parser throws `SpatialLimitError`, not a new class.** Three guards read
  codes off construction sites by class name (`import-job-failures-are-coded`,
  `error-codes-are-documented`, `error-params-carry-no-pii`). A new class would
  have been invisible to all three. The job already throws this class for
  refusals that are not limits (CRS unresolved, invalid geometry).
- **ZIP signature, not extension.** A KMZ saved as `.kml` and plain KML saved as
  `.kmz` both import. Trusting the name would refuse both as unreadable.
- **The unpack cap is counted, not just read from the archive.** jszip checks
  the declared size only at the END of the inflate, with every byte in memory.
  A test forges the central directory to prove the counter refuses on its own.
- **No `SPATIAL_SHAPEFILE_INCOMPLETE`.** `parse.ts` never told a shapefile with
  missing parts apart, and shpjs needs only the `.shp`: no `.dbf` imports with
  empty attributes, and the `.shx` is never read. A ZIP with no `.shp` is
  `SPATIAL_FILE_UNREADABLE`.
- **Parsers load before the catch-all.** A module that fails to load is a server
  fault and must stay uncoded, so the client shows its own "something went
  wrong" rather than telling a farmer to re-export a good file.
- **`parseShapefileZip` stays uncoded.** The cadastre import calls it on an
  archive nobody uploaded, where "your file is unreadable" is the wrong
  sentence; `parseSpatialFile` codes its failures for the upload path only.
- **The byte-order mark is stripped.** `JSON.parse` and xmldom both refuse a
  leading BOM (measured). Left in, a valid file from a Windows tool would be
  called unreadable.
- **JSON that is not GeoJSON, and XML that is not KML, are unreadable, not
  empty.** Both parse without error, so until the review of #3311 they reached
  `SPATIAL_NO_POLYGONS {skipped: 0}`. For an Esri JSON export that was a
  confident wrong answer: the file holds polygons, in a shape this reader does
  not take. For KML the code depended on how tidy an HTML page's markup was,
  because a well-formed page parsed and a sloppy one threw. Now a JSON file must
  hold an object typed with one of RFC 7946's nine types, at the top or inside a
  top-level array. An XML file whose root is not `kml` is refused when
  togeojson finds nothing in it.
- **Both checks refuse only what never imported.** "Any GeoJSON object", not
  "every element", because a file only ever produced a parcel through a typed
  object. The KML root is checked only when togeojson found no features,
  because a `<Document>` or `<Placemark>` fragment with no `<kml>` wrapper is
  read by togeojson, polygons and all (measured), and refusing every non-`kml`
  root would have refused files that work.
- **The guard reads every class, not only `Error`.** `import-job-failures-are-coded`
  matched `throw new Error(` alone, and the merge-base parser threw four
  `new SpatialParseError(` with no code, which it never saw. Any
  `throw new <Class>(` other than the two coded classes now fails, with a
  control built from that merge-base shape.
- **The shape check covers shape, not values.** It stops the `TypeError`s a
  `null` or bare-number `coordinates` used to throw. What the values are stays
  PostGIS's call (`SPATIAL_GEOMETRY_UNPARSEABLE`), so no file it accepted is
  newly refused.
- **The library's error is kept as `cause`, never in the message.** Node's
  `JSON.parse` error quotes the file, and the message reaches a client as
  `failedReason`.
- **No catalogue entries.** `a-new-code-ships-with-its-entry` reads `coded*()`
  helper calls only, and no job failure code has an entry today.
- **The 64 KB allowance is generous on purpose.** This form's framing is under
  4 KB even with a 255-byte filename percent-encoded. The body copy is held in
  memory, so the limit stays as small as the largest cap allows.

## Not done here

- Other upload routes take bigger files than this limit lets through (evidence
  imports 100 MB; document, evidence, journal, invoice, leaflet and farm-media
  uploads 50 MB; the ПРЗ register 32 MB). Between the limit and their cap they
  answer a 500, as they did at the old default. #3316.
- shpjs inflates a shapefile ZIP with no size cap, and so do the jszip passes
  `parseShapefileZip` makes before it. That is the same zip-bomb shape the
  KMZ reader now guards against. #3317.
- The web import modal still shows `failedReason` (English) and ignores
  `failedCode`. #3318.
- A chunked upload (no `Content-Length`) over the limit still gets a 500,
  because the `Content-Length` refusal cannot see it. #3319.
