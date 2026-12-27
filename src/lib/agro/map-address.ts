/**
 * What a block's map shows, in its page address (#3903): `?layer=ndvi&day=2026-06-14`.
 *
 * Read by the page and written by the assistant («покажи NDVI на Север от
 * 14 юни»), so both sides take the names from here. A value that is not one of
 * them, or a day that has not come, is as if it were not there.
 *
 * @module lib/agro/map-address
 */
import { VEGETATION_INDICES, type VegetationIndex } from './vegetation-indices';

/** `soil` stands in an index's place; the other two are drawn beside either. */
export const MAP_LAYERS = ['ndvi', 'ndmi', 'ndre', 'gndvi', 'evi', 'soil', 'cadastre', 'orthophoto'] as const;
export type MapLayer = (typeof MAP_LAYERS)[number];

/** The satellite ones, which are the only ones with a day. */
export const isIndexLayer = (layer: string | null | undefined): layer is VegetationIndex =>
    VEGETATION_INDICES.some((index) => index.id === layer);

export interface MapAddress {
    readonly layer: MapLayer | null;
    /** UTC midnight, as the map's date picker keeps it. */
    readonly day: Date | null;
}

function dayOf(said: string | null, today: Date): Date | null {
    if (said === null || !/^\d{4}-\d{2}-\d{2}$/.test(said)) return null;
    const day = new Date(`${said}T00:00:00.000Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== said) return null;
    return day > today ? null : day;
}

export function readMapAddress(query: Pick<URLSearchParams, 'get'>, today: Date = new Date()): MapAddress {
    const said = query.get('layer');
    const layer = MAP_LAYERS.find((known) => known === said) ?? null;
    return { layer, day: isIndexLayer(layer) ? dayOf(query.get('day'), today) : null };
}
