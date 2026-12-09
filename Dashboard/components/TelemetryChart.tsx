import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, Brush
} from 'recharts';
import {
  Activity, Map as MapIcon, Thermometer, Battery, Flame, Fuel, Navigation,
  AlertCircle, Clock, Car, Gauge, Wind, ChevronDown, ChevronUp, ExternalLink
} from 'lucide-react';
import Link from 'next/link';
import { apiFetch, isAbortError } from '../api';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import { useVehicle } from '../context/VehicleContext';
import PageHeader from './PageHeader';
import DataFreshness, { STALE_THRESHOLD_MS } from './DataFreshness';
import MetricSummary from './MetricSummary';
import EmptyState from './EmptyState';
import {
  buildElapsedTimeSeries,
  computeNumericAxisDomain,
  formatClockTick,
  isPlausibleCaptureTimestamp,
  resolveKnownGpsSpeed,
  selectCurrentTelemetrySample,
  TELEMETRY_GAP_BREAK_MS
} from '../utils/telemetry';

export interface TelemetryData {
  timestamp: number;
  receivedAt?: number | null;
  rpm?: number | null;
  speed?: number | null;
  coolantTemp?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  altitude?: number | null;
  gpsSpeed?: number | null;
  gpsSpeedValid?: boolean | null;
  engineLoad?: number | null;
  throttlePos?: number | null;
  fuelLevel?: number | null;
  ambientTemp?: number | null;
  voltage?: number | null;
  accelTime?: number | null;
  alertCoolant?: boolean;
  alertVoltage?: boolean;
  mafGps?: number | null;
  fuelSystemStatus?: number | null;
  estimatedFuelRateLph?: number | null;
  estimatedFuelEconomyKmL?: number | null;
  iat?: number | null;
  map?: number | null;
  timeLabel?: string;
}

// Instantaneous petrol fuel-economy estimate in km/L, from the same sample.
// Returns null for missing/non-finite/negative values; legitimate zero
// (e.g. idle) is preserved. No L/100km or L/h derivation here.
export function formatFuelEconomyKmL(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value.toFixed(1);
}

const FuelEconomyCard = ({ value, rate, timestamp, connectionOk }: {
  value: unknown; rate: unknown; timestamp: number | null; connectionOk: boolean;
}) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const ticker = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(ticker);
  }, []);

  const age = timestamp === null ? null : now - timestamp;
  const fresh = connectionOk && age !== null && age >= 0 && age <= STALE_THRESHOLD_MS;
  const formatted = fresh ? formatFuelEconomyKmL(value) : null;
  const formattedRate = fresh ? formatFuelEconomyKmL(rate) : null;
  const state = !connectionOk
    ? 'Disconnected'
    : age !== null && age > STALE_THRESHOLD_MS
    ? 'Reading too old'
    : !fresh
    ? 'Awaiting fresh reading'
    : formatted === null || formattedRate === null
    ? 'Estimate unavailable or incomplete'
    : 'Latest synced reading';

  return (
    <div className="glass-panel metric-summary-card">
      <div className="metric-summary-header">
        <span className="metric-summary-label">Estimated fuel economy</span>
        <Fuel size={16} color={formatted !== null ? 'var(--accent-cyan)' : 'var(--text-muted)'} aria-hidden="true" />
      </div>
      <div className="metric-summary-value">
        {formatted ?? 'N/A'}
        {formatted !== null && <small className="metric-summary-unit">km/L</small>}
      </div>
      <div className="metric-summary-subtext">
        <div data-testid="fuel-rate">
          Estimated fuel rate: {formattedRate !== null ? `${formattedRate} L/h` : 'N/A'}
        </div>
        <div>Petrol estimate · {state}</div>
      </div>
    </div>
  );
};

interface MapViewport {
  center: [number, number];
  zoom: number;
}

interface MapProps {
  latitude: number;
  longitude: number;
  routeData: TelemetryData[];
  autoFollow: boolean;
  onPauseFollow: () => void;
  onResumeFollow: () => void;
  initialView: MapViewport | null;
  onViewportChange: (view: MapViewport) => void;
}

const DynamicLeafletMap = ({
  latitude,
  longitude,
  routeData,
  autoFollow,
  onPauseFollow,
  onResumeFollow,
  initialView,
  onViewportChange
}: MapProps) => {
  const routeCoords = useMemo(() => {
    return routeData
      .filter(p => typeof p.latitude === 'number' && typeof p.longitude === 'number' && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && p.latitude !== 0 && p.longitude !== 0)
      .map(p => [p.latitude!, p.longitude!]);
  }, [routeData]);

  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<any>(null);
  const markerRef = useRef<any>(null);
  const polylineRef = useRef<any>(null);
  const [loaded, setLoaded] = useState(false);
  const autoFollowRef = useRef(autoFollow);
  autoFollowRef.current = autoFollow;
  const programmaticMoveRef = useRef(false);
  const latestCoordsRef = useRef<[number, number] | null>(null);
  const initialViewRef = useRef(initialView);
  initialViewRef.current = initialView;
  const onPauseFollowRef = useRef(onPauseFollow);
  onPauseFollowRef.current = onPauseFollow;
  const onViewportChangeRef = useRef(onViewportChange);
  onViewportChangeRef.current = onViewportChange;

  const pauseAutoFollow = useCallback(() => {
    autoFollowRef.current = false;
    onPauseFollowRef.current();
  }, []);

  const handleResumeFollow = useCallback(() => {
    autoFollowRef.current = true;
    onResumeFollow();
    const map = mapInstanceRef.current;
    const coords = latestCoordsRef.current;
    if (map && coords) {
      programmaticMoveRef.current = true;
      try {
        map.panTo(coords, { animate: false });
      } catch (_) {
      } finally {
        programmaticMoveRef.current = false;
      }
    }
  }, [onResumeFollow]);

  useEffect(() => {
    if (!document.getElementById('leaflet-css')) {
      const link = document.createElement('link');
      link.id = 'leaflet-css';
      link.rel = 'stylesheet';
      link.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      document.head.appendChild(link);
    }

    if (!document.getElementById('leaflet-js')) {
      const script = document.createElement('script');
      script.id = 'leaflet-js';
      script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      script.async = true;
      script.onload = () => setLoaded(true);
      document.body.appendChild(script);
    } else {
      if ((window as any).L) {
        setLoaded(true);
      } else {
        const script = document.getElementById('leaflet-js');
        if (script) {
          const oldOnload = script.onload;
          script.onload = (ev) => {
            if (oldOnload) (oldOnload as any)(ev);
            setLoaded(true);
          };
        }
      }
    }
  }, []);

  useEffect(() => {
    if (!loaded || !mapContainerRef.current) return;
    if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude) || (latitude === 0 && longitude === 0)) return;

    latestCoordsRef.current = [latitude, longitude];
    const L = (window as any).L;
    if (!L) return;

    if (!mapInstanceRef.current) {
      programmaticMoveRef.current = true;
      try {
        const preservedView = !autoFollowRef.current ? initialViewRef.current : null;
        const startCenter: [number, number] = preservedView ? preservedView.center : [latitude, longitude];
        const startZoom = preservedView ? preservedView.zoom : 15;
        const map = L.map(mapContainerRef.current, {
          zoomControl: true,
          attributionControl: false
        }).setView(startCenter, startZoom);
        mapInstanceRef.current = map;

        if (typeof map.on === 'function') {
          map.on('dragstart', () => {
            if (!programmaticMoveRef.current) {
              pauseAutoFollow();
            }
          });
          map.on('moveend zoomend', () => {
            if (
              !programmaticMoveRef.current &&
              typeof map.getCenter === 'function' &&
              typeof map.getZoom === 'function'
            ) {
              const center = map.getCenter();
              if (center && typeof center.lat === 'number' && typeof center.lng === 'number') {
                onViewportChangeRef.current({
                  center: [center.lat, center.lng],
                  zoom: map.getZoom(),
                });
              }
            }
          });
        }

        L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
          maxZoom: 19,
          maxNativeZoom: 16,
          attribution: 'Tiles &copy; Esri'
        }).addTo(map);

        L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
          maxZoom: 19,
          maxNativeZoom: 16
        }).addTo(map);

        markerRef.current = L.marker([latitude, longitude]).addTo(map);

        polylineRef.current = L.polyline(routeCoords, {
          color: '#5b8a9a',
          weight: 3.5,
          opacity: 0.85
        }).addTo(map);

        if (autoFollowRef.current && routeCoords.length > 1) {
          const bounds = polylineRef.current.getBounds();
          if (bounds && bounds.isValid && bounds.isValid()) {
            map.fitBounds(bounds, { padding: [24, 24], animate: false });
          }
        }
      } catch (_) {
      } finally {
        programmaticMoveRef.current = false;
      }
    } else {
      const map = mapInstanceRef.current;
      const marker = markerRef.current;
      const polyline = polylineRef.current;

      try {
        if (marker) marker.setLatLng([latitude, longitude]);
        if (polyline) polyline.setLatLngs(routeCoords);
        if (autoFollowRef.current) {
          programmaticMoveRef.current = true;
          try {
            map.panTo([latitude, longitude], { animate: false });
          } finally {
            programmaticMoveRef.current = false;
          }
        }
      } catch (_) {}
    }
  }, [loaded, latitude, longitude, routeCoords, pauseAutoFollow]);

  useEffect(() => {
    return () => {
      if (mapInstanceRef.current) {
        try {
          mapInstanceRef.current.stop();
          mapInstanceRef.current.remove();
        } catch (_) {}
        mapInstanceRef.current = null;
      }
    };
  }, []);

  return (
    <div
      style={{ position: 'relative', width: '100%', height: '100%', minHeight: '260px', borderRadius: 'var(--radius-sm)', overflow: 'hidden', background: 'var(--surface-inset)' }}
      onKeyDown={(e) => {
        if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
          pauseAutoFollow();
        }
      }}
    >
      <div ref={mapContainerRef} style={{ width: '100%', height: '100%', minHeight: '260px' }} />
      {!loaded && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
          Loading Map Layers...
        </div>
      )}
      {loaded && (
        <div className="map-follow-controls">
          {autoFollow ? (
            <button
              type="button"
              className="btn-secondary"
              aria-pressed="true"
              onClick={pauseAutoFollow}
              style={{ padding: '0.3rem 0.65rem', fontSize: '0.75rem', background: 'var(--header-bg)' }}
            >
              Following vehicle
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn-primary"
                onClick={handleResumeFollow}
                style={{ padding: '0.3rem 0.65rem', fontSize: '0.75rem' }}
              >
                Resume follow
              </button>
              <span className="visually-hidden" role="status" aria-live="polite">
                Map auto-follow paused
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default function TelemetryDashboard() {
  const { vehicles, activeVehicleId, activeVehicle, isLoading: vehiclesLoading, selectVehicle, buildUrl } = useVehicle();
  const [data, setData] = useState<TelemetryData[]>([]);
  const [currentPlausible, setCurrentPlausible] = useState<TelemetryData | null>(null);
  const [changesSupported, setChangesSupported] = useState<boolean | null>(null);
  const [activeChartTab, setActiveChartTab] = useState<'sync' | 'thermal' | 'load' | 'table'>('sync');
  const [connectionOk, setConnectionOk] = useState(true);
  const [showSecondarySignals, setShowSecondarySignals] = useState(false);
  const [mapAutoFollow, setMapAutoFollow] = useState(true);
  const lastMapViewRef = useRef<MapViewport | null>(null);

  const handlePauseMapFollow = useCallback(() => setMapAutoFollow(false), []);
  const handleResumeMapFollow = useCallback(() => {
    lastMapViewRef.current = null;
    setMapAutoFollow(true);
  }, []);
  const handleMapViewportChange = useCallback((view: MapViewport) => {
    lastMapViewRef.current = view;
  }, []);

  const recordsRef = useRef<globalThis.Map<string, TelemetryData>>(new globalThis.Map());
  const currentPlausibleRef = useRef<TelemetryData | null>(null);
  const cursorRef = useRef(0);
  const generationRef = useRef(0);
  const initializedRef = useRef(false);
  const latestTimestampRef = useRef<number | null>(null);

  const withTimeLabel = useCallback((item: TelemetryData): TelemetryData => ({
    ...item,
    timeLabel: new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  }), []);

  const CHANGE_PAGE_LIMIT = 500;
  const CHANGE_PAGES_PER_POLL = 4;

  const recordKey = useCallback((record: TelemetryData & { eventId?: string | number; ingestSeq?: number; vehicleId?: string }) => {
    const vehicle = record.vehicleId || activeVehicleId || 'all';
    if (record.eventId !== undefined && record.eventId !== null) return `${vehicle}:event:${record.eventId}`;
    if (record.ingestSeq !== undefined && record.ingestSeq !== null) return `${vehicle}:seq:${record.ingestSeq}`;
    return `${vehicle}:legacy:${record.timestamp}:${record.rpm}:${record.speed}:${record.latitude}:${record.longitude}`;
  }, [activeVehicleId]);

  const mergeRecords = useCallback((records: TelemetryData[], generation: number) => {
    if (generation !== generationRef.current) return;
    let plausibleUpdated = false;
    for (const record of records) {
      const labeled = withTimeLabel(record);
      recordsRef.current.set(recordKey(labeled as TelemetryData & { eventId?: string | number; ingestSeq?: number; vehicleId?: string }), labeled);
      if (isPlausibleCaptureTimestamp(labeled.timestamp)) {
        const prev = currentPlausibleRef.current;
        const nextSeq = Number((labeled as TelemetryData & { ingestSeq?: number }).ingestSeq || 0);
        const prevSeq = Number((prev as (TelemetryData & { ingestSeq?: number }) | null)?.ingestSeq || 0);
        if (!prev || labeled.timestamp > prev.timestamp || (labeled.timestamp === prev.timestamp && nextSeq >= prevSeq)) {
          currentPlausibleRef.current = labeled;
          latestTimestampRef.current = labeled.timestamp;
          plausibleUpdated = true;
        }
      }
    }
    if (plausibleUpdated) {
      setCurrentPlausible(currentPlausibleRef.current);
    }
    const allRecords = [...recordsRef.current.values()];
    const plausible = allRecords
      .filter(record => isPlausibleCaptureTimestamp(record.timestamp))
      .sort((a, b) => a.timestamp - b.timestamp);
    const nonPlausible = allRecords
      .filter(record => !isPlausibleCaptureTimestamp(record.timestamp))
      .sort((a, b) => a.timestamp - b.timestamp);
    const plausibleTail = plausible.slice(-2000);
    const remainingSlots = Math.max(0, 2000 - plausibleTail.length);
    const nonPlausibleTail = remainingSlots > 0 ? nonPlausible.slice(-remainingSlots) : [];
    const bounded = [...plausibleTail, ...nonPlausibleTail]
      .sort((a, b) => a.timestamp - b.timestamp);
    recordsRef.current = new globalThis.Map(bounded.map(record => [recordKey(record as TelemetryData & { eventId?: string | number; ingestSeq?: number; vehicleId?: string }), record]));
    setData(bounded);
  }, [recordKey, withTimeLabel]);

  const fetchChanges = useCallback(async (cursor: number, generation: number, signal: AbortSignal) => {
    const records: TelemetryData[] = [];
    let nextCursor = cursor;
    let hasMore = true;
    let pages = 0;
    while (hasMore && pages++ < CHANGE_PAGES_PER_POLL) {
      const response = await apiFetch(buildUrl('/api/telemetry/changes', { cursor: nextCursor, limit: CHANGE_PAGE_LIMIT }), { signal });
      if (response.status === 404 || response.status === 501) return null;
      if (!response.ok) throw new Error(`Telemetry changes HTTP ${response.status}`);
      const result = await response.json() as { records?: TelemetryData[]; nextCursor?: number; hasMore?: boolean };
      records.push(...(Array.isArray(result.records) ? result.records : []));
      const returnedCursor = typeof result.nextCursor === 'number' ? result.nextCursor : nextCursor;
      hasMore = !!result.hasMore && returnedCursor > nextCursor;
      nextCursor = returnedCursor;
    }
    if (!signal.aborted && generation === generationRef.current) cursorRef.current = nextCursor;
    return { records, hasMore };
  }, [buildUrl]);

  const fetchLatest = useCallback(async (signal: AbortSignal) => {
    const response = await apiFetch(buildUrl('/api/telemetry/latest'), { signal });
    if (!response.ok) throw new Error(`Telemetry latest HTTP ${response.status}`);
    return await response.json() as TelemetryData | null;
  }, [buildUrl]);

  useEffect(() => {
    generationRef.current++;
    recordsRef.current = new globalThis.Map();
    currentPlausibleRef.current = null;
    cursorRef.current = 0;
    setChangesSupported(null);
    initializedRef.current = false;
    latestTimestampRef.current = null;
    setCurrentPlausible(null);
    setData([]);
    setConnectionOk(true);
    setMapAutoFollow(true);
    lastMapViewRef.current = null;
  }, [activeVehicleId]);

  const pollTelemetry = useCallback(async (signal: AbortSignal) => {
    const generation = generationRef.current;
    const requestIsCurrent = () => !signal.aborted && generation === generationRef.current;
    try {
      if (!initializedRef.current) {
        const snapshotRes = await apiFetch(buildUrl('/api/telemetry/snapshot', { limit: 2000 }), { signal });
        if (snapshotRes.status === 404 || snapshotRes.status === 501) {
          const historyRes = await apiFetch(buildUrl('/api/telemetry/history', { limit: 2000 }), { signal });
          if (!historyRes.ok) throw new Error(`Telemetry history HTTP ${historyRes.status}`);
          const history = await historyRes.json();
          if (!requestIsCurrent()) return;
          const historyRecords: Array<TelemetryData & { ingestSeq?: number }> = Array.isArray(history) ? history : [];
          if (historyRecords.length) mergeRecords(historyRecords, generation);

          let maxSeq = 0;
          for (const r of historyRecords) {
            if (typeof r.ingestSeq === 'number' && r.ingestSeq > maxSeq) {
              maxSeq = r.ingestSeq;
            }
          }
          cursorRef.current = maxSeq;
          const historySupportsChanges = maxSeq > 0 || historyRecords.length === 0;
          setChangesSupported(historySupportsChanges);
          if (!historySupportsChanges) {
            const latestData = await fetchLatest(signal);
            if (!requestIsCurrent()) return;
            if (latestData) mergeRecords([latestData], generation);
          }
        } else {
          if (!snapshotRes.ok) throw new Error(`Telemetry snapshot HTTP ${snapshotRes.status}`);
          const snapshot = await snapshotRes.json() as { records?: TelemetryData[]; snapshotCursor?: number };
          if (!requestIsCurrent()) return;
          const records = Array.isArray(snapshot.records) ? snapshot.records : [];
          if (records.length) mergeRecords(records, generation);
          cursorRef.current = typeof snapshot.snapshotCursor === 'number' ? snapshot.snapshotCursor : 0;
          setChangesSupported(true);
        }
        initializedRef.current = true;
      } else {
        const changePage = changesSupported === false ? null : await fetchChanges(cursorRef.current, generation, signal);
        if (!requestIsCurrent()) return;
        if (changePage === null) {
          setChangesSupported(false);
          const record = await fetchLatest(signal);
          if (!requestIsCurrent()) return;
          if (record) mergeRecords([record], generation);
        } else if (changePage.records.length) {
          mergeRecords(changePage.records, generation);
        }
      }
      if (requestIsCurrent()) setConnectionOk(true);
    } catch (err) {
      if (requestIsCurrent() && !isAbortError(err)) {
        setConnectionOk(false);
      }
      throw err;
    }
  }, [buildUrl, changesSupported, fetchChanges, fetchLatest, mergeRecords]);

  const pollingInterval = useCallback(() => {
    const timestamp = latestTimestampRef.current;
    return timestamp === null || Date.now() - timestamp > STALE_THRESHOLD_MS ? 15000 : 3000;
  }, []);

  const rawLatest = useMemo(() => {
    const selected = selectCurrentTelemetrySample(data);
    if (currentPlausible && isPlausibleCaptureTimestamp(currentPlausible.timestamp)) {
      if (!selected.isPlausible || !selected.sample || currentPlausible.timestamp >= selected.sample.timestamp) {
        return currentPlausible;
      }
    }
    return selected.isPlausible ? selected.sample : null;
  }, [data, currentPlausible]);
  const waitingForValidReading = data.length > 0 && rawLatest === null;
  // Wait for vehicle selection to resolve, and never poll mixed engine data.
  const telemetryEnabled = !vehiclesLoading && (activeVehicleId !== 'all' || vehicles.length <= 1);
  useVisibilityPolling(pollTelemetry, pollingInterval, [activeVehicleId, buildUrl], telemetryEnabled);

  // The snapshot can be full of future-dated rows. Recover a plausible sample
  // independently so a failed latest request cannot interrupt change polling.
  useVisibilityPolling(async (signal) => {
    const generation = generationRef.current;
    if (!initializedRef.current || currentPlausibleRef.current) return;
    const record = await fetchLatest(signal);
    if (signal.aborted || generation !== generationRef.current || currentPlausibleRef.current) return;
    if (!record || !isPlausibleCaptureTimestamp(record.timestamp)) return false;
    mergeRecords([record], generation);
  }, 15000, [activeVehicleId, fetchLatest], telemetryEnabled && changesSupported === true && waitingForValidReading);

  const latestTimestamp = rawLatest?.timestamp ?? null;

  const plausibleRecords = useMemo(
    () => data.filter(record => isPlausibleCaptureTimestamp(record.timestamp)),
    [data]
  );

  const chartSeries = useMemo(
    () => buildElapsedTimeSeries(plausibleRecords, { gapThresholdMs: TELEMETRY_GAP_BREAK_MS }),
    [plausibleRecords]
  );

  const chartTimeDomain = useMemo(
    () => computeNumericAxisDomain(chartSeries.points.map(point => point.timestamp), 15_000),
    [chartSeries]
  );

  const tableRecords = useMemo(
    () => [...plausibleRecords].sort((a, b) => b.timestamp - a.timestamp).slice(0, 100),
    [plausibleRecords]
  );

  const latest: TelemetryData = {
    timestamp: rawLatest?.timestamp ?? 0,
    receivedAt: rawLatest?.receivedAt ?? null,
    rpm: rawLatest?.rpm ?? null,
    speed: rawLatest?.speed ?? null,
    coolantTemp: rawLatest?.coolantTemp ?? null,
    latitude: rawLatest?.latitude ?? 0,
    longitude: rawLatest?.longitude ?? 0,
    altitude: rawLatest?.altitude ?? null,
    gpsSpeed: rawLatest?.gpsSpeed ?? null,
    gpsSpeedValid: rawLatest?.gpsSpeedValid ?? null,
    engineLoad: rawLatest?.engineLoad ?? null,
    throttlePos: rawLatest?.throttlePos ?? null,
    fuelLevel: rawLatest?.fuelLevel ?? null,
    ambientTemp: rawLatest?.ambientTemp ?? null,
    voltage: rawLatest?.voltage ?? null,
    accelTime: rawLatest?.accelTime ?? null,
    alertCoolant: !!rawLatest?.alertCoolant,
    alertVoltage: !!rawLatest?.alertVoltage,
    estimatedFuelEconomyKmL: rawLatest?.estimatedFuelEconomyKmL ?? null,
    estimatedFuelRateLph: rawLatest?.estimatedFuelRateLph ?? null,
    iat: rawLatest?.iat ?? null,
    map: rawLatest?.map ?? null,
  };

  const hasGps = typeof latest.latitude === 'number' && typeof latest.longitude === 'number' &&
    latest.latitude !== 0 && latest.longitude !== 0 &&
    Math.abs(latest.latitude) <= 90 && Math.abs(latest.longitude) <= 180;

  // Requirement 5: Multiple vehicles & All Vehicles selected -> vehicle-oriented summary
  if (activeVehicleId === 'all' && vehicles.length > 1) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
        <PageHeader
          title="Vehicle Telemetry"
          subtitle="Telemetry readings are vehicle-specific. Select a vehicle below or from the header to inspect its live signals."
        />

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 280px), 1fr))', gap: '1rem' }}>
          {vehicles.map(v => (
            <div key={v.id} className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <Car size={18} color="var(--accent-cyan)" />
                  <strong style={{ fontSize: '1.05rem', color: 'var(--text-primary)' }}>{v.name}</strong>
                </div>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                  {v.tankLitres ? `${v.tankLitres}L Tank` : 'Standard Tank'}
                </span>
              </div>
              <p style={{ fontSize: '0.825rem', color: 'var(--text-secondary)', margin: 0 }}>
                {v.recordCount?.telemetry ? `${v.recordCount.telemetry.toLocaleString()} telemetry points recorded` : 'Registered vehicle'}
              </p>
              <button
                type="button"
                className="btn-primary"
                onClick={() => selectVehicle(v.id)}
                style={{ marginTop: '0.25rem', alignSelf: 'flex-start' }}
              >
                Inspect Telemetry →
              </button>
            </div>
          ))}
        </div>

        <div style={{ padding: '1rem 0' }}>
          <Link href="/garage" className="btn-secondary">
            Manage Garage & Vehicles →
          </Link>
        </div>
      </div>
    );
  }

  const currentVehicleName = activeVehicle?.name || (vehicles.length > 0 ? vehicles[0].name : 'Vehicle');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <PageHeader
        title={currentVehicleName}
        subtitle="Recorded vehicle signals, synchronized charts, and the latest location snapshot."
      />

      {/* Truthful Data Status Banner */}
      <DataFreshness
        connectionOk={connectionOk}
        timestamp={latestTimestamp}
        receivedAt={latest.receivedAt}
        vehicleName={currentVehicleName}
        waitingForValidReading={waitingForValidReading}
      />

      {/* Safety Warning Banners */}
      {(latest.alertCoolant || latest.alertVoltage) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          {latest.alertCoolant && (
            <div style={{
              background: 'var(--accent-red-bg)',
              border: '1px solid var(--accent-red)',
              color: 'var(--accent-red)',
              padding: '0.75rem 1rem',
              borderRadius: 'var(--radius-sm)',
              fontSize: '0.875rem',
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: '0.5rem'
            }}>
              <AlertCircle size={18} />
              <span>
                Coolant temperature warning: {typeof latest.coolantTemp === 'number' ? `${Math.round(latest.coolantTemp)}°C` : 'N/A'}. Check cooling system.
              </span>
            </div>
          )}
          {latest.alertVoltage && (
            <div style={{
              background: 'var(--accent-amber-bg)',
              border: '1px solid var(--accent-amber)',
              color: 'var(--accent-amber)',
              padding: '0.75rem 1rem',
              borderRadius: 'var(--radius-sm)',
              fontSize: '0.875rem',
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: '0.5rem'
            }}>
              <Battery size={18} />
              <span>
                Battery voltage low ({typeof latest.voltage === 'number' ? `${latest.voltage.toFixed(1)}V` : 'N/A'}). Check alternator charging.
              </span>
            </div>
          )}
        </div>
      )}

      {/* Primary Metrics Grid (Sensible precision, no arbitrary progress bars) */}
      <div className="telemetry-primary-grid">
        {/* Speed */}
        <MetricSummary
          label="Speed"
          value={typeof latest.speed === 'number' ? Math.round(latest.speed) : 'N/A'}
          unit={typeof latest.speed === 'number' ? 'km/h' : undefined}
          icon={<Navigation size={16} />}
          subtext={(() => {
            const knownGps = resolveKnownGpsSpeed(latest);
            return knownGps !== null ? `GPS speed: ${Math.round(knownGps)} km/h` : 'GPS speed: N/A';
          })()}
        />

        {/* Engine Speed (RPM) */}
        <MetricSummary
          label="Engine Speed"
          value={typeof latest.rpm === 'number' ? Math.round(latest.rpm).toLocaleString() : 'N/A'}
          unit={typeof latest.rpm === 'number' ? 'RPM' : undefined}
          icon={<Activity size={16} />}
          subtext="Crankshaft rotational speed"
        />

        {/* Estimated Fuel Economy */}
        <FuelEconomyCard
          value={latest.estimatedFuelEconomyKmL}
          rate={latest.estimatedFuelRateLph}
          timestamp={latestTimestamp}
          connectionOk={connectionOk}
        />

        {/* Coolant Temperature */}
        <MetricSummary
          label="Coolant Temp"
          value={typeof latest.coolantTemp === 'number' ? Math.round(latest.coolantTemp) : 'N/A'}
          unit={typeof latest.coolantTemp === 'number' ? '°C' : undefined}
          icon={<Thermometer size={16} />}
          subtext={typeof latest.ambientTemp === 'number' ? `Ambient: ${Math.round(latest.ambientTemp)}°C` : 'Ambient: N/A'}
        />

        {/* System Voltage */}
        <MetricSummary
          label="System Voltage"
          value={typeof latest.voltage === 'number' ? latest.voltage.toFixed(1) : 'N/A'}
          unit={typeof latest.voltage === 'number' ? 'V' : undefined}
          icon={<Battery size={16} />}
          subtext={typeof latest.voltage === 'number' ? (latest.voltage >= 13.2 ? 'Alternator charging' : 'Battery discharging') : 'N/A'}
        />

        {/* Fuel Level */}
        <MetricSummary
          label="Fuel level"
          value={typeof latest.fuelLevel === 'number' ? Math.round(latest.fuelLevel) : 'Unavailable'}
          unit={typeof latest.fuelLevel === 'number' ? '%' : undefined}
          icon={<Fuel size={16} />}
          subtext={typeof latest.fuelLevel === 'number' ? (latest.fuelLevel < 15 ? 'Low fuel reserve' : 'Normal level') : 'No fuel-level reading received'}
        />
      </div>

      {/* Secondary Signals Disclosure Toggle */}
      <div className="glass-panel" style={{ padding: '0.65rem 1rem' }}>
        <button
          type="button"
          onClick={() => setShowSecondarySignals(prev => !prev)}
          style={{
            background: 'transparent',
            border: 'none',
            color: 'var(--text-secondary)',
            fontSize: '0.825rem',
            fontWeight: 500,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
            padding: '0.2rem 0'
          }}
          aria-expanded={showSecondarySignals}
        >
          <span>More signals (Load, Throttle, IAT, MAP, Sprint time)</span>
          {showSecondarySignals ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </button>

        {showSecondarySignals && (
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 180px), 1fr))',
            gap: '0.75rem',
            marginTop: '0.85rem',
            paddingTop: '0.85rem',
            borderTop: '1px solid var(--border)'
          }}>
            <MetricSummary
              label="Engine Load"
              value={typeof latest.engineLoad === 'number' ? `${Math.round(latest.engineLoad)}%` : 'N/A'}
              subtext="Calculated load value"
            />
            <MetricSummary
              label="Throttle Position"
              value={typeof latest.throttlePos === 'number' ? `${Math.round(latest.throttlePos)}%` : 'N/A'}
              subtext="Absolute throttle"
            />
            <MetricSummary
              label="Intake Air (IAT)"
              value={typeof latest.iat === 'number' ? `${Math.round(latest.iat)}°C` : 'N/A'}
              icon={<Wind size={15} />}
              subtext="Manifold intake temp"
            />
            <MetricSummary
              label="Manifold (MAP)"
              value={typeof latest.map === 'number' ? `${Math.round(latest.map)} kPa` : 'N/A'}
              icon={<Gauge size={15} />}
              subtext={typeof latest.map === 'number' ? (latest.map > 101.3 ? 'Positive boost' : 'Atmospheric/vacuum') : 'N/A'}
            />
            <MetricSummary
              label="0-100 km/h Accel"
              value={typeof latest.accelTime === 'number' ? `${latest.accelTime.toFixed(1)}s` : 'N/A'}
              icon={<Flame size={15} />}
              subtext={typeof latest.accelTime === 'number' ? 'Sprint completed' : 'Awaiting sprint'}
            />
          </div>
        )}
      </div>

      {/* Synchronized Speed and RPM Charts */}
      <section className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }} aria-label="Telemetry charts">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div>
            <h2 style={{ fontSize: '1rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
              Recorded Signal Window
            </h2>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
              {plausibleRecords.length > 0
                ? `${plausibleRecords.length} samples · elapsed time${chartSeries.gapCount > 0 ? ` · ${chartSeries.gapCount} upload ${chartSeries.gapCount === 1 ? 'gap' : 'gaps'}` : ''}`
                : data.length > 0
                ? 'Waiting for valid capture timestamps'
                : 'Awaiting samples'}
            </span>
          </div>

          {/* Chart views tab */}
          <div style={{ display: 'flex', flexWrap: 'wrap', maxWidth: '100%', gap: '4px', background: 'var(--surface-inset)', padding: '3px', borderRadius: 'var(--radius-sm)' }}>
            <button
              type="button"
              className={`nav-link ${activeChartTab === 'sync' ? 'active' : ''}`}
              aria-pressed={activeChartTab === 'sync'}
              onClick={() => setActiveChartTab('sync')}
              style={{ padding: '0.3rem 0.65rem', fontSize: '0.8rem' }}
            >
              Speed &amp; RPM
            </button>
            <button
              type="button"
              className={`nav-link ${activeChartTab === 'thermal' ? 'active' : ''}`}
              aria-pressed={activeChartTab === 'thermal'}
              onClick={() => setActiveChartTab('thermal')}
              style={{ padding: '0.3rem 0.65rem', fontSize: '0.8rem' }}
            >
              Thermals
            </button>
            <button
              type="button"
              className={`nav-link ${activeChartTab === 'load' ? 'active' : ''}`}
              aria-pressed={activeChartTab === 'load'}
              onClick={() => setActiveChartTab('load')}
              style={{ padding: '0.3rem 0.65rem', fontSize: '0.8rem' }}
            >
              Load &amp; Pressure
            </button>
            <button
              type="button"
              className={`nav-link ${activeChartTab === 'table' ? 'active' : ''}`}
              aria-pressed={activeChartTab === 'table'}
              onClick={() => setActiveChartTab('table')}
              style={{ padding: '0.3rem 0.65rem', fontSize: '0.8rem' }}
            >
              Readings Table
            </button>
          </div>
        </div>

        {data.length === 0 ? (
          <EmptyState
            icon={<Activity size={32} />}
            title="Awaiting telemetry transmission"
            description="Pair your Android app, connect its OBD adapter, and verify the first upload. Recorded charts appear here once measurements arrive."
            action={<Link href="/pair" className="btn-primary">Pair head unit</Link>}
          />
        ) : plausibleRecords.length === 0 ? (
          <div style={{ padding: '2rem 1rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            No valid readings available yet.
          </div>
        ) : activeChartTab === 'table' ? (
          <div className="readings-table-scroll" tabIndex={0} role="region" aria-label="Recorded telemetry readings table">
            <table className="readings-data-table">
              <caption className="visually-hidden">Recorded telemetry readings ordered newest first</caption>
              <thead className="sticky-table-head">
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Speed (km/h)</th>
                  <th scope="col">GPS (km/h)</th>
                  <th scope="col">RPM</th>
                  <th scope="col">Coolant (°C)</th>
                  <th scope="col">Voltage (V)</th>
                  <th scope="col">Est. km/L</th>
                </tr>
              </thead>
              <tbody>
                {tableRecords.map((row, idx) => {
                  const knownGps = resolveKnownGpsSpeed(row);
                  const knownEconomy = formatFuelEconomyKmL(row.estimatedFuelEconomyKmL);
                  return (
                    <tr key={`${row.timestamp}-${idx}`}>
                      <th scope="row">{row.timeLabel || formatClockTick(row.timestamp)}</th>
                      <td>{typeof row.speed === 'number' && Number.isFinite(row.speed) ? Math.round(row.speed) : 'N/A'}</td>
                      <td>{knownGps !== null ? Math.round(knownGps) : 'N/A'}</td>
                      <td>{typeof row.rpm === 'number' && Number.isFinite(row.rpm) ? Math.round(row.rpm).toLocaleString() : 'N/A'}</td>
                      <td>{typeof row.coolantTemp === 'number' && Number.isFinite(row.coolantTemp) ? Math.round(row.coolantTemp) : 'N/A'}</td>
                      <td>{typeof row.voltage === 'number' && Number.isFinite(row.voltage) ? row.voltage.toFixed(1) : 'N/A'}</td>
                      <td>{knownEconomy ?? 'N/A'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : activeChartTab === 'sync' ? (
          /* Stacked Synchronized Speed and RPM Charts */
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {/* Speed Chart */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '4px' }}>
                <span style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--accent-cyan)' }}>
                  Vehicle Speed (km/h)
                </span>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                  Current: {typeof latest.speed === 'number' ? `${Math.round(latest.speed)} km/h` : 'N/A'}
                </span>
              </div>
              <div style={{ height: '170px', width: '100%' }}>
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={chartSeries.points} syncId="telemetry-readings" margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
                    <XAxis
                      dataKey="timestamp"
                      type="number"
                      scale="time"
                      domain={chartTimeDomain}
                      tickFormatter={formatClockTick}
                      stroke="var(--text-muted)"
                      fontSize={11}
                      minTickGap={36}
                      hide
                    />
                    <YAxis stroke="var(--text-muted)" fontSize={11} domain={[0, 'auto']} />
                    <Tooltip
                      labelFormatter={(val) => typeof val === 'number' ? formatClockTick(val) : String(val)}
                      contentStyle={{ backgroundColor: 'var(--chart-tooltip-bg)', border: '1px solid var(--chart-tooltip-border)', color: 'var(--text-primary)', borderRadius: 'var(--radius-sm)', fontSize: '12px' }}
                    />
                    <Line
                      type="monotone"
                      dataKey="speed"
                      name="Speed (km/h)"
                      stroke="var(--chart-1)"
                      dot={plausibleRecords.length <= 1 ? { r: 3 } : false}
                      strokeWidth={2}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>

            {/* Engine Speed (RPM) Chart */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '4px' }}>
                <span style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--chart-2)' }}>
                  Engine Speed (RPM)
                </span>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                  Current: {typeof latest.rpm === 'number' ? `${Math.round(latest.rpm)} RPM` : 'N/A'}
                </span>
              </div>
              <div style={{ height: '170px', width: '100%' }}>
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={chartSeries.points} syncId="telemetry-readings" margin={{ top: 5, right: 10, left: -10, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
                    <XAxis
                      dataKey="timestamp"
                      type="number"
                      scale="time"
                      domain={chartTimeDomain}
                      tickFormatter={formatClockTick}
                      stroke="var(--text-muted)"
                      fontSize={11}
                      minTickGap={36}
                    />
                    <YAxis stroke="var(--text-muted)" fontSize={11} domain={[0, 'auto']} />
                    <Tooltip
                      labelFormatter={(val) => typeof val === 'number' ? formatClockTick(val) : String(val)}
                      contentStyle={{ backgroundColor: 'var(--chart-tooltip-bg)', border: '1px solid var(--chart-tooltip-border)', color: 'var(--text-primary)', borderRadius: 'var(--radius-sm)', fontSize: '12px' }}
                    />
                    <Line
                      type="monotone"
                      dataKey="rpm"
                      name="Engine RPM"
                      stroke="var(--chart-2)"
                      dot={plausibleRecords.length <= 1 ? { r: 3 } : false}
                      strokeWidth={2}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>
        ) : activeChartTab === 'thermal' ? (
          /* Thermal Signals Chart */
          <div style={{ height: '320px', width: '100%' }}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartSeries.points} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
                <XAxis
                  dataKey="timestamp"
                  type="number"
                  scale="time"
                  domain={chartTimeDomain}
                  tickFormatter={formatClockTick}
                  stroke="var(--text-muted)"
                  fontSize={11}
                  minTickGap={36}
                />
                <YAxis stroke="var(--text-muted)" fontSize={11} unit="°C" />
                <Tooltip
                  labelFormatter={(val) => typeof val === 'number' ? formatClockTick(val) : String(val)}
                  contentStyle={{ backgroundColor: 'var(--chart-tooltip-bg)', border: '1px solid var(--chart-tooltip-border)', color: 'var(--text-primary)', borderRadius: 'var(--radius-sm)', fontSize: '12px' }}
                />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Line type="monotone" dataKey="coolantTemp" name="Coolant (°C)" stroke="var(--chart-1)" dot={plausibleRecords.length <= 1 ? { r: 3 } : false} strokeWidth={2} connectNulls={false} isAnimationActive={false} />
                <Line type="monotone" dataKey="ambientTemp" name="Ambient (°C)" stroke="var(--chart-2)" dot={plausibleRecords.length <= 1 ? { r: 3 } : false} strokeWidth={1.5} connectNulls={false} isAnimationActive={false} />
                <Line type="monotone" dataKey="iat" name="Intake Air (°C)" stroke="var(--chart-4)" dot={plausibleRecords.length <= 1 ? { r: 3 } : false} strokeWidth={1.5} connectNulls={false} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        ) : (
          /* Load & Pressure Chart */
          <div style={{ height: '320px', width: '100%' }}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartSeries.points} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
                <XAxis
                  dataKey="timestamp"
                  type="number"
                  scale="time"
                  domain={chartTimeDomain}
                  tickFormatter={formatClockTick}
                  stroke="var(--text-muted)"
                  fontSize={11}
                  minTickGap={36}
                />
                <YAxis yAxisId="left" stroke="var(--text-muted)" fontSize={11} unit="%" />
                <YAxis yAxisId="right" orientation="right" stroke="var(--text-muted)" fontSize={11} unit=" kPa" />
                <Tooltip
                  labelFormatter={(val) => typeof val === 'number' ? formatClockTick(val) : String(val)}
                  contentStyle={{ backgroundColor: 'var(--chart-tooltip-bg)', border: '1px solid var(--chart-tooltip-border)', color: 'var(--text-primary)', borderRadius: 'var(--radius-sm)', fontSize: '12px' }}
                />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Line yAxisId="left" type="monotone" dataKey="engineLoad" name="Engine Load (%)" stroke="var(--chart-1)" dot={plausibleRecords.length <= 1 ? { r: 3 } : false} strokeWidth={2} connectNulls={false} isAnimationActive={false} />
                <Line yAxisId="left" type="monotone" dataKey="throttlePos" name="Throttle (%)" stroke="var(--chart-2)" dot={plausibleRecords.length <= 1 ? { r: 3 } : false} strokeWidth={1.5} connectNulls={false} isAnimationActive={false} />
                <Line yAxisId="right" type="monotone" dataKey="map" name="Manifold Pressure (kPa)" stroke="var(--chart-3)" dot={plausibleRecords.length <= 1 ? { r: 3 } : false} strokeWidth={2} connectNulls={false} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </section>

      {/* Compact Location Tracking Map (Placed BELOW primary content) */}
      <section className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }} aria-label="Vehicle location">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <MapIcon size={16} color="var(--accent-cyan)" />
            <h2 style={{ fontSize: '0.95rem', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
              Location &amp; Route Preview
            </h2>
          </div>
          {hasGps && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
              <span>Altitude: {typeof latest.altitude === 'number' ? `${Math.round(latest.altitude)}m` : 'N/A'}</span>
              <a
                href={`https://www.google.com/maps/search/?api=1&query=${latest.latitude},${latest.longitude}`}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: 'var(--accent-cyan)', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '3px' }}
              >
                <span>{latest.latitude!.toFixed(5)}, {latest.longitude!.toFixed(5)}</span>
                <ExternalLink size={12} />
              </a>
            </div>
          )}
        </div>

        {hasGps ? (
          <div style={{ height: '260px', width: '100%', borderRadius: 'var(--radius-sm)', overflow: 'hidden' }}>
            <DynamicLeafletMap
              key={activeVehicleId}
              latitude={latest.latitude!}
              longitude={latest.longitude!}
              routeData={plausibleRecords}
              autoFollow={mapAutoFollow}
              onPauseFollow={handlePauseMapFollow}
              onResumeFollow={handleResumeMapFollow}
              initialView={lastMapViewRef.current}
              onViewportChange={handleMapViewportChange}
            />
          </div>
        ) : (
          <div style={{
            padding: '1.25rem',
            background: 'var(--surface-inset)',
            borderRadius: 'var(--radius-sm)',
            border: '1px solid var(--border)',
            display: 'flex',
            alignItems: 'center',
            gap: '0.75rem',
            color: 'var(--text-secondary)'
          }}>
            <Navigation size={20} color="var(--text-muted)" style={{ flexShrink: 0 }} />
            <div>
              <strong style={{ color: 'var(--text-primary)', display: 'block', fontSize: '0.85rem' }}>
                GPS location unavailable
              </strong>
              <span style={{ fontSize: '0.775rem', color: 'var(--text-muted)' }}>
                No satellite coordinates received in recent sample. GPS position updates automatically when available.
              </span>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
