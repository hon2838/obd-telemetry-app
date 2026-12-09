export const MAX_FUTURE_CAPTURE_SKEW_MS = 5 * 60 * 1000;

export function isPlausibleCaptureTimestamp(timestamp: unknown, now = Date.now()): timestamp is number {
  return typeof timestamp === 'number' &&
    Number.isFinite(timestamp) &&
    timestamp > 0 &&
    timestamp <= now + MAX_FUTURE_CAPTURE_SKEW_MS;
}

export function hasValidGpsCoordinates(record: {
  latitude?: number | null;
  longitude?: number | null;
}): boolean {
  return typeof record.latitude === 'number' &&
    typeof record.longitude === 'number' &&
    Number.isFinite(record.latitude) &&
    Number.isFinite(record.longitude) &&
    Math.abs(record.latitude) <= 90 &&
    Math.abs(record.longitude) <= 180 &&
    !(record.latitude === 0 && record.longitude === 0);
}

/**
 * Picks the newest sample with a plausible capture timestamp.
 * Falls back to the latest available sample only when no plausible sample exists,
 * so isolated future-dated or invalid clock fixtures stay visible as stale/future
 * without allowing a single skewed row to displace valid current telemetry.
 */
export function selectCurrentTelemetrySample<T extends { timestamp: unknown }>(
  records: T[],
  now = Date.now()
): { sample: T | null; isPlausible: boolean } {
  for (let i = records.length - 1; i >= 0; i--) {
    const candidate = records[i];
    if (isPlausibleCaptureTimestamp(candidate.timestamp, now)) {
      return { sample: candidate, isPlausible: true };
    }
  }
  if (records.length > 0) {
    return { sample: records[records.length - 1], isPlausible: false };
  }
  return { sample: null, isPlausible: false };
}

/**
 * Resolves GPS speed when measured, treating explicit invalidity (`gpsSpeedValid === false`)
 * or ambiguous legacy zeros (`gpsSpeedValid == null && gpsSpeed === 0`) as unavailable.
 */
export function resolveKnownGpsSpeed(record: {
  gpsSpeed?: number | null;
  gpsSpeedValid?: boolean | null;
  latitude?: number | null;
  longitude?: number | null;
}): number | null {
  if (record.gpsSpeedValid === false) return null;
  if (record.gpsSpeedValid === true) {
    return typeof record.gpsSpeed === 'number' &&
      Number.isFinite(record.gpsSpeed) &&
      record.gpsSpeed >= 0 &&
      record.gpsSpeed <= 500
      ? record.gpsSpeed
      : null;
  }
  if (!hasValidGpsCoordinates(record)) return null;
  return typeof record.gpsSpeed === 'number' &&
    Number.isFinite(record.gpsSpeed) &&
    record.gpsSpeed > 0 &&
    record.gpsSpeed <= 500
    ? record.gpsSpeed
    : null;
}

export const TELEMETRY_GAP_BREAK_MS = 30 * 1000;

export interface TelemetryGapBoundary {
  start: number;
  end: number;
}

export interface ElapsedSeriesResult<T> {
  points: Array<T & { timestamp: number; elapsedSec: number; isGapBreak?: boolean }>;
  gapCount: number;
  baseTimestamp: number | null;
}

/**
 * Detects chronological upload/capture gaps larger than `gapThresholdMs` on an un-downsampled series.
 */
export function detectTelemetryGaps<T extends { timestamp: number }>(
  records: T[],
  gapThresholdMs = TELEMETRY_GAP_BREAK_MS
): TelemetryGapBoundary[] {
  const sorted = records
    .filter((record): record is T & { timestamp: number } =>
      typeof record?.timestamp === 'number' && Number.isFinite(record.timestamp)
    )
    .sort((a, b) => a.timestamp - b.timestamp);

  const gaps: TelemetryGapBoundary[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prevTs = sorted[i - 1].timestamp;
    const currTs = sorted[i].timestamp;
    if (currTs - prevTs > gapThresholdMs) {
      gaps.push({ start: prevTs, end: currTs });
    }
  }
  return gaps;
}

function createGapBreakPoint<T>(
  template: T,
  gapTimestamp: number,
  baseTimestamp: number
): T & { timestamp: number; elapsedSec: number; isGapBreak: boolean } {
  return {
    ...template,
    timestamp: gapTimestamp,
    elapsedSec: (gapTimestamp - baseTimestamp) / 1000,
    isGapBreak: true,
    speed: null,
    rpm: null,
    gpsSpeed: null,
    coolantTemp: null,
    ambientTemp: null,
    engineLoad: null,
    throttlePos: null,
    map: null,
    iat: null,
    voltage: null,
    fuelLevel: null,
    estimatedFuelEconomyKmL: null,
    estimatedFuelRateLph: null,
  };
}

/**
 * Sorts telemetry samples chronologically, computes elapsed seconds from trip/window start,
 * and inserts explicit null-signal break rows across gaps so charts render elapsed time
 * proportionally and break lines instead of bridging missing upload periods.
 * When `options.gaps` is provided (from un-downsampled captures), only those authoritative
 * boundaries insert line breaks so server-side downsampling never creates false gaps.
 */
export function buildElapsedTimeSeries<T extends { timestamp: number }>(
  records: T[],
  options?: {
    gapThresholdMs?: number;
    startTimeMs?: number;
    gaps?: TelemetryGapBoundary[] | null;
    gapCount?: number | null;
  }
): ElapsedSeriesResult<T> {
  const sorted = records
    .filter((record): record is T & { timestamp: number } =>
      typeof record?.timestamp === 'number' && Number.isFinite(record.timestamp)
    )
    .sort((a, b) => a.timestamp - b.timestamp);

  if (sorted.length === 0) {
    return { points: [], gapCount: 0, baseTimestamp: null };
  }

  const baseTimestamp =
    typeof options?.startTimeMs === 'number' && Number.isFinite(options.startTimeMs)
      ? options.startTimeMs
      : sorted[0].timestamp;
  const gapThresholdMs = options?.gapThresholdMs ?? TELEMETRY_GAP_BREAK_MS;
  const hasExplicitGaps = options?.gaps !== undefined && options?.gaps !== null;
  const explicitGaps = hasExplicitGaps
    ? (options.gaps || [])
        .filter(
          (g): g is TelemetryGapBoundary =>
            typeof g?.start === 'number' &&
            typeof g?.end === 'number' &&
            Number.isFinite(g.start) &&
            Number.isFinite(g.end) &&
            g.end > g.start
        )
        .sort((a, b) => a.start - b.start)
    : [];

  const points: Array<T & { timestamp: number; elapsedSec: number; isGapBreak?: boolean }> = [];
  let gapCount = 0;
  let gapIdx = 0;

  for (let i = 0; i < sorted.length; i++) {
    const curr = sorted[i];
    if (i > 0) {
      const prev = sorted[i - 1];
      if (hasExplicitGaps) {
        while (gapIdx < explicitGaps.length && explicitGaps[gapIdx].end <= prev.timestamp) {
          gapIdx++;
        }
        if (
          curr.timestamp > prev.timestamp &&
          gapIdx < explicitGaps.length &&
          explicitGaps[gapIdx].start < curr.timestamp &&
          explicitGaps[gapIdx].end > prev.timestamp
        ) {
          const gap = explicitGaps[gapIdx];
          const midGap = Math.floor((gap.start + gap.end) / 2);
          const gapTimestamp =
            curr.timestamp - prev.timestamp >= 2
              ? Math.min(curr.timestamp - 1, Math.max(prev.timestamp + 1, midGap))
              : (prev.timestamp + curr.timestamp) / 2;
          points.push(createGapBreakPoint(curr, gapTimestamp, baseTimestamp));
        }
        while (gapIdx < explicitGaps.length && explicitGaps[gapIdx].end <= curr.timestamp) {
          gapIdx++;
        }
      } else {
        const deltaMs = curr.timestamp - prev.timestamp;
        if (deltaMs > gapThresholdMs) {
          gapCount++;
          const gapTimestamp = prev.timestamp + Math.max(1, Math.floor(deltaMs / 2));
          points.push(createGapBreakPoint(curr, gapTimestamp, baseTimestamp));
        }
      }
    }
    points.push({
      ...curr,
      elapsedSec: (curr.timestamp - baseTimestamp) / 1000,
      isGapBreak: false,
    });
  }

  const finalGapCount = hasExplicitGaps
    ? (typeof options?.gapCount === 'number' && Number.isFinite(options.gapCount)
        ? options.gapCount
        : explicitGaps.length)
    : gapCount;

  return { points, gapCount: finalGapCount, baseTimestamp };
}

/**
 * Computes a numeric Recharts axis domain `[min, max]`, padding degenerate single-point domains
 * so Recharts still renders a valid continuous scale and hover tooltip.
 */
export function computeNumericAxisDomain(
  values: number[],
  singlePointPadding = 15_000
): [number, number] | ['auto', 'auto'] {
  const finite = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (finite.length === 0) return ['auto', 'auto'];

  let min = finite[0];
  let max = finite[0];
  for (let i = 1; i < finite.length; i++) {
    if (finite[i] < min) min = finite[i];
    if (finite[i] > max) max = finite[i];
  }

  if (max <= min) {
    return [min - singlePointPadding, max + singlePointPadding];
  }
  return [min, max];
}

export function formatClockTick(timestampMs: number): string {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) return '';
  return new Date(timestampMs).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatElapsedTick(elapsedSec: number): string {
  if (typeof elapsedSec !== 'number' || !Number.isFinite(elapsedSec)) return '';
  const sign = elapsedSec < 0 ? '-' : '';
  const totalSeconds = Math.round(Math.abs(elapsedSec));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${sign}${hours}:${pad2(minutes)}:${pad2(seconds)}`;
  }
  return `${sign}${minutes}:${pad2(seconds)}`;
}
