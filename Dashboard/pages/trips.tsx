import React, { useEffect, useMemo, useRef, useState } from 'react';
import Head from 'next/head';
import { useRouter } from 'next/router';
import { API_HOST, apiFetch, isAbortError } from '../api';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import { useVehicle } from '../context/VehicleContext';
import {
  buildElapsedTimeSeries,
  computeNumericAxisDomain,
  detectTelemetryGaps,
  formatClockTick,
  formatElapsedTick,
  resolveKnownGpsSpeed,
  TELEMETRY_GAP_BREAK_MS,
  type TelemetryGapBoundary
} from '../utils/telemetry';
import TripRouteMap from '../components/TripRouteMap';
import type { GpsPoint } from '../components/TripRouteMap';
import Pagination from '../components/Pagination';
import PageHeader from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import Dialog from '../components/Dialog';
import {
  Navigation, Gauge, Clock, Fuel, TrendingUp, Trophy, Calendar, X, Search, Route
} from 'lucide-react';
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, LineChart, Line, Brush
} from 'recharts';

export interface DriveSession {
  id: string | number;
  vehicleId?: string;
  startTime: number;
  endTime: number;
  label: string;
  summary: {
    durationMin: number;
    maxRpm: number;
    maxSpeed: number;
    fuelUsedPercent: number;
    pointCount: number;
    distanceKm: number | null;
    avgSpeed: number | null;
    startLocation: { lat: number; lon: number } | null;
    endLocation: { lat: number; lon: number } | null;
    fuelEfficiencyKmL: number | null;
    estimatedFuelUsedLitres?: number | null;
    estimatedFuelEconomyKmL?: number | null;
    estimatedIdleFuelLitres?: number | null;
    idleSeconds?: number | null;
    distanceSource?: string;
    quality?: {
      coverageRatio: number | null;
      fuelCoverageRatio: number | null;
      economyCoverageRatio: number | null;
      distanceCoverageRatio: number | null;
      idleStateCoverageRatio: number | null;
      idleFuelCoverageRatio: number | null;
      gapCount: number;
      maxIntervalSeconds: number;
      efficiencyLeaderboardEligible: boolean;
    };
    driverScore?: number;
    harshEvents?: { accel: number; brake: number };
  };
}

interface LeaderboardData {
  best_efficiency: DriveSession[];
  longest_distance: DriveSession[];
  highest_speed: DriveSession[];
  longest_duration: DriveSession[];
}

export const MAX_DETAIL_CHART_POINTS = 750;
const MAX_DETAIL_MAP_POINTS = 2000;
const tripDateFormat: Intl.DateTimeFormatOptions = {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
};

export function decimateChartPoints<T>(points: T[], maxPoints: number): T[] {
  if (points.length <= maxPoints) return points;
  const result = [points[0]];
  const interiorCount = maxPoints - 2;
  const interiorLength = points.length - 2;
  for (let i = 0; i < interiorCount; i++) {
    const index = 1 + Math.floor((i * interiorLength) / interiorCount);
    result.push(points[index]);
  }
  result.push(points[points.length - 1]);
  return result;
}

export function formatTripMetric(value: number | null | undefined, digits = 2, unit = ''): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(digits)}${unit ? ` ${unit}` : ''}` : 'N/A';
}

const coverageLabel = (value: number | null | undefined) =>
  typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100)}%` : 'N/A';

const distanceLabel = (source?: string) => ({
  gps: 'Recorded GPS',
  'obd-speed': 'OBD speed estimate',
  'gps-with-obd-speed-fallback': 'GPS + OBD speed estimate',
  unavailable: 'No covered distance'
}[source || ''] || 'Legacy GPS distance');

const economyValue = (summary: DriveSession['summary']) =>
  summary.estimatedFuelEconomyKmL === undefined ? summary.fuelEfficiencyKmL : summary.estimatedFuelEconomyKmL;

const economyLabel = (summary: DriveSession['summary']) =>
  summary.estimatedFuelEconomyKmL === undefined ? 'Legacy tank-level estimate' : 'Petrol estimate';

function resolveTrendEconomy(
  estimatedFuelEconomyKmL: number | null | undefined,
  fuelEfficiencyKmL: number | null | undefined
): number | null {
  if (estimatedFuelEconomyKmL !== undefined) {
    return typeof estimatedFuelEconomyKmL === 'number' && Number.isFinite(estimatedFuelEconomyKmL)
      ? estimatedFuelEconomyKmL
      : null;
  }
  return typeof fuelEfficiencyKmL === 'number' && Number.isFinite(fuelEfficiencyKmL) ? fuelEfficiencyKmL : null;
}

interface ServerDriveTotals {
  totalTrips: number;
  totalDistanceKm: number | null;
  longestTripKm: number | null;
}

interface ServerTrendEntry {
  startTime: number;
  distanceKm: number | null;
  estimatedFuelEconomyKmL?: number | null;
  fuelEfficiencyKmL?: number | null;
}

export default function TripsDashboard() {
  const router = useRouter();
  const { vehicles, activeVehicleId, isLoading: vehiclesLoading, selectVehicle, buildUrl } = useVehicle();
  const [drives, setDrives] = useState<DriveSession[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardData>({
    best_efficiency: [],
    longest_distance: [],
    highest_speed: [],
    longest_duration: []
  });
  const [activeLeaderboardTab, setActiveLeaderboardTab] = useState<'efficiency' | 'distance' | 'speed' | 'duration'>('distance');
  const [drivesLoading, setDrivesLoading] = useState(true);
  const [drivesLoaded, setDrivesLoaded] = useState(false);
  const [drivesError, setDrivesError] = useState('');
  const [drivesStale, setDrivesStale] = useState(false);

  const [leaderboardLoading, setLeaderboardLoading] = useState(true);
  const [leaderboardLoaded, setLeaderboardLoaded] = useState(false);
  const [leaderboardError, setLeaderboardError] = useState('');
  const [leaderboardStale, setLeaderboardStale] = useState(false);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [searchQuery, setSearchQuery] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [serverPaginated, setServerPaginated] = useState(false);
  const [serverTotals, setServerTotals] = useState<ServerDriveTotals | null>(null);
  const [serverTotalFiltered, setServerTotalFiltered] = useState(0);
  const [serverTrend, setServerTrend] = useState<ServerTrendEntry[]>([]);

  const [selectedDrive, setSelectedDrive] = useState<DriveSession | null>(null);
  const [selectedDrivePoints, setSelectedDrivePoints] = useState<any[]>([]);
  const [selectedDriveRoutePoints, setSelectedDriveRoutePoints] = useState<GpsPoint[]>([]);
  const [selectedDriveGaps, setSelectedDriveGaps] = useState<TelemetryGapBoundary[] | null>(null);
  const [selectedDriveGapCount, setSelectedDriveGapCount] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailLoaded, setDetailLoaded] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const [detailSection, setDetailSection] = useState<'summary' | 'route' | 'signals'>('summary');
  const [signalsViewMode, setSignalsViewMode] = useState<'chart' | 'table'>('chart');
  const driveAbortRef = useRef<AbortController | null>(null);
  const selectedDriveIdRef = useRef<string | number | null>(null);
  const [deepLinkNotice, setDeepLinkNotice] = useState<string | null>(null);
  const handledDeepLinkRef = useRef<string | null>(null);
  const pendingDeepLinkDriveRef = useRef<DriveSession | null>(null);
  const deepLinkAbortRef = useRef<AbortController | null>(null);
  const drivesSnapshotRef = useRef<DriveSession[]>([]);
  drivesSnapshotRef.current = drives;

  const activeVehicleIdRef = useRef(activeVehicleId);
  activeVehicleIdRef.current = activeVehicleId;
  const vehicleGenerationRef = useRef(0);
  const drivesReqIdRef = useRef(0);
  const leaderboardReqIdRef = useRef(0);

  const drivesLoadedRef = useRef(false);
  drivesLoadedRef.current = drivesLoaded;
  const leaderboardLoadedRef = useRef(false);
  leaderboardLoadedRef.current = leaderboardLoaded;

  // Restore vehicle-change abort, close old detail, clear detail samples, reset page, and clear trip/leaderboard
  useEffect(() => {
    vehicleGenerationRef.current++;
    drivesReqIdRef.current++;
    leaderboardReqIdRef.current++;
    driveAbortRef.current?.abort();
    selectedDriveIdRef.current = null;
    setSelectedDrive(null);
    setSelectedDrivePoints([]);
    setSelectedDriveRoutePoints([]);
    setSelectedDriveGaps(null);
    setSelectedDriveGapCount(null);
    setDetailLoading(false);
    setDetailLoaded(false);
    setDetailError(false);
    setSignalsViewMode('chart');
    setDrivesLoading(true);
    setDrivesLoaded(false);
    setDrivesError('');
    setDrivesStale(false);
    setLeaderboardLoading(true);
    setLeaderboardLoaded(false);
    setLeaderboardError('');
    setLeaderboardStale(false);
    setPage(1);
    setDrives([]);
    setServerPaginated(false);
    setServerTotals(null);
    setServerTotalFiltered(0);
    setServerTrend([]);
    setLeaderboard({ best_efficiency: [], longest_distance: [], highest_speed: [], longest_duration: [] });
  }, [activeVehicleId]);

  // Restore unmount abort
  useEffect(() => {
    return () => {
      driveAbortRef.current?.abort();
      deepLinkAbortRef.current?.abort();
    };
  }, []);

  // Resolve ?driveId=<id> deep links (e.g., from Overview Recent Journeys or bookmarked URLs)
  useEffect(() => {
    if (!router.isReady) return;
    const rawDriveId = router.query.driveId;
    const requestedDriveId = typeof rawDriveId === 'string' ? rawDriveId.trim() : '';
    if (!requestedDriveId) {
      deepLinkAbortRef.current?.abort();
      handledDeepLinkRef.current = null;
      pendingDeepLinkDriveRef.current = null;
      setDeepLinkNotice(null);
      return;
    }
    if (vehiclesLoading) return;
    if (handledDeepLinkRef.current === requestedDriveId) return;

    const pendingDrive = pendingDeepLinkDriveRef.current;
    if (pendingDrive && (!pendingDrive.vehicleId || pendingDrive.vehicleId === activeVehicleId || activeVehicleId === 'all')) {
      pendingDeepLinkDriveRef.current = null;
      handledDeepLinkRef.current = requestedDriveId;
      setDeepLinkNotice(null);
      handleDriveClick(pendingDrive);
      return;
    }

    deepLinkAbortRef.current?.abort();
    const controller = new AbortController();
    deepLinkAbortRef.current = controller;

    (async () => {
      try {
        const res = await apiFetch(`${API_HOST}/api/drives/${encodeURIComponent(requestedDriveId)}`, {
          signal: controller.signal
        });
        if (controller.signal.aborted) return;
        if (res.ok) {
          const drive: DriveSession = await res.json();
          if (controller.signal.aborted) return;
          if (
            activeVehicleId !== 'all' &&
            drive?.vehicleId &&
            drive.vehicleId !== activeVehicleId &&
            vehicles.some(v => v.id === drive.vehicleId)
          ) {
            pendingDeepLinkDriveRef.current = drive;
            selectVehicle(drive.vehicleId);
            return;
          }
          handledDeepLinkRef.current = requestedDriveId;
          setDeepLinkNotice(null);
          handleDriveClick(drive);
          return;
        }
        const fallback = drivesSnapshotRef.current.find(d => String(d.id) === requestedDriveId);
        if (fallback) {
          handledDeepLinkRef.current = requestedDriveId;
          setDeepLinkNotice(null);
          handleDriveClick(fallback);
          return;
        }
        if (res.status === 404 || res.status === 403) {
          handledDeepLinkRef.current = requestedDriveId;
          setDeepLinkNotice(
            res.status === 403
              ? 'You do not have access to the requested trip.'
              : `Requested trip "${requestedDriveId}" could not be found.`
          );
          return;
        }
        throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) return;
        handledDeepLinkRef.current = requestedDriveId;
        setDeepLinkNotice(err instanceof Error ? err.message : 'Unable to open requested trip.');
      }
    })();

    return () => {
      controller.abort();
    };
  }, [router.isReady, router.query.driveId, vehiclesLoading, activeVehicleId, vehicles]);

  const handleDriveClick = (drive: DriveSession) => {
    driveAbortRef.current?.abort();
    selectedDriveIdRef.current = drive.id;
    setSelectedDrive(drive);
    setSelectedDrivePoints([]);
    setSelectedDriveRoutePoints([]);
    setSelectedDriveGaps(null);
    setSelectedDriveGapCount(null);
    setDetailLoaded(false);
    setDetailLoading(false);
    setDetailError(false);
    setDetailSection('summary');
    setSignalsViewMode('chart');
  };

  const loadDriveTelemetry = async (drive: DriveSession) => {
    driveAbortRef.current?.abort();
    const controller = new AbortController();
    driveAbortRef.current = controller;
    const reqVehicle = activeVehicleId;
    const reqGen = vehicleGenerationRef.current;
    const reqDriveId = drive.id;
    const isCurrentDetail = () =>
      !controller.signal.aborted &&
      activeVehicleIdRef.current === reqVehicle &&
      vehicleGenerationRef.current === reqGen &&
      driveAbortRef.current === controller &&
      selectedDriveIdRef.current === reqDriveId;

    setDetailLoading(true);
    setDetailError(false);

    try {
      let usedHistoryFallback = false;
      let res = await apiFetch(buildUrl('/api/telemetry/series', {
        start: drive.startTime,
        end: drive.endTime,
        points: MAX_DETAIL_CHART_POINTS,
        includeGaps: 1,
        vehicle: drive.vehicleId
      }), { signal: controller.signal });

      if (res.status === 404 || res.status === 501) {
        usedHistoryFallback = true;
        res = await apiFetch(buildUrl('/api/telemetry/history', {
          start: drive.startTime,
          end: drive.endTime,
          vehicle: drive.vehicleId
        }), { signal: controller.signal });
      }

      if (!res.ok) throw new Error(`Trip telemetry HTTP ${res.status}`);
      const data = await res.json();
      if (!isCurrentDetail()) return;

      const records: any[] = Array.isArray(data) ? data : (Array.isArray(data?.records) ? data.records : []);
      const rawPoints = [...records]
        .filter((d: any) => typeof Number(d?.timestamp) === 'number' && Number.isFinite(Number(d?.timestamp)))
        .sort((left, right) => Number(left.timestamp) - Number(right.timestamp));
      const transformed = rawPoints.map((d: any) => {
        const ts = Number(d.timestamp);
        return {
          timestamp: ts,
          time: formatClockTick(ts),
          speed: typeof d.speed === 'number' && Number.isFinite(d.speed) ? d.speed : resolveKnownGpsSpeed(d),
          rpm: typeof d.rpm === 'number' && Number.isFinite(d.rpm) ? d.rpm : null
        };
      });

      let gaps: TelemetryGapBoundary[] = [];
      let gapCount = 0;
      if (!Array.isArray(data) && Array.isArray(data?.gaps)) {
        gaps = data.gaps.filter(
          (g: any): g is TelemetryGapBoundary =>
            typeof g?.start === 'number' &&
            typeof g?.end === 'number' &&
            Number.isFinite(g.start) &&
            Number.isFinite(g.end) &&
            g.end > g.start
        );
        gapCount = typeof data.gapCount === 'number' && Number.isFinite(data.gapCount)
          ? data.gapCount
          : gaps.length;
      } else if (usedHistoryFallback) {
        gaps = detectTelemetryGaps(transformed, TELEMETRY_GAP_BREAK_MS);
        gapCount = gaps.length;
      } else if (drive.summary?.quality?.gapCount === 0) {
        gaps = [];
        gapCount = 0;
      } else if (transformed.length < MAX_DETAIL_CHART_POINTS) {
        gaps = detectTelemetryGaps(transformed, TELEMETRY_GAP_BREAK_MS);
        gapCount = gaps.length;
      }

      setSelectedDriveGaps(gaps);
      setSelectedDriveGapCount(gapCount);
      setSelectedDrivePoints(decimateChartPoints(transformed, MAX_DETAIL_CHART_POINTS));
      setSelectedDriveRoutePoints(decimateChartPoints(rawPoints, MAX_DETAIL_MAP_POINTS).map((point: any) => ({
        latitude: point.latitude,
        longitude: point.longitude
      })));
      setDetailLoaded(true);
    } catch (err) {
      if (isCurrentDetail() && !isAbortError(err)) {
        console.error('Failed to load trip telemetry details:', err);
        setDetailLoaded(false);
        setDetailError(true);
      }
    } finally {
      if (isCurrentDetail()) {
        setDetailLoading(false);
      }
    }
  };

  const handleDetailSectionChange = (section: 'summary' | 'route' | 'signals') => {
    setDetailSection(section);
    if ((section === 'route' || section === 'signals') && selectedDrive && !detailLoaded && !detailLoading) {
      void loadDriveTelemetry(selectedDrive);
    }
  };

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
    params?: Record<string, string | number | boolean | undefined | null>;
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
      const res = await apiFetch(buildUrl(options.path, options.params), { signal: options.signal });
      if (!res.ok) throw new Error(`${options.label} HTTP ${res.status}`);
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
      }
      throw err;
    } finally {
      if (isCurrent()) {
        options.setLoading(false);
      }
    }
  };

  const fetchDrives = (signal?: AbortSignal) => {
    const queryParams: Record<string, string | number | undefined> = {
      page,
      pageSize,
    };
    if (searchQuery.trim()) {
      const { locale, timeZone } = new Intl.DateTimeFormat().resolvedOptions();
      queryParams.search = searchQuery.trim();
      queryParams.searchLocale = locale;
      queryParams.searchTimeZone = timeZone;
    }
    if (startDate) queryParams.startTime = new Date(`${startDate}T00:00:00`).getTime();
    if (endDate) queryParams.endTime = new Date(`${endDate}T23:59:59.999`).getTime();

    return runScopedFetch({
      path: '/api/drives',
      params: queryParams,
      label: 'Drives',
      signal,
      reqIdRef: drivesReqIdRef,
      loadedRef: drivesLoadedRef,
      setLoading: setDrivesLoading,
      setLoaded: setDrivesLoaded,
      setError: setDrivesError,
      setStale: setDrivesStale,
      onSuccess: (drivesData) => {
        if (Array.isArray(drivesData)) {
          setServerPaginated(false);
          setServerTotals(null);
          setServerTotalFiltered(drivesData.length);
          setServerTrend([]);
          setDrives(drivesData);
        } else if (drivesData && Array.isArray(drivesData.drives)) {
          setServerPaginated(true);
          setDrives(drivesData.drives);
          setServerTotals(drivesData.totals || null);
          const totalFiltered = typeof drivesData.pagination?.totalFiltered === 'number'
            ? drivesData.pagination.totalFiltered
            : drivesData.drives.length;
          setServerTotalFiltered(totalFiltered);
          setServerTrend(Array.isArray(drivesData.trend) ? drivesData.trend : []);
          if (typeof drivesData.pagination?.page === 'number' && drivesData.pagination.page !== page) {
            setPage(drivesData.pagination.page);
          }
        } else {
          setServerPaginated(false);
          setServerTotals(null);
          setServerTotalFiltered(0);
          setServerTrend([]);
          setDrives([]);
        }
      },
    });
  };

  const fetchLeaderboard = (signal?: AbortSignal) => runScopedFetch({
    path: '/api/trips/leaderboard',
    label: 'Leaderboard',
    signal,
    reqIdRef: leaderboardReqIdRef,
    loadedRef: leaderboardLoadedRef,
    setLoading: setLeaderboardLoading,
    setLoaded: setLeaderboardLoaded,
    setError: setLeaderboardError,
    setStale: setLeaderboardStale,
    onSuccess: (lbData) => setLeaderboard(lbData || { best_efficiency: [], longest_distance: [], highest_speed: [], longest_duration: [] }),
  });

  // Poll bounded drives page independently from leaderboard so page/filter changes never re-fetch rankings
  useVisibilityPolling(fetchDrives, 10000, [activeVehicleId, buildUrl, page, pageSize, searchQuery, startDate, endDate], !vehiclesLoading);
  useVisibilityPolling(fetchLeaderboard, 10000, [activeVehicleId, buildUrl], !vehiclesLoading);

  // Client fallback filter when backend or test fixture returns a plain array
  const filteredDrives = useMemo(() => {
    if (serverPaginated) return drives;
    let result = drives;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      result = result.filter(d => {
        const idMatch = String(d.id).includes(q);
        const labelMatch = (d.label || '').toLowerCase().includes(q);
        const dateStr = new Date(d.startTime).toLocaleDateString().toLowerCase();
        const displayedDate = new Date(d.startTime).toLocaleDateString([], tripDateFormat).toLowerCase();
        const distStr = String(d.summary?.distanceKm || '');
        return idMatch || labelMatch || dateStr.includes(q) || displayedDate.includes(q) || distStr.includes(q);
      });
    }
    if (startDate) {
      const startMs = new Date(`${startDate}T00:00:00`).getTime();
      result = result.filter(d => d.startTime >= startMs);
    }
    if (endDate) {
      const endMs = new Date(`${endDate}T23:59:59.999`).getTime();
      result = result.filter(d => d.startTime <= endMs);
    }
    return result;
  }, [serverPaginated, drives, searchQuery, startDate, endDate]);

  const effectiveFilteredCount = serverPaginated ? serverTotalFiltered : filteredDrives.length;

  // Prevent filters from leaving pagination on an empty obsolete page
  useEffect(() => {
    if (!drivesLoaded) return;
    const maxPage = Math.max(1, Math.ceil(effectiveFilteredCount / pageSize));
    if (page > maxPage) {
      setPage(maxPage);
    }
  }, [drivesLoaded, effectiveFilteredCount, page, pageSize]);

  // Paginated drives
  const paginatedDrives = useMemo(() => {
    if (serverPaginated) return drives;
    const start = (page - 1) * pageSize;
    return filteredDrives.slice(start, start + pageSize);
  }, [serverPaginated, drives, filteredDrives, page, pageSize]);

  // Server-qualified leaderboard and valid zero distance preservation
  const clientDistances = drives.map(d => d.summary.distanceKm).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const totalTrips = serverPaginated && serverTotals ? serverTotals.totalTrips : drives.length;
  const totalDistance = serverPaginated && serverTotals
    ? serverTotals.totalDistanceKm
    : (clientDistances.length > 0 ? clientDistances.reduce((acc, value) => acc + value, 0) : null);
  const efficiencies = leaderboard.best_efficiency.map(d => d.summary.estimatedFuelEconomyKmL).filter((e): e is number => typeof e === 'number' && e > 0);
  const bestEfficiency = efficiencies.length > 0 ? Math.max(...efficiencies) : 0;
  const longestTrip = serverPaginated && serverTotals
    ? serverTotals.longestTripKm
    : (clientDistances.length > 0 ? Math.max(...clientDistances) : null);

  // Trend chart data (chronological) - NO legacy fallback when modern estimate is explicitly null
  const chartData = useMemo(() => {
    if (serverPaginated) {
      return serverTrend.map(entry => ({
        date: new Date(entry.startTime).toLocaleDateString([], { month: 'short', day: 'numeric' }),
        distance: typeof entry.distanceKm === 'number' && Number.isFinite(entry.distanceKm) ? entry.distanceKm : null,
        efficiency: resolveTrendEconomy(entry.estimatedFuelEconomyKmL, entry.fuelEfficiencyKmL),
      }));
    }
    return [...drives]
      .sort((a, b) => a.startTime - b.startTime)
      .slice(-15)
      .map(d => ({
        date: new Date(d.startTime).toLocaleDateString([], { month: 'short', day: 'numeric' }),
        distance: typeof d.summary?.distanceKm === 'number' && Number.isFinite(d.summary.distanceKm) ? d.summary.distanceKm : null,
        efficiency: resolveTrendEconomy(d.summary.estimatedFuelEconomyKmL, d.summary?.fuelEfficiencyKmL),
      }));
  }, [serverPaginated, serverTrend, drives]);

  const getLeaderboardList = (): DriveSession[] => {
    switch (activeLeaderboardTab) {
      case 'efficiency': return leaderboard.best_efficiency || [];
      case 'distance': return leaderboard.longest_distance || [];
      case 'speed': return leaderboard.highest_speed || [];
      case 'duration': return leaderboard.longest_duration || [];
      default: return [];
    }
  };

  const getLeaderboardValue = (drive: DriveSession): string => {
    switch (activeLeaderboardTab) {
      case 'efficiency':
        return formatTripMetric(economyValue(drive.summary), 2, 'km/L');
      case 'distance':
        return formatTripMetric(drive.summary.distanceKm, 2, 'km');
      case 'speed':
        return `${drive.summary.maxSpeed ? drive.summary.maxSpeed.toFixed(1) : '0'} km/h`;
      case 'duration':
        return `${drive.summary.durationMin}m`;
      default:
        return '';
    }
  };

  const tripChartSeries = useMemo(() => buildElapsedTimeSeries(selectedDrivePoints, {
    gapThresholdMs: TELEMETRY_GAP_BREAK_MS,
    startTimeMs: selectedDrive?.startTime,
    gaps: selectedDriveGaps,
    gapCount: selectedDriveGapCount
  }), [selectedDrivePoints, selectedDrive?.startTime, selectedDriveGaps, selectedDriveGapCount]);

  const tripElapsedDomain = useMemo(
    () => computeNumericAxisDomain(tripChartSeries.points.map(point => point.elapsedSec), 10),
    [tripChartSeries]
  );

  const tripTablePoints = useMemo(() => {
    const valid = tripChartSeries.points.filter(point => !point.isGapBreak);
    return decimateChartPoints(valid, 200);
  }, [tripChartSeries]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <Head>
        <title>Trips & Journeys | OBD Telemetry</title>
        <meta name="description" content="Recorded trip intervals, fuel estimates, and journey route explorer." />
      </Head>

      <PageHeader
        title="Trips & Journeys"
        subtitle="Recorded drive intervals, distance coverage, fuel estimates, and route tracking."
      />

      {deepLinkNotice && (
        <div
          role="alert"
          style={{
            padding: '0.75rem 1rem',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--accent-amber-bg)',
            border: '1px solid var(--accent-amber)',
            color: 'var(--accent-amber)',
            fontSize: '0.85rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            flexWrap: 'wrap'
          }}
        >
          <span>{deepLinkNotice}</span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setDeepLinkNotice(null);
              if (router.query.driveId !== undefined) {
                void router.replace('/trips', undefined, { shallow: true });
              }
            }}
            style={{ padding: '0.28rem 0.65rem', fontSize: '0.78rem' }}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Journey History First (Mobile & Desktop) */}
      <section className="glass-panel trips-history-section" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }} aria-label="Trip history">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Clock size={18} color="var(--accent-cyan)" aria-hidden="true" />
            <h2 style={{ fontSize: '1.05rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
              Journey History
            </h2>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
              {drivesLoaded
                ? `(${effectiveFilteredCount} ${effectiveFilteredCount === 1 ? 'trip' : 'trips'})`
                : drivesLoading
                ? '(loading…)'
                : '(unavailable)'}
            </span>
          </div>

          {/* Search & Date Range Filters */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap', maxWidth: '100%' }}>
            <div style={{ position: 'relative', width: 'min(100%, 220px)', minWidth: 0 }}>
              <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} aria-hidden="true" />
              <input
                type="text"
                placeholder="Search trip ID, date, distance..."
                value={searchQuery}
                onChange={e => { setSearchQuery(e.target.value); setPage(1); }}
                className="form-input"
                style={{ paddingLeft: '30px', fontSize: '0.8rem' }}
                aria-label="Search trip history"
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap', maxWidth: '100%' }}>
              <label htmlFor="trip-start-date" style={{ fontSize: '0.75rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                From:
              </label>
              <input
                id="trip-start-date"
                type="date"
                value={startDate}
                onChange={e => { setStartDate(e.target.value); setPage(1); }}
                className="form-input"
                style={{ width: 'auto', maxWidth: '100%', padding: '0.35rem 0.5rem', fontSize: '0.775rem' }}
                aria-label="Filter trips by start date"
              />
              <label htmlFor="trip-end-date" style={{ fontSize: '0.75rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                To:
              </label>
              <input
                id="trip-end-date"
                type="date"
                value={endDate}
                onChange={e => { setEndDate(e.target.value); setPage(1); }}
                className="form-input"
                style={{ width: 'auto', maxWidth: '100%', padding: '0.35rem 0.5rem', fontSize: '0.775rem' }}
                aria-label="Filter trips by end date"
              />
              {(startDate || endDate) && (
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ padding: '0.25rem 0.5rem', fontSize: '0.725rem' }}
                  onClick={() => { setStartDate(''); setEndDate(''); setPage(1); }}
                >
                  Clear dates
                </button>
              )}
            </div>
          </div>
        </div>

        {drivesLoaded && drivesStale && drivesError && (
          <div
            role="alert"
            style={{
              padding: '0.7rem 0.9rem',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--accent-amber-bg)',
              border: '1px solid var(--accent-amber)',
              color: 'var(--accent-amber)',
              fontSize: '0.8rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
              flexWrap: 'wrap'
            }}
          >
            <span>Showing last loaded trips (stale): {drivesError}</span>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => { void fetchDrives().catch(() => undefined); }}
              style={{ padding: '0.28rem 0.6rem', fontSize: '0.76rem' }}
            >
              Retry
            </button>
          </div>
        )}

        {!drivesLoaded && drivesError ? (
          <div
            role="alert"
            style={{
              padding: '1rem',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--accent-red-bg)',
              border: '1px solid var(--accent-red)',
              color: 'var(--accent-red)',
              fontSize: '0.825rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
              flexWrap: 'wrap'
            }}
          >
            <span>Could not load trip sessions: {drivesError}</span>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => { void fetchDrives().catch(() => undefined); }}
              style={{ padding: '0.3rem 0.65rem', fontSize: '0.78rem' }}
            >
              Retry
            </button>
          </div>
        ) : !drivesLoaded ? (
          <div style={{ padding: '2rem 1rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            Loading trip sessions…
          </div>
        ) : totalTrips === 0 ? (
          <EmptyState
            icon={<Route size={32} />}
            title="No trip sessions recorded yet"
            description="When your vehicle completes drives with telemetry logging active, segmented journeys will appear here."
          />
        ) : effectiveFilteredCount === 0 ? (
          <div style={{ padding: '2rem 1rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            No trips matching {searchQuery ? `"${searchQuery}"` : 'the selected date range'}.
          </div>
        ) : (
          <>
            <div className="table-scroll-region trips-table-container" tabIndex={0} role="region" aria-label="Journey history table">
              <table className="trips-history-table">
                <caption className="visually-hidden">Recorded trip history</caption>
                <thead>
                  <tr>
                    <th scope="col" className="trips-col-id">Trip ID</th>
                    <th scope="col" className="trips-col-date">Date &amp; Time</th>
                    <th scope="col" className="trips-col-duration">Duration</th>
                    <th scope="col" className="trips-col-distance">Distance</th>
                    <th scope="col" className="trips-col-fuel trips-desktop-only">Est. Fuel</th>
                    <th scope="col" className="trips-col-economy">Est. Economy</th>
                    <th scope="col" className="trips-col-coverage trips-desktop-only">Coverage</th>
                    <th scope="col" className="trips-col-action">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedDrives.map(drive => {
                    const startStr = new Date(drive.startTime).toLocaleDateString([], tripDateFormat);
                    return (
                      <tr
                        key={drive.id}
                        onClick={() => handleDriveClick(drive)}
                      >
                        <th scope="row" className="trips-col-id" style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                          <strong>Drive #{drive.id}</strong>
                        </th>
                        <td className="trips-col-date" style={{ color: 'var(--text-secondary)' }}>
                          {startStr}
                        </td>
                        <td className="trips-col-duration" style={{ fontVariantNumeric: 'tabular-nums' }}>
                          {drive.summary.durationMin} mins
                        </td>
                        <td className="trips-col-distance" style={{ fontVariantNumeric: 'tabular-nums' }}>
                          <div>{formatTripMetric(drive.summary.distanceKm, 2, 'km')}</div>
                          <div className="trips-cell-sub">
                            {distanceLabel(drive.summary.distanceSource)}
                          </div>
                        </td>
                        <td className="trips-col-fuel trips-desktop-only" style={{ fontVariantNumeric: 'tabular-nums' }}>
                          {formatTripMetric(drive.summary.estimatedFuelUsedLitres, 3, 'L')}
                        </td>
                        <td className="trips-col-economy" style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
                          <div>{formatTripMetric(economyValue(drive.summary), 2, 'km/L')}</div>
                          <div className="trips-cell-sub">
                            {economyLabel(drive.summary)}
                          </div>
                        </td>
                        <td className="trips-col-coverage trips-desktop-only" style={{ fontSize: '0.75rem' }}>
                          <div>Fuel {coverageLabel(drive.summary.quality?.fuelCoverageRatio)}</div>
                          <div style={{ color: 'var(--text-muted)' }}>
                            Economy {coverageLabel(drive.summary.quality?.economyCoverageRatio)}
                          </div>
                        </td>
                        <td className="trips-col-action">
                          <button
                            type="button"
                            className="btn-secondary"
                            style={{ padding: '0.3rem 0.6rem', fontSize: '0.75rem' }}
                            aria-label={`View details for drive #${drive.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDriveClick(drive);
                            }}
                          >
                            View details
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Pagination Controls */}
            <div style={{ marginTop: '0.85rem' }}>
              <Pagination
                currentPage={page}
                totalItems={effectiveFilteredCount}
                pageSize={pageSize}
                onPageChange={setPage}
                onPageSizeChange={setPageSize}
                itemLabel="trips"
              />
            </div>
          </>
        )}
      </section>

      {/* Summary Cards */}
      <div className="trips-summary-grid" style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
        gap: '0.85rem'
      }}>
        <div className="glass-panel-static metric-summary-card">
          <div className="metric-summary-header">
            <span className="metric-summary-label">Total Trips</span>
            <Calendar size={16} color="var(--accent-cyan)" aria-hidden="true" />
          </div>
          <div className="metric-summary-value">{drivesLoaded ? totalTrips : '—'}</div>
          <div className="metric-summary-subtext">Segmented drive sessions</div>
        </div>

        <div className="glass-panel-static metric-summary-card">
          <div className="metric-summary-header">
            <span className="metric-summary-label">Total Distance</span>
            <Navigation size={16} color="var(--accent-cyan)" aria-hidden="true" />
          </div>
          <div className="metric-summary-value">{drivesLoaded ? formatTripMetric(totalDistance, 2, 'km') : '—'}</div>
          <div className="metric-summary-subtext">Across covered intervals; gaps excluded</div>
        </div>

        <div className="glass-panel-static metric-summary-card">
          <div className="metric-summary-header">
            <span className="metric-summary-label">Best Estimated Trip Economy</span>
            <Fuel size={16} color="var(--accent-green)" aria-hidden="true" />
          </div>
          <div className="metric-summary-value">
            {leaderboardLoaded ? <>{bestEfficiency > 0 ? bestEfficiency.toFixed(2) : 'N/A'} {bestEfficiency > 0 && <small className="metric-summary-unit">km/L</small>}</> : '—'}
          </div>
          <div className="metric-summary-subtext">Server-qualified efficiency leaderboard</div>
        </div>

        <div className="glass-panel-static metric-summary-card">
          <div className="metric-summary-header">
            <span className="metric-summary-label">Longest Trip</span>
            <TrendingUp size={16} color="var(--accent-cyan)" aria-hidden="true" />
          </div>
          <div className="metric-summary-value">{drivesLoaded ? formatTripMetric(longestTrip, 2, 'km') : '—'}</div>
          <div className="metric-summary-subtext">Single longest recorded journey</div>
        </div>
      </div>

      {/* Visual Analytics & Leaderboard Grid */}
      <div className="trips-secondary-grid" style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))',
        gap: '1rem'
      }}>
        {/* Trend Chart */}
        <section className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }} aria-label="Trip distance and economy trend">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <TrendingUp size={18} color="var(--accent-cyan)" />
            <h2 style={{ fontSize: '0.95rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
              Recent Trip Trends (Distance & Economy)
            </h2>
          </div>

          {!drivesLoaded && drivesError ? (
            <div
              role="alert"
              style={{
                padding: '1rem',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--accent-red-bg)',
                border: '1px solid var(--accent-red)',
                color: 'var(--accent-red)',
                fontSize: '0.825rem',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                flexWrap: 'wrap'
              }}
            >
              <span>Could not load trip trend data: {drivesError}</span>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => { void fetchDrives().catch(() => undefined); }}
                style={{ padding: '0.3rem 0.65rem', fontSize: '0.78rem' }}
              >
                Retry
              </button>
            </div>
          ) : !drivesLoaded ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
              Loading trend data…
            </div>
          ) : chartData.length === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
              No recorded trips to plot yet.
            </div>
          ) : (
            <div style={{ height: '240px', width: '100%' }}>
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData}>
                  <defs>
                    <linearGradient id="colorDist" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--chart-1)" stopOpacity={0.4}/>
                      <stop offset="95%" stopColor="var(--chart-1)" stopOpacity={0}/>
                    </linearGradient>
                    <linearGradient id="colorEff" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--chart-3)" stopOpacity={0.4}/>
                      <stop offset="95%" stopColor="var(--chart-3)" stopOpacity={0}/>
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
                  <XAxis dataKey="date" stroke="var(--text-muted)" fontSize={11} />
                  <YAxis yAxisId="left" stroke="var(--text-muted)" fontSize={11} unit=" km" />
                  <YAxis yAxisId="right" orientation="right" stroke="var(--text-muted)" fontSize={11} unit=" km/L" />
                  <Tooltip contentStyle={{ backgroundColor: 'var(--chart-tooltip-bg)', border: '1px solid var(--chart-tooltip-border)', color: 'var(--text-primary)', borderRadius: 'var(--radius-sm)', fontSize: '12px' }} />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                  <Area yAxisId="left" type="monotone" dataKey="distance" name="Distance (km)" stroke="var(--chart-1)" fillOpacity={1} fill="url(#colorDist)" />
                  <Area yAxisId="right" type="monotone" dataKey="efficiency" name="Estimated economy (km/L)" connectNulls={false} stroke="var(--chart-3)" fillOpacity={1} fill="url(#colorEff)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>

        {/* Leaderboard */}
        <section className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }} aria-label="Trip leaderboard">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <Trophy size={18} color="var(--accent-amber)" />
              <h2 style={{ fontSize: '0.95rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
                Trip Leaderboard
              </h2>
            </div>
            <div style={{ display: 'flex', gap: '3px', background: 'var(--surface-inset)', padding: '2px', borderRadius: 'var(--radius-sm)' }}>
              <button
                type="button"
                className={`nav-link ${activeLeaderboardTab === 'distance' ? 'active' : ''}`}
                onClick={() => setActiveLeaderboardTab('distance')}
                style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
              >
                Distance
              </button>
              <button
                type="button"
                className={`nav-link ${activeLeaderboardTab === 'efficiency' ? 'active' : ''}`}
                onClick={() => setActiveLeaderboardTab('efficiency')}
                style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
              >
                Economy
              </button>
              <button
                type="button"
                className={`nav-link ${activeLeaderboardTab === 'speed' ? 'active' : ''}`}
                onClick={() => setActiveLeaderboardTab('speed')}
                style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
              >
                Speed
              </button>
              <button
                type="button"
                className={`nav-link ${activeLeaderboardTab === 'duration' ? 'active' : ''}`}
                onClick={() => setActiveLeaderboardTab('duration')}
                style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
              >
                Duration
              </button>
            </div>
          </div>

          {leaderboardLoaded && leaderboardStale && leaderboardError && (
            <div
              role="alert"
              style={{
                padding: '0.7rem 0.9rem',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--accent-amber-bg)',
                border: '1px solid var(--accent-amber)',
                color: 'var(--accent-amber)',
                fontSize: '0.8rem',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                flexWrap: 'wrap'
              }}
            >
              <span>Showing last loaded rankings (stale): {leaderboardError}</span>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => { void fetchLeaderboard().catch(() => undefined); }}
                style={{ padding: '0.28rem 0.6rem', fontSize: '0.76rem' }}
              >
                Retry
              </button>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
            {!leaderboardLoaded && leaderboardError ? (
              <div
                role="alert"
                style={{
                  padding: '1rem',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--accent-red-bg)',
                  border: '1px solid var(--accent-red)',
                  color: 'var(--accent-red)',
                  fontSize: '0.825rem',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.75rem',
                  flexWrap: 'wrap'
                }}
              >
                <span>Could not load leaderboard: {leaderboardError}</span>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => { void fetchLeaderboard().catch(() => undefined); }}
                  style={{ padding: '0.3rem 0.65rem', fontSize: '0.78rem' }}
                >
                  Retry
                </button>
              </div>
            ) : !leaderboardLoaded ? (
              <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                Loading leaderboard…
              </div>
            ) : getLeaderboardList().length === 0 ? (
              <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                No qualified drives found for this metric.
              </div>
            ) : (
              getLeaderboardList().slice(0, 5).map((drive, idx) => {
                const medals = ['🥇', '🥈', '🥉', '4th', '5th'];
                const dateStr = new Date(drive.startTime).toLocaleDateString([], {
                  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
                });
                return (
                  <div
                    key={drive.id}
                    onClick={() => handleDriveClick(drive)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '0.5rem 0.65rem',
                      background: 'var(--surface-inset)',
                      borderRadius: 'var(--radius-sm)',
                      cursor: 'pointer'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                      <span style={{ fontSize: idx < 3 ? '1.1rem' : '0.8rem', width: '22px', textAlign: 'center' }}>
                        {medals[idx]}
                      </span>
                      <div>
                        <div style={{ fontWeight: 600, fontSize: '0.825rem', color: 'var(--text-primary)' }}>
                          Drive #{drive.id}
                        </div>
                        <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                          {dateStr}
                        </div>
                      </div>
                    </div>
                    <span style={{ fontWeight: 600, fontSize: '0.875rem', color: 'var(--accent-amber)', fontVariantNumeric: 'tabular-nums' }}>
                      {getLeaderboardValue(drive)}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>

      {/* Accessible Drive Details Modal (using shared Dialog) */}
      <Dialog
        isOpen={selectedDrive !== null}
        onClose={() => {
          driveAbortRef.current?.abort();
          selectedDriveIdRef.current = null;
          setSelectedDrive(null);
          setSelectedDriveGaps(null);
          setSelectedDriveGapCount(null);
          setDetailLoaded(false);
          setDetailLoading(false);
          setDetailError(false);
          setSignalsViewMode('chart');
          if (router.query.driveId !== undefined) {
            void router.replace('/trips', undefined, { shallow: true });
          }
        }}
        title={selectedDrive ? `Trip Details - Drive #${selectedDrive.id}` : ''}
        description={selectedDrive ? new Date(selectedDrive.startTime).toLocaleString() : undefined}
        maxWidth="820px"
      >
        {selectedDrive && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {/* Modal Detail Sections Tab Navigation */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', background: 'var(--surface-inset)', padding: '3px', borderRadius: 'var(--radius-sm)' }}>
              <button
                type="button"
                className={`nav-link ${detailSection === 'summary' ? 'active' : ''}`}
                aria-pressed={detailSection === 'summary'}
                onClick={() => handleDetailSectionChange('summary')}
                style={{ padding: '0.3rem 0.75rem', fontSize: '0.8rem' }}
              >
                Summary & Estimates
              </button>
              <button
                type="button"
                className={`nav-link ${detailSection === 'route' ? 'active' : ''}`}
                aria-pressed={detailSection === 'route'}
                onClick={() => handleDetailSectionChange('route')}
                style={{ padding: '0.3rem 0.75rem', fontSize: '0.8rem' }}
              >
                Route Map
              </button>
              <button
                type="button"
                className={`nav-link ${detailSection === 'signals' ? 'active' : ''}`}
                aria-pressed={detailSection === 'signals'}
                onClick={() => handleDetailSectionChange('signals')}
                style={{ padding: '0.3rem 0.75rem', fontSize: '0.8rem' }}
              >
                Speed & RPM Profile
              </button>
            </div>

            {/* Metrics Content (Retains all exact strings required by tests) */}
            {detailSection === 'summary' && (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '20px 36px', color: 'var(--text-primary)', fontSize: '0.85rem' }}>
                  <div>
                    <strong style={{ color: 'var(--text-secondary)' }}>Duration:</strong> {selectedDrive.summary.durationMin} mins<br/>
                    <strong style={{ color: 'var(--text-secondary)' }}>Distance:</strong> {formatTripMetric(selectedDrive.summary.distanceKm, 2, 'km')} ({distanceLabel(selectedDrive.summary.distanceSource)})<br/>
                    <strong style={{ color: 'var(--text-secondary)' }}>Safety Score:</strong> {selectedDrive.summary.driverScore ?? 'N/A'}/100
                  </div>
                  <div>
                    <strong style={{ color: 'var(--text-secondary)' }}>Avg Speed:</strong> {formatTripMetric(selectedDrive.summary.avgSpeed, 2, 'km/h')}<br/>
                    <strong style={{ color: 'var(--text-secondary)' }}>Max Speed:</strong> {typeof selectedDrive.summary?.maxSpeed === 'number' ? `${selectedDrive.summary.maxSpeed.toFixed(2)} km/h` : 'N/A'}<br/>
                    <strong style={{ color: 'var(--text-secondary)' }}>Estimated Fuel Used:</strong> {formatTripMetric(selectedDrive.summary.estimatedFuelUsedLitres, 3, 'L')}<br/>
                    <strong style={{ color: 'var(--text-secondary)' }}>Estimated Economy:</strong> {formatTripMetric(economyValue(selectedDrive.summary), 2, 'km/L')} ({economyLabel(selectedDrive.summary)})<br/>
                    <strong style={{ color: 'var(--text-secondary)' }}>Recorded Idling:</strong> {formatTripMetric(selectedDrive.summary.idleSeconds, 0, 'seconds')}<br/>
                    <strong style={{ color: 'var(--text-secondary)' }}>Estimated Idle Fuel:</strong> {formatTripMetric(selectedDrive.summary.estimatedIdleFuelLitres, 3, 'L')}
                  </div>
                  <div>
                    <strong style={{ color: 'var(--text-secondary)' }}>Data Coverage:</strong><br/>
                    Fuel {coverageLabel(selectedDrive.summary.quality?.fuelCoverageRatio)} · Economy {coverageLabel(selectedDrive.summary.quality?.economyCoverageRatio)}<br/>
                    Distance {coverageLabel(selectedDrive.summary.quality?.distanceCoverageRatio)} · Idle state {coverageLabel(selectedDrive.summary.quality?.idleStateCoverageRatio)}<br/>
                    Idle fuel {coverageLabel(selectedDrive.summary.quality?.idleFuelCoverageRatio)} · Long gaps {selectedDrive.summary.quality?.gapCount ?? 'N/A'}<br/>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', display: 'block', marginTop: '4px' }}>
                      Legacy tank estimate: {formatTripMetric(selectedDrive.summary.fuelEfficiencyKmL, 2, 'km/L')} · {formatTripMetric(selectedDrive.summary.fuelUsedPercent, 1, '%')} level drop (unvalidated)
                    </span>
                  </div>
                </div>

                <p style={{ fontSize: '0.775rem', color: 'var(--text-muted)', lineHeight: 1.45, margin: 0 }}>
                  Petrol fuel use is estimated from recorded airflow. Totals cover usable recorded periods and exclude long gaps. Economy compares distance and fuel from the same recorded periods. Idling counts while the engine runs and the car is nearly stationary. Missing data stays unavailable.
                </p>
              </>
            )}

            {/* Route Map Section (lazy-loaded on tab selection) */}
            {detailSection === 'route' && (
              <div>
                <h3 style={{ fontSize: '0.95rem', fontWeight: 600, color: 'var(--text-primary)', marginBottom: '0.5rem' }}>Trip Route</h3>
                {detailLoading ? (
                  <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>Loading trip route...</div>
                ) : detailError ? (
                  <div
                    role="alert"
                    style={{
                      padding: '1rem',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--accent-red-bg)',
                      border: '1px solid var(--accent-red)',
                      color: 'var(--accent-red)',
                      fontSize: '0.85rem',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.75rem',
                      flexWrap: 'wrap'
                    }}
                  >
                    <span>Trip route could not be loaded.</span>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void loadDriveTelemetry(selectedDrive)}
                      style={{ padding: '0.3rem 0.65rem', fontSize: '0.78rem' }}
                    >
                      Retry
                    </button>
                  </div>
                ) : (
                  <TripRouteMap
                    points={selectedDriveRoutePoints}
                    startLocation={selectedDrive.summary.startLocation}
                    endLocation={selectedDrive.summary.endLocation}
                  />
                )}
                <p style={{ color: 'var(--text-muted)', fontSize: '0.75rem', marginTop: '0.35rem' }}>
                  Route follows recorded GPS samples and may be approximate on long trips.
                </p>
              </div>
            )}

            {/* Speed & RPM Profile (lazy-loaded on tab selection; stays mounted once opened or while active) */}
            {(detailSection === 'signals' || detailLoaded) && (
              <div style={{ display: detailSection === 'signals' ? 'block' : 'none' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.65rem' }}>
                  <div>
                    <h3 style={{ fontSize: '0.95rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>Speed &amp; RPM Profile</h3>
                    {tripChartSeries.gapCount > 0 && (
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                        Elapsed time · {tripChartSeries.gapCount} upload {tripChartSeries.gapCount === 1 ? 'gap' : 'gaps'} shown as breaks
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: '4px', background: 'var(--surface-inset)', padding: '3px', borderRadius: 'var(--radius-sm)' }}>
                    <button
                      type="button"
                      className={`nav-link ${signalsViewMode === 'chart' ? 'active' : ''}`}
                      aria-pressed={signalsViewMode === 'chart'}
                      onClick={() => setSignalsViewMode('chart')}
                      style={{ padding: '0.25rem 0.6rem', fontSize: '0.76rem' }}
                    >
                      Chart
                    </button>
                    <button
                      type="button"
                      className={`nav-link ${signalsViewMode === 'table' ? 'active' : ''}`}
                      aria-pressed={signalsViewMode === 'table'}
                      onClick={() => setSignalsViewMode('table')}
                      style={{ padding: '0.25rem 0.6rem', fontSize: '0.76rem' }}
                    >
                      Readings Table
                    </button>
                  </div>
                </div>

                {detailLoading ? (
                  <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>Loading telemetry points...</div>
                ) : detailError ? (
                  <div
                    role="alert"
                    style={{
                      padding: '1rem',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--accent-red-bg)',
                      border: '1px solid var(--accent-red)',
                      color: 'var(--accent-red)',
                      fontSize: '0.85rem',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.75rem',
                      flexWrap: 'wrap'
                    }}
                  >
                    <span>Trip telemetry could not be loaded.</span>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void loadDriveTelemetry(selectedDrive)}
                      style={{ padding: '0.3rem 0.65rem', fontSize: '0.78rem' }}
                    >
                      Retry
                    </button>
                  </div>
                ) : selectedDrivePoints.length === 0 ? (
                  <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>No telemetry points available for this trip.</div>
                ) : signalsViewMode === 'chart' ? (
                  <div style={{ height: '280px', width: '100%' }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={tripChartSeries.points}>
                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
                        <XAxis
                          dataKey="elapsedSec"
                          type="number"
                          domain={tripElapsedDomain}
                          tickFormatter={formatElapsedTick}
                          stroke="var(--text-muted)"
                          fontSize={11}
                          minTickGap={36}
                        />
                        <YAxis yAxisId="left" stroke="var(--chart-1)" fontSize={11} unit=" km/h" />
                        <YAxis yAxisId="right" orientation="right" stroke="var(--chart-2)" fontSize={11} />
                        <Tooltip
                          labelFormatter={(val) =>
                            typeof val === 'number' && Number.isFinite(val)
                              ? `+${formatElapsedTick(val)} (${formatClockTick(selectedDrive.startTime + val * 1000)})`
                              : String(val)
                          }
                          contentStyle={{ backgroundColor: 'var(--chart-tooltip-bg)', border: '1px solid var(--chart-tooltip-border)', color: 'var(--text-primary)', borderRadius: 'var(--radius-sm)', fontSize: '12px' }}
                        />
                        <Legend wrapperStyle={{ fontSize: '12px' }} />
                        <Brush
                          dataKey="elapsedSec"
                          tickFormatter={formatElapsedTick}
                          height={24}
                          stroke="var(--chart-1)"
                          fill="var(--surface-inset)"
                        />
                        <Line yAxisId="left" type="monotone" dataKey="speed" name="Speed (km/h)" connectNulls={false} stroke="var(--chart-1)" dot={false} strokeWidth={2} isAnimationActive={false} />
                        <Line yAxisId="right" type="monotone" dataKey="rpm" name="RPM" connectNulls={false} stroke="var(--chart-2)" dot={false} strokeWidth={2} isAnimationActive={false} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                ) : (
                  <div className="readings-table-scroll" tabIndex={0} role="region" aria-label="Trip telemetry readings table">
                    <table className="readings-data-table">
                      <caption className="visually-hidden">Trip speed and RPM readings by elapsed time</caption>
                      <thead className="sticky-table-head">
                        <tr>
                          <th scope="col">Elapsed</th>
                          <th scope="col">Time</th>
                          <th scope="col">Speed (km/h)</th>
                          <th scope="col">RPM</th>
                        </tr>
                      </thead>
                      <tbody>
                        {tripTablePoints.map((point, idx) => (
                          <tr key={`${point.timestamp}-${idx}`}>
                            <th scope="row">+{formatElapsedTick(point.elapsedSec)}</th>
                            <td>{point.time || formatClockTick(point.timestamp)}</td>
                            <td>{typeof point.speed === 'number' && Number.isFinite(point.speed) ? Math.round(point.speed) : 'N/A'}</td>
                            <td>{typeof point.rpm === 'number' && Number.isFinite(point.rpm) ? Math.round(point.rpm).toLocaleString() : 'N/A'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </Dialog>
    </div>
  );
}
