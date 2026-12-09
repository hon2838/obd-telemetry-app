import { test, expect } from '@playwright/test';
import { e2eConfigured, establishCachedBrowserSession } from './e2e-auth';

test.describe('Wave 4 — Persisted Trip Summaries & Overview Deep Links', () => {
  test('Overview recent journeys keep stable IDs across backfills, deep-link lazily to Trips, resolve merge aliases, and handle unknown IDs', async ({ page, request }) => {
    test.skip(!e2eConfigured() || !process.env.E2E_API_KEY, 'Disposable backend credentials and E2E_API_KEY required');
    const backend = process.env.E2E_BACKEND_URL || 'http://127.0.0.1:3301';
    const apiHeaders = { 'x-api-key': process.env.E2E_API_KEY! };
    const vehicleId = `wave4-car-${Date.now()}`;

    await establishCachedBrowserSession(page);

    const createVehicle = await request.post(`${backend}/api/vehicles`, {
      headers: apiHeaders,
      data: { vehicleId, name: 'Wave 4 Persisted Car', tankLitres: 44 },
    });
    expect(createVehicle.ok()).toBe(true);

    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();
    const recentDriveStart = now - todayStartMs > 300_000 ? now - 240_000 : todayStartMs + 5000;

    // Seed 15 distinct drives (14 yesterday >= 25 min apart + 1 today)
    const allRecords: Array<Record<string, unknown>> = [];
    for (let d = 0; d < 14; d++) {
      const start = todayStartMs - (14 - d) * 1800_000;
      for (let p = 0; p < 8; p++) {
        allRecords.push({
          timestamp: start + p * 10_000,
          vehicleId,
          eventId: `${vehicleId}-y-${d}-${p}`,
          speed: 50,
          rpm: 1900,
          estimatedFuelRateLph: 4.8,
          fuelSystemStatus: 2,
        });
      }
    }
    for (let p = 0; p < 8; p++) {
      allRecords.push({
        timestamp: recentDriveStart + p * 10_000,
        vehicleId,
        eventId: `${vehicleId}-today-${p}`,
        speed: 62,
        rpm: 2150,
        estimatedFuelRateLph: 5.2,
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

    // 1. Overview Recent Journeys link directly to /trips?driveId=<stableId>
    const overviewRespPromise = page.waitForResponse(
      r => r.url().includes('/api/drives') && r.url().includes('compact=overview') && r.url().includes(`vehicle=${vehicleId}`)
    );
    await page.goto('/overview');
    const overviewResp = await overviewRespPromise;
    expect(overviewResp.status()).toBe(200);
    const overviewBefore = await overviewResp.json();
    const recentId = String(overviewBefore.lastTrip.id);
    expect(recentId).toBe(`${vehicleId}-15`);

    const recentJourneysSection = page.locator('section[aria-label="Recent journeys"]');
    const firstJourneyLink = recentJourneysSection.locator('tbody tr').first().locator('a');
    await expect(firstJourneyLink).toHaveAttribute('href', `/trips?driveId=${encodeURIComponent(recentId)}`);

    // 2. Backfill an OLDER drive (2 hours earlier than the earliest drive); recent drive ID must NOT change!
    const earlierStart = todayStartMs - 18 * 1800_000;
    const backfillRes = await request.post(`${backend}/api/telemetry/batch`, {
      headers: apiHeaders,
      data: [
        { timestamp: earlierStart, vehicleId, eventId: `${vehicleId}-earlier-0`, speed: 40, rpm: 1600 },
        { timestamp: earlierStart + 10_000, vehicleId, eventId: `${vehicleId}-earlier-1`, speed: 45, rpm: 1700 },
      ],
    });
    expect(backfillRes.ok()).toBe(true);

    const overviewAfterRes = await page.request.get(`/api/drives?compact=overview&vehicle=${vehicleId}`);
    expect(overviewAfterRes.status()).toBe(200);
    const overviewAfter = await overviewAfterRes.json();
    expect(String(overviewAfter.lastTrip.id)).toBe(recentId);
    expect(overviewAfter.totalTrips).toBe(16);

    // 3. Clicking the Recent Journey link opens that exact trip lazily (no /api/telemetry/series until Signals tab)
    let seriesCalls = 0;
    page.on('request', req => {
      if (req.url().includes('/api/telemetry/series')) seriesCalls++;
    });

    await firstJourneyLink.click();
    await expect(page).toHaveURL(new RegExp(`/trips\\?driveId=${encodeURIComponent(recentId)}`));

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`Trip Details - Drive #${recentId}`);
    await expect(dialog.getByRole('button', { name: 'Summary & Estimates' })).toHaveAttribute('aria-pressed', 'true');
    expect(seriesCalls).toBe(0);

    // Clicking Speed & RPM Profile loads telemetry series lazily on demand
    await dialog.getByRole('button', { name: 'Speed & RPM Profile' }).click();
    await expect.poll(() => seriesCalls).toBeGreaterThan(0);

    // Closing the modal strips ?driveId from URL cleanly
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/trips$/);

    // 4. Deep-linking directly to a page-2 older drive opens its modal even when not on page 1
    const olderDriveId = `${vehicleId}-1`;
    await page.goto(`/trips?driveId=${encodeURIComponent(olderDriveId)}`);
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('dialog')).toContainText(`Trip Details - Drive #${olderDriveId}`);

    // 5. Bridge drives 2 and 3 (< 5 min gap via backfill) and verify alias resolution for drive 3 -> drive 2
    const d2Start = todayStartMs - 13 * 1800_000;
    const d3Start = todayStartMs - 12 * 1800_000;
    const bridgeBatch: Array<Record<string, unknown>> = [];
    for (let ts = d2Start + 200_000; ts < d3Start; ts += 200_000) {
      bridgeBatch.push({
        timestamp: ts,
        vehicleId,
        eventId: `${vehicleId}-bridge-${ts}`,
        speed: 48,
        rpm: 1850,
      });
    }
    const bridgeRes = await request.post(`${backend}/api/telemetry/batch`, {
      headers: apiHeaders,
      data: bridgeBatch,
    });
    expect(bridgeRes.ok()).toBe(true);

    const absorbedId = `${vehicleId}-3`;
    const canonicalMergedId = `${vehicleId}-2`;
    await page.goto(`/trips?driveId=${encodeURIComponent(absorbedId)}`);
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('dialog')).toContainText(`Trip Details - Drive #${canonicalMergedId}`);

    // 6. Unknown driveId renders a clear dismissible notice while Journey History stays functional
    await page.goto('/trips?driveId=nonexistent-trip-999');
    const notice = page.getByRole('alert').filter({ hasText: 'nonexistent-trip-999' });
    await expect(notice).toBeVisible();
    await expect(page.locator('section[aria-label="Trip history"]')).toBeVisible();
    await notice.getByRole('button', { name: 'Dismiss' }).click();
    await expect(notice).toBeHidden();
  });
});

test.describe('Trip search across midnight', () => {
  test.use({ locale: 'en-GB', timezoneId: 'Asia/Kuala_Lumpur' });

  test('finds a journey using the date shown in the browser', async ({ page, request }) => {
    test.skip(!e2eConfigured() || !process.env.E2E_API_KEY, 'Disposable backend credentials and E2E_API_KEY required');
    const backend = process.env.E2E_BACKEND_URL || 'http://127.0.0.1:3301';
    const headers = { 'x-api-key': process.env.E2E_API_KEY! };
    const vehicleId = `trip-local-date-${Date.now()}`;
    await establishCachedBrowserSession(page);

    const vehicle = await request.post(`${backend}/api/vehicles`, {
      headers, data: { vehicleId, name: 'Local Date Trip Car' },
    });
    expect(vehicle.ok()).toBe(true);
    // 15 November UTC is already 16 November in Kuala Lumpur.
    const seed = await request.post(`${backend}/api/telemetry/batch`, {
      headers, data: [{ timestamp: Date.UTC(2026, 10, 15, 17, 15), vehicleId, eventId: vehicleId, speed: 40 }],
    });
    expect(seed.status()).toBe(201);

    await page.addInitScript(id => localStorage.setItem('obd_active_vehicle_id', id), vehicleId);
    await page.goto('/trips');
    const row = page.getByRole('region', { name: 'Trip history' }).getByRole('row').filter({ hasText: `Drive #${vehicleId}-1` });
    await expect(row).toContainText('16 Nov');

    const waitForSearch = (query: string) => page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/drives' && url.searchParams.get('search') === query;
    });
    const search = page.getByRole('textbox', { name: 'Search trip history' });
    const localResponse = waitForSearch('16 Nov');
    await search.fill('16 Nov');
    const response = await localResponse;
    expect(response.status()).toBe(200);
    const params = new URL(response.url()).searchParams;
    expect(params.get('searchLocale')).toBe('en-GB');
    expect(params.get('searchTimeZone')).toBe('Asia/Kuala_Lumpur');
    expect((await response.json()).pagination.totalFiltered).toBe(1);
    await expect(row).toBeVisible();

    const utcResponse = waitForSearch('15 Nov');
    await search.fill('15 Nov');
    expect((await (await utcResponse).json()).pagination.totalFiltered).toBe(0);
    await expect(row).toHaveCount(0);
  });
});
