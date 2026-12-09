import { test, expect, type Page } from '@playwright/test';
import { e2eConfigured, establishCachedBrowserSession } from './e2e-auth';

const now = Date.UTC(2026, 9, 18, 14, 0, 0);

const baseVehicle = { id: 'default', name: 'Perodua Myvi', tankLitres: 36 };

const sampleSummary = {
  durationMin: 18,
  distanceKm: 12.4,
  avgSpeed: 41.3,
  maxSpeed: 84.5,
  maxRpm: 3200,
  pointCount: 40,
  fuelEfficiencyKmL: 15.2,
  fuelUsedPercent: 3.1,
  driverScore: 92,
  estimatedFuelUsedLitres: 0.816,
  estimatedFuelEconomyKmL: 15.2,
  estimatedIdleFuelLitres: 0.024,
  idleSeconds: 42,
  distanceSource: 'obd-speed',
  startLocation: null,
  endLocation: null,
  quality: {
    coverageRatio: 0.98,
    fuelCoverageRatio: 0.96,
    economyCoverageRatio: 0.95,
    distanceCoverageRatio: 1,
    idleStateCoverageRatio: 1,
    idleFuelCoverageRatio: 1,
    gapCount: 1,
  },
};

function makeDrive(id: string, offsetMs = 0) {
  return {
    id,
    vehicleId: 'default',
    label: `Drive ${id}`,
    startTime: now - 1800_000 - offsetMs,
    endTime: now - offsetMs,
    summary: { ...sampleSummary },
  };
}

async function setupSession(page: Page, vehicles = [baseVehicle]) {
  await establishCachedBrowserSession(page);
  await page.clock.setFixedTime(new Date(now));
  await page.addInitScript((vehicleId: string) => {
    localStorage.setItem('obd_active_vehicle_id', vehicleId);
  }, vehicles[0]?.id ?? 'default');
  await page.route('**/api/vehicles', route => route.fulfill({ json: vehicles }));
}

test.beforeEach(() => test.skip(!e2eConfigured(), 'Disposable local backend credentials required'));

test.describe('Wave 2 — Navigation & Usability', () => {
  for (const viewport of [
    { label: 'mobile 320x568', width: 320, height: 568 },
    { label: '200% zoom equivalent 640x360', width: 640, height: 360 },
  ]) {
    test(`mobile drawer scrolls so Sign out is reachable (${viewport.label})`, async ({ page }) => {
      await setupSession(page);
      await page.route('**/api/telemetry/snapshot*', route => route.fulfill({ json: { records: [], snapshotCursor: 0 } }));
      await page.route('**/api/telemetry/changes*', route => route.fulfill({ json: { records: [], nextCursor: 0, hasMore: false } }));

      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');

      await page.getByRole('button', { name: 'Open navigation menu', exact: true }).click();
      const drawer = page.locator('.mobile-nav-drawer');
      await expect(drawer).toBeVisible();

      const drawerMetrics = await drawer.evaluate(el => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        overflowY: getComputedStyle(el).overflowY,
      }));
      expect(drawerMetrics.overflowY).toBe('auto');
      expect(drawerMetrics.scrollHeight).toBeGreaterThan(drawerMetrics.clientHeight);

      const drawerBox = await drawer.boundingBox();
      expect(drawerBox).not.toBeNull();
      expect(drawerBox!.y + drawerBox!.height).toBeLessThanOrEqual(viewport.height + 1);

      const signOutBtn = drawer.getByRole('button', { name: 'Sign out', exact: true });
      await signOutBtn.focus();
      await expect(signOutBtn).toBeFocused();
      await expect.poll(async () => {
        const box = await signOutBtn.boundingBox();
        if (!box) return false;
        return box.y >= drawerBox!.y - 1 && box.y + box.height <= viewport.height + 1;
      }).toBe(true);
    });
  }

  test('vehicle picker with 20 vehicles scrolls inside short viewports and keeps Manage Garage reachable by keyboard', async ({ page }) => {
    const twentyVehicles = Array.from({ length: 20 }, (_, i) => ({
      id: `veh-${i + 1}`,
      name: `Fleet Car ${String(i + 1).padStart(2, '0')}`,
      tankLitres: 40 + (i % 10),
    }));
    await setupSession(page, twentyVehicles);
    await page.route('**/api/telemetry/snapshot*', route => route.fulfill({ json: { records: [], snapshotCursor: 0 } }));
    await page.route('**/api/telemetry/changes*', route => route.fulfill({ json: { records: [], nextCursor: 0, hasMore: false } }));

    for (const viewport of [
      { width: 640, height: 360 },
      { width: 320, height: 568 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto('/');

      const pickerBtn = page.locator('.vehicle-picker-btn');
      await pickerBtn.click();
      const dropdown = page.locator('#vehicle-picker-dropdown');
      await expect(dropdown).toBeVisible();

      const metrics = await dropdown.evaluate(el => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        overflowY: getComputedStyle(el).overflowY,
      }));
      expect(metrics.overflowY).toBe('auto');
      expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);

      const dropdownBox = await dropdown.boundingBox();
      expect(dropdownBox).not.toBeNull();
      expect(dropdownBox!.y + dropdownBox!.height).toBeLessThanOrEqual(viewport.height + 1);
      expect(dropdownBox!.x + dropdownBox!.width).toBeLessThanOrEqual(viewport.width + 1);

      const firstItem = dropdown.locator('.vehicle-menu-item').first();
      await firstItem.focus();
      await page.keyboard.press('End');

      const manageLink = dropdown.getByRole('link', { name: /Manage Garage/i });
      await expect(manageLink).toBeFocused();
      await expect.poll(async () => {
        const box = await manageLink.boundingBox();
        if (!box) return false;
        return box.y >= dropdownBox!.y - 1 && box.y + box.height <= viewport.height + 1;
      }).toBe(true);
    }
  });

  test('trips places history above summary cards on 320px mobile with compact fields and rankings below', async ({ page }) => {
    await setupSession(page);
    await page.route('**/api/drives*', route => route.fulfill({ json: [makeDrive('mob-1'), makeDrive('mob-2', 7200_000)] }));
    await page.route('**/api/trips/leaderboard*', route => route.fulfill({
      json: {
        best_efficiency: [makeDrive('mob-1')],
        longest_distance: [makeDrive('mob-1')],
        highest_speed: [makeDrive('mob-1')],
        longest_duration: [makeDrive('mob-1')],
      },
    }));

    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/trips');

    const historySection = page.getByRole('region', { name: 'Trip history' });
    const summaryGrid = page.locator('.trips-summary-grid');
    const leaderboardSection = page.getByRole('region', { name: 'Trip leaderboard' });

    await expect(historySection).toContainText('Drive #mob-1');
    const historyBox = await historySection.boundingBox();
    const summaryBox = await summaryGrid.boundingBox();
    const leaderboardBox = await leaderboardSection.boundingBox();

    expect(historyBox).not.toBeNull();
    expect(summaryBox).not.toBeNull();
    expect(leaderboardBox).not.toBeNull();
    expect(historyBox!.y + historyBox!.height).toBeLessThanOrEqual(summaryBox!.y + 1);
    expect(summaryBox!.y + summaryBox!.height).toBeLessThanOrEqual(leaderboardBox!.y + 1);

    const firstRow = historySection.locator('tbody tr').first();
    await expect(firstRow).toContainText('12.40 km');
    await expect(firstRow).toContainText('18 mins');
    await expect(firstRow).toContainText('15.20 km/L');
    await expect(firstRow.locator('.trips-desktop-only')).toHaveCount(2);
    await expect(firstRow.locator('.trips-desktop-only').first()).not.toBeVisible();

    const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(noOverflow).toBe(true);

    // Opening the detail modal reveals full fuel & coverage details
    await firstRow.getByRole('button', { name: /View details for drive #mob-1/i }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('0.816 L');
    await expect(dialog).toContainText('Fuel 96%');
  });

  test('trip modal lazy-loads route and signals only when opened and reuses loaded data across tabs', async ({ page }) => {
    await setupSession(page);
    await page.route('**/api/drives*', route => route.fulfill({ json: [makeDrive('lazy-1')] }));
    await page.route('**/api/trips/leaderboard*', route => route.fulfill({
      json: { best_efficiency: [], longest_distance: [], highest_speed: [], longest_duration: [] },
    }));

    let seriesFetchCount = 0;
    const t0 = now - 1800_000;
    await page.route('**/api/telemetry/series*', async route => {
      seriesFetchCount++;
      await route.fulfill({
        json: [
          { timestamp: t0, speed: 20, rpm: 1400, latitude: 0, longitude: 0 },
          { timestamp: t0 + 2000, speed: 35, rpm: 1900, latitude: 0, longitude: 0 },
          { timestamp: t0 + 122_000, speed: 50, rpm: 2300, latitude: 0, longitude: 0 },
          { timestamp: t0 + 124_000, speed: 55, rpm: 2450, latitude: 0, longitude: 0 },
        ],
      });
    });

    await page.goto('/trips');
    await page.getByRole('button', { name: /View details for drive #lazy-1/i }).click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Recorded Idling');
    expect(seriesFetchCount).toBe(0);

    await dialog.getByRole('button', { name: 'Route Map', exact: true }).click();
    await expect.poll(() => seriesFetchCount).toBe(1);
    await expect(dialog.getByText('No GPS positions were recorded for this trip.')).toBeVisible();

    await dialog.getByRole('button', { name: 'Speed & RPM Profile', exact: true }).click();
    await expect(dialog.getByText(/1 upload gap shown as breaks/)).toBeVisible();
    expect(seriesFetchCount).toBe(1);

    // Chart breaks the curve across the 2-minute gap (at least 2 separate M commands)
    await expect.poll(() =>
      dialog.locator('.recharts-line-curve').first().evaluate(el => ((el.getAttribute('d') || '').match(/M/g) || []).length)
    ).toBeGreaterThanOrEqual(2);

    // Accessible Readings Table view inside Signals tab
    await dialog.getByRole('button', { name: 'Readings Table', exact: true }).click();
    const tripTable = dialog.getByRole('table');
    await expect(tripTable).toBeVisible();
    await expect(tripTable).toContainText('Elapsed');
    await expect(tripTable).toContainText('+0:00');
    await expect(tripTable).toContainText('+2:02');
    await expect(tripTable).toContainText('2,450');

    await dialog.getByRole('button', { name: 'Route Map', exact: true }).click();
    expect(seriesFetchCount).toBe(1);
  });

  test('live charts show elapsed time with gap breaks, filter out skewed points, and switch to accessible readings table', async ({ page }) => {
    await setupSession(page);
    const records = [
      { timestamp: now - 310_000, vehicleId: 'default', eventId: 'p1', speed: 24, gpsSpeed: 23, gpsSpeedValid: true, rpm: 1450, coolantTemp: 82, voltage: 13.8, estimatedFuelEconomyKmL: 12.1, estimatedFuelRateLph: 2.1, latitude: 0, longitude: 0 },
      { timestamp: now - 308_000, vehicleId: 'default', eventId: 'p2', speed: 38, gpsSpeed: 37, gpsSpeedValid: true, rpm: 1850, coolantTemp: 84, voltage: 13.9, estimatedFuelEconomyKmL: 14.5, estimatedFuelRateLph: 2.6, latitude: 0, longitude: 0 },
      { timestamp: now - 8_000, vehicleId: 'default', eventId: 'p3', speed: 62, gpsSpeed: 61, gpsSpeedValid: true, rpm: 2250, coolantTemp: 89, voltage: 14.0, estimatedFuelEconomyKmL: 16.8, estimatedFuelRateLph: 3.7, latitude: 0, longitude: 0 },
      { timestamp: now - 6_000, vehicleId: 'default', eventId: 'p4', speed: 64, rpm: 2300, coolantTemp: 90, voltage: 14.1, latitude: 0, longitude: 0 },
      { timestamp: now + 3600_000, vehicleId: 'default', eventId: 'skewed', speed: 999, rpm: 6500, coolantTemp: 125, voltage: 11.2, latitude: 0, longitude: 0 },
    ];
    await page.route('**/api/telemetry/snapshot*', route => route.fulfill({ json: { records, snapshotCursor: 5 } }));
    await page.route('**/api/telemetry/changes*', route => route.fulfill({ json: { records: [], nextCursor: 5, hasMore: false } }));

    await page.goto('/');
    const chartSection = page.getByRole('region', { name: 'Telemetry charts' });
    await expect(chartSection).toContainText('4 samples · elapsed time · 1 upload gap');

    // Speed line breaks cleanly across the 5-minute upload gap
    await expect.poll(() =>
      chartSection.locator('.recharts-line-curve').first().evaluate(el => ((el.getAttribute('d') || '').match(/M/g) || []).length)
    ).toBeGreaterThanOrEqual(2);

    await chartSection.getByRole('button', { name: 'Readings Table', exact: true }).click();
    const readingsTable = chartSection.getByRole('table');
    await expect(readingsTable).toBeVisible();
    await expect(readingsTable.locator('thead')).toContainText('Speed (km/h)');
    await expect(readingsTable.locator('thead')).toContainText('GPS (km/h)');
    await expect(readingsTable).toContainText('64');
    await expect(readingsTable).toContainText('2,300');
    await expect(readingsTable).toContainText('N/A');
    await expect(readingsTable).not.toContainText('999');
    await expect(readingsTable).not.toContainText('6,500');
  });

  test('live map manual pan pauses auto-follow until Resume follow is activated', async ({ page }) => {
    await setupSession(page);

    await page.route('https://unpkg.com/leaflet@*/dist/leaflet.css', route =>
      route.fulfill({ status: 200, contentType: 'text/css', body: '' })
    );
    await page.route('https://unpkg.com/leaflet@*/dist/leaflet.js', route =>
      route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* stubbed */' })
    );

    await page.addInitScript(() => {
      const state = {
        panToCalls: [] as Array<[number, number]>,
        setViewCalls: [] as Array<{ center: [number, number]; zoom: number }>,
        markerLatLngCalls: [] as Array<[number, number]>,
        dragStartHandlers: [] as Array<() => void>,
        moveEndHandlers: [] as Array<() => void>,
        currentCenter: { lat: 3.139, lng: 101.6869 },
        currentZoom: 15,
      };
      (window as any).__leafletStub = {
        get panToCalls() { return state.panToCalls; },
        get setViewCalls() { return state.setViewCalls; },
        get markerLatLngCalls() { return state.markerLatLngCalls; },
        triggerDragStart(pannedCenter?: [number, number], pannedZoom?: number) {
          for (const handler of state.dragStartHandlers) handler();
          if (pannedCenter) {
            state.currentCenter = { lat: pannedCenter[0], lng: pannedCenter[1] };
            if (typeof pannedZoom === 'number') state.currentZoom = pannedZoom;
            for (const handler of state.moveEndHandlers) handler();
          }
        },
      };
      (window as any).L = {
        map: () => {
          const mapApi = {
            setView: (center: [number, number], zoom: number) => {
              state.setViewCalls.push({ center, zoom });
              state.currentCenter = { lat: center[0], lng: center[1] };
              state.currentZoom = zoom;
              return mapApi;
            },
            on: (events: string, handler: () => void) => {
              for (const event of events.split(/\s+/)) {
                if (event === 'dragstart') state.dragStartHandlers.push(handler);
                if (event === 'moveend' || event === 'zoomend') state.moveEndHandlers.push(handler);
              }
            },
            getCenter: () => state.currentCenter,
            getZoom: () => state.currentZoom,
            panTo: (coords: [number, number]) => {
              state.panToCalls.push(coords);
              state.currentCenter = { lat: coords[0], lng: coords[1] };
            },
            fitBounds: () => mapApi,
            stop: () => undefined,
            remove: () => undefined,
          };
          return mapApi;
        },
        tileLayer: () => ({ addTo: () => undefined }),
        marker: (coords: [number, number]) => {
          state.markerLatLngCalls.push(coords);
          const markerApi = {
            addTo: () => markerApi,
            setLatLng: (next: [number, number]) => {
              state.markerLatLngCalls.push(next);
            },
          };
          return markerApi;
        },
        polyline: () => {
          const lineApi = {
            addTo: () => lineApi,
            setLatLngs: () => undefined,
            getBounds: () => ({ isValid: () => false }),
          };
          return lineApi;
        },
      };
    });

    const initialSample = {
      timestamp: now - 2000,
      vehicleId: 'default',
      eventId: 'gps-1',
      speed: 45,
      rpm: 1800,
      latitude: 3.139,
      longitude: 101.6869,
    };
    let nextChangeSample: typeof initialSample | null = null;

    await page.route('**/api/telemetry/snapshot*', route =>
      route.fulfill({ json: { records: [initialSample], snapshotCursor: 1 } })
    );
    await page.route('**/api/telemetry/changes*', route => {
      const payload = nextChangeSample
        ? { records: [nextChangeSample], nextCursor: 2, hasMore: false }
        : { records: [], nextCursor: 1, hasMore: false };
      nextChangeSample = null;
      return route.fulfill({ json: payload });
    });

    await page.goto('/');
    const locationRegion = page.getByRole('region', { name: 'Vehicle location' });
    const followingBtn = locationRegion.getByRole('button', { name: 'Following vehicle', exact: true });
    await expect(followingBtn).toBeVisible();

    // User manually drags the map -> pauses auto-follow
    await page.evaluate(() => (window as any).__leafletStub.triggerDragStart([3.2001, 101.7501], 14));
    const resumeBtn = locationRegion.getByRole('button', { name: 'Resume follow', exact: true });
    await expect(resumeBtn).toBeVisible();

    // Queue a newer GPS coordinate and trigger the 3s live poll via clock advance
    nextChangeSample = {
      timestamp: now + 1000,
      vehicleId: 'default',
      eventId: 'gps-2',
      speed: 50,
      rpm: 1950,
      latitude: 3.1512,
      longitude: 101.7204,
    };
    await page.clock.fastForward(4000);

    // Marker updated to new coordinates, but panTo was NOT called while paused
    await expect.poll(() =>
      page.evaluate(() => (window as any).__leafletStub.markerLatLngCalls.at(-1))
    ).toEqual([3.1512, 101.7204]);
    const panCountWhilePaused = await page.evaluate(() => (window as any).__leafletStub.panToCalls.length);
    expect(panCountWhilePaused).toBe(0);

    // Clicking Resume follow re-centers immediately on the latest vehicle coordinates
    await resumeBtn.click();
    await expect(followingBtn).toBeVisible();
    await expect.poll(() =>
      page.evaluate(() => (window as any).__leafletStub.panToCalls.at(-1))
    ).toEqual([3.1512, 101.7204]);
  });

  test('live map preserves paused auto-follow across a temporary missing GPS fix', async ({ page }) => {
    await setupSession(page);

    await page.route('https://unpkg.com/leaflet@*/dist/leaflet.css', route =>
      route.fulfill({ status: 200, contentType: 'text/css', body: '' })
    );
    await page.route('https://unpkg.com/leaflet@*/dist/leaflet.js', route =>
      route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* stubbed */' })
    );

    await page.addInitScript(() => {
      const state = {
        panToCalls: [] as Array<[number, number]>,
        setViewCalls: [] as Array<{ center: [number, number]; zoom: number }>,
        dragStartHandlers: [] as Array<() => void>,
        moveEndHandlers: [] as Array<() => void>,
        currentCenter: { lat: 3.139, lng: 101.6869 },
        currentZoom: 15,
      };
      (window as any).__leafletStub = {
        get panToCalls() { return state.panToCalls; },
        get setViewCalls() { return state.setViewCalls; },
        triggerDragStart(pannedCenter: [number, number], pannedZoom: number) {
          for (const handler of state.dragStartHandlers) handler();
          state.currentCenter = { lat: pannedCenter[0], lng: pannedCenter[1] };
          state.currentZoom = pannedZoom;
          for (const handler of state.moveEndHandlers) handler();
        },
      };
      (window as any).L = {
        map: () => {
          const mapApi = {
            setView: (center: [number, number], zoom: number) => {
              state.setViewCalls.push({ center, zoom });
              state.currentCenter = { lat: center[0], lng: center[1] };
              state.currentZoom = zoom;
              return mapApi;
            },
            on: (events: string, handler: () => void) => {
              for (const event of events.split(/\s+/)) {
                if (event === 'dragstart') state.dragStartHandlers.push(handler);
                if (event === 'moveend' || event === 'zoomend') state.moveEndHandlers.push(handler);
              }
            },
            getCenter: () => state.currentCenter,
            getZoom: () => state.currentZoom,
            panTo: (coords: [number, number]) => {
              state.panToCalls.push(coords);
              state.currentCenter = { lat: coords[0], lng: coords[1] };
            },
            fitBounds: () => mapApi,
            stop: () => undefined,
            remove: () => undefined,
          };
          return mapApi;
        },
        tileLayer: () => ({ addTo: () => undefined }),
        marker: () => ({ addTo: () => ({ setLatLng: () => undefined }), setLatLng: () => undefined }),
        polyline: () => ({ addTo: () => ({ setLatLngs: () => undefined, getBounds: () => ({ isValid: () => false }) }), setLatLngs: () => undefined, getBounds: () => ({ isValid: () => false }) }),
      };
    });

    const initialSample = {
      timestamp: now - 3000,
      vehicleId: 'default',
      eventId: 'gps-drop-1',
      speed: 45,
      rpm: 1800,
      latitude: 3.139,
      longitude: 101.6869,
    };
    const queue: Array<Record<string, unknown>> = [];
    let cursor = 1;

    await page.route('**/api/telemetry/snapshot*', route =>
      route.fulfill({ json: { records: [initialSample], snapshotCursor: 1 } })
    );
    await page.route('**/api/telemetry/changes*', route => {
      const next = queue.shift();
      if (next) {
        cursor++;
        return route.fulfill({ json: { records: [next], nextCursor: cursor, hasMore: false } });
      }
      return route.fulfill({ json: { records: [], nextCursor: cursor, hasMore: false } });
    });

    await page.goto('/');
    const locationRegion = page.getByRole('region', { name: 'Vehicle location' });
    await expect(locationRegion.getByRole('button', { name: 'Following vehicle', exact: true })).toBeVisible();

    // Pause auto-follow via manual drag
    await page.evaluate(() => (window as any).__leafletStub.triggerDragStart([3.21, 101.76], 13));
    const resumeBtn = locationRegion.getByRole('button', { name: 'Resume follow', exact: true });
    await expect(resumeBtn).toBeVisible();

    // Temporary missing GPS fix unmounts the map cleanly
    queue.push({
      timestamp: now - 1000,
      vehicleId: 'default',
      eventId: 'gps-drop-2',
      speed: 42,
      rpm: 1750,
      latitude: 0,
      longitude: 0,
    });
    await page.clock.fastForward(4000);
    await expect(locationRegion.getByText('GPS location unavailable')).toBeVisible();

    // Subsequent valid GPS fix remounts the map, keeping paused state & user viewport
    queue.push({
      timestamp: now + 2000,
      vehicleId: 'default',
      eventId: 'gps-drop-3',
      speed: 48,
      rpm: 1900,
      latitude: 3.1512,
      longitude: 101.7204,
    });
    await page.clock.fastForward(4000);
    await expect(resumeBtn).toBeVisible();
    await expect(locationRegion.getByRole('button', { name: 'Following vehicle', exact: true })).toHaveCount(0);

    const lastSetView = await page.evaluate(() => (window as any).__leafletStub.setViewCalls.at(-1));
    expect(lastSetView).toEqual({ center: [3.21, 101.76], zoom: 13 });

    // Even another update must not auto-pan while paused
    queue.push({
      timestamp: now + 5000,
      vehicleId: 'default',
      eventId: 'gps-drop-4',
      speed: 52,
      rpm: 2050,
      latitude: 3.162,
      longitude: 101.735,
    });
    await page.clock.fastForward(4000);
    expect(await page.evaluate(() => (window as any).__leafletStub.panToCalls.length)).toBe(0);

    // Explicit click on Resume follow re-enables auto-follow and centers on the latest position
    await resumeBtn.click();
    await expect(locationRegion.getByRole('button', { name: 'Following vehicle', exact: true })).toBeVisible();
    await expect.poll(() =>
      page.evaluate(() => (window as any).__leafletStub.panToCalls.at(-1))
    ).toEqual([3.162, 101.735]);
  });

  test('continuous and gapped downsampled trips report exact pre-downsampling upload gaps against real backend', async ({ page, request }) => {
    test.skip(!e2eConfigured() || !process.env.E2E_API_KEY, 'Disposable backend credentials and E2E_API_KEY required');
    const backend = process.env.E2E_BACKEND_URL || 'http://127.0.0.1:3301';
    const headers = { 'x-api-key': process.env.E2E_API_KEY! };
    const vehicleId = `wave2-gaps-${Date.now()}`;

    await establishCachedBrowserSession(page);

    const createVehicle = await request.post(`${backend}/api/vehicles`, {
      headers,
      data: { vehicleId, name: 'Wave 2 Continuous Test Car', tankLitres: 40 },
    });
    expect(createVehicle.ok()).toBe(true);

    const baseStart = Date.now() - 4 * 3600_000;
    const continuousCount = 1351; // 45 mins @ 2s intervals (0 real gaps)
    const continuousRecords = Array.from({ length: continuousCount }, (_, i) => ({
      timestamp: baseStart + i * 2000,
      vehicleId,
      eventId: `${vehicleId}-cont-${i}`,
      speed: 40 + (i % 50),
      rpm: 1600 + (i % 1400),
      estimatedFuelRateLph: 4.5,
      fuelSystemStatus: 2,
    }));

    // Second separate drive (separated by >10 min) with 1 real 65s upload gap inside 1,300 captures
    const gappedStart = baseStart + 90 * 60_000;
    let gappedTs = gappedStart;
    const gappedRecords = Array.from({ length: 1300 }, (_, i) => {
      if (i === 500) gappedTs += 65_000;
      else if (i > 0) gappedTs += 2000;
      return {
        timestamp: gappedTs,
        vehicleId,
        eventId: `${vehicleId}-gap-${i}`,
        speed: 35 + (i % 45),
        rpm: 1500 + (i % 1200),
        estimatedFuelRateLph: 4.2,
        fuelSystemStatus: 2,
      };
    });

    const postChunked = async (records: Array<Record<string, unknown>>) => {
      for (let i = 0; i < records.length; i += 100) {
        const res = await request.post(`${backend}/api/telemetry/batch`, {
          headers,
          data: records.slice(i, i + 100),
        });
        expect(res.ok(), `batch chunk HTTP ${res.status()}`).toBe(true);
      }
    };

    await postChunked(continuousRecords);
    await postChunked(gappedRecords);

    await page.addInitScript((id: string) => {
      localStorage.setItem('obd_active_vehicle_id', id);
    }, vehicleId);

    await page.goto('/trips');
    const historyRegion = page.getByRole('region', { name: 'Trip history' });
    await expect(historyRegion.locator('tbody tr')).toHaveCount(2);

    // Newest trip first -> gapped drive (46 min, 1 real gap)
    await historyRegion.getByRole('button', { name: /View details/i }).nth(0).click();
    let dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Long gaps 1');
    await dialog.getByRole('button', { name: 'Speed & RPM Profile', exact: true }).click();
    await expect(dialog.getByText(/1 upload gap shown as breaks/)).toBeVisible();
    await expect.poll(() =>
      dialog.locator('.recharts-line-curve').first().evaluate(el => ((el.getAttribute('d') || '').match(/M/g) || []).length)
    ).toBe(2);
    await dialog.getByRole('button', { name: /Close/i }).first().click();

    // Older trip -> continuous 45-min drive (1,351 points downsampled to 750 -> 0 gaps!)
    await historyRegion.getByRole('button', { name: /View details/i }).nth(1).click();
    dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Long gaps 0');
    await dialog.getByRole('button', { name: 'Speed & RPM Profile', exact: true }).click();
    await expect(dialog.locator('.recharts-line-curve').first()).toBeVisible();
    await expect(dialog.getByText(/upload gap/i)).toHaveCount(0);
    await expect.poll(() =>
      dialog.locator('.recharts-line-curve').first().evaluate(el => ((el.getAttribute('d') || '').match(/M/g) || []).length)
    ).toBe(1);
  });
});
