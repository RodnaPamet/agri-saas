'use client';

/**
 * «Ортофото» on the web map (#3630; owner, 2026-12-19): МЗХ's orthophoto
 * through our `/ortho/tiles` proxy and the physical blocks (ФБ) over it from
 * `/ortho/blocks`, as the phone's «Ортофотокарта» draws them — plus the
 * phone's select mode for a СЕУ pack (#3629): HOLD a ФБ to start, then a
 * click adds or removes one; selected blocks are filled in the action gold.
 *
 * A child of the `<Map>`: it reaches the map through `useMap()`, so
 * `MapCanvas` only mounts it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Layer, Source, useMap } from 'react-map-gl/maplibre';
import type { FeatureCollection, MultiPolygon, Polygon } from 'geojson';
import type { MapLayerMouseEvent, MapLayerTouchEvent } from 'maplibre-gl';

export interface FbBlock {
    id: string;
    geometry: Polygon | MultiPolygon;
}

export interface OrthoLayersProps {
    /** `/ortho/tiles/{z}/{x}/{y}`, the placeholders literal. */
    tileUrl: string;
    /** `/ortho/blocks` — asked with `?bbox=` for the view. */
    blocksUrl: string;
    attribution: string;
    /** The ФБ picked for a СЕУ pack. */
    selectedIds: readonly string[];
    /** In select mode a click adds or removes a ФБ. */
    selecting: boolean;
    onHold: (block: FbBlock) => void;
    onToggle: (block: FbBlock) => void;
    /** The blocks in view, for a search result to find the one under it. */
    onBlocks?: (blocks: FbBlock[]) => void;
}

/** ФБ are asked for only this close in — as the phone's 0.12° view. */
export const FB_MIN_ZOOM = 13;
/** As long as the phone's `UILongPressGestureRecognizer` waits. */
export const HOLD_MS = 500;
const HOLD_SLOP_PX = 8;
const FETCH_DEBOUNCE_MS = 350;

const EMPTY: FeatureCollection<Polygon | MultiPolygon, { id: string }> = { type: 'FeatureCollection', features: [] };

export function OrthoLayers({
    tileUrl, blocksUrl, attribution, selectedIds, selecting, onHold, onToggle, onBlocks,
}: OrthoLayersProps) {
    const { current: mapRef } = useMap();
    const [data, setData] = useState(EMPTY);
    const abort = useRef<AbortController | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const hold = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
    const held = useRef(false);

    const fetchBlocks = useCallback(() => {
        const map = mapRef?.getMap();
        if (!map) return;
        if (map.getZoom() < FB_MIN_ZOOM) {
            setData((prev) => (prev.features.length ? EMPTY : prev));
            return;
        }
        const b = map.getBounds();
        abort.current?.abort();
        const controller = new AbortController();
        abort.current = controller;
        const bbox = `${b.getWest()},${b.getSouth()},${b.getEast()},${b.getNorth()}`;
        fetch(`${blocksUrl}?bbox=${encodeURIComponent(bbox)}`, { signal: controller.signal })
            .then((r) => (r.ok ? r.json() : null))
            .then((json: unknown) => {
                const fc = json as FeatureCollection<Polygon | MultiPolygon, { id: string }> | null;
                if (!fc || fc.type !== 'FeatureCollection' || !Array.isArray(fc.features)) return;
                setData(fc);
            })
            .catch(() => {
                /* aborted, or offline: keep the last-good blocks */
            });
    }, [mapRef, blocksUrl]);

    // Fetch on mount and after each settled move; stop on unmount.
    useEffect(() => {
        const map = mapRef?.getMap();
        if (!map) return;
        const onMoveEnd = () => {
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(fetchBlocks, FETCH_DEBOUNCE_MS);
        };
        // eslint-disable-next-line react-hooks/set-state-in-effect -- the first read for the view (bounded, no loop)
        fetchBlocks();
        map.on('moveend', onMoveEnd);
        return () => {
            map.off('moveend', onMoveEnd);
            if (timer.current) clearTimeout(timer.current);
            abort.current?.abort();
        };
    }, [mapRef, fetchBlocks]);

    useEffect(() => {
        onBlocks?.(data.features.map((f) => ({ id: f.properties.id, geometry: f.geometry })));
    }, [data, onBlocks]);

    // Hold to start; a click in select mode toggles. Layer-scoped events, so
    // the parcels' own click handling is untouched.
    useEffect(() => {
        const map = mapRef?.getMap();
        if (!map) return;
        const blockOf = (e: MapLayerMouseEvent | MapLayerTouchEvent): FbBlock | null => {
            const f = e.features?.[0];
            if (!f || typeof f.properties?.id !== 'string') return null;
            return { id: f.properties.id, geometry: f.geometry as Polygon | MultiPolygon };
        };
        const cancel = () => {
            if (hold.current) clearTimeout(hold.current.timer);
            hold.current = null;
        };
        const start = (e: MapLayerMouseEvent | MapLayerTouchEvent) => {
            const block = blockOf(e);
            if (!block) return;
            cancel();
            held.current = false;
            hold.current = {
                x: e.point.x,
                y: e.point.y,
                timer: setTimeout(() => {
                    held.current = true;
                    hold.current = null;
                    onHold(block);
                }, HOLD_MS),
            };
        };
        const move = (e: { point: { x: number; y: number } }) => {
            const h = hold.current;
            if (h && Math.hypot(e.point.x - h.x, e.point.y - h.y) > HOLD_SLOP_PX) cancel();
        };
        const click = (e: MapLayerMouseEvent) => {
            // The click that ends a hold is the hold, not a toggle.
            if (held.current) {
                held.current = false;
                return;
            }
            if (!selecting) return;
            const block = blockOf(e);
            if (block) onToggle(block);
        };
        map.on('mousedown', 'fb-fill', start);
        map.on('touchstart', 'fb-fill', start);
        map.on('mousemove', move);
        map.on('touchmove', move);
        map.on('mouseup', cancel);
        map.on('touchend', cancel);
        map.on('dragstart', cancel);
        map.on('click', 'fb-fill', click);
        return () => {
            cancel();
            map.off('mousedown', 'fb-fill', start);
            map.off('touchstart', 'fb-fill', start);
            map.off('mousemove', move);
            map.off('touchmove', move);
            map.off('mouseup', cancel);
            map.off('touchend', cancel);
            map.off('dragstart', cancel);
            map.off('click', 'fb-fill', click);
        };
    }, [mapRef, selecting, onHold, onToggle]);

    const selected = ['in', ['get', 'id'], ['literal', [...selectedIds]]];
    return (
        <>
            <Source id="ortho-photo" type="raster" tiles={[tileUrl]} tileSize={256} minzoom={10} maxzoom={19} attribution={attribution}>
                <Layer id="ortho-photo-raster" type="raster" />
            </Source>
            <Source id="fb-blocks" type="geojson" data={data}>
                {/* Near-transparent rather than none, so a click lands on it. */}
                <Layer
                    id="fb-fill"
                    type="fill"
                    paint={{
                        'fill-color': '#e0a730',
                        'fill-opacity': ['case', selected as never, 0.35, 0.01] as never,
                    }}
                />
                <Layer
                    id="fb-line"
                    type="line"
                    paint={{
                        'line-color': ['case', selected as never, '#e0a730', '#f5f0e1'] as never,
                        'line-width': ['case', selected as never, 2.5, 1] as never,
                        'line-opacity': 0.9,
                    }}
                />
            </Source>
        </>
    );
}
