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
