import { expect, test } from '@playwright/test';
import { e2eConfigured, establishCachedBrowserSession } from './e2e-auth';

test('Overview and Maintenance show independent reminders including dates within a day', async ({ page }) => {
  test.skip(!e2eConfigured(), 'Disposable local backend credentials required');
  await establishCachedBrowserSession(page);
  await page.addInitScript(() => localStorage.setItem('obd_active_vehicle_id', 'first'));
  await page.route('**/api/vehicles', route => route.fulfill({ json: [{ id: 'first', name: 'First car' }] }));

  const now = Date.now();
  const sixHours = 6 * 60 * 60 * 1000;
  const item = {
    id: 'brake-check', vehicleId: 'first', name: 'Brake check', intervalDays: 30, intervalKm: 5000,
    currentOdometer: null, lastServiceOdo: null, lastServiceDate: now - 30 * 86400_000 + sixHours,
    notes: '', kmSinceService: null, kmUntilDue: null, daysSinceService: 30, daysUntilDue: 1,
    dueAt: now + sixHours, timeUntilDueMs: sixHours, status: 'due_soon'
  };
  await page.route('**/api/maintenance?*', route => route.fulfill({ json: [item] }));
  await page.route('**/api/maintenance/status*', route => route.fulfill({ json: {
    okCount: 1, dueSoonCount: 1, overdueCount: 0,
    nextUpcoming: { name: 'Brake check', kmRemaining: null, daysRemaining: 1 },
    nextUpcomingByDate: { name: 'Brake check', dueAt: now + sixHours, timeRemainingMs: sixHours },
    nextUpcomingByMileage: { name: 'Oil change', kmRemaining: 450 }
  } }));
  await page.route('**/api/drives*', route => route.fulfill({ json: [] }));
  await page.route('**/api/telemetry/latest*', route => route.fulfill({ json: null }));

  const dateLabel = 'Next by date · Brake check (due in 6 hours)';
  const mileageLabel = 'Next by mileage · Oil change (450 km)';
  await page.goto('/overview');
  await expect(page.getByText(dateLabel, { exact: true })).toBeVisible();
  await expect(page.getByText(mileageLabel, { exact: true })).toBeVisible();

  await page.goto('/maintenance');
  await expect(page.getByText(dateLabel, { exact: true })).toBeVisible();
  await expect(page.getByText(mileageLabel, { exact: true })).toBeVisible();
  await expect(page.getByText(/30 \/ 30 days \(Due in 6 hours\)/)).toBeVisible();
  await expect(page.getByText(/Mileage unknown \(interval/)).toBeVisible();
});
