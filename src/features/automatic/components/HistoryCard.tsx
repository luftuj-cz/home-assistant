import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { AutomaticSample, Room } from "@luftuj/features/automatic/api";
import { useAutomaticSamples, useParameters, useRooms } from "@luftuj/features/automatic/hooks";
import {
  CO2_AXIS_MIN_PPM,
  co2YMax,
  type Domain,
  type Point,
  polylinePoints,
  scaleX,
  scaleY,
  splitAtGaps,
  yTicks,
} from "@luftuj/features/automatic/utils/chart";
import { Alert } from "@luftuj/shared/ui/alert";
import { Card, CardContent, CardHeader } from "@luftuj/shared/ui/card";
import { EmptyState } from "@luftuj/shared/ui/empty-state";
import { ToggleGroup } from "@luftuj/shared/ui/toggle-group";

type Series = "actual" | "filtered";

const WINDOW_HOURS = [0.5, 2, 24, 168] as const;
const DEFAULT_WINDOW_HOURS = 2;

/**
 * Drawn 1:1 in CSS pixels at the width the card gives it, so labels stay readable on a phone. The minimum is also
 * what is drawn before the width is measured. Sizes as in the Algo CO2 simulator.
 */
const MIN_VIEW_W = 240;
const MARGIN = { left: 44, right: 8, top: 10 };
const CO2_PLOT_H = 200;
const CO2_BOTTOM = 8;
const POWER_PLOT_H = 56;
const POWER_BOTTOM = 22;
const POWER_TICKS = [0, 5, 10];
const X_FRACTIONS = [0, 0.25, 0.5, 0.75, 1];
const NARROW_X_FRACTIONS = [0, 0.5, 1];
/** Five clock labels need about this much plot width not to touch. */
const NARROW_PLOT_W = 320;
const LABEL_SIZE = 11;

/** The categorical palette of the schedule's modes; warning and destructive are left to TH1 and TH2. */
const ROOM_COLORS = 8;
const TH1_COLOR = "var(--warning)";
const TH2_COLOR = "var(--destructive)";
const POWER_COLOR = "var(--muted-foreground)";

interface ChartRoom {
  id: string;
  name: string;
  color: string;
}

function roomColor(index: number): string {
  return `var(--mode-${(index % ROOM_COLORS) + 1})`;
}

function plotWidth(viewW: number): number {
  return viewW - MARGIN.left - MARGIN.right;
}

function xFractions(plotW: number): readonly number[] {
  return plotW < NARROW_PLOT_W ? NARROW_X_FRACTIONS : X_FRACTIONS;
}

/** The card's width in px, followed as it resizes. */
function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

/** The rooms in the samples, in the order of the Rooms card; a room deleted since is named by its id. */
function chartRooms(samples: readonly AutomaticSample[], rooms: readonly Room[]): ChartRoom[] {
  const seen = new Set<string>();
  for (const sample of samples) for (const id of Object.keys(sample.rooms)) seen.add(id);
  const known = rooms.filter((room) => seen.has(String(room.id)));
  const unknown = [...seen].filter((id) => !rooms.some((room) => String(room.id) === id)).sort();
  return [
    ...known.map((room) => ({ id: String(room.id), name: room.name })),
    ...unknown.map((id) => ({ id, name: `#${id}` })),
  ].map((room, index) => ({ ...room, color: roomColor(index) }));
}

function roomPoints(samples: readonly AutomaticSample[], roomId: string, series: Series): Point[] {
  return samples.flatMap((sample) => {
    const value = sample.rooms[roomId]?.[series === "filtered" ? 1 : 0];
    return value === null || value === undefined ? [] : [{ x: sample.at, y: value }];
  });
}

function VerticalGrid({ plotW, plotH }: Readonly<{ plotW: number; plotH: number }>) {
  return xFractions(plotW).map((fraction) => (
    <line
      key={fraction}
      x1={fraction * plotW}
      x2={fraction * plotW}
      y1={0}
      y2={plotH}
      stroke="var(--border)"
      strokeWidth={1}
      vectorEffect="non-scaling-stroke"
    />
  ));
}

function HorizontalGrid({
  ticks,
  domain,
  plotW,
  plotH,
}: Readonly<{ ticks: readonly number[]; domain: Domain; plotW: number; plotH: number }>) {
  return ticks.map((tick) => {
    const y = scaleY(tick, domain, plotH);
    return (
      <g key={tick}>
        <line
          x1={0}
          x2={plotW}
          y1={y}
          y2={y}
          stroke="var(--border)"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
        <text
          x={-6}
          y={y + LABEL_SIZE / 3}
          textAnchor="end"
          fontSize={LABEL_SIZE}
          fill="var(--muted-foreground)"
        >
          {tick}
        </text>
      </g>
    );
  });
}

function Lines({
  points,
  maxGap,
  domain,
  size,
  color,
  clipPath,
}: Readonly<{
  points: readonly Point[];
  maxGap: number;
  domain: Domain;
  size: { w: number; h: number };
  color: string;
  clipPath?: string;
}>) {
  return splitAtGaps(points, maxGap).map((segment) => (
    <polyline
      key={segment[0]?.x}
      clipPath={clipPath}
      points={polylinePoints(segment, domain, size)}
      fill="none"
      stroke={color}
      strokeWidth={1.5}
      strokeLinejoin="round"
      vectorEffect="non-scaling-stroke"
    />
  ));
}

interface ChartProps {
  viewW: number;
  domain: Domain;
  samples: readonly AutomaticSample[];
  maxGap: number;
}

function Co2Chart({
  viewW,
  domain,
  samples,
  maxGap,
  rooms,
  series,
  th1,
  th2,
}: Readonly<
  ChartProps & {
    rooms: readonly ChartRoom[];
    series: Series;
    th1: number | null;
    th2: number | null;
  }
>) {
  const { t } = useTranslation();
  const plotW = plotWidth(viewW);
  const size = { w: plotW, h: CO2_PLOT_H };
  const clipId = useId();
  const viewH = MARGIN.top + CO2_PLOT_H + CO2_BOTTOM;
  const thresholds = [
    { label: "TH1", value: th1, color: TH1_COLOR },
    { label: "TH2", value: th2, color: TH2_COLOR },
  ].filter(
    (threshold): threshold is { label: string; value: number; color: string } =>
      threshold.value !== null && threshold.value >= domain.y0 && threshold.value <= domain.y1,
  );

  return (
    <svg
      viewBox={`0 0 ${viewW} ${viewH}`}
      width={viewW}
      height={viewH}
      role="img"
      aria-label={t("automatic.history.co2Aria")}
      className="block"
    >
      <defs>
        <clipPath id={clipId}>
          <rect x={0} y={0} width={plotW} height={CO2_PLOT_H} />
        </clipPath>
      </defs>
      <g transform={`translate(${MARGIN.left} ${MARGIN.top})`}>
        <VerticalGrid plotW={plotW} plotH={CO2_PLOT_H} />
        <HorizontalGrid
          ticks={yTicks(domain.y0, domain.y1)}
          domain={domain}
          plotW={plotW}
          plotH={CO2_PLOT_H}
        />
        {rooms.map((room) => (
          <Lines
            key={room.id}
            points={roomPoints(samples, room.id, series)}
            maxGap={maxGap}
            domain={domain}
            size={size}
            color={room.color}
            clipPath={`url(#${clipId})`}
          />
        ))}
        {thresholds.map((threshold) => {
          const y = scaleY(threshold.value, domain, CO2_PLOT_H);
          return (
            <g key={threshold.label}>
              <line
                x1={0}
                x2={plotW}
                y1={y}
                y2={y}
                stroke={threshold.color}
                strokeWidth={1.5}
                strokeDasharray="6 4"
                vectorEffect="non-scaling-stroke"
              />
              <text
                x={plotW - 4}
                y={y - 4}
                textAnchor="end"
                fontSize={LABEL_SIZE}
                fill={threshold.color}
              >
                {threshold.label} {threshold.value}
              </text>
            </g>
          );
        })}
      </g>
    </svg>
  );
}

function PowerChart({
  viewW,
  domain,
  samples,
  maxGap,
  timeLabel,
}: Readonly<ChartProps & { timeLabel: (epochSecond: number) => string }>) {
  const { t } = useTranslation();
  const plotW = plotWidth(viewW);
  const size = { w: plotW, h: POWER_PLOT_H };
  const viewH = MARGIN.top + POWER_PLOT_H + POWER_BOTTOM;
  const powerDomain: Domain = { ...domain, y0: 0, y1: 10 };
  const span = domain.x1 - domain.x0;

  return (
    <svg
      viewBox={`0 0 ${viewW} ${viewH}`}
      width={viewW}
      height={viewH}
      role="img"
      aria-label={t("automatic.history.powerAria")}
      className="block"
    >
      <g transform={`translate(${MARGIN.left} ${MARGIN.top})`}>
        <VerticalGrid plotW={plotW} plotH={POWER_PLOT_H} />
        <HorizontalGrid
          ticks={POWER_TICKS}
          domain={powerDomain}
          plotW={plotW}
          plotH={POWER_PLOT_H}
        />
        <Lines
          points={samples.map((sample) => ({ x: sample.at, y: sample.power }))}
          maxGap={maxGap}
          domain={powerDomain}
          size={size}
          color={POWER_COLOR}
        />
        {xFractions(plotW).map((fraction) => {
          const x = scaleX(domain.x0 + fraction * span, domain, plotW);
          let anchor: "start" | "middle" | "end" = "middle";
          if (fraction === 0) anchor = "start";
          else if (fraction === 1) anchor = "end";
          return (
            <text
              key={fraction}
              x={x}
              y={POWER_PLOT_H + LABEL_SIZE + 6}
              textAnchor={anchor}
              fontSize={LABEL_SIZE}
              fill="var(--muted-foreground)"
            >
              {timeLabel(domain.x0 + fraction * span)}
            </text>
          );
        })}
      </g>
    </svg>
  );
}

function LegendItem({
  color,
  label,
  dashed,
}: Readonly<{ color: string; label: string; dashed?: boolean }>) {
  return (
    <li className="flex items-center gap-1.5">
      <span
        aria-hidden
        className="w-4 border-t-2"
        style={{ borderColor: color, borderTopStyle: dashed ? "dashed" : "solid" }}
      />
      <span className="caption">{label}</span>
    </li>
  );
}

/**
 * CO₂ per room with TH1 and TH2, and the unit's power on the engine's 0–10 scale, as in the Algo CO2 simulator.
 * One sample a minute while automatic control runs; a gap is time it did not run (a boost, a plan mode, the safe
 * state).
 */
export function HistoryCard() {
  const { t, i18n } = useTranslation();
  const [hours, setHours] = useState<number>(DEFAULT_WINDOW_HOURS);
  const [series, setSeries] = useState<Series>("actual");
  const { data, isError } = useAutomaticSamples(hours);
  const { data: rooms = [] } = useRooms();
  const { data: parameters } = useParameters();
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const viewW = Math.max(MIN_VIEW_W, Math.floor(width));

  const samples = data?.samples ?? [];
  const shownRooms = chartRooms(samples, rooms);
  const index = series === "filtered" ? 1 : 0;
  const shownValues = samples.flatMap((sample) =>
    Object.values(sample.rooms).flatMap((room) => (room[index] === null ? [] : [room[index]])),
  );
  const domain: Domain = {
    x0: data?.from ?? 0,
    x1: data?.to ?? 1,
    y0: CO2_AXIS_MIN_PPM,
    y1: co2YMax(shownValues),
  };
  // Thinned samples are a bucket apart; two buckets without one is a stretch automatic control did not run.
  const maxGap = (data?.bucketSeconds ?? 60) * 2;
  const timeFormat: Intl.DateTimeFormatOptions =
    hours > 24
      ? { weekday: "short", hour: "2-digit", minute: "2-digit" }
      : { hour: "2-digit", minute: "2-digit" };
  function timeLabel(epochSecond: number): string {
    return new Date(epochSecond * 1000).toLocaleString(i18n.language, timeFormat);
  }

  return (
    <Card>
      <CardHeader
        legend={t("automatic.history.legend")}
        title={t("automatic.history.title")}
        description={t("automatic.history.description")}
      />
      <CardContent>
        <div ref={ref} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              size="sm"
              aria-label={t("automatic.history.seriesAria")}
              value={series}
              onValueChange={(value) => setSeries(value as Series)}
              items={[
                { value: "actual", label: t("automatic.history.actual") },
                { value: "filtered", label: t("automatic.history.filtered") },
              ]}
            />
            <ToggleGroup
              size="sm"
              aria-label={t("automatic.history.windowAria")}
              value={String(hours)}
              onValueChange={(value) => setHours(Number(value))}
              items={WINDOW_HOURS.map((value) => ({
                value: String(value),
                label: t(`automatic.history.windows.${String(value).replace(".", "_")}`),
              }))}
            />
          </div>
          {isError && <Alert variant="destructive">{t("automatic.history.loadFailed")}</Alert>}
          {!isError && data && samples.length === 0 && (
            <EmptyState
              title={t("automatic.history.empty")}
              description={t("automatic.history.emptyDescription")}
            />
          )}
          {samples.length > 0 && (
            <>
              <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">
                {shownRooms.map((room) => (
                  <LegendItem key={room.id} color={room.color} label={room.name} />
                ))}
                <LegendItem color={TH1_COLOR} label="TH1" dashed />
                <LegendItem color={TH2_COLOR} label="TH2" dashed />
                <LegendItem color={POWER_COLOR} label={t("automatic.history.power")} />
              </ul>
              <div className="grid min-w-0 gap-2 overflow-hidden">
                <Co2Chart
                  viewW={viewW}
                  domain={domain}
                  samples={samples}
                  maxGap={maxGap}
                  rooms={shownRooms}
                  series={series}
                  th1={parameters?.values.th1 ?? null}
                  th2={parameters?.values.th2 ?? null}
                />
                <PowerChart
                  viewW={viewW}
                  domain={domain}
                  samples={samples}
                  maxGap={maxGap}
                  timeLabel={timeLabel}
                />
              </div>
            </>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
