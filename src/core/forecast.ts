import type { Point, Snapshot } from './types.js';

export const MIN_SAMPLES = 3;
export const MIN_SPAN_SEC = 300;
export const MAX_GAP_SEC = 1800;
export const HALF_LIFE_SEC = 1800;
export const WINDOW_SEC = { five_hour: 18000, seven_day: 604800 } as const;

/** Tolerance when matching a row's resets_at to the current window's resets_at. */
const RESET_JITTER_SEC = 120;
/** Max tolerated future-dated snapshot before we call it clock skew. */
const FUTURE_TS_SLACK_SEC = 120;
/** Extra slack on top of the window length for a plausible resets_at. */
const RESET_SKEW_SLACK_SEC = 3600;
/** Absorbs float noise so exact ratios do not round up an extra second. */
const CEIL_EPS = 1e-6;

export type WindowName = keyof typeof WINDOW_SEC;
export type ForecastStatus =
  | 'ok'
  | 'no-burn'
  | 'insufficient-data'
  | 'stale'
  | 'expired'
  | 'clock-skew'
  | 'at-limit';

export interface Forecast {
  status: ForecastStatus;
  current: number | null;
  limit: number;
  burnPerHour: number | null;
  secondsToLimit: number | null;
  hitsBeforeReset: boolean | null;
}

/**
 * Points for one plan window: rows whose `w` resets_at is within 120 s of `resetsAt`
 * and whose pct is non-null. Rows of other kinds or other windows are dropped.
 */
export function windowPoints(rows: Snapshot[], w: WindowName, resetsAt: number): Point[] {
  const out: Point[] = [];
  for (const r of rows) {
    const pct = w === 'five_hour' ? r.fiveHourPct : r.sevenDayPct;
    const at = w === 'five_hour' ? r.fiveHourResetsAt : r.sevenDayResetsAt;
    if (pct === null || at === null) continue;
    if (Math.abs(at - resetsAt) > RESET_JITTER_SEC) continue;
    out.push({ ts: r.ts, value: pct });
  }
  return out;
}

function sortedFinite(points: Point[]): Point[] {
  return points.filter((p) => Number.isFinite(p.ts) && Number.isFinite(p.value)).sort((a, b) => a.ts - b.ts);
}

/** Trailing run of `sorted` whose consecutive gaps are all <= MAX_GAP_SEC. */
function trailingRun(sorted: Point[]): Point[] {
  let start = sorted.length - 1;
  while (start > 0 && sorted[start]!.ts - sorted[start - 1]!.ts <= MAX_GAP_SEC) start--;
  return sorted.slice(Math.max(start, 0));
}

/**
 * EWMA of the rate of change, in units per SECOND, over the trailing contiguous run.
 *
 * Decreases clamp to zero; zero-dt pairs are skipped. Returns null if there is no usable pair.
 *
 * Weights are normalised (bias-corrected): the first pair carries only the weight `a` of the history
 * that actually exists, so the result is a weighted mean of segment rates in which newer segments
 * always outweigh older ones. A constant-rate series returns exactly that rate.
 */
export function ewmaBurn(points: Point[]): number | null {
  const run = trailingRun(sortedFinite(points));
  let rate: number | null = null;
  let weight = 0;
  for (let i = 1; i < run.length; i++) {
    const dt = run[i]!.ts - run[i - 1]!.ts;
    if (dt <= 0) continue;
    const r = Math.max(0, run[i]!.value - run[i - 1]!.value) / dt;
    const a = 1 - 0.5 ** (dt / HALF_LIFE_SEC);
    if (rate === null) {
      rate = r;
      weight = a;
    } else {
      const next = (1 - a) * weight + a;
      rate = (a * r + (1 - a) * weight * rate) / next;
      weight = next;
    }
  }
  return rate;
}

interface RunOpts {
  limit: number;
  nowSec: number;
  /** When set, the end of the period (window reset or billing period end). */
  endSec: number | null;
  /** Window-only checks (expired / resets_at skew). */
  window: { windowSec: number } | null;
}

function result(status: ForecastStatus, current: number | null, limit: number, rest: Partial<Forecast> = {}): Forecast {
  return { status, current, limit, burnPerHour: null, secondsToLimit: null, hitsBeforeReset: null, ...rest };
}

function run(input: Point[], o: RunOpts): Forecast {
  const pts = sortedFinite(input);
  const last = pts[pts.length - 1];
  if (last === undefined) return result('insufficient-data', null, o.limit);
  const current = last.value;
  if (pts.length < MIN_SAMPLES || last.ts - pts[0]!.ts < MIN_SPAN_SEC) {
    return result('insufficient-data', current, o.limit);
  }
  const skewedEnd =
    o.window !== null && o.endSec !== null && o.endSec > o.nowSec + o.window.windowSec + RESET_SKEW_SLACK_SEC;
  if (last.ts > o.nowSec + FUTURE_TS_SLACK_SEC || skewedEnd) return result('clock-skew', current, o.limit);
  if (o.window !== null && o.endSec !== null && o.endSec <= o.nowSec) return result('expired', current, o.limit);
  if (o.nowSec - last.ts > MAX_GAP_SEC) return result('stale', current, o.limit);

  const remaining = o.endSec === null ? null : o.endSec - o.nowSec;
  const rate = ewmaBurn(pts);
  if (current >= o.limit) {
    const burnPerHour = rate === null ? null : rate * 3600;
    return result('at-limit', current, o.limit, { burnPerHour, secondsToLimit: 0, hitsBeforeReset: remaining === null ? null : true });
  }
  if (rate === null) return result('insufficient-data', current, o.limit);
  const burnPerHour = rate * 3600;
  if (!(rate > 0)) {
    return result('no-burn', current, o.limit, { burnPerHour: 0, hitsBeforeReset: remaining === null ? null : false });
  }
  const secondsToLimit = Math.max(0, Math.ceil((o.limit - current) / rate - CEIL_EPS));
  if (!Number.isFinite(secondsToLimit)) return result('insufficient-data', current, o.limit);
  const hitsBeforeReset = remaining === null ? null : secondsToLimit < remaining;
  return result('ok', current, o.limit, { burnPerHour, secondsToLimit, hitsBeforeReset });
}

/** Forecast a plan window (percent of limit) up to its reset. `nowSec` is injected; no clock reads. */
export function forecastWindow(
  points: Point[],
  o: { limit: number; resetsAt: number; nowSec: number; windowSec: number },
): Forecast {
  return run(points, { limit: o.limit, nowSec: o.nowSec, endSec: o.resetsAt, window: { windowSec: o.windowSec } });
}

/** Forecast a dollar budget. Same engine as {@link forecastWindow}, minus the window checks. */
export function forecastDollars(
  points: Point[],
  o: { limit: number; nowSec: number; periodEndSec: number | null },
): Forecast {
  return run(points, { limit: o.limit, nowSec: o.nowSec, endSec: o.periodEndSec, window: null });
}
