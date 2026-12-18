# 2026-12-18 — «Наклон на улица»: a street anywhere, and its slope

#3597. Owner request: search by street name worldwide and see the slope there
in % and degrees. Rulings: the grade ALONG the street; OpenStreetMap Nominatim
as the geocoder; on «Карта», phone and web together.

## Design

```
«Карта» → «Наклон на улица» dialog
  GET …/terrain/streets?q=          Nominatim /search (roads with a line only)
  GET …/terrain/streets/{osmId}/slope
        Nominatim /lookup (or the search's cached line)
        → densify every 10 m → GLO-30 bilinear height per point
          (COG windows read off AWS, float32 + predictor 3, nothing stored)
        → overall grade, steepest 100 m, climb/descent, profile, lines
```

## Decisions

- **Along the street, not the ground at a point.** The OSM line is what makes
  "how steep is this street" answerable; the steepest stretch is measured over
  100 m so one 30 m sample cannot make it. Checked on Baldwin Street, Dunedin
  (documented peak 34.8 %): 28.8 % overall and 32.8 % over the steepest 100 m.
- **GLO-30 is a surface model**, roofs and trees included, so a town street
  reads approximately — the card always says so, and `surfaceModel: true` is in
  the API so the phone does too.
- **Nominatim's usage policy is code**: one request a second for the whole
  deployment (Redis `SET NX PX` slot, in-process chain without Redis), a wait
  of at most 6 s then `429 GEOCODER_BUSY`, search on submit only, an
  identifying User-Agent, a week of caching, attribution shown.
- **«улица» / «ул.» is retried without the word**: measured, «улица Шипка,
  София» finds nothing while «Шипка, София» finds five streets.
- **The COG reader learned float32 with the floating-point predictor (3)**,
  which is how the GLO-30 tiles are stored, and caches headers per (fetch
  function, URL) so a street's tiles are not re-headed per read. Checked
  against Musala: 2,921 m read, 2,925 m published.
- **GLO-30 samples are PixelIsPoint** (GeoKey 1025 = 2): sample (0, 0) of
  N43_E024 is exactly 44°N 24°E.
- **A dialog from the «Карта» header**, because that page's list fills the
  viewport. No elevation profile chart: the chart platform plots against dates
  only, and a fake date axis would leak into its hover label.
