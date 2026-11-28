/**
 * Geometry of the automatic control charts, taken from the Algo CO2 simulator's charts (tools/algo-co2-simulator,
 * src/ui/chart.ts) and extended with gaps: a stretch without samples is time automatic control did not run.
 */

export interface Domain {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

export interface Point {
  x: number;
  y: number;
}

export const CO2_AXIS_MIN_PPM = 400;

const CO2_AXIS_MIN_TOP_PPM = 1600;
const FIRST_TICK_STEP_PPM = 400;
const MAX_TICKS = 6;

function rounded(value: number): number {
  return Math.round(value * 100) / 100;
}

export function scaleX(x: number, domain: Domain, width: number): number {
  return ((x - domain.x0) / (domain.x1 - domain.x0)) * width;
}

/** Y points up in the data and down in the SVG box, so the result is measured from the top. */
export function scaleY(y: number, domain: Domain, height: number): number {
  return height - ((y - domain.y0) / (domain.y1 - domain.y0)) * height;
}

/** An SVG `points` value for data in `domain`, drawn into a box `size` wide with y pointing up. */
export function polylinePoints(
  points: readonly Point[],
  domain: Domain,
  size: { w: number; h: number },
): string {
  return points
    .map(
      (point) =>
        `${rounded(scaleX(point.x, domain, size.w))},${rounded(scaleY(point.y, domain, size.h))}`,
    )
    .join(" ");
}

/** Splits a line where two neighbouring points are more than `maxGap` apart, so a gap is not bridged. */
export function splitAtGaps(points: readonly Point[], maxGap: number): Point[][] {
  const segments: Point[][] = [];
  let current: Point[] = [];
  for (const point of points) {
    const previous = current.at(-1);
    if (previous && point.x - previous.x > maxGap) {
      segments.push(current);
      current = [];
    }
    current.push(point);
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/** The top of the CO2 axis: 1600 ppm, or the highest value shown if that is more. */
export function co2YMax(values: Iterable<number>): number {
  let highest = CO2_AXIS_MIN_TOP_PPM;
  for (const value of values) highest = Math.max(highest, value);
  return highest;
}

/** Round axis values inside [y0, y1], with a step of 400 doubled until at most six fit. */
export function yTicks(y0: number, y1: number): number[] {
  let step = FIRST_TICK_STEP_PPM;
  while ((y1 - y0) / step > MAX_TICKS) {
    step *= 2;
  }
  const ticks: number[] = [];
  for (let value = Math.ceil(y0 / step) * step; value <= y1; value += step) {
    ticks.push(value);
  }
  return ticks;
}
