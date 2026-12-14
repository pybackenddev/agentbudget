import { describe, expect, it } from 'vitest';
import {
  MAX_GAP_SEC,
  MIN_SAMPLES,
  MIN_SPAN_SEC,
  ewmaBurn,
  forecastDollars,
  forecastWindow,
  windowPoints,
  type Forecast,
} from '../src/core/forecast.js';
import type { Point, Snapshot } from '../src/core/types.js';

const S: Point[] = [
  { ts: 0, value: 10 },
  { ts: 600, value: 20 },
  { ts: 1200, value: 30 },
];
const NOW = 1200;
const LIMIT = 100;
const WINDOW_SEC = 18000;

function opts(over: Partial<{ limit: number; resetsAt: number; nowSec: number; windowSec: number }> = {}) {
  return { limit: LIMIT, resetsAt: NOW + 7200, nowSec: NOW, windowSec: WINDOW_SEC, ...over };
}

function series(values: number[], stepSec: number, startTs = 0): Point[] {
  return values.map((value, i) => ({ ts: startTs + i * stepSec, value }));
}

function expectSane(f: Forecast): void {
  for (const v of [f.current, f.burnPerHour, f.secondsToLimit]) {
    if (v !== null) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
    }
  }
}

function row(over: Partial<Snapshot>): Snapshot {
  return {
    id: 1, ts: 0, agent: 'claude-code', kind: 'plan-window', sessionId: null, model: null,
    costUsd: null, inputTokens: null, outputTokens: null,
    fiveHourPct: null, fiveHourResetsAt: null, sevenDayPct: null, sevenDayResetsAt: null,
    ...over,
  };
}

describe('ewmaBurn', () => {
  it('of a constant 1%/min series is 1/60 per second', () => {
    expect(ewmaBurn(series([0, 1, 2, 3, 4], 60))).toBeCloseTo(1 / 60, 6);
  });

  it('is order-sensitive and bounded', () => {
    // segment rates per 600 s: 10, 10, 40 (fast recent) vs 40, 10, 10 (fast early)
    const fasterRecent = ewmaBurn(series([0, 10, 20, 60], 600));
    const reversed = ewmaBurn(series([0, 40, 50, 60], 600));
    expect(fasterRecent).not.toBeNull();
    expect(reversed).not.toBeNull();
    for (const r of [fasterRecent!, reversed!]) {
      expect(r).toBeGreaterThan(10 / 600);
      expect(r).toBeLessThan(40 / 600);
    }
    // Brief's own numbers: the oldest segment seeds the recurrence, so early forecasts lag
    // (known v1 limitation, not fixed): faster-recent ~16.2 vs reversed ~28.9 per 600 s.
    expect(fasterRecent! * 600).toBeCloseTo(16.2, 1);
    expect(reversed! * 600).toBeCloseTo(28.9, 1);
    expect(reversed!).not.toBeCloseTo(fasterRecent!, 6);
  });

  it('clamps a decreasing value to zero rate', () => {
    expect(
      ewmaBurn([
        { ts: 0, value: 50 },
        { ts: 600, value: 49 },
      ]),
    ).toBe(0);
  });

  it('returns null with no usable pair', () => {
    expect(ewmaBurn([])).toBeNull();
    expect(ewmaBurn([{ ts: 0, value: 1 }])).toBeNull();
    expect(ewmaBurn(series([1, 2], 0))).toBeNull();
  });

  it('skips duplicate timestamps (dt = 0) instead of dividing by them', () => {
    const pts: Point[] = [
      { ts: 0, value: 10 },
      { ts: 600, value: 20 },
      { ts: 600, value: 20 },
      { ts: 1200, value: 30 },
    ];
    const r = ewmaBurn(pts);
    expect(Number.isFinite(r)).toBe(true);
    expect(r!).toBeCloseTo(1 / 60, 6);
  });

  it('only the trailing contiguous run feeds the EWMA after a gap > MAX_GAP_SEC', () => {
    const burst = series([0, 60, 120, 180], 600); // 10%/min
    const gapStart = 1800 + 2 * 3600;
    const slow = series([100, 100.5, 101, 101.5, 102], 60, gapStart); // 0.5%/min
    const r = ewmaBurn([...burst, ...slow]);
    expect(r! * 3600).toBeCloseTo(30, 3);
  });
});

describe('forecastWindow', () => {
  it('ok: projects time to limit and whether it hits before reset', () => {
    const f = forecastWindow(S, opts());
    expect(f).toMatchObject({ status: 'ok', current: 30, burnPerHour: 60, secondsToLimit: 4200, hitsBeforeReset: true });
    const late = forecastWindow(S, opts({ resetsAt: NOW + 3600 }));
    expect(late.status).toBe('ok');
    expect(late.hitsBeforeReset).toBe(false);
  });

  it('sparse snapshots degrade gracefully (Task 0 cadence is unverified)', () => {
    const gap = MAX_GAP_SEC - 100;
    const sparse = series([10, 12, 14], gap);
    const now = sparse[2]!.ts + 60;
    const f = forecastWindow(sparse, opts({ nowSec: now, resetsAt: now + 7200 }));
    expect(['ok', 'no-burn', 'at-limit']).toContain(f.status);
    expectSane(f);

    const two = forecastWindow(sparse.slice(0, 2), opts({ nowSec: now, resetsAt: now + 7200 }));
    expect(['insufficient-data', 'stale']).toContain(two.status);
    expectSane(two);

    const old = forecastWindow(sparse, opts({ nowSec: sparse[2]!.ts + MAX_GAP_SEC + 1, resetsAt: now + 7200 }));
    expect(['insufficient-data', 'stale']).toContain(old.status);
    expectSane(old);
  });

  it('zero burn', () => {
    const f = forecastWindow(series([30, 30, 30], 600), opts());
    expect(f).toMatchObject({ status: 'no-burn', secondsToLimit: null, burnPerHour: 0 });
  });

  it('at limit', () => {
    const f = forecastWindow(series([80, 90, 100], 600), opts());
    expect(f).toMatchObject({ status: 'at-limit', current: 100, secondsToLimit: 0 });
  });

  describe('Review Focus 4: sparse / skewed / expired inputs', () => {
    it(`fewer than MIN_SAMPLES (${MIN_SAMPLES}) points -> insufficient-data`, () => {
      const f = forecastWindow(S.slice(0, MIN_SAMPLES - 1), opts());
      expect(f.status).toBe('insufficient-data');
      expectSane(f);
      const empty = forecastWindow([], opts());
      expect(empty.status).toBe('insufficient-data');
      expect(empty.current).toBeNull();
      expectSane(empty);
    });

    it(`${MIN_SAMPLES} points spanning < MIN_SPAN_SEC (${MIN_SPAN_SEC}) -> insufficient-data`, () => {
      const step = (MIN_SPAN_SEC - 1) / (MIN_SAMPLES - 1);
      const pts = series([10, 11, 12], step);
      const f = forecastWindow(pts, opts({ nowSec: pts[2]!.ts }));
      expect(f.status).toBe('insufficient-data');
      expectSane(f);
    });

    it('resetsAt <= nowSec -> expired', () => {
      for (const resetsAt of [NOW - 1, NOW]) {
        const f = forecastWindow(S, opts({ resetsAt }));
        expect(f.status).toBe('expired');
        expectSane(f);
      }
    });

    it('resetsAt more than windowSec + 3600 ahead of now -> clock-skew', () => {
      const f = forecastWindow(S, opts({ resetsAt: NOW + WINDOW_SEC + 3600 + 1 }));
      expect(f.status).toBe('clock-skew');
      expectSane(f);
      expect(forecastWindow(S, opts({ resetsAt: NOW + WINDOW_SEC + 3600 })).status).toBe('ok');
    });

    it('a point with ts > now + 120 -> clock-skew', () => {
      const pts = [...S.slice(0, 2), { ts: NOW + 121, value: 30 }];
      const f = forecastWindow(pts, opts());
      expect(f.status).toBe('clock-skew');
      expectSane(f);
    });

    it(`latest point older than MAX_GAP_SEC (${MAX_GAP_SEC}) before now -> stale, current still reported`, () => {
      const f = forecastWindow(S, opts({ nowSec: NOW + MAX_GAP_SEC + 1, resetsAt: NOW + 7200 }));
      expect(f.status).toBe('stale');
      expect(f.current).toBe(30);
      expectSane(f);
    });

    it('duplicate timestamps (dt = 0) are skipped, not divided by', () => {
      const pts: Point[] = [
        { ts: 0, value: 10 },
        { ts: 600, value: 20 },
        { ts: 600, value: 20 },
        { ts: 1200, value: 30 },
      ];
      const f = forecastWindow(pts, opts());
      expect(f.status).toBe('ok');
      expectSane(f);
    });

    it('a gap > MAX_GAP_SEC inside the series: only the trailing run is used', () => {
      const burst = series([0, 60, 120, 180], 600);
      const gapStart = 1800 + 2 * 3600;
      const slow = series([100, 100.5, 101, 101.5, 102], 60, gapStart);
      const now = slow[4]!.ts;
      const f = forecastWindow([...burst, ...slow], opts({ nowSec: now, resetsAt: now + 3600, limit: 200 }));
      expect(f.status).toBe('ok');
      expect(f.burnPerHour!).toBeCloseTo(30, 3);
      expectSane(f);
    });

    it('a trailing run with no usable pair never yields NaN/Infinity', () => {
      const pts: Point[] = [...series([0, 1], 300), { ts: 3 * 3600, value: 5 }];
      const f = forecastWindow(pts, opts({ nowSec: 3 * 3600, resetsAt: 3 * 3600 + 3600 }));
      expect(f.status).toBe('insufficient-data');
      expectSane(f);
    });
  });
});

describe('windowPoints', () => {
  it('drops rows from a previous window and keeps jitter within 120 s', () => {
    const rows = [
      row({ id: 1, ts: 100, fiveHourPct: 5, fiveHourResetsAt: 1000 }),
      row({ id: 2, ts: 200, fiveHourPct: 6, fiveHourResetsAt: 1000 }),
      row({ id: 3, ts: 19100, fiveHourPct: 1, fiveHourResetsAt: 19000 }),
      row({ id: 4, ts: 19200, fiveHourPct: 2, fiveHourResetsAt: 19000 + 119 }),
      row({ id: 5, ts: 19300, fiveHourPct: 3, fiveHourResetsAt: 19000 - 120 }),
      row({ id: 6, ts: 19400, fiveHourPct: 4, fiveHourResetsAt: 19000 + 121 }),
      row({ id: 7, ts: 19500, fiveHourPct: null, fiveHourResetsAt: 19000 }),
    ];
    expect(windowPoints(rows, 'five_hour', 19000)).toEqual([
      { ts: 19100, value: 1 },
      { ts: 19200, value: 2 },
      { ts: 19300, value: 3 },
    ]);
  });

  it('reads the seven_day columns for seven_day', () => {
    const rows = [row({ ts: 5, sevenDayPct: 42, sevenDayResetsAt: 900, fiveHourPct: 1, fiveHourResetsAt: 900 })];
    expect(windowPoints(rows, 'seven_day', 900)).toEqual([{ ts: 5, value: 42 }]);
  });

  it('API-key path: session-cost rows only -> []', () => {
    const rows = [row({ kind: 'session-cost', costUsd: 1.2, sessionId: 's' })];
    expect(windowPoints(rows, 'five_hour', 1000)).toEqual([]);
  });
});

describe('forecastDollars', () => {
  it('ok with no period end', () => {
    const pts: Point[] = [
      { ts: 0, value: 0.5 },
      { ts: 600, value: 1.0 },
      { ts: 1200, value: 1.5 },
    ];
    const f = forecastDollars(pts, { limit: 5, nowSec: 1200, periodEndSec: null });
    expect(f).toMatchObject({ status: 'ok', current: 1.5, burnPerHour: 3, secondsToLimit: 4200, hitsBeforeReset: null });
  });

  it('hitsBeforeReset compares against the period end when given', () => {
    const pts = series([0.5, 1.0, 1.5], 600);
    expect(forecastDollars(pts, { limit: 5, nowSec: 1200, periodEndSec: 1200 + 7200 }).hitsBeforeReset).toBe(true);
    expect(forecastDollars(pts, { limit: 5, nowSec: 1200, periodEndSec: 1200 + 3600 }).hitsBeforeReset).toBe(false);
  });

  it('shares the data checks but has no expired/window-skew status', () => {
    const pts = series([0.5, 1.0, 1.5], 600);
    expect(forecastDollars([], { limit: 5, nowSec: 0, periodEndSec: null }).status).toBe('insufficient-data');
    expect(forecastDollars(pts, { limit: 5, nowSec: 1200 + MAX_GAP_SEC + 1, periodEndSec: null }).status).toBe('stale');
    expect(forecastDollars(pts, { limit: 5, nowSec: 1200, periodEndSec: 1 }).status).toBe('ok');
    expect(forecastDollars(pts, { limit: 1.5, nowSec: 1200, periodEndSec: null })).toMatchObject({ status: 'at-limit', secondsToLimit: 0 });
  });
});
