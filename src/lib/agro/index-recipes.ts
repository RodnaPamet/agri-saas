/**
 * Vegetation-index display recipes — the colour window and ramp for each
 * index's map layer, as PURE DATA. `src/lib/imagery/index-tiles.ts` paints
 * tiles with them; the band math is `INDEX_BANDS` in
 * `src/lib/imagery/index-composite.ts` (Earth Engine read these until #3523).
 *
 * WHY the window is pinned: the display `min`/`max` is the difference between
 * a legible overlay and a flat one. Moisture indices (e.g. NDMI) go NEGATIVE
 * over dry/bare or stressed fields, so a `min: 0` window clamps every such
 * pixel to the single low-end colour — the field renders as one flat block
 * for every date. (This exact bug shipped for the now-removed McFeeters NDWI
 * overlay on 2026-07-02: negative over all land, `min: 0`, uniform brown.)
 * `tests/guards/vegetation-index-recipes.test.ts` ratchets that each window
 * contains the index's real crop-value range, so a clamped range can never
 * ship again.
 */
import type { VegetationIndex } from '@/lib/agro/vegetation-indices';

export interface IndexRecipe {
    /** Display window — MUST span the index's crop-value range. */
    min: number;
    max: number;
    /** Colour ramp (low → high). */
    palette: string[];
}

export const INDEX_RECIPES: Record<VegetationIndex, IndexRecipe> = {
    // NDVI = (NIR − Red)/(NIR + Red) — canopy vigour. Positive over crops
    // (bare soil ~0.15 → dense canopy ~0.85). RdYlGn.
    ndvi: {
        min: 0,
        max: 0.8,
        palette: [
            '#a50026', '#d73027', '#f46d43', '#fdae61', '#fee08b',
            '#d9ef8b', '#a6d96a', '#66bd63', '#1a9850', '#006837',
        ],
    },
    // NDMI = (NIR − SWIR1)/(NIR + SWIR1) — canopy/soil moisture (Gao). The
    // agriculture moisture index: it VARIES across a crop field (~ −0.2
    // dry/bare → ~ +0.4 well-watered canopy) and can be negative under water
    // stress, so the window MUST include negatives or the field clamps to one
    // colour. B8 NIR, B11 SWIR-1 (read at its own 20 m). RdYlBu.
    ndmi: {
        min: -0.3,
        max: 0.5,
        palette: [
            '#a50026', '#d73027', '#f46d43', '#fdae61', '#fee090',
            '#e0f3f8', '#abd9e9', '#74add1', '#4575b4', '#313695',
        ],
    },
    // NDRE = (NIR − RedEdge)/(NIR + RedEdge) — red-edge chlorophyll. Positive
    // over crops (~0.05 sparse → ~0.45 dense), saturates lower than NDVI.
    // PRGn.
    ndre: {
        min: 0,
        max: 0.5,
        palette: [
            '#762a83', '#9970ab', '#c2a5cf', '#e7d4e8', '#f7f7f7',
            '#d9f0d3', '#a6dba0', '#5aae61', '#1b7837', '#00441b',
        ],
    },
    // GNDVI = (NIR − Green)/(NIR + Green) — green-band chlorophyll. Positive
    // over crops (~0.2 → ~0.7). YlGn.
    gndvi: {
        min: 0,
        max: 0.8,
        palette: [
            '#ffffe5', '#f7fcb9', '#d9f0a3', '#addd8e', '#78c679',
            '#41ab5d', '#238443', '#006837', '#004529', '#00341f',
        ],
    },
    // EVI = 2.5·((NIR − Red)/(NIR + 6·Red − 7.5·Blue + 1)) — enhanced VI,
    // atmosphere/soil corrected. Positive over crops (~0.1 → ~0.6). Viridis.
    evi: {
        min: 0,
        max: 0.8,
        palette: [
            '#440154', '#472d7b', '#3b528b', '#2c728e', '#21918c',
            '#28ae80', '#5ec962', '#addc30', '#c8e020', '#fde725',
        ],
    },
};
