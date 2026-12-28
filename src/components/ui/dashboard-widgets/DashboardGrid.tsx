"use client";

/**
 * Epic 41 — `<DashboardGrid>` interactive composition layer.
 *
 * Wraps `react-grid-layout`'s `GridLayout` + `useContainerWidth` with
 * our own contract:
 *
 *   - Takes typed widget rows (`OrgDashboardWidgetDto`-shaped) and a
 *     `renderWidget` callback. The grid owns LAYOUT only — what's
 *     rendered inside each tile is the caller's concern, so the
 *     dispatcher from backend `(type, chartType, config)` to a
 *     `<ChartRenderer>` lives in the page (prompt 5), not here.
 *
 *   - On drag-stop / resize-stop, computes the diff between the new
 *     layout and the widget rows it received, and fires
 *     `onLayoutChange(changes)` with ONLY the rows whose `(x, y, w, h)`
 *     actually moved. The parent persists each via PATCH; the grid
 *     never talks to the API directly.
 *
 *   - Drag state is local to RGL during a gesture; the persisted
 *     layout is the prop coming in from the parent. The grid never
 *     mutates its own layout off-prop — every move round-trips through
 *     `onLayoutChange` → parent state → re-render. Single source of
 *     truth = the backend.
 *
 *   - Editable mode is an explicit prop; when `editable={false}`,
 *     drag + resize are disabled and the resize handles on the
 *     children are visually neutral (Epic 41 prompt 2's wrapper
 *     already opts out of the handle when `showResizeHandle=false`,
 *     and consumers should set that based on the same flag).
 *
 * CSS imports:
 *
 *   - `react-grid-layout/css/styles.css`  — placement / transitions
 *   - `react-resizable/css/styles.css`    — handle visuals
 *
 * Both are imported as side-effects. Next.js bundles them via the
 * normal global-CSS pipeline; importing here keeps the dependency
 * boundary local to the component.
 */

import GridLayout, {
    useContainerWidth,
    verticalCompactor,
    type GridLayoutProps,
    type Layout,
    type LayoutItem,
    type ResizeHandleAxis,
} from 'react-grid-layout';
import { useMemo, type ReactNode, type Ref } from 'react';
import 'react-grid-layout/css/styles.css';
import 'react-resizable/css/styles.css';

// ─── Public types ───────────────────────────────────────────────────

/**
 * The minimum widget shape the grid needs to render. The
 * OrgDashboardWidgetDto from prompt 1 satisfies this — adapter
 * patterns in the page layer hand DTOs straight in.
 */
export interface DashboardGridWidget {
    id: string;
    position: { x: number; y: number };
    size: { w: number; h: number };
    enabled?: boolean;
}

/** A single widget's new layout after a drag or resize. */
export interface WidgetLayoutChange {
    id: string;
    position: { x: number; y: number };
    size: { w: number; h: number };
}

export interface DashboardGridProps<T extends DashboardGridWidget> {
    widgets: ReadonlyArray<T>;
    /**
     * Render the contents of one grid tile. The grid wraps the
     * returned node in a positioned `<div>`; the callback should
     * NOT add its own absolute positioning.
     */
    renderWidget: (widget: T) => ReactNode;
    /**
     * Fires after a drag or resize ends with the diffed set of
     * widgets whose `(x, y, w, h)` changed. Empty array fires when
     * the user drags an item back to its origin — callers can
     * short-circuit a no-op PATCH cycle on `changes.length === 0`.
     */
    onLayoutChange?: (changes: WidgetLayoutChange[]) => void;
    /** When `false` (default), drag + resize are disabled. */
    editable?: boolean;
    /** Pixel height of one grid row. Default 64. */
    rowHeight?: number;
    /** Number of columns in the grid. Default 12. */
    cols?: number;
    /** Margin between items `[x, y]` in px. Default `[12, 12]`. */
    margin?: [number, number];
    /**
     * Optional CSS selector RGL uses to restrict drag origins. When
     * unset, the entire tile is draggable. Useful when the consumer
     * wants drag to fire only from the widget header, leaving
     * chart-tooltip hover unhooked.
     */
    draggableHandle?: string;
    className?: string;
}

// ─── Internal helpers ───────────────────────────────────────────────

/**
 * Project a widget row into RGL's `Layout` item shape. The grid
 * preserves the widget's position + size exactly; clamping happens
 * on the backend via Zod.
 */
function widgetToLayoutItem<T extends DashboardGridWidget>(
    widget: T,
    editable: boolean,
): LayoutItem {
    return {
        i: widget.id,
        x: widget.position.x,
        y: widget.position.y,
        w: widget.size.w,
        h: widget.size.h,
        // RGL never drags or resizes a `static` item. We hoist the
        // editable flag here so a global toggle works without
        // re-cloning every widget tile.
        static: !editable,
    };
}

/**
 * Diff a fresh RGL layout against the prop widgets and emit a
 * change record only for entries whose `(x, y, w, h)` actually
 * moved. RGL hands `onLayoutChange` the WHOLE layout, and calls it
 * after a prop change (a tile added or removed, edit mode toggled) as
 * well as after a gesture, so we never PATCH the entire dashboard.
 */
function diffLayoutChanges<T extends DashboardGridWidget>(
    layout: Layout,
    widgets: ReadonlyArray<T>,
): WidgetLayoutChange[] {
    const byId = new Map(widgets.map((w) => [w.id, w]));
    const changes: WidgetLayoutChange[] = [];
    for (const item of layout) {
        const original = byId.get(item.i);
        if (!original) continue;
        if (
            item.x === original.position.x &&
            item.y === original.position.y &&
            item.w === original.size.w &&
            item.h === original.size.h
        ) {
            continue;
        }
        changes.push({
            id: item.i,
            position: { x: item.x, y: item.y },
            size: { w: item.w, h: item.h },
        });
    }
    return changes;
}

/**
 * Grid width used until the container has been measured: on the server,
 * in the first client render, inside a hidden parent and in jsdom.
 */
const FALLBACK_WIDTH = 1280;

/**
 * Tile placement while the width is unknown. RGL places tiles in pixels,
 * which would be wrong for every container that is not `FALLBACK_WIDTH`
 * wide. Shares of the width put them (within a gap's width) where the
 * measured layout will, so the first measurement does not move the page.
 */
const unmeasuredPosition: GridLayoutProps['positionStrategy'] = {
    type: 'transform',
    scale: 1,
    calcStyle: ({ left, top, width, height }) => ({
        position: 'absolute',
        // A percentage in `translate` is a share of the tile's own width.
        transform: `translate(${(left / width) * 100}%, ${top}px)`,
        width: `${(width / FALLBACK_WIDTH) * 100}%`,
        height: `${height}px`,
    }),
};

/**
 * The resize handle, for the pointer only. RGL's own default is a focusable
 * slider with an English label ("Resize southeast"), which it gives no way
 * to translate.
 */
function renderResizeHandle(axis: ResizeHandleAxis, ref: Ref<HTMLElement>) {
    return (
        <span
            ref={ref}
            className={`react-resizable-handle react-resizable-handle-${axis}`}
        />
    );
}

// ─── Component ──────────────────────────────────────────────────────

export function DashboardGrid<T extends DashboardGridWidget>(
    props: DashboardGridProps<T>,
) {
    const {
        widgets,
        renderWidget,
        onLayoutChange,
        editable = false,
        rowHeight = 64,
        cols = 12,
        margin = [12, 12],
        draggableHandle,
        className,
    } = props;

    const visibleWidgets = useMemo(
        () => widgets.filter((w) => w.enabled !== false),
        [widgets],
    );

    const layout = useMemo<Layout>(
        () => visibleWidgets.map((w) => widgetToLayoutItem(w, editable)),
        [visibleWidgets, editable],
    );

    const { width: measuredWidth, containerRef } = useContainerWidth({
        initialWidth: 0,
    });
    const isMeasured = measuredWidth > 0;

    return (
        <GridLayout
            innerRef={containerRef}
            width={isMeasured ? measuredWidth : FALLBACK_WIDTH}
            positionStrategy={isMeasured ? undefined : unmeasuredPosition}
            className={[
                'dashboard-grid',
                editable ? 'dashboard-grid--editable' : 'dashboard-grid--locked',
                className ?? '',
            ]
                .filter(Boolean)
                .join(' ')}
            layout={layout}
            gridConfig={{ cols, rowHeight, margin }}
            dragConfig={{
                enabled: editable,
                handle: draggableHandle,
                // The tile follows the pointer from the first pixel.
                threshold: 0,
            }}
            resizeConfig={{
                enabled: editable,
                handleComponent: renderResizeHandle,
            }}
            // Vertical compaction (RGL's default) is what users expect —
            // a removed widget closes the gap above. Setting it explicitly
            // so a future RGL-default change doesn't silently shift our UX.
            compactor={verticalCompactor}
            onLayoutChange={(newLayout) => {
                // RGL also moves locked tiles apart when stored rows
                // overlap; that is not an edit, so it is not reported.
                if (!editable) return;
                const changes = diffLayoutChanges(newLayout, visibleWidgets);
                if (changes.length === 0) return;
                onLayoutChange?.(changes);
            }}
        >
            {visibleWidgets.map((widget) => (
                <div key={widget.id} data-widget-id={widget.id}>
                    {renderWidget(widget)}
                </div>
            ))}
        </GridLayout>
    );
}
