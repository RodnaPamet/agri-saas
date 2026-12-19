/**
 * Which ДЗЕС 8б landscape feature a woody patch is (#3575, roadmap step 5).
 *
 * Pure: the patches come from `canopyPatchesSql` (canopy of 2 m or more,
 * crowns a pixel apart merged, clipped to the parcel plus 5 m), the
 * thresholds from `DZES8_FEATURES`, read from the orders. Everything here is
 * a SUGGESTION the farmer confirms or deletes — the orders define the
 * features, not how to see them from above, so the shape rules below are this
 * module's reading and say so.
 *
 *   - Over 0.3 ha is woodland, not a tree group (ДЗЕС 8: a group is up to
 *     0.3 ha). Left out, and its area reported.
 *   - A patch whose crown is under 4 m across is not a tree ДЗЕС 8 counts
 *     (single trees and rows: crown of 4 m or more). Left out as noise.
 *   - A row of SEPARATE crowns, each within 5 m of the next (ДЗЕС 8's row
 *     gap), is a tree row when there are three or more and together they are
 *     long and narrow.
 *   - A continuous long, narrow patch, 1–15 m wide, is a hedge or woody strip
 *     («жив плет или обрасла с дървесна растителност ивица»).
 *   - Otherwise a compact patch is a single tree up to ~20 m across, a tree
 *     group above that.
 *
 * Then only what is worth a farmer's tap is SUGGESTED (owner 2026-12-19: "so
 * many rows are not practical — leave out single trees and very small
 * patches, keep medium and large"): no single trees, and nothing under
 * `SUGGEST_MIN_AREA_M2` of canopy (`worthSuggesting`, applied by the scan and
 * the list). The classification above is unchanged — a single tree is still
 * a single tree — it is just not put on the list.
 */
import { DZES8_FEATURES } from './bg-land-rules';

/**
 * The canopy kinds this module classifies, plus `LOW_SCRUB` (#3584), which
 * the NDVI sweep suggests (`usecases/low-scrub.ts`) and this classifier never
 * produces.
 */
export type LandscapeKind = 'SINGLE_TREE' | 'TREE_ROW' | 'TREE_GROUP' | 'HEDGEROW' | 'LOW_SCRUB' | 'GREEN_PART';

export interface CanopyPatch {
    cluster: number;
    geojson: string;
    areaM2: number;
    lengthM: number;
    widthM: number;
    maxHeightM: number;
    lon: number;
    lat: number;
    clusterMembers: number;
    clusterGeojson: string;
    clusterAreaM2: number;
    clusterLengthM: number;
    clusterWidthM: number;
}

export interface DetectedFeature {
    kind: LandscapeKind;
    geojson: string;
    areaM2: number;
    lengthM: number;
    widthM: number;
    maxHeightM: number;
    lon: number;
    lat: number;
}

/** A single tree up to this crown diameter; a tree group above it. */
export const SINGLE_TREE_MAX_CROWN_M = 20;
/** Long and narrow: the long side at least this many times the short one. */
export const ELONGATION = 3;
/** Fewest separate crowns that make a row. */
export const ROW_MIN_CROWNS = 3;

/** Least canopy a suggestion covers (owner 2026-12-19). */
export const SUGGEST_MIN_AREA_M2 = 200;

/**
 * Whether a detected feature is put on the farmer's list. Also applied when
 * the list is READ, so suggestions written before the rule stop showing
 * without a rescan; a feature the farmer CONFIRMED is always shown.
 */
export function worthSuggesting(f: { kind: LandscapeKind; areaM2: number }): boolean {
    return f.kind !== 'SINGLE_TREE' && f.areaM2 >= SUGGEST_MIN_AREA_M2;
}

const crownDiameter = (areaM2: number) => 2 * Math.sqrt(areaM2 / Math.PI);
const woodlandM2 = DZES8_FEATURES.treeGroupMaxHa * 10_000;
const [hedgeMinM, hedgeMaxM] = DZES8_FEATURES.hedgerowWidthM;

export interface Classified {
    features: DetectedFeature[];
    /** Woodland over 0.3 ha, left out — not a ДЗЕС 8 feature. */
    woodlandM2: number;
    /** Patches too small to be a counted tree. */
    noise: number;
}

export function classifyCanopyPatches(patches: readonly CanopyPatch[]): Classified {
    const features: DetectedFeature[] = [];
    let woodland = 0;
    let noise = 0;
    const rowsDone = new Set<number>();

    for (const p of patches) {
        if (p.areaM2 > woodlandM2) {
            woodland += p.areaM2;
            continue;
        }
        if (crownDiameter(p.areaM2) < DZES8_FEATURES.singleTreeMinCrownM) {
            noise++;
            continue;
        }

        // Separate crowns in a line: one tree row for the whole cluster.
        const isRow =
            p.clusterMembers >= ROW_MIN_CROWNS
            && p.clusterLengthM >= ELONGATION * p.clusterWidthM
            && p.clusterWidthM <= hedgeMaxM
            && p.clusterAreaM2 <= woodlandM2;
        if (isRow) {
            if (rowsDone.has(p.cluster)) continue;
            rowsDone.add(p.cluster);
            const members = patches.filter((q) => q.cluster === p.cluster);
            features.push({
                kind: 'TREE_ROW',
                geojson: p.clusterGeojson,
                areaM2: p.clusterAreaM2,
                lengthM: p.clusterLengthM,
                widthM: p.clusterWidthM,
                maxHeightM: Math.max(...members.map((q) => q.maxHeightM)),
                lon: p.lon,
                lat: p.lat,
            });
            continue;
        }

        const strip = p.lengthM >= ELONGATION * p.widthM && p.widthM >= hedgeMinM && p.widthM <= hedgeMaxM;
        const kind: LandscapeKind = strip
            ? 'HEDGEROW'
            : crownDiameter(p.areaM2) <= SINGLE_TREE_MAX_CROWN_M ? 'SINGLE_TREE' : 'TREE_GROUP';
        features.push({
            kind,
            geojson: p.geojson,
            areaM2: p.areaM2,
            lengthM: p.lengthM,
            widthM: p.widthM,
            maxHeightM: p.maxHeightM,
            lon: p.lon,
            lat: p.lat,
        });
    }
    return { features, woodlandM2: woodland, noise };
}
