import { test, expect } from '@playwright/test';
import { e2eConfigured, establishCachedBrowserSession, cachedApiLogin } from './e2e-auth';

test.describe('Wave 3 — Bounded Reads & Proxy Auth Trim', () => {
  test('Overview and Trips use compact bounded endpoints while /api/drives stays a plain array for Android', async ({ page, request }) => {
    test.skip(!e2eConfigured() || !process.env.E2E_API_KEY, 'Disposable backend credentials and E2E_API_KEY required');
    const backend = process.env.E2E_BACKEND_URL || 'http://127.0.0.1:3301';
    const apiHeaders = { 'x-api-key': process.env.E2E_API_KEY! };
    const vehicleId = `wave3-car-${Date.now()}`;

    await establishCachedBrowserSession(page);

    const createVehicle = await request.post(`${backend}/api/vehicles`, {
      headers: apiHeaders,
      data: { vehicleId, name: 'Wave 3 Bounded Car', tankLitres: 42 },
    });
    expect(createVehicle.ok()).toBe(true);

    // Seed 15 distinct drives (>10 min apart): 14 yesterday and 1 recent (within the last few minutes, same day).
    // Samples are spaced at 10s (< MAX_INTERVAL_MS = 30s) across 120s so covered OBD-speed distance = 2.0 km.
    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();
    const recentDriveStart = now - todayStartMs > 300_000 ? now - 240_000 : todayStartMs + 5000;

    const allRecords: Array<Record<string, unknown>> = [];
    for (let d = 0; d < 14; d++) {
      const start = todayStartMs - (14 - d) * 1800_000;
      for (let p = 0; p < 13; p++) {
        allRecords.push({
          timestamp: start + p * 10_000,
          vehicleId,
          eventId: `${vehicleId}-old-${d}-${p}`,
          speed: 45,
          rpm: 1800,
          estimatedFuelRateLph: 4.5,
          fuelSystemStatus: 2,
        });
      }
    }
    for (let p = 0; p < 13; p++) {
      allRecords.push({
        timestamp: recentDriveStart + p * 10_000,
        vehicleId,
        eventId: `${vehicleId}-today-${p}`,
        speed: 60,
        rpm: 2100,
        estimatedFuelRateLph: 5.0,
        fuelSystemStatus: 2,
      });
    }

    for (let i = 0; i < allRecords.length; i += 100) {
      const res = await request.post(`${backend}/api/telemetry/batch`, {
        headers: apiHeaders,
        data: allRecords.slice(i, i + 100),
      });
      expect(res.ok()).toBe(true);
    }

    await page.addInitScript((id: string) => {
      localStorage.setItem('obd_active_vehicle_id', id);
    }, vehicleId);

    // 1. Overview uses compact /api/drives?compact=overview (at most 5 recentDrives)
    const overviewRespPromise = page.waitForResponse(
      r => r.url().includes('/api/drives') && r.url().includes('compact=overview') && r.url().includes(`vehicle=${vehicleId}`) && r.request().method() === 'GET'
    );
    await page.goto('/overview');
    const overviewResp = await overviewRespPromise;
    expect(overviewResp.status()).toBe(200);
    const overviewJson = await overviewResp.json();
    expect(overviewJson.totalTrips).toBe(15);
    expect(overviewJson.todayCount).toBe(1);
    expect(overviewJson.recentDrives).toHaveLength(5);

    await expect(page.locator('.metric-summary-card').filter({ hasText: 'Trips recorded today' })).toContainText('1');
    await expect(page.locator('.metric-summary-card').filter({ hasText: 'Recorded distance today' })).toContainText(/2\.0\s*km/);

    // 2. Trips uses opt-in paginated /api/drives and does not re-fetch leaderboard on page turn
    let leaderboardCalls = 0;
    page.on('request', req => {
      if (req.url().includes('/api/trips/leaderboard')) leaderboardCalls++;
    });

    const page1Promise = page.waitForResponse(
      r => r.url().includes('/api/drives') && !r.url().includes('/api/drives/overview') && r.url().includes('page=1')
    );
    await page.goto('/trips');
    const page1Resp = await page1Promise;
    expect(page1Resp.status()).toBe(200);
    const page1Json = await page1Resp.json();
    expect(page1Json.drives).toHaveLength(10);
    expect(page1Json.pagination).toEqual({
      page: 1,
      pageSize: 10,
      totalFiltered: 15,
      totalPages: 2,
    });
    expect(page1Json.totals.totalTrips).toBe(15);

    await expect(page.locator('.metric-summary-card').filter({ hasText: 'Total Trips' })).toContainText('15');
    const historyRegion = page.getByRole('region', { name: 'Trip history' });
    await expect(historyRegion.locator('tbody tr')).toHaveCount(10);

    const leaderboardAfterPage1 = leaderboardCalls;
    const page2Promise = page.waitForResponse(
      r => r.url().includes('/api/drives') && r.url().includes('page=2')
    );
    await page.getByRole('button', { name: 'Next Page', exact: true }).click();
    const page2Resp = await page2Promise;
    expect(page2Resp.status()).toBe(200);
    const page2Json = await page2Resp.json();
    expect(page2Json.drives).toHaveLength(5);
    await expect(historyRegion.locator('tbody tr')).toHaveCount(5);
    expect(leaderboardCalls).toBe(leaderboardAfterPage1);

    // 3. Legacy unpaginated /api/drives still returns a full JSON array (installed Android TripsActivity contract)
    const androidCompatRes = await request.get(`${backend}/api/drives?vehicle=${encodeURIComponent(vehicleId)}`, {
      headers: apiHeaders,
    });
    expect(androidCompatRes.status()).toBe(200);
    const androidCompatJson = await androidCompatRes.json();
    expect(Array.isArray(androidCompatJson)).toBe(true);
    expect(androidCompatJson).toHaveLength(15);

    // 4. Garage & Fleet retains exact telemetry counts for the vehicle (15 drives * 13 samples = 195 pts)
    await page.goto('/garage');
    await expect(page.getByRole('heading', { name: 'Wave 3 Bounded Car' })).toBeVisible();
    await expect(page.locator('.glass-panel').filter({ hasText: 'Wave 3 Bounded Car' })).toContainText('195 pts');
  });

  test('proxy forwards protected API routes directly while keeping auth gates on public/traversal paths', async ({ page }) => {
    test.skip(!e2eConfigured(), 'Disposable backend credentials required');

    // Missing credentials are denied immediately without forwarding (before logging in / polluting cookie jar)
    const unauthProtected = await page.request.get('/api/telemetry/latest');
    expect(unauthProtected.status()).toBe(401);

    // Public-Fastify endpoint still goes through the proxy /api/auth/me check when hit through Next
    const unauthPublic = await page.request.get('/api/agent/latest');
    expect(unauthPublic.status()).toBe(401);

    // Path traversal does not match the protected fast-path allowlist
    const unauthTraversal = await page.request.get('/api/drives/../agent/latest');
    expect(unauthTraversal.status()).toBe(401);

    // Cookie-authenticated calls to protected API routes succeed end-to-end against Fastify
    const session = await cachedApiLogin(page);
    const authedLatest = await page.request.get('/api/telemetry/latest?vehicle=default', {
      headers: { Cookie: session.cookie },
    });
    expect(authedLatest.status()).toBe(200);

    const authedCompactOverview = await page.request.get('/api/drives?compact=overview&vehicle=default', {
      headers: { Cookie: session.cookie },
    });
    expect(authedCompactOverview.status()).toBe(200);

    const authedOverview = await page.request.get('/api/drives/overview?vehicle=default', {
      headers: { Cookie: session.cookie },
    });
    expect(authedOverview.status()).toBe(200);
  });
});
