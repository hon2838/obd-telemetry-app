import React, { useEffect, useState, useMemo, useRef } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import {
  Activity, Route, Calendar, Fuel, Wrench, ChevronRight, Car
} from 'lucide-react';
import { apiFetch, isAbortError } from '../api';
import { useVehicle } from '../context/VehicleContext';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import PageHeader from '../components/PageHeader';
import DataFreshness from '../components/DataFreshness';
import MetricSummary from '../components/MetricSummary';
import EmptyState from '../components/EmptyState';
import { getUpcomingMaintenanceLabels, MaintenanceStatus } from '../utils/maintenance';

interface DriveSummary {
  id: string | number;
  vehicleId?: string;
  startTime: number;
  endTime: number;
  label?: string;
  summary: {
    durationMin: number;
    distanceKm: number | null;
    avgSpeed: number | null;
    fuelEfficiencyKmL: number | null;
    estimatedFuelUsedLitres?: number | null;
    estimatedFuelEconomyKmL?: number | null;
    quality?: {
      coverageRatio: number | null;
      fuelCoverageRatio: number | null;
      economyCoverageRatio: number | null;
    };
  };
}

interface OverviewDrivesSummary {
  todayCount: number;
  todayDistanceKm: number | null;
  hasTodayDistance: boolean;
  totalTrips?: number;
  lastTrip: DriveSummary | null;
  recentDrives: DriveSummary[];
}

interface LatestTelemetry {
  timestamp: number;
  receivedAt?: number | null;
  speed?: number | null;
  rpm?: number | null;
  coolantTemp?: number | null;
  voltage?: number | null;
  fuelLevel?: number | null;
}

export function getTripEconomyDisplay(summary?: DriveSummary['summary'] | null): {
  value: string;
  unit?: string;
  label: string;
  isLegacy: boolean;
  numericValue: number | null;
} {
  if (!summary) {
    return { value: 'N/A', label: 'Estimate unavailable', isLegacy: false, numericValue: null };
  }

  // Modern estimate exists (number)
  if (typeof summary.estimatedFuelEconomyKmL === 'number' && Number.isFinite(summary.estimatedFuelEconomyKmL) && summary.estimatedFuelEconomyKmL >= 0) {
    const coverage = summary.quality?.fuelCoverageRatio;
    const covStr = typeof coverage === 'number' && Number.isFinite(coverage)
      ? `${Math.round(coverage * 100)}% fuel coverage`
      : 'Petrol estimate';
    return {
      value: summary.estimatedFuelEconomyKmL.toFixed(1),
      unit: 'km/L',
      label: covStr === 'Petrol estimate' ? covStr : `Petrol estimate · ${covStr}`,
      isLegacy: false,
      numericValue: summary.estimatedFuelEconomyKmL
    };
  }

  // Explicit null: modern estimation evaluated but data was missing or unavailable
  // DO NOT fall back to legacy tank drop!
  if (summary.estimatedFuelEconomyKmL !== undefined) {
    return { value: 'N/A', label: 'Estimate unavailable', isLegacy: false, numericValue: null };
  }

  // Legacy record (estimatedFuelEconomyKmL === undefined): fallback to tank-drop formula with unvalidated label
  if (typeof summary.fuelEfficiencyKmL === 'number' && Number.isFinite(summary.fuelEfficiencyKmL) && summary.fuelEfficiencyKmL >= 0) {
    return {
      value: summary.fuelEfficiencyKmL.toFixed(1),
      unit: 'km/L',
      label: 'Legacy tank-level estimate (unvalidated)',
      isLegacy: true,
      numericValue: summary.fuelEfficiencyKmL
    };
  }

  return { value: 'N/A', label: 'Estimate unavailable', isLegacy: false, numericValue: null };
}

export default function OverviewPage() {
  const { vehicles, activeVehicleId, activeVehicle, isLoading: vehiclesLoading, buildUrl, selectVehicle } = useVehicle();
  const [drives, setDrives] = useState<DriveSummary[]>([]);
  const [overviewSummary, setOverviewSummary] = useState<OverviewDrivesSummary | null>(null);
  const [drivesLoading, setDrivesLoading] = useState(true);
  const [drivesLoaded, setDrivesLoaded] = useState(false);
  const [drivesError, setDrivesError] = useState('');
  const [drivesStale, setDrivesStale] = useState(false);

  const [latest, setLatest] = useState<LatestTelemetry | null>(null);
  const [latestLoading, setLatestLoading] = useState(true);
  const [latestLoaded, setLatestLoaded] = useState(false);
  const [latestError, setLatestError] = useState('');
  const [latestStale, setLatestStale] = useState(false);

  const [maintenance, setMaintenance] = useState<MaintenanceStatus | null>(null);
  const [maintLoading, setMaintLoading] = useState(true);
  const [maintLoaded, setMaintLoaded] = useState(false);
  const [maintError, setMaintError] = useState('');
  const [maintStale, setMaintStale] = useState(false);

  const [connectionOk, setConnectionOk] = useState(true);

  const activeVehicleIdRef = useRef(activeVehicleId);
  activeVehicleIdRef.current = activeVehicleId;
  const vehicleGenerationRef = useRef(0);
  const drivesReqIdRef = useRef(0);
  const latestReqIdRef = useRef(0);
  const maintReqIdRef = useRef(0);

  const drivesLoadedRef = useRef(false);
  drivesLoadedRef.current = drivesLoaded;
  const latestLoadedRef = useRef(false);
  latestLoadedRef.current = latestLoaded;
  const maintLoadedRef = useRef(false);
  maintLoadedRef.current = maintLoaded;

  // Reset scope state when vehicle context changes to prevent showing obsolete vehicle data
  useEffect(() => {
    const singleVehicle = activeVehicleId !== 'all';
    vehicleGenerationRef.current++;
    drivesReqIdRef.current++;
    latestReqIdRef.current++;
    maintReqIdRef.current++;
    setDrives([]);
    setOverviewSummary(null);
    setDrivesLoading(true);
    setDrivesLoaded(false);
    setDrivesError('');
    setDrivesStale(false);
    setLatest(null);
    setLatestLoading(singleVehicle);
    setLatestLoaded(false);
    setLatestError('');
    setLatestStale(false);
    setMaintenance(null);
    setMaintLoading(singleVehicle);
    setMaintLoaded(false);
    setMaintError('');
    setMaintStale(false);
    setConnectionOk(true);
  }, [activeVehicleId]);

  const isFleetView = activeVehicleId === 'all';

  const runScopedFetch = async (options: {
    path: string;
    label: string;
    signal?: AbortSignal;
    reqIdRef: React.MutableRefObject<number>;
    loadedRef: React.MutableRefObject<boolean>;
    setLoading: React.Dispatch<React.SetStateAction<boolean>>;
    setLoaded: React.Dispatch<React.SetStateAction<boolean>>;
    setError: React.Dispatch<React.SetStateAction<string>>;
    setStale: React.Dispatch<React.SetStateAction<boolean>>;
    onSuccess: (data: any) => void;
    onError?: () => void;
    requestFn?: (signal?: AbortSignal) => Promise<Response>;
  }) => {
    const reqVehicle = activeVehicleId;
    const reqGen = vehicleGenerationRef.current;
    const reqId = ++options.reqIdRef.current;
    const isCurrent = () =>
      !options.signal?.aborted &&
      activeVehicleIdRef.current === reqVehicle &&
      vehicleGenerationRef.current === reqGen &&
      options.reqIdRef.current === reqId;

    if (!options.loadedRef.current) {
      options.setLoading(true);
    }

    try {
      const res = options.requestFn
        ? await options.requestFn(options.signal)
        : await apiFetch(buildUrl(options.path), { signal: options.signal });
      if (!res.ok) {
        throw new Error(`${options.label} HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!isCurrent()) return;
      options.onSuccess(data);
      options.setLoaded(true);
      options.setError('');
      options.setStale(false);
    } catch (err) {
      if (isCurrent() && !isAbortError(err)) {
        const message = err instanceof Error ? err.message : `Unable to load ${options.label.toLowerCase()}`;
        options.setError(message);
        if (options.loadedRef.current) {
          options.setStale(true);
        }
        options.onError?.();
      }
      throw err;
    } finally {
      if (isCurrent()) {
        options.setLoading(false);
      }
    }
  };

  const fetchDrives = (signal?: AbortSignal) => runScopedFetch({
    path: '/api/drives',
    label: 'Drives',
    signal,
    reqIdRef: drivesReqIdRef,
    loadedRef: drivesLoadedRef,
    setLoading: setDrivesLoading,
    setLoaded: setDrivesLoaded,
    setError: setDrivesError,
    setStale: setDrivesStale,
    requestFn: async (abortSignal) => {
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      return apiFetch(buildUrl('/api/drives', {
        compact: 'overview',
        todayStart: startOfToday.getTime(),
        recentLimit: 5,
      }), { signal: abortSignal });
    },
    onSuccess: (data) => {
      if (Array.isArray(data)) {
        setOverviewSummary(null);
        setDrives(data);
      } else if (data && typeof data === 'object') {
        const recent = Array.isArray(data.recentDrives) ? data.recentDrives : [];
        setOverviewSummary({
          todayCount: typeof data.todayCount === 'number' && Number.isFinite(data.todayCount) ? data.todayCount : 0,
          todayDistanceKm: typeof data.todayDistanceKm === 'number' && Number.isFinite(data.todayDistanceKm) ? data.todayDistanceKm : null,
          hasTodayDistance: Boolean(data.hasTodayDistance),
          totalTrips: typeof data.totalTrips === 'number' ? data.totalTrips : undefined,
          lastTrip: data.lastTrip ?? null,
          recentDrives: recent,
        });
        setDrives(recent);
      } else {
        setOverviewSummary(null);
        setDrives([]);
      }
    },
  });

  const fetchLatest = (signal?: AbortSignal) => runScopedFetch({
    path: '/api/telemetry/latest',
    label: 'Telemetry latest',
    signal,
    reqIdRef: latestReqIdRef,
    loadedRef: latestLoadedRef,
    setLoading: setLatestLoading,
    setLoaded: setLatestLoaded,
    setError: setLatestError,
    setStale: setLatestStale,
    onSuccess: (data) => {
      setLatest(data);
      setConnectionOk(true);
    },
    onError: () => setConnectionOk(false),
  });

  const fetchMaintenance = (signal?: AbortSignal) => runScopedFetch({
    path: '/api/maintenance/status',
    label: 'Maintenance status',
    signal,
    reqIdRef: maintReqIdRef,
    loadedRef: maintLoadedRef,
    setLoading: setMaintLoading,
    setLoaded: setMaintLoaded,
    setError: setMaintError,
    setStale: setMaintStale,
    onSuccess: (data) => setMaintenance(data || null),
  });

  const fetchOverviewData = async (signal?: AbortSignal) => {
    const isFleet = activeVehicleId === 'all';
    const [drivesResult, latestResult] = await Promise.allSettled([
      fetchDrives(signal),
      isFleet ? Promise.resolve() : fetchLatest(signal),
      isFleet ? Promise.resolve() : fetchMaintenance(signal),
    ]);

    if (drivesResult.status === 'rejected') {
      throw drivesResult.reason;
    }
    if (!isFleet && latestResult.status === 'rejected') {
      throw latestResult.reason;
    }
  };

  useVisibilityPolling(fetchOverviewData, 15000, [activeVehicleId, buildUrl], !vehiclesLoading);

  // Derive today's statistics
  const todayStats = useMemo(() => {
    if (!drivesLoaded) {
      return {
        todayCount: 0,
        todayDistanceDisplay: '—',
        lastTripEco: {
          value: '—',
          label: drivesError ? 'Unavailable' : drivesLoading ? 'Loading recent trips…' : 'Estimate unavailable',
          isLegacy: false,
          numericValue: null
        }
      };
    }

    if (overviewSummary !== null) {
      const todayCount = overviewSummary.todayCount;
      let todayDistanceDisplay: string;
      if (todayCount === 0) {
        todayDistanceDisplay = '0.0';
      } else if (typeof overviewSummary.todayDistanceKm === 'number' && Number.isFinite(overviewSummary.todayDistanceKm)) {
        todayDistanceDisplay = overviewSummary.todayDistanceKm.toFixed(1);
      } else {
        todayDistanceDisplay = 'N/A';
      }
      return {
        todayCount,
        todayDistanceDisplay,
        lastTripEco: getTripEconomyDisplay(overviewSummary.lastTrip?.summary)
      };
    }

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayTs = startOfToday.getTime();

    const todayDrives = drives.filter(d => d.startTime >= todayTs);
    let totalKm = 0;
    let hasValidDistance = false;

    for (const d of todayDrives) {
      if (typeof d.summary?.distanceKm === 'number' && Number.isFinite(d.summary.distanceKm)) {
        totalKm += d.summary.distanceKm;
        hasValidDistance = true;
      }
    }

    let todayDistanceDisplay: string;
    if (todayDrives.length === 0) {
      todayDistanceDisplay = '0.0';
    } else if (hasValidDistance) {
      todayDistanceDisplay = totalKm.toFixed(1);
    } else {
      // Missing distance with trips present must stay N/A, not 0.0
      todayDistanceDisplay = 'N/A';
    }

    const lastTrip = drives.length > 0 ? drives[0] : null;
    const lastTripEco = getTripEconomyDisplay(lastTrip?.summary);

    return {
      todayCount: todayDrives.length,
      todayDistanceDisplay,
      lastTripEco
    };
  }, [drives, overviewSummary, drivesLoaded, drivesLoading, drivesError]);

  const recentDrives = useMemo(
    () => (overviewSummary !== null ? overviewSummary.recentDrives : drives).slice(0, 5),
    [overviewSummary, drives]
  );
  const upcomingMaintenanceLabels = getUpcomingMaintenanceLabels(maintenance);
  const currentVehicleName = activeVehicle?.name || (vehicles.length > 0 ? vehicles[0].name : 'Vehicle');

  const renderPanelAlert = (message: string, stale: boolean, onRetry: () => void) => (
    <div
      role="alert"
      style={{
        padding: '0.7rem 0.9rem',
        borderRadius: 'var(--radius-sm)',
        background: stale ? 'var(--accent-amber-bg)' : 'var(--accent-red-bg)',
        border: `1px solid ${stale ? 'var(--accent-amber)' : 'var(--accent-red)'}`,
        color: stale ? 'var(--accent-amber)' : 'var(--accent-red)',
        fontSize: '0.8rem',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '0.75rem',
        flexWrap: 'wrap'
      }}
    >
      <span>{message}</span>
      <button
        type="button"
        className="btn-secondary"
        onClick={onRetry}
        style={{ padding: '0.28rem 0.6rem', fontSize: '0.76rem' }}
      >
        Retry
      </button>
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <Head>
        <title>{`${isFleetView ? 'Fleet Overview' : `${currentVehicleName} Overview`} | OBD Telemetry`}</title>
        <meta name="description" content="Vehicle activity overview, trip history, and recorded snapshot." />
      </Head>

      <PageHeader
        title={isFleetView ? 'Fleet Overview' : `${currentVehicleName} Overview`}
        subtitle={
          isFleetView
            ? 'Aggregated trip records across all registered vehicles. Select a specific vehicle to view its live telemetry readings.'
            : 'Operational snapshot, recorded distance today, and recent journey summaries.'
        }
      />

      {/* Freshness Status Banner (Only for single vehicle - fleet does not present one car as fleet state) */}
      {!isFleetView && (
        <DataFreshness
          connectionOk={!latestError && connectionOk}
          timestamp={latest?.timestamp ?? null}
          receivedAt={latest?.receivedAt}
          vehicleName={currentVehicleName}
        />
      )}

      {/* Period Summaries (Clearly marked recorded/estimated coverage; no fake scores) */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
        gap: '0.85rem'
      }}>
        <MetricSummary
          label="Recorded distance today"
          value={todayStats.todayDistanceDisplay}
          unit={todayStats.todayDistanceDisplay !== 'N/A' && todayStats.todayDistanceDisplay !== '—' ? 'km' : undefined}
          icon={<Route size={16} />}
          subtext="Across uploaded trip intervals"
        />

        <MetricSummary
          label="Trips recorded today"
          value={!drivesLoaded ? '—' : todayStats.todayCount}
          icon={<Calendar size={16} />}
          subtext="View trips for detailed route"
        />

        <MetricSummary
          label="Last trip economy"
          value={todayStats.lastTripEco.value}
          unit={todayStats.lastTripEco.unit}
          icon={<Fuel size={16} />}
          subtext={todayStats.lastTripEco.label}
        />

        {/* Real maintenance reminders only - no invented green Nominal/active DTC metrics */}
        {!isFleetView && ((maintLoaded && maintenance && ((maintenance.okCount + maintenance.dueSoonCount + maintenance.overdueCount + (maintenance.unknownCount || 0)) > 0)) || Boolean(maintError)) && (
        <MetricSummary
          label="Maintenance reminders"
          value={
            !maintLoaded && maintError
              ? 'Unavailable'
              : maintenance?.overdueCount && maintenance.overdueCount > 0
              ? `${maintenance.overdueCount} Overdue`
              : maintenance?.dueSoonCount && maintenance.dueSoonCount > 0
              ? `${maintenance.dueSoonCount} Due soon`
              : upcomingMaintenanceLabels.length > 0
              ? 'Upcoming'
              : maintenance?.okCount && maintenance.okCount > 0
              ? 'Up to date'
              : 'Needs mileage'
          }
          icon={<Wrench size={16} color={
            !maintLoaded && maintError
              ? 'var(--accent-red)'
              : maintenance?.overdueCount && maintenance.overdueCount > 0
              ? 'var(--accent-red)'
              : maintenance?.dueSoonCount && maintenance.dueSoonCount > 0
              ? 'var(--accent-amber)'
              : 'var(--accent-cyan)'
          } />}
          valueColor={
            !maintLoaded && maintError
              ? 'var(--accent-red)'
              : maintenance?.overdueCount && maintenance.overdueCount > 0
              ? 'var(--accent-red)'
              : maintenance?.dueSoonCount && maintenance.dueSoonCount > 0
              ? 'var(--accent-amber)'
              : undefined
          }
          subtext={
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
              <div>
                {!maintLoaded && maintError
                  ? `Could not load maintenance (${maintError})`
                  : maintError && maintStale
                  ? `Showing last loaded status (stale): ${maintError}`
                  : upcomingMaintenanceLabels.length > 0
                  ? upcomingMaintenanceLabels.map(label => <div key={label}>{label}</div>)
                  : maintenance?.okCount && maintenance.okCount > 0
                  ? `${maintenance.okCount} schedules tracked`
                  : (maintenance?.unknownCount || 0) > 0
                  ? `${maintenance?.unknownCount} awaiting odometer`
                  : 'No maintenance schedules configured'}
              </div>
              {maintError && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => { void fetchMaintenance().catch(() => undefined); }}
                  style={{ padding: '0.18rem 0.5rem', fontSize: '0.72rem' }}
                >
                  Retry
                </button>
              )}
            </div>
          }
        />
        )}
      </div>

      {/* Main Panels Grid */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))',
        gap: '1rem'
      }}>
        {/* Recent Journeys Panel */}
        <section className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }} aria-label="Recent journeys">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <h2 style={{ fontSize: '1rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
              Recent Journeys
            </h2>
            <Link href="/trips" className="btn-secondary" style={{ padding: '0.3rem 0.65rem', fontSize: '0.8rem' }}>
              All trips →
            </Link>
          </div>

          {drivesLoaded && drivesStale && drivesError && renderPanelAlert(
            `Showing last loaded journeys (stale): ${drivesError}`,
            true,
            () => { void fetchDrives().catch(() => undefined); }
          )}

          {!drivesLoaded && drivesError ? (
            renderPanelAlert(
              `Could not load recent journeys: ${drivesError}`,
              false,
              () => { void fetchDrives().catch(() => undefined); }
            )
          ) : !drivesLoaded ? (
            <div style={{ padding: '1.5rem 0.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
              Loading recent journeys…
            </div>
          ) : recentDrives.length === 0 ? (
            <EmptyState
              icon={<Route size={28} />}
              title="No journeys recorded yet"
              description="When you drive with OBD recording active, uploaded trips will appear here with route and fuel estimates."
            />
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.825rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border)', textAlign: 'left', color: 'var(--text-muted)' }}>
                    <th style={{ padding: '0.5rem 0.35rem', fontWeight: 500 }}>Journey</th>
                    <th style={{ padding: '0.5rem 0.35rem', fontWeight: 500 }}>Distance</th>
                    <th style={{ padding: '0.5rem 0.35rem', fontWeight: 500 }}>Duration</th>
                    <th style={{ padding: '0.5rem 0.35rem', fontWeight: 500 }}>Est. km/L</th>
                  </tr>
                </thead>
                <tbody>
                  {recentDrives.map((d) => {
                    const timeStr = new Date(d.startTime).toLocaleDateString([], {
                      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
                    });
                    const dist = typeof d.summary?.distanceKm === 'number' && Number.isFinite(d.summary.distanceKm)
                      ? `${d.summary.distanceKm.toFixed(1)} km`
                      : '—';
                    const dur = typeof d.summary?.durationMin === 'number' && Number.isFinite(d.summary.durationMin)
                      ? `${Math.round(d.summary.durationMin)} min`
                      : '—';
                    const eco = getTripEconomyDisplay(d.summary);

                    return (
                      <tr key={d.id} style={{ borderBottom: '1px solid var(--border)' }}>
                        <td style={{ padding: '0.65rem 0.35rem', color: 'var(--text-primary)', fontWeight: 500 }}>
                          <Link
                            href={`/trips?driveId=${encodeURIComponent(String(d.id))}`}
                            style={{ color: 'var(--accent-cyan)', textDecoration: 'none' }}
                          >
                            {timeStr}
                          </Link>
                        </td>
                        <td style={{ padding: '0.65rem 0.35rem', fontVariantNumeric: 'tabular-nums' }}>{dist}</td>
                        <td style={{ padding: '0.65rem 0.35rem', fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}>{dur}</td>
                        <td style={{ padding: '0.65rem 0.35rem', fontVariantNumeric: 'tabular-nums', fontWeight: 500 }}>
                          <div>{eco.value}{eco.unit ? ` ${eco.unit}` : ''}</div>
                          {eco.isLegacy && (
                            <div style={{ fontSize: '0.675rem', color: 'var(--text-muted)' }}>
                              unvalidated
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '0.25rem 0 0' }}>
            Trip summaries exclude offline gaps and reflect uploaded session intervals only.
          </p>
        </section>

        {/* Right Panel: Vehicle Fleet Choices (if fleet) OR Last Recorded Readings (if single vehicle) */}
        {isFleetView ? (
          <section className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }} aria-label="Vehicle fleet choices">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h2 style={{ fontSize: '1rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
                Fleet Vehicles ({vehicles.length})
              </h2>
              <Link href="/garage" className="btn-secondary" style={{ padding: '0.3rem 0.65rem', fontSize: '0.8rem' }}>
                Garage & Fleet →
              </Link>
            </div>

            <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: 0 }}>
              Live telemetry is vehicle-specific. Select a vehicle to inspect its latest signals and freshness:
            </p>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 200px), 1fr))', gap: '0.65rem' }}>
              {vehicles.map(v => (
                <div
                  key={v.id}
                  onClick={() => selectVehicle(v.id)}
                  style={{
                    padding: '0.75rem',
                    background: 'var(--surface-inset)',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius-sm)',
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.25rem'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                    <Car size={15} color="var(--accent-cyan)" />
                    <strong style={{ fontSize: '0.875rem', color: 'var(--text-primary)' }}>{v.name}</strong>
                  </div>
                  <span style={{ fontSize: '0.725rem', color: 'var(--text-muted)' }}>
                    {v.tankLitres ? `${v.tankLitres}L Tank` : 'Standard Tank'}
                  </span>
                </div>
              ))}
            </div>
          </section>
        ) : (
          <section className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }} aria-label="Latest recorded readings">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h2 style={{ fontSize: '1rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
                Last Recorded Readings
              </h2>
              <Link href="/" className="btn-secondary" style={{ padding: '0.3rem 0.65rem', fontSize: '0.8rem' }}>
                Explore signals →
              </Link>
            </div>

            <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: 0 }}>
              {latest?.timestamp
                ? `Snapshot from ${new Date(latest.timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
                : !latestLoaded && latestError
                ? 'Unable to load latest snapshot'
                : !latestLoaded && latestLoading
                ? 'Loading latest readings…'
                : 'Awaiting initial telemetry readings'}
            </p>

            {latestLoaded && latestStale && latestError && renderPanelAlert(
              `Showing last loaded readings (stale): ${latestError}`,
              true,
              () => { void fetchLatest().catch(() => undefined); }
            )}

            {!latestLoaded && latestError && renderPanelAlert(
              `Could not load latest telemetry: ${latestError}`,
              false,
              () => { void fetchLatest().catch(() => undefined); }
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.55rem 0', borderBottom: '1px solid var(--border)', fontSize: '0.85rem' }}>
                <span style={{ color: 'var(--text-secondary)' }}>Speed</span>
                <strong style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' }}>
                  {typeof latest?.speed === 'number' ? `${Math.round(latest.speed)} km/h` : 'N/A'}
                </strong>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.55rem 0', borderBottom: '1px solid var(--border)', fontSize: '0.85rem' }}>
                <span style={{ color: 'var(--text-secondary)' }}>Engine Speed</span>
                <strong style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' }}>
                  {typeof latest?.rpm === 'number' ? `${Math.round(latest.rpm).toLocaleString()} RPM` : 'N/A'}
                </strong>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.55rem 0', borderBottom: '1px solid var(--border)', fontSize: '0.85rem' }}>
                <span style={{ color: 'var(--text-secondary)' }}>Coolant Temperature</span>
                <strong style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' }}>
                  {typeof latest?.coolantTemp === 'number' ? `${Math.round(latest.coolantTemp)}°C` : 'N/A'}
                </strong>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.55rem 0', borderBottom: '1px solid var(--border)', fontSize: '0.85rem' }}>
                <span style={{ color: 'var(--text-secondary)' }}>Battery Voltage</span>
                <strong style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' }}>
                  {typeof latest?.voltage === 'number' ? `${latest.voltage.toFixed(1)} V` : 'N/A'}
                </strong>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.55rem 0', fontSize: '0.85rem' }}>
                <span style={{ color: 'var(--text-secondary)' }}>Fuel Level</span>
                <strong style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' }}>
                  {typeof latest?.fuelLevel === 'number' ? `${Math.round(latest.fuelLevel)}%` : 'Unavailable'}
                </strong>
              </div>
            </div>

            <div style={{ marginTop: 'auto', paddingTop: '0.5rem' }}>
              <Link href="/" style={{ color: 'var(--accent-cyan)', textDecoration: 'none', fontSize: '0.825rem', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                <span>Live telemetry workspace</span>
                <ChevronRight size={14} />
              </Link>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
