const { createMaintenanceHelpers } = require('./routes/maintenance');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const now = Date.UTC(2026, 10, 23, 0);

function getMaintenance(maintenanceStore, fuelLogsStore = []) {
  return createMaintenanceHelpers({
    maintenanceStore,
    fuelLogsStore,
    filterRecordsByScope: records => records
  });
}

beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now));
afterEach(() => jest.restoreAllMocks());

test('next date is the nearest deadline even when the later service used more of its interval', () => {
  const helpers = getMaintenance([
    { name: 'Annual inspection', intervalDays: 365, lastServiceDate: now - 345 * DAY },
    { name: 'Monthly inspection', intervalDays: 30, lastServiceDate: now - 25 * DAY }
  ]);

  const status = helpers.getMaintenanceStatus();
  expect(status.nextUpcomingByDate).toEqual({
    name: 'Monthly inspection', dueAt: now + 5 * DAY, timeRemainingMs: 5 * DAY
  });
  expect(status.nextUpcomingByMileage).toBeNull();
  expect(status.nextUpcoming).toEqual({ name: 'Monthly inspection', kmRemaining: null, daysRemaining: 5 });
});

test('sub-day due times survive ranking and a missing mileage baseline cannot hide a date deadline', () => {
  const helpers = getMaintenance([
    { name: 'Later today', intervalDays: 30, lastServiceDate: now - 30 * DAY + 11 * HOUR },
    { name: 'Brake check', intervalDays: 30, intervalKm: 5000, lastServiceDate: now - 30 * DAY + 6 * HOUR },
    { name: 'Already overdue', intervalDays: 30, lastServiceDate: now - 30 * DAY - HOUR }
  ], [{ vehicleId: 'default', odometer: null }]);

  expect(helpers.getMaintenanceItems()[1]).toMatchObject({
    status: 'due_soon',
    currentOdometer: null,
    kmUntilDue: null,
    daysUntilDue: 1,
    dueAt: now + 6 * HOUR,
    timeUntilDueMs: 6 * HOUR
  });
  const status = helpers.getMaintenanceStatus();
  expect(status.nextUpcomingByDate).toMatchObject({ name: 'Brake check', timeRemainingMs: 6 * HOUR });
  expect(status.nextUpcomingByMileage).toBeNull();
  expect(status.overdueCount).toBe(1);
});

test('mileage ranks unrounded positive distances separately from the nearest date', () => {
  const helpers = getMaintenance([
    { name: 'Dated inspection', intervalDays: 20, lastServiceDate: now - 15 * DAY },
    { name: 'Farther distance', intervalKm: 100, lastServiceOdo: 0.04 },
    { name: 'Nearer distance', intervalKm: 100, lastServiceOdo: 0.02 }
  ], [{ vehicleId: 'default', odometer: 100 }]);

  const status = helpers.getMaintenanceStatus();
  expect(status.nextUpcomingByDate.name).toBe('Dated inspection');
  expect(status.nextUpcomingByMileage.name).toBe('Nearer distance');
  expect(status.nextUpcomingByMileage.kmRemaining).toBeCloseTo(0.02);
  expect(status.overdueCount).toBe(0);
});
