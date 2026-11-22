import { test, expect, Page } from '@playwright/test';
import { e2eConfigured, establishCachedBrowserSession } from './e2e-auth';

const defaultVehicles = [
  { id: 'first', name: 'First car', tankLitres: 40 },
  { id: 'second', name: 'Second car', tankLitres: 45 },
];

async function setupWithVehicles(
  page: Page,
  vehicles: Array<{ id: string; name: string; tankLitres?: number }> = defaultVehicles,
  initialVehicleId: string = vehicles[0]?.id || 'all',
) {
  await establishCachedBrowserSession(page);
  await page.addInitScript((vehicleId: string) => {
    localStorage.setItem('obd_active_vehicle_id', vehicleId);
  }, initialVehicleId);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:3001') return route.abort();
    return route.continue();
  });
  await page.route('**/api/vehicles', route => route.fulfill({ json: vehicles }));
}

async function selectVehicle(page: Page, name: string) {
  const native = page.locator('.vehicle-picker select');
  if (await native.count()) {
    await native.selectOption({ label: name });
  } else {
    await page.locator('.vehicle-picker-btn').click();
    await page.locator('.vehicle-menu-item').filter({ hasText: name }).click();
  }
}

test.beforeEach(() => test.skip(!e2eConfigured(), 'Disposable local backend credentials required'));

test('pairing disables submission without an authorized vehicle and never submits default', async ({ page }) => {
  await setupWithVehicles(page, [], 'default');

  await page.goto('/pair');
  await expect(page.getByText(/No authorized vehicles found/)).toBeVisible();
  await expect(page.locator('#pair-vehicle-select')).toHaveCount(0);

  await page.getByLabel('6-Digit Pairing PIN').fill('842-195');
  const submitButton = page.getByRole('button', { name: /Authorize & Link Car Head Unit/ });
  await expect(submitButton).toBeDisabled();

  await page.getByRole('button', { name: '+ Add New Vehicle' }).click();
  await expect(submitButton).toBeDisabled();

  await page.getByLabel('Vehicle Name / Model').fill('Axia Test');
  await expect(page.getByLabel('Fuel Tank Capacity (Litres)')).toBeVisible();
  await expect(submitButton).toBeEnabled();
});

test('pairing binds to authorized selection, verifies upload per deviceId, and does not auto-redirect', async ({ page }) => {
  const vehicles = [{ id: 'car-alpha', name: 'My Alpha', tankLitres: 42 }];
  let claimBody: Record<string, unknown> | null = null;
  let deviceUploadedAt: number | null = null;

  await establishCachedBrowserSession(page);
  await page.addInitScript(() => {
    localStorage.setItem('obd_active_vehicle_id', 'default');
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:3001') return route.abort();
    return route.continue();
  });
  await page.route('**/api/vehicles', route => route.fulfill({ json: vehicles }));
  await page.route('**/api/auth/device/claim', async route => {
    claimBody = route.request().postDataJSON();
    await route.fulfill({ json: { deviceId: 'dev-rep-1', vehicleId: 'car-alpha', vehicleName: 'My Alpha' } });
  });
  // Day-old telemetry already exists on car-alpha from a prior unit
  await page.route('**/api/telemetry/latest*', route =>
    route.fulfill({ json: { timestamp: Date.now() - 86400_000, speed: 44, rpm: 1400 } })
  );
  await page.route('**/api/devices', route =>
    route.fulfill({
      json: [
        { id: 'dev-old-1', name: 'Old Head Unit', vehicleId: 'car-alpha', lastUploadAt: Date.now() - 86400_000 },
        { id: 'dev-rep-1', name: 'Replacement Unit', vehicleId: 'car-alpha', lastUploadAt: deviceUploadedAt },
      ],
    })
  );

  await page.goto('/pair');
  await expect(page.locator('#pair-vehicle-select')).toHaveValue('car-alpha');

  await page.getByLabel('6-Digit Pairing PIN').fill('123-456');
  await page.getByRole('button', { name: /Authorize & Link Car Head Unit/ }).click();

  await expect.poll(() => claimBody).toEqual({
    pairingCode: '123-456',
    vehicleId: 'car-alpha',
  });

  await expect(page.getByText('Device authorized', { exact: true })).toBeVisible();
  await expect(page.getByText('First upload received', { exact: true })).toBeVisible();
  await expect(page.getByText('Waiting for first telemetry upload from this paired head unit.')).toBeVisible();
  await expect(page.getByText(/Telemetry sample arrived at/)).toHaveCount(0);

  const viewReadingsLink = page.getByRole('link', { name: /View readings/ });
  await expect(viewReadingsLink).toBeVisible();
  await expect(viewReadingsLink).toHaveAttribute('href', '/');

  await page.waitForTimeout(2600);
  expect(page.url()).toContain('/pair');

  deviceUploadedAt = Date.now();
  await page.getByRole('button', { name: /Check now/ }).click();
  await expect(page.getByText(/Telemetry sample arrived at/)).toBeVisible();
});

test('trips keeps loaded trip history visible when leaderboard returns 503 and recovers on retry', async ({ page }) => {
  await setupWithVehicles(page);
  const now = Date.now();
  const sampleDrive1 = {
    id: 'd-1',
    vehicleId: 'first',
    startTime: now - 3600_000,
    endTime: now - 1800_000,
    label: 'Drive #d-1',
    summary: {
      durationMin: 30,
      maxRpm: 3200,
      maxSpeed: 88,
      fuelUsedPercent: 3,
      pointCount: 120,
      distanceKm: 18.5,
      avgSpeed: 37,
      startLocation: null,
      endLocation: null,
      fuelEfficiencyKmL: null,
      estimatedFuelUsedLitres: 1.2,
      estimatedFuelEconomyKmL: 15.4,
      quality: {
        coverageRatio: 0.98,
        fuelCoverageRatio: 0.95,
        economyCoverageRatio: 0.95,
        distanceCoverageRatio: 1,
        idleStateCoverageRatio: 1,
        idleFuelCoverageRatio: 1,
        gapCount: 0,
        maxIntervalSeconds: 2,
        efficiencyLeaderboardEligible: true,
      },
    },
  };
  const sampleDrive2 = { ...sampleDrive1, id: 'd-2', startTime: now - 7200_000, endTime: now - 5400_000, label: 'Drive #d-2' };
  let failLeaderboard = true;

  await page.route('**/api/drives*', route => route.fulfill({ json: [sampleDrive1, sampleDrive2] }));
  await page.route('**/api/trips/leaderboard*', route => {
    if (failLeaderboard) {
      return route.fulfill({ status: 503, json: { error: 'Leaderboard temporarily unavailable' } });
    }
    return route.fulfill({
      json: {
        best_efficiency: [sampleDrive1],
        longest_distance: [sampleDrive1, sampleDrive2],
        highest_speed: [sampleDrive1],
        longest_duration: [sampleDrive1],
      },
    });
  });

  await page.goto('/trips');
  await expect(page.getByText('Drive #d-1')).toBeVisible();
  await expect(page.getByText('Drive #d-2')).toBeVisible();
  await expect(page.getByText('No trip sessions recorded yet')).toHaveCount(0);

  const lbSection = page.locator('section[aria-label="Trip leaderboard"]');
  await expect(lbSection.locator('[role="alert"]')).toContainText('Could not load leaderboard');

  failLeaderboard = false;
  await lbSection.getByRole('button', { name: 'Retry' }).click();
  await expect(lbSection.locator('[role="alert"]')).toHaveCount(0);
  await expect(lbSection.getByText('Drive #d-1')).toBeVisible();
});

test('overview separates panel failures from valid data and never shows empty state on error', async ({ page }) => {
  await setupWithVehicles(page);
  const now = Date.now();
  const todayDrive = {
    id: 'today-1',
    vehicleId: 'first',
    startTime: now - 120_000,
    endTime: now - 30_000,
    label: 'Morning commute',
    summary: {
      durationMin: 18,
      distanceKm: 12.4,
      avgSpeed: 41,
      fuelEfficiencyKmL: null,
      estimatedFuelEconomyKmL: 15.2,
    },
  };

  let failDrives = false;
  await page.route('**/api/drives*', route => {
    if (failDrives) return route.fulfill({ status: 503, json: { error: 'Drives outage' } });
    return route.fulfill({ json: [todayDrive] });
  });
  await page.route('**/api/telemetry/latest*', route =>
    route.fulfill({ status: 503, json: { error: 'Latest outage' } })
  );
  await page.route('**/api/maintenance/status*', route =>
    route.fulfill({ json: { okCount: 0, dueSoonCount: 0, overdueCount: 0, nextUpcoming: null } })
  );

  await page.goto('/overview');
  await expect(page.getByText('12.4 km')).toBeVisible();
  await expect(page.getByText('No journeys recorded yet')).toHaveCount(0);

  const latestSection = page.locator('section[aria-label="Latest recorded readings"]');
  await expect(latestSection.locator('[role="alert"]')).toContainText('Could not load latest telemetry');
  await expect(latestSection.getByRole('button', { name: 'Retry' })).toBeVisible();

  // Verify drives 503 on initial load does not render "No journeys recorded yet" or "0.0 km"
  failDrives = true;
  await page.reload();
  const journeysSection = page.locator('section[aria-label="Recent journeys"]');
  await expect(journeysSection.locator('[role="alert"]')).toContainText('Could not load recent journeys');
  await expect(journeysSection.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByText('No journeys recorded yet')).toHaveCount(0);
  await expect(page.locator('.metric-summary-card').first()).toContainText('—');
});

test('account shows error and retry on devices 503 and binds password field labels', async ({ page }) => {
  await setupWithVehicles(page);
  await page.route('**/api/devices', route =>
    route.fulfill({ status: 503, json: { error: 'Device store offline' } })
  );

  await page.goto('/account');
  const devicesSection = page.locator('section[aria-label="Paired devices"]');
  await expect(devicesSection.locator('[role="alert"]')).toContainText('Could not load paired head units');
  await expect(devicesSection.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByText('No vehicle head units have been paired yet.')).toHaveCount(0);

  await expect(page.getByLabel('Current / Setup Password')).toBeVisible();
  await expect(page.getByLabel('New Strong Password (min 8 chars)')).toBeVisible();
  await expect(page.getByLabel('Confirm New Password')).toBeVisible();
});

test('performance clears first vehicle metrics when switched to a failing second vehicle', async ({ page }) => {
  await setupWithVehicles(page);
  const ts = 1700000000000;

  await page.route('**/api/performance/records*', route => {
    const vehicleId = new URL(route.request().url()).searchParams.get('vehicle');
    if (vehicleId === 'second') {
      return route.fulfill({ status: 503, json: { error: 'Second car records failed' } });
    }
    return route.fulfill({
      json: {
        best0to100: { time: 7.42, timestamp: ts, driveId: 'd1' },
        topSpeed: { speed: 140, timestamp: ts, driveId: 'd1' },
        highestRpm: null,
        longestDrive: null,
      },
    });
  });
  await page.route('**/api/performance/runs*', route => {
    const vehicleId = new URL(route.request().url()).searchParams.get('vehicle');
    if (vehicleId === 'second') {
      return route.fulfill({ status: 503, json: { error: 'Second car runs failed' } });
    }
    return route.fulfill({
      json: [{ id: 'run-1', timestamp: ts, accelTime: 7.42, maxSpeedReached: null, driveId: null }],
    });
  });

  await page.goto('/performance');
  await expect(page.getByText('7.42s').first()).toBeVisible();
  await expect(page.getByText('140 km/h')).toBeVisible();

  await selectVehicle(page, 'Second car');
  await expect(page.locator('[role="alert"]').filter({ hasText: 'Could not load performance records' })).toBeVisible();
  await expect(page.locator('[role="alert"]').filter({ hasText: 'Could not load acceleration runs' })).toBeVisible();
  await expect(page.getByText('7.42s')).toHaveCount(0);
  await expect(page.getByText('140 km/h')).toHaveCount(0);
});

test('fuel ignores delayed post-save refresh from previous vehicle after switching', async ({ page }) => {
  await setupWithVehicles(page);
  await page.addInitScript(() => {
    const originalJson = Response.prototype.json;
    Response.prototype.json = function () {
      if (this.headers.get('x-delay-fuel-json') === 'true') {
        (window as Window & { __fuelDelayedRefreshStarted?: boolean }).__fuelDelayedRefreshStarted = true;
        return originalJson.call(this).then(value => new Promise(resolve => setTimeout(() => resolve(value), 700)));
      }
      return originalJson.call(this);
    };
  });

  let firstPostSaved = false;
  const firstInitialLog = {
    id: 'f1', timestamp: Date.now() - 86400_000, litres: 20, odometer: 1000, fillState: 'full', vehicleId: 'first',
  };
  const firstSavedLog = {
    id: 'f2', timestamp: Date.now(), litres: 30, odometer: 1400, fillState: 'full', vehicleId: 'first',
  };
  const secondLog = {
    id: 's1', timestamp: Date.now() - 3600_000, litres: 25, odometer: 50000, fillState: 'full', vehicleId: 'second',
  };

  await page.route('**/api/fuel-logs*', route => {
    if (route.request().method() === 'POST') {
      firstPostSaved = true;
      return route.fulfill({ status: 201, json: firstSavedLog });
    }
    const vehicleId = new URL(route.request().url()).searchParams.get('vehicle');
    if (vehicleId === 'second') {
      return route.fulfill({ json: [secondLog] });
    }
    if (firstPostSaved) {
      return route.fulfill({
        headers: { 'x-delay-fuel-json': 'true' },
        json: [firstSavedLog, firstInitialLog],
      });
    }
    return route.fulfill({ json: [firstInitialLog] });
  });
  await page.route('**/api/fuel-stats*', route => {
    const vehicleId = new URL(route.request().url()).searchParams.get('vehicle');
    return route.fulfill({
      json: vehicleId === 'second'
        ? { averageKmPerLitre: null, bestKmPerLitre: null, worstKmPerLitre: null, totalLitres: 25, totalDistance: 0, logCount: 1, cycleCount: 0 }
        : { averageKmPerLitre: null, bestKmPerLitre: null, worstKmPerLitre: null, totalLitres: 20, totalDistance: 0, logCount: 1, cycleCount: 0 },
    });
  });

  await page.goto('/fuel');
  await expect(page.getByText('1000.0 km')).toBeVisible();

  // Draft values must clear when switching to another car so they cannot submit under the wrong vehicleId
  await page.locator('#fuel-litres-input').fill('22.5');
  await page.locator('#fuel-odo-input').fill('1234');
  await selectVehicle(page, 'Second car');
  await expect(page.getByText('50000.0 km')).toBeVisible();
  await expect(page.locator('#fuel-litres-input')).toHaveValue('');
  await expect(page.locator('#fuel-odo-input')).toHaveValue('');

  await selectVehicle(page, 'First car');
  await expect(page.getByText('1000.0 km')).toBeVisible();

  await page.locator('#fuel-litres-input').fill('30');
  await page.locator('#fuel-odo-input').fill('1400');
  await page.getByRole('button', { name: /Add Refuel Entry/ }).click();

  await expect.poll(() =>
    page.evaluate(() => (window as Window & { __fuelDelayedRefreshStarted?: boolean }).__fuelDelayedRefreshStarted === true)
  ).toBe(true);

  await selectVehicle(page, 'Second car');
  await expect(page.getByText('50000.0 km')).toBeVisible();
  await page.waitForTimeout(850);
  await expect(page.getByText('1400.0 km')).toHaveCount(0);
  await expect(page.getByText('1000.0 km')).toHaveCount(0);
  await expect(page.getByText('50000.0 km')).toBeVisible();
});

test('fuel shows Odometer unavailable when logs fail to load even if stats succeed', async ({ page }) => {
  await setupWithVehicles(page);
  await page.route('**/api/fuel-logs*', route =>
    route.fulfill({ status: 503, json: { error: 'Fuel logs unavailable' } })
  );
  await page.route('**/api/fuel-stats*', route =>
    route.fulfill({
      json: { averageKmPerLitre: null, bestKmPerLitre: null, worstKmPerLitre: null, totalLitres: 0, totalDistance: 0, logCount: 0, cycleCount: 0 },
    })
  );

  await page.goto('/fuel');
  await expect(page.getByText('Odometer unavailable')).toBeVisible();
  await expect(page.getByText('No odometer reading logged')).toHaveCount(0);
});

test('account automatically refreshes devices after clearing forced password change', async ({ page }) => {
  await setupWithVehicles(page);
  let mustReset = true;
  let devicesPolledAfterReset = false;

  await page.route('**/api/auth/me', route =>
    route.fulfill({
      json: { id: 'usr-admin', username: 'admin', role: 'admin', mustChangePassword: mustReset, vehicles: ['first', 'second'] },
    })
  );
  await page.route('**/api/auth/change-password', route => {
    mustReset = false;
    return route.fulfill({
      json: {
        token: 'fresh-session-token',
        csrfToken: 'fresh-csrf-token',
        user: { id: 'usr-admin', username: 'admin', role: 'admin', mustChangePassword: false, vehicles: ['first', 'second'] },
      },
    });
  });
  await page.route('**/api/devices', route => {
    if (mustReset) {
      return route.fulfill({ status: 403, json: { error: 'Change your password before continuing' } });
    }
    devicesPolledAfterReset = true;
    return route.fulfill({
      json: [
        {
          id: 'dev-1',
          name: 'Refreshed Head Unit',
          vehicleId: 'first',
          vehicleName: 'First car',
          createdAt: Date.now() - 1000,
          lastSeenAt: Date.now(),
          lastUploadAt: null,
          tokenMasked: 'obd_dev_...1234',
        },
      ],
    });
  });

  await page.goto('/account');
  await expect(page.getByText(/Change your password before continuing/)).toBeVisible();

  await page.getByLabel('Current / Setup Password').fill('TempPass123!');
  await page.getByLabel('New Strong Password (min 8 chars)').fill('StrongNewPass123!');
  await page.getByLabel('Confirm New Password').fill('StrongNewPass123!');
  await page.getByRole('button', { name: /Update Password/ }).click();

  await expect.poll(() => devicesPolledAfterReset).toBe(true);
  await expect(page.getByText('Refreshed Head Unit')).toBeVisible();
  await expect(page.getByText(/Could not load paired head units/)).toHaveCount(0);
});

test('maintenance shows unknown mileage explicitly instead of healthy 0 km and renders date-only next upcoming', async ({ page }) => {
  await setupWithVehicles(page);
  const now = Date.now();
  await page.route('**/api/maintenance*', route =>
    route.fulfill({
      json: [
        {
          id: 'm-km-unknown',
          vehicleId: 'first',
          name: 'Engine Oil',
          intervalKm: 10000,
          intervalDays: null,
          lastServiceOdo: null,
          lastServiceDate: now,
          notes: '',
          currentOdometer: null,
          kmSinceService: null,
          daysSinceService: null,
          kmUntilDue: null,
          daysUntilDue: null,
          status: 'unknown',
        },
        {
          id: 'm-date-only',
          vehicleId: 'first',
          name: 'Annual Inspection',
          intervalKm: null,
          intervalDays: 365,
          lastServiceOdo: null,
          lastServiceDate: now - 350 * 86400_000,
          notes: '',
          currentOdometer: null,
          kmSinceService: null,
          daysSinceService: 350,
          kmUntilDue: null,
          daysUntilDue: 15,
          status: 'due_soon',
        },
      ],
    })
  );
  await page.route('**/api/maintenance/status*', route =>
    route.fulfill({
      json: {
        okCount: 0,
        dueSoonCount: 1,
        overdueCount: 0,
        unknownCount: 1,
        nextUpcoming: { name: 'Annual Inspection', kmRemaining: null, daysRemaining: 15 },
      },
    })
  );
  await page.route('**/api/fuel-logs*', route => route.fulfill({ json: [] }));

  await page.goto('/maintenance');
  await expect(page.getByText('Unknown mileage', { exact: true })).toBeVisible();
  await expect(page.getByText(/Odometer unknown/)).toHaveCount(2);
  await expect(page.getByText(/Mileage unknown/)).toBeVisible();
  await expect(page.getByText('0 / 10000 km')).toHaveCount(0);
  await expect(page.getByText('Next: Annual Inspection (15 days)')).toBeVisible();
  await expect(page.getByText('Needs Mileage')).toBeVisible();
});

test('live readings preserve valid samples across a 2000-row clock-skew backlog', async ({ page }) => {
  await setupWithVehicles(page, [{ id: 'first', name: 'First car', tankLitres: 40 }], 'first');
  await page.clock.install();
  const now = Date.now();
  const futureRows = Array.from({ length: 2000 }, (_, i) => ({
    eventId: `skew-${i}`,
    ingestSeq: i + 1,
    timestamp: now + 3600_000 + i * 1000,
    vehicleId: 'first',
    speed: 99,
    rpm: 3100,
    coolantTemp: 90,
    voltage: 14.0,
    alertCoolant: false,
    alertVoltage: false,
    latitude: 3.14,
    longitude: 101.68,
    gpsSpeed: 99,
    gpsSpeedValid: true,
  }));

  let deliverChange = false;
  let latestFallbackValid = false;

  await page.route('**/api/telemetry/snapshot*', route =>
    route.fulfill({
      json: {
        snapshotCursor: 2000,
        records: futureRows,
      },
    })
  );
  await page.route('**/api/telemetry/latest*', route =>
    route.fulfill({
      json: latestFallbackValid
        ? {
            eventId: 'valid-37',
            ingestSeq: 2001,
            timestamp: now - 1000,
            vehicleId: 'first',
            speed: 37,
            rpm: 1500,
            coolantTemp: 86,
            voltage: 14.1,
            alertCoolant: false,
            alertVoltage: false,
            latitude: 3.14,
            longitude: 101.68,
            gpsSpeed: 37,
            gpsSpeedValid: true,
          }
        : futureRows[futureRows.length - 1],
    })
  );
  await page.route('**/api/telemetry/changes*', route => {
    if (deliverChange) {
      deliverChange = false;
      return route.fulfill({
        json: {
          nextCursor: 2001,
          hasMore: false,
          records: [
            {
              eventId: 'change-37',
              ingestSeq: 2001,
              timestamp: now - 500,
              vehicleId: 'first',
              speed: 37,
              rpm: 1500,
              coolantTemp: 86,
              voltage: 14.1,
              alertCoolant: false,
              alertVoltage: false,
              latitude: 3.14,
              longitude: 101.68,
              gpsSpeed: 37,
              gpsSpeedValid: true,
            },
          ],
        },
      });
    }
    return route.fulfill({ json: { nextCursor: 2001, hasMore: false, records: [] } });
  });

  // Scenario A: future-only on initial load, then valid 37 km/h sample arrives on /api/telemetry/changes
  await page.goto('/');
  const speedCard = page.locator('.metric-summary-card').filter({
    has: page.locator('.metric-summary-label', { hasText: /^Speed$/ }),
  });
  await expect(page.getByText('Waiting for a valid reading')).toBeVisible();
  await expect(speedCard).toContainText('N/A');
  await expect(speedCard).not.toContainText('99km/h');

  deliverChange = true;
  // With only future-dated rows loaded so far, TelemetryChart polls /changes every 15s
  await page.clock.fastForward(16000);
  await expect(speedCard).toContainText('37km/h');
  await expect(speedCard).not.toContainText('99km/h');

  // Scenario B: page load/reload with 2000 future-dated snapshot rows + valid 37 km/h on /api/telemetry/latest
  latestFallbackValid = true;
  await page.reload();
  await expect(speedCard).toContainText('37km/h');
  await expect(speedCard).not.toContainText('99km/h');
});

test('live retries a failed latest lookup while empty change polls continue', async ({ page }) => {
  await setupWithVehicles(page, [{ id: 'first', name: 'First car', tankLitres: 40 }], 'first');
  await page.clock.install();
  const now = Date.now();
  const futureSample = {
    vehicleId: 'first',
    eventId: 'skewed',
    ingestSeq: 1,
    timestamp: now + 3600_000,
    speed: 99,
    alertCoolant: true,
    coolantTemp: 120,
  };
  let latestRequests = 0;
  let changeRequests = 0;
  await page.route('**/api/telemetry/snapshot*', route =>
    route.fulfill({ json: { snapshotCursor: 1, records: [futureSample] } }),
  );
  await page.route('**/api/telemetry/changes*', route => {
    changeRequests++;
    return route.fulfill({ json: { nextCursor: 1, hasMore: false, records: [] } });
  });
  await page.route('**/api/telemetry/latest*', route => {
    latestRequests++;
    if (latestRequests === 1) return route.fulfill({ status: 503 });
    if (latestRequests === 2) return route.fulfill({ json: futureSample });
    expect(new URL(route.request().url()).searchParams.get('vehicle')).toBe('first');
    return route.fulfill({
      json: { vehicleId: 'first', eventId: 'good', timestamp: now - 1000, speed: 37 },
    });
  });

  await page.goto('/');
  const speedCard = page.locator('.metric-summary-card').filter({
    has: page.locator('.metric-summary-label', { hasText: /^Speed$/ }),
  });
  await expect(page.getByText('Waiting for a valid reading')).toBeVisible();
  await expect.poll(() => latestRequests).toBe(1);
  await expect(speedCard).toContainText('N/A');
  await expect(page.getByText(/Coolant temperature warning/)).toHaveCount(0);
  await page.clock.fastForward(20000);
  await expect.poll(() => changeRequests).toBeGreaterThanOrEqual(1);
  await expect.poll(() => latestRequests).toBe(2);
  await expect(page.getByText('Waiting for a valid reading')).toBeVisible();
  await expect(page.getByText('Cannot reach server')).toHaveCount(0);
  await page.clock.fastForward(40000);
  await expect(speedCard).toContainText('37km/h');
  await expect(page.getByText('Waiting for a valid reading')).toHaveCount(0);
  await page.clock.fastForward(60000);
  expect(latestRequests).toBe(3);
});

test('switching vehicle cancels the previous live latest lookup', async ({ page }) => {
  await setupWithVehicles(page);
  const now = Date.now();
  const previousSample = { vehicleId: 'first', eventId: 'skewed', timestamp: now + 3600_000, speed: 99 };
  const nextSample = { vehicleId: 'second', eventId: 'good', timestamp: now - 1000, speed: 43 };
  await page.route('**/api/telemetry/snapshot*', route => {
    const vehicle = new URL(route.request().url()).searchParams.get('vehicle');
    return route.fulfill({
      json: { snapshotCursor: 1, records: [vehicle === 'second' ? nextSample : previousSample] },
    });
  });
  const isPreviousLatest = (url: string) => {
    const endpoint = new URL(url);
    return endpoint.pathname === '/api/telemetry/latest' && endpoint.searchParams.get('vehicle') === 'first';
  };
  let unblockLatest!: () => void;
  const held = new Promise<void>(resolve => { unblockLatest = resolve; });
  await page.route('**/api/telemetry/latest*', async route => {
    if (!isPreviousLatest(route.request().url())) return route.fulfill({ json: null });
    await held;
    await route.fulfill({
      json: { vehicleId: 'first', eventId: 'delayed', timestamp: now, speed: 75 },
    }).catch(() => undefined); // Cancellation can close the route before the delayed response is sent.
  });
  const previousLatest = page.waitForRequest(request => isPreviousLatest(request.url()));
  try {
    await page.goto('/');
    await previousLatest;
    const cancelled = page.waitForEvent('requestfailed', request => isPreviousLatest(request.url()));
    await selectVehicle(page, 'Second car');
    await cancelled;
    const speedCard = page.locator('.metric-summary-card').filter({
      has: page.locator('.metric-summary-label', { hasText: /^Speed$/ }),
    });
    await expect(speedCard).toContainText('43km/h');
    await expect(page.getByText('Waiting for a valid reading')).toHaveCount(0);
  } finally {
    unblockLatest();
  }
});

test('live readings ignore future-dated alerts and render GPS speed availability explicitly', async ({ page }) => {
  await setupWithVehicles(page, [{ id: 'first', name: 'First car', tankLitres: 40 }], 'first');
  const now = Date.now();

  let scenario: 'future' | 'gps-invalid' | 'gps-legacy' | 'gps-valid-zero' = 'future';
  await page.route('**/api/telemetry/snapshot*', route => {
    if (scenario === 'future') {
      return route.fulfill({
        json: {
          snapshotCursor: 2,
          records: [
            {
              eventId: 'cur-1',
              timestamp: now - 5000,
              vehicleId: 'first',
              speed: 55,
              rpm: 2100,
              coolantTemp: 88,
              voltage: 14.1,
              alertCoolant: false,
              alertVoltage: false,
              latitude: 3.14,
              longitude: 101.68,
              gpsSpeed: 54,
              gpsSpeedValid: true,
            },
            {
              eventId: 'fut-1',
              timestamp: now + 3600_000,
              vehicleId: 'first',
              speed: 99,
              rpm: 5200,
              coolantTemp: 122,
              voltage: 11.1,
              alertCoolant: true,
              alertVoltage: true,
              latitude: 3.14,
              longitude: 101.68,
              gpsSpeed: 98,
              gpsSpeedValid: true,
            },
          ],
        },
      });
    }

    const base = {
      eventId: `gps-${scenario}`,
      timestamp: now - 3000,
      vehicleId: 'first',
      speed: 0,
      rpm: 750,
      coolantTemp: 85,
      voltage: 14.0,
      alertCoolant: false,
      alertVoltage: false,
      latitude: 3.14,
      longitude: 101.68,
      gpsSpeed: 0,
    };
    const record = scenario === 'gps-invalid'
      ? { ...base, gpsSpeedValid: false }
      : scenario === 'gps-valid-zero'
      ? { ...base, gpsSpeedValid: true }
      : base;

    return route.fulfill({ json: { snapshotCursor: 1, records: [record] } });
  });
  await page.route('**/api/telemetry/changes*', route =>
    route.fulfill({ json: { records: [], nextCursor: 2, hasMore: false } })
  );

  await page.goto('/');
  const speedCard = page.locator('.metric-summary-card').filter({
    has: page.locator('.metric-summary-label', { hasText: /^Speed$/ }),
  });
  const coolantCard = page.locator('.metric-summary-card').filter({
    has: page.locator('.metric-summary-label', { hasText: /^Coolant Temp$/ }),
  });
  await expect(speedCard).toContainText('55km/h');
  await expect(speedCard).toContainText('GPS speed: 54 km/h');
  await expect(coolantCard).toContainText('88°C');
  await expect(page.getByText(/Coolant temperature warning/)).toHaveCount(0);
  await expect(page.getByText(/Battery voltage low/)).toHaveCount(0);
  await expect(speedCard).not.toContainText('99');
  await expect(coolantCard).not.toContainText('122');

  scenario = 'gps-invalid';
  await page.reload();
  await expect(speedCard).toContainText('GPS speed: N/A');

  scenario = 'gps-legacy';
  await page.reload();
  await expect(speedCard).toContainText('GPS speed: N/A');

  scenario = 'gps-valid-zero';
  await page.reload();
  await expect(speedCard).toContainText('GPS speed: 0 km/h');
});
