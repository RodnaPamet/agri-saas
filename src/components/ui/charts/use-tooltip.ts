import { localPoint } from "@visx/event";
import {
  TooltipWithBounds,
  useTooltipInPortal,
  useTooltip as useVisxTooltip,
} from "@visx/tooltip";
import { bisector } from "d3-array";
import { useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { ChartTooltipSyncContext } from "./tooltip-sync";
import {
  ChartContext,
  ChartTooltipContext,
  Datum,
  Series,
  TimeSeriesDatum,
} from "./types";

const bisectDate = bisector<Datum, Date>((d) => new Date(d.date)).left;

export type TooltipOptions<T extends Datum> = {
  seriesId?: Series["id"];
  chartContext: ChartContext<T>;
  renderInPortal?: boolean;
  snapToX?: boolean;
  snapToY?: boolean;
  defaultIndex?: number;
  onHoverDateChange?: (date: Date | null) => void;
};

export function useTooltip<T extends Datum>({
  seriesId,
  chartContext,
  renderInPortal = false,
  snapToY = false,
  snapToX = true,
  defaultIndex,
  onHoverDateChange,
}: TooltipOptions<T>): ChartTooltipContext {
  const { series, data, xScale, yScale, margin } = chartContext;

  const tooltipSyncContext = useContext(ChartTooltipSyncContext);

  const visxTooltipInPortal = useTooltipInPortal({
    scroll: true,
    detectBounds: true,
    debounce: 200,
  });

  const defaultTooltipDatum =
    defaultIndex !== undefined ? data[defaultIndex] : undefined;

  const defaultTooltipData = useMemo(
    () =>
      defaultTooltipDatum !== undefined
        ? {
            tooltipData: defaultTooltipDatum,
            tooltipLeft: snapToX ? xScale(defaultTooltipDatum.date) : 0,
            // A series can have nothing at this date. yScale(undefined) is
            // NaN, which pins the tooltip to the top-left corner rather than
            // to the point the reader is pointing at.
            tooltipTop: snapToY
              ? yScale(
                  series
                    .find((s) => s.id === seriesId)!
                    .valueAccessor(defaultTooltipDatum) ?? 0,
                )
              : 0,
          }
        : undefined,
    [defaultTooltipDatum, snapToX, snapToY, xScale, yScale, series, seriesId],
  );

  const visxTooltip = useVisxTooltip<TimeSeriesDatum<T>>();
  // The result object is new every render; these two functions are not.
  const { showTooltip, hideTooltip } = visxTooltip;
  const { setTooltipDate } = tooltipSyncContext;
  const marginLeft = margin.left;

  // Throttle tooltip updates to animation frames to avoid excessive React
  // state updates on every mousemove event.
  const tooltipFrameRef = useRef<number | null>(null);
  const pendingTooltipRef = useRef<{
    tooltipData: TimeSeriesDatum<T>;
    tooltipLeft: number;
    tooltipTop: number;
  } | null>(null);

  const scheduleTooltipUpdate = useCallback(
    (next: {
      tooltipData: TimeSeriesDatum<T>;
      tooltipLeft: number;
      tooltipTop: number;
    }) => {
      pendingTooltipRef.current = next;

      if (tooltipFrameRef.current !== null) return;

      tooltipFrameRef.current = window.requestAnimationFrame(() => {
        tooltipFrameRef.current = null;
        const current = pendingTooltipRef.current;
        if (!current) return;
        showTooltip({
          tooltipData: current.tooltipData,
          tooltipLeft: current.tooltipLeft ?? 0,
          tooltipTop: current.tooltipTop,
        });
      });
    },
    [showTooltip],
  );

  useEffect(
    () => () => {
      if (tooltipFrameRef.current !== null) {
        window.cancelAnimationFrame(tooltipFrameRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (defaultTooltipData) {
      scheduleTooltipUpdate({
        tooltipData: defaultTooltipData.tooltipData,
        tooltipLeft: defaultTooltipData.tooltipLeft ?? 0,
        tooltipTop: defaultTooltipData.tooltipTop,
      });
    }
  }, [defaultTooltipData, scheduleTooltipUpdate]);

  // Sync w/ other charts within the same ChartTooltipSync context
  useEffect(() => {
    if (
      tooltipSyncContext.tooltipDate &&
      visxTooltip.tooltipData?.date.getTime() !==
        tooltipSyncContext.tooltipDate.getTime()
    ) {
      const d = data.find(
        (d) => d.date.getTime() === tooltipSyncContext.tooltipDate?.getTime(),
      );
      if (!d) return;

      scheduleTooltipUpdate({
        tooltipData: d,
        tooltipLeft: xScale(d.date) ?? 0,
        tooltipTop: snapToY
          ? yScale(series.find((s) => s.id === seriesId)!.valueAccessor(d) ?? 0)
          : 0,
      });
      onHoverDateChange?.(d.date);
    } else if (
      tooltipSyncContext.tooltipDate === null &&
      visxTooltip.tooltipData?.date
    ) {
      hideTooltip();
      onHoverDateChange?.(null);
    }
    // This effect ANSWERS a date another chart published, so it must not run
    // because the caller re-rendered with a new `onHoverDateChange`: until the
    // scheduled frame lands it would report the same date again. New `data`
    // renews both scales, and they are listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs on a published date, not on a new callback
  }, [
    tooltipSyncContext.tooltipDate,
    visxTooltip.tooltipData,
    snapToX,
    snapToY,
    xScale,
    yScale,
  ]);

  const handleTooltip = useCallback(
    (
      event:
        | React.TouchEvent<SVGRectElement>
        | React.MouseEvent<SVGRectElement>,
    ) => {
      const lp = localPoint(event) || { x: 0 };
      const x = lp.x - marginLeft;
      const x0 =
        "invert" in xScale
          ? xScale.invert(x)
          : (xScale.domain()[
              Math.round((x - xScale.step() * 0.75) / xScale.step())
            ] as Date | undefined);

      if (x0 === undefined) {
        // Pointer outside the chart's x-domain — fall back to the
        // default (if one was declared) or hide. No console logging
        // in the hot path.
        if (defaultTooltipData) showTooltip(defaultTooltipData);
        else hideTooltip();
        return;
      }
      if (data.length === 0) {
        hideTooltip();
        return;
      }
      const index = bisectDate(data, x0, 1);
      const d0 = data[index - 1];
      const d1 = data[index];
      let d = d0;
      if (d1?.date) {
        d =
          x0.valueOf() - d0.date.valueOf() > d1.date.valueOf() - x0.valueOf()
            ? d1
            : d0;
      }
      scheduleTooltipUpdate({
        tooltipData: d,
        tooltipLeft: snapToX ? xScale(d.date) ?? 0 : x,
        tooltipTop: snapToY
          ? yScale(series.find((s) => s.id === seriesId)!.valueAccessor(d) ?? 0)
          : 0,
      });

      setTooltipDate?.(d.date);
      onHoverDateChange?.(d.date);
    },
    [
      seriesId,
      data,
      xScale,
      yScale,
      series,
      defaultTooltipData,
      scheduleTooltipUpdate,
      setTooltipDate,
      showTooltip,
      hideTooltip,
      marginLeft,
      snapToX,
      snapToY,
      onHoverDateChange,
    ],
  );

  const TooltipWrapper = renderInPortal
    ? visxTooltipInPortal.TooltipInPortal
    : TooltipWithBounds;

  return {
    handleTooltip,
    TooltipWrapper,
    containerRef: visxTooltipInPortal.containerRef,
    ...visxTooltip,
    hideTooltip: () => {
      tooltipSyncContext.setTooltipDate?.(null);

      defaultTooltipData
        ? visxTooltip.showTooltip(defaultTooltipData)
        : visxTooltip.hideTooltip();
      onHoverDateChange?.(null);
    },
  };
}
