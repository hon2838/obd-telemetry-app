// Tests for multi-vehicle support: the vehicle registry CRUD, legacy
// data migration (records without vehicleId belong to the default
// vehicle), per-vehicle drive segmentation, per-vehicle command
// queueing, and ?vehicle= scoping on read endpoints.
//
// Runs against a temp data dir (OBD_DATA_DIR) so the real
// Server/data store files are never polluted by test ingest.
const os = require('os');
const path = require('path');
const fs = require('fs');

const TEST_API_KEY = 'a'.repeat(64);
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'obd-test-vehicles-'));
process.env.OBD_API_KEY = TEST_API_KEY;
process.env.OBD_DATA_DIR = TEST_DATA_DIR;
process.env.OBD_STORAGE_ENGINE = 'json';

const {
  fastify,
  segmentDrives,
  telemetryDataStore,
  vehiclesStore,
  replaceArrayContents,
  DEFAULT_VEHICLE_ID,
} = require('./server');

const AUTH = { 'x-api-key': TEST_API_KEY };

async function createVehicle(payload) {
  return fastify.inject({
    method: 'POST',
    url: '/api/vehicles',
    headers: AUTH,
    payload,
  });
}

describe('Multi-vehicle support', () => {
  beforeEach(() => {
    telemetryDataStore.length = 0;
  });

  afterAll(async () => {
    await fastify.close();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  describe('vehicle registry', () => {
    it('boot ensures the default vehicle exists', async () => {
      const res = await fastify.inject({ method: 'GET', url: '/api/vehicles', headers: AUTH });
      expect(res.statusCode).toBe(200);
      const vehicles = res.json();
      expect(vehicles.some(v => v.id === DEFAULT_VEHICLE_ID)).toBe(true);
      // Record counts are exposed so the UI can warn before deletes
      expect(vehicles[0]).toHaveProperty('recordCount');
    });

    it('creates a vehicle with a server-generated id', async () => {
      const res = await createVehicle({ name: 'Test Car A' });
      expect(res.statusCode).toBe(201);
      const vehicle = res.json();
      expect(vehicle.id).toMatch(/^veh-[0-9a-f]{8}$/);
      expect(vehicle.name).toBe('Test Car A');
      expect(vehiclesStore.some(v => v.id === vehicle.id)).toBe(true);
    });

    it('creates a vehicle with an explicit id and tank size', async () => {
      const res = await createVehicle({ name: 'Axia', vehicleId: 'axia', tankLitres: 36 });
      expect(res.statusCode).toBe(201);
      expect(res.json().id).toBe('axia');
    });

    it('rejects invalid vehicle ids: reserved, duplicate, malformed', async () => {
      const reserved = await createVehicle({ name: 'X', vehicleId: 'default' });
      expect(reserved.statusCode).toBe(400);

      const duplicate = await createVehicle({ name: 'X', vehicleId: 'axia' });
      expect(duplicate.statusCode).toBe(409);

      const malformed = await createVehicle({ name: 'X', vehicleId: 'bad id!' });
      expect(malformed.statusCode).toBe(400);
    });

    it('rejects names that are empty or too long', async () => {
      expect((await createVehicle({ name: '' })).statusCode).toBe(400);
      expect((await createVehicle({ name: 'x'.repeat(65) })).statusCode).toBe(400);
    });

    it('requires a matching API key on every mutation', async () => {
      const wrong = await fastify.inject({
        method: 'POST',
        url: '/api/vehicles',
        headers: { 'x-api-key': 'b'.repeat(64) },
        payload: { name: 'Nope' },
      });
      expect(wrong.statusCode).toBe(401);

      const missing = await fastify.inject({
        method: 'POST',
        url: '/api/vehicles',
        payload: { name: 'Nope' },
      });
      expect(missing.statusCode).toBe(401);

      const noDelete = await fastify.inject({
        method: 'DELETE',
        url: '/api/vehicles/axia',
        payload: {},
      });
      expect(noDelete.statusCode).toBe(401);
    });

    it('renames a vehicle via PUT', async () => {
      await createVehicle({ name: 'Rename Me', vehicleId: 'rename-me' });
      const res = await fastify.inject({
        method: 'PUT',
        url: '/api/vehicles/rename-me',
        headers: AUTH,
        payload: { name: 'Renamed' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().name).toBe('Renamed');
    });
  });

  describe('legacy data migration', () => {
    it('treats records without a vehicleId as the default vehicle', () => {
      telemetryDataStore.push({ timestamp: 1000, speed: 50, rpm: 2000, latitude: 3.1, longitude: 101.6 });
      const drives = segmentDrives();
      expect(drives.length).toBe(1);
      expect(drives[0].vehicleId).toBe(DEFAULT_VEHICLE_ID);
      expect(drives[0].id).toBe(`${DEFAULT_VEHICLE_ID}-1`);
    });
  });

  describe('per-vehicle drive segmentation', () => {
    it('never merges two vehicles reporting over the same window', async () => {
      await createVehicle({ name: 'Car A', vehicleId: 'car-a' });
      await createVehicle({ name: 'Car B', vehicleId: 'car-b' });
      const base = Date.now();
      // Interleave two cars' points inside the same 5-minute window
      telemetryDataStore.push(
        { timestamp: base, speed: 50, rpm: 2000, latitude: 3.1, longitude: 101.6, vehicleId: 'car-a' },
        { timestamp: base + 1000, speed: 60, rpm: 2100, latitude: 1.1, longitude: 103.6, vehicleId: 'car-b' },
        { timestamp: base + 60000, speed: 55, rpm: 2200, latitude: 3.2, longitude: 101.7, vehicleId: 'car-a' },
        { timestamp: base + 61000, speed: 65, rpm: 2300, latitude: 1.2, longitude: 103.7, vehicleId: 'car-b' },
      );

      const all = segmentDrives();
      expect(all.length).toBe(2);

      const a = segmentDrives('car-a');
      expect(a.length).toBe(1);
      expect(a[0].vehicleId).toBe('car-a');
      expect(a[0].summary.pointCount).toBe(2);
    });

    it('scopes drives by the 5-minute gap within one vehicle', async () => {
      await createVehicle({ name: 'Car A', vehicleId: 'car-a' });
      const base = Date.now();
      telemetryDataStore.push(
        { timestamp: base, speed: 50, rpm: 2000, vehicleId: 'car-a' },
        { timestamp: base + 6 * 60 * 1000, speed: 40, rpm: 1800, vehicleId: 'car-a' },
      );
      const drives = segmentDrives('car-a');
      expect(drives.length).toBe(2);
      expect(drives.map(d => d.id)).toEqual(['car-a-1', 'car-a-2']);
    });
  });

  describe('telemetry ingest', () => {
    const makeRecord = (ts, extra = {}) => ({ timestamp: Date.now() + ts, latitude: 3.1, longitude: 101.6, gpsSpeed: 0, ...extra });

    it('accepts a batch without vehicleId into the default vehicle', async () => {
      const res = await fastify.inject({
        method: 'POST',
        url: '/api/telemetry/batch',
        headers: AUTH,
        payload: [makeRecord(1)],
      });
      expect(res.statusCode).toBe(201);
      expect(telemetryDataStore[telemetryDataStore.length - 1].vehicleId).toBe(DEFAULT_VEHICLE_ID);
    });

    it('rejects a batch referencing an unknown vehicle without writing anything', async () => {
      const before = telemetryDataStore.length;
      const res = await fastify.inject({
        method: 'POST',
        url: '/api/telemetry/batch',
        headers: AUTH,
        payload: [makeRecord(2, { vehicleId: 'ghost-car' })],
      });
      expect(res.statusCode).toBe(400);
      expect(telemetryDataStore.length).toBe(before);
    });

    it('stamps a valid vehicleId and scopes reads to that vehicle', async () => {
      await createVehicle({ name: 'Scope Car', vehicleId: 'scope-car' });
      const res = await fastify.inject({
        method: 'POST',
        url: '/api/telemetry/batch',
        headers: AUTH,
        payload: [makeRecord(3, { vehicleId: 'scope-car' })],
      });
      expect(res.statusCode).toBe(201);

      const scoped = await fastify.inject({ method: 'GET', url: '/api/telemetry/history?vehicle=scope-car&limit=10', headers: AUTH });
      expect(scoped.statusCode).toBe(200);
      expect(scoped.json().length).toBe(1);

      // Empty (but 200) for a different registered vehicle
      const other = await fastify.inject({ method: 'GET', url: '/api/telemetry/history?vehicle=axia&limit=10', headers: AUTH });
      expect(other.statusCode).toBe(200);
      expect(other.json().length).toBe(0);
    });

    it('rejects reads with an unknown vehicle param', async () => {
      const res = await fastify.inject({ method: 'GET', url: '/api/telemetry/latest?vehicle=nope', headers: AUTH });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('per-vehicle command queue', () => {
    it('drains only the commands belonging to the syncing vehicle', async () => {
      await createVehicle({ name: 'Queue Car', vehicleId: 'queue-car' });

      const q1 = await fastify.inject({
        method: 'POST', url: '/api/commands', headers: AUTH,
        payload: { command: 'read_dtc', vehicleId: 'queue-car' },
      });
      expect(q1.statusCode).toBe(200);
      const q2 = await fastify.inject({
        method: 'POST', url: '/api/commands', headers: AUTH,
        payload: { command: 'clear_dtc' }, // default vehicle
      });
      expect(q2.statusCode).toBe(200);

      // car syncs: only its own command comes back
      const sync1 = await fastify.inject({
        method: 'POST', url: '/api/telemetry/batch', headers: AUTH,
        payload: [{ timestamp: Date.now(), latitude: 0, longitude: 0, gpsSpeed: 0, vehicleId: 'queue-car' }],
      });
      expect(sync1.json().commands).toEqual(['read_dtc']);

      // default vehicle syncs: gets the default-vehicle command
      const sync2 = await fastify.inject({
        method: 'POST', url: '/api/telemetry/batch', headers: AUTH,
        payload: [{ timestamp: Date.now(), latitude: 0, longitude: 0, gpsSpeed: 0 }],
      });
      expect(sync2.json().commands).toEqual(['clear_dtc']);

      // both queues are now drained
      const sync3 = await fastify.inject({
        method: 'POST', url: '/api/telemetry/batch', headers: AUTH,
        payload: [{ timestamp: Date.now(), latitude: 0, longitude: 0, gpsSpeed: 0, vehicleId: 'queue-car' }],
      });
      expect(sync3.json().commands).toEqual([]);
    });

    it('rejects queueing a command for an unknown vehicle', async () => {
      const res = await fastify.inject({
        method: 'POST', url: '/api/commands', headers: AUTH,
        payload: { command: 'read_dtc', vehicleId: 'ghost-car' },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('vehicle deletion safety', () => {
    it('refuses deleting a vehicle that owns data without reassignment', async () => {
      await createVehicle({ name: 'Doomed', vehicleId: 'doomed' });
      await fastify.inject({
        method: 'POST', url: '/api/fuel-logs', headers: AUTH,
        payload: { litres: 20, odometer: 50000, vehicleId: 'doomed' },
      });

      const denied = await fastify.inject({ method: 'DELETE', url: '/api/vehicles/doomed', headers: AUTH });
      expect(denied.statusCode).toBe(409);

      // Data is untouched after the refused delete
      const logs = await fastify.inject({ method: 'GET', url: '/api/fuel-logs?vehicle=doomed', headers: AUTH });
      expect(logs.json().length).toBe(1);
    });

    it('reassigns records to the default vehicle on explicit request', async () => {
      const res = await fastify.inject({
        method: 'DELETE', url: '/api/vehicles/doomed?reassign=default', headers: AUTH,
      });
      expect(res.statusCode).toBe(200);

      // The deleted vehicle is gone from the registry...
      const registry = await fastify.inject({ method: 'GET', url: '/api/vehicles', headers: AUTH });
      expect(registry.json().some(v => v.id === 'doomed')).toBe(false);

      // ...and its records now live under the default vehicle
      const defaultScope = await fastify.inject({ method: 'GET', url: `/api/fuel-logs?vehicle=${DEFAULT_VEHICLE_ID}`, headers: AUTH });
      expect(defaultScope.json().some(l => l.odometer === 50000)).toBe(true);
    });

    it('reassigns records with production-scale telemetry volume without RangeError or state tearing', async () => {
      await createVehicle({ name: 'Scale Car', vehicleId: 'scale-car' });
      // Simulate production row volume (230,000 rows)
      const count = 230000;
      telemetryDataStore.length = 0;
      const baseTime = Date.now() - count * 1000;
      for (let i = 0; i < count; i++) {
        telemetryDataStore.push({
          timestamp: baseTime + i * 1000,
          vehicleId: i < 5000 ? 'scale-car' : DEFAULT_VEHICLE_ID,
          ingestSeq: i + 1,
        });
      }

      const res = await fastify.inject({
        method: 'DELETE',
        url: '/api/vehicles/scale-car?reassign=default',
        headers: AUTH,
      });
      expect(res.statusCode).toBe(200);

      // Verify the vehicle is deleted from the registry
      const registry = await fastify.inject({ method: 'GET', url: '/api/vehicles', headers: AUTH });
      expect(registry.json().some(v => v.id === 'scale-car')).toBe(false);

      // Verify all telemetry records were reassigned and total count is preserved
      expect(telemetryDataStore.length).toBe(count);
      expect(telemetryDataStore.every(r => r.vehicleId === DEFAULT_VEHICLE_ID)).toBe(true);

      // Cleanup
      telemetryDataStore.length = 0;
    });

    it('refuses deleting the default vehicle', async () => {
      const res = await fastify.inject({ method: 'DELETE', url: `/api/vehicles/${DEFAULT_VEHICLE_ID}`, headers: AUTH });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('fuel and maintenance scoping', () => {
    it('scopes fuel stats to the requested vehicle', async () => {
      await createVehicle({ name: 'Stats Car', vehicleId: 'stats-car' });
      await fastify.inject({
        method: 'POST', url: '/api/fuel-logs', headers: AUTH,
        payload: [
          { litres: 20, odometer: 100000, vehicleId: 'stats-car' },
          { litres: 20, odometer: 100400, vehicleId: 'stats-car' },
        ],
      });
      const stats = await fastify.inject({ method: 'GET', url: '/api/fuel-stats?vehicle=stats-car', headers: AUTH });
      expect(stats.statusCode).toBe(200);
      expect(stats.json().totalDistance).toBe(400);
      expect(stats.json().logCount).toBe(2);
    });

    it('scopes maintenance status to the requested vehicle', async () => {
      await createVehicle({ name: 'Maint Car', vehicleId: 'maint-car' });
      await fastify.inject({
        method: 'POST', url: '/api/maintenance', headers: AUTH,
        payload: { name: 'Oil', intervalKm: 5000, vehicleId: 'maint-car' },
      });
      const status = await fastify.inject({ method: 'GET', url: '/api/maintenance/status?vehicle=maint-car', headers: AUTH });
      expect(status.statusCode).toBe(200);
      expect(status.json().okCount).toBe(0);
      expect(status.json().unknownCount).toBe(1);

      const defaultStatus = await fastify.inject({ method: 'GET', url: `/api/maintenance/status?vehicle=${DEFAULT_VEHICLE_ID}`, headers: AUTH });
      // The default vehicle has no maintenance items of its own
      expect(defaultStatus.json().okCount).toBe(0);
      expect(defaultStatus.json().dueSoonCount).toBe(0);
      expect(defaultStatus.json().overdueCount).toBe(0);
      expect(defaultStatus.json().unknownCount).toBe(0);

      // Fleet view includes maint-car with explicit unknown mileage status (never healthy 0 km / overdue from stats-car's 100400)
      const fleetStatus = await fastify.inject({ method: 'GET', url: '/api/maintenance/status', headers: AUTH });
      expect(fleetStatus.json().okCount).toBe(0);
      expect(fleetStatus.json().unknownCount).toBe(1);
      expect(fleetStatus.json().overdueCount).toBe(0);
    });
  });

  describe('replaceArrayContents', () => {
    it('handles 250,000+ elements without RangeError or stack overflow', () => {
      const target = [1, 2, 3];
      const largeSource = Array.from({ length: 250000 }, (_, i) => i);
      expect(() => replaceArrayContents(target, largeSource)).not.toThrow();
      expect(target.length).toBe(250000);
      expect(target[0]).toBe(0);
      expect(target[target.length - 1]).toBe(249999);
    });

    it('mutates target in place preserving array reference identity', () => {
      const target = ['a', 'b'];
      const alias = target;
      replaceArrayContents(target, ['c', 'd', 'e']);
      expect(alias).toBe(target);
      expect(target).toEqual(['c', 'd', 'e']);
    });

    it('safely handles empty arrays and self-assignment', () => {
      const target = [1, 2];
      replaceArrayContents(target, target);
      expect(target).toEqual([1, 2]);

      replaceArrayContents(target, []);
      expect(target).toEqual([]);

      replaceArrayContents(target, null);
      expect(target).toEqual([]);
    });
  });
});
