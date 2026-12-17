# 2026-12-17 — «Почва»: the textbook topics and the subject groups

Owner, 2026-12-17: add «Почвознание» to the soil knowledge page — not the
whole book — and make the page "easily browsable into sections of subject
matter". Rulings: Agrent's own summaries with the book credited (it is
copyrighted); farmer-practical depth; the assistant answers from them too.

## Design

```
soil-guide.ts            ids (display order), 8 groups, sources, views
  └─ soil-guide-textbook.ts   23 topics from the book, {bg, en}
        │
        ├── /t/{slug}/knowledge/soil      index by group → topics; group sections
        ├── GET …/knowledge/soil-guide    { sections (flat, complete), groups }
        └── soil_guide tool               one topic per call, 30 topics
```

Groups: Какво е почвата · Състав и почвен живот · Химични свойства ·
Физични свойства · Плодородие и торене · Почвите на България · Опазване ·
Оценка на земята. The seven earlier topics are folded into them unchanged.

## Files

| file | role |
|---|---|
| `src/lib/knowledge/soil-guide-textbook.ts` | the 23 book topics |
| `src/lib/knowledge/soil-guide.ts` | ids in display order, groups, the `textbook` source kind, `soilGuideGroups` |
| `src/app-layer/usecases/knowledge.ts` | `getSoilGuideGroups` |
| `src/app/api/t/[tenantSlug]/knowledge/soil-guide/route.ts` | adds `groups` beside `sections` |
| `src/app/t/[tenantSlug]/(app)/knowledge/soil/page.tsx` | grouped index and sections |
| `src/lib/openapi/paths/knowledge.paths.ts` | `SoilGroup`, `group`, `textbook` |
| `src/app-layer/ai/assistant/tools.ts` | the tool's topic list |

## Decisions

- **Copyright.** © the authors and Интелексперт-94; Agrent is commercial and
  this repository public. Every sentence is ours; the facts (classes,
  thresholds, areas, which soil needs what) are restated, nothing is quoted,
  and no table or figure is reproduced. The source link is the book's Google
  Books catalogue page by ISBN — never a copy. The book's area figures are
  2015 numbers and each such point says "according to the textbook".
- **Depth.** Mineralogy, weathering chemistry, micromorphology and the rarer
  soil classes are left out; the eight main farmed soils of Bulgaria each get a
  topic.
- **`sections` stays flat and complete** in the API; `groups` rides beside
  it. The phone that predates the groups keeps showing every topic.
- **Nothing collapsed on the web page.** An anchor into a closed `<details>`
  is not reliably opened, and find-in-page must see every topic; the grouped
  index at the top and a way back after each group do the browsing.
- **No pesticide rates**, as before: the dose/PHI guard runs over every string.
