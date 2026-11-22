const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { calculateTripMetrics, knownGpsSpeed, knownSpeed } = require('./trip_calculations');
const { initSqliteStorage } = require('./sqlite_storage');

const SERVER_FILE = path.join(__dirname, 'server.js');
const API_KEY = 'w'.repeat(64);

function runServerProbe(dataDir, body, storageEngine = 'sqlite') {
  const code = `
    process.env.NODE_ENV = 'test';
    process.env.OBD_DATA_DIR = ${JSON.stringify(dataDir)};
    process.env.OBD_STORAGE_ENGINE = ${JSON.stringify(storageEngine)};
    process.env.OBD_API_KEY = ${JSON.stringify(API_KEY)};
    process.env.OBD_INITIAL_ADMIN_PASSWORD = 'Wave1AdminPass123!';
    const backend = require(${JSON.stringify(SERVER_FILE)});
    const { fastify } = backend;
    const auth = { 'x-api-key': process.env.OBD_API_KEY };
    (async () => {
      await fastify.ready();
      ${body};
      await fastify.close();
    })().catch(err => {
      process.stderr.write(String(err.stack || err));
      process.exit(1);
    });
  `;
  const output = execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  return JSON.parse(output);
}

describe('Wave 1 Correctness — Server & Calculations', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obd-wave1-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('1.1 fleet maintenance calculates odometer independently per vehicle', () => {
    const result = runServerProbe(tempDir, `
      await fastify.inject({
        method: 'POST', url: '/api/vehicles', headers: auth,
        payload: { vehicleId: 'car-a', name: 'Car A', tankLitres: 36 }
      });
      await fastify.inject({
        method: 'POST', url: '/api/vehicles', headers: auth,
        payload: { vehicleId: 'car-b', name: 'Car B', tankLitres: 45 }
      });
      await fastify.inject({
        method: 'POST', url: '/api/fuel-logs', headers: auth,
        payload: [
          { vehicleId: 'car-a', litres: 20, odometer: 12000, eventId: 'fuel-a-1' },
          { vehicleId: 'car-b', litres: 30, odometer: 95000, eventId: 'fuel-b-1' }
        ]
      });
      await fastify.inject({
        method: 'POST', url: '/api/maintenance', headers: auth,
        payload: [
          { vehicleId: 'car-a', name: 'Car A Oil', intervalKm: 10000, lastServiceOdo: 10000, eventId: 'maint-a-1' },
          { vehicleId: 'car-b', name: 'Car B Oil', intervalKm: 10000, lastServiceOdo: 90000, eventId: 'maint-b-1' }
        ]
      });
      const fleetRes = await fastify.inject({ method: 'GET', url: '/api/maintenance', headers: auth });
      const byVehicle = Object.fromEntries(fleetRes.json().map(item => [item.vehicleId, item]));
      process.stdout.write(JSON.stringify({ status: fleetRes.statusCode, byVehicle }));
    `);

    expect(result.status).toBe(200);
    expect(result.byVehicle['car-a'].currentOdometer).toBe(12000);
    expect(result.byVehicle['car-a'].kmSinceService).toBe(2000);
    expect(result.byVehicle['car-a'].kmUntilDue).toBe(8000);
    expect(result.byVehicle['car-a'].status).toBe('ok');

    expect(result.byVehicle['car-b'].currentOdometer).toBe(95000);
    expect(result.byVehicle['car-b'].kmSinceService).toBe(5000);
    expect(result.byVehicle['car-b'].kmUntilDue).toBe(5000);
    expect(result.byVehicle['car-b'].status).toBe('ok');
  });

  test('1.2 overlapping drives match performance runs per vehicle and return null maxSpeedReached when unlinked', () => {
    const base = Date.now() - 3600_000;
    const result = runServerProbe(tempDir, `
      await fastify.inject({
        method: 'POST', url: '/api/vehicles', headers: auth,
        payload: { vehicleId: 'car-a', name: 'Car A', tankLitres: 36 }
      });
      await fastify.inject({
        method: 'POST', url: '/api/vehicles', headers: auth,
        payload: { vehicleId: 'car-b', name: 'Car B', tankLitres: 45 }
      });
      // Overlapping trips: Car B starts slightly later and ends much later
      await fastify.inject({
        method: 'POST', url: '/api/telemetry/batch', headers: auth,
        payload: [
          { vehicleId: 'car-a', timestamp: ${base}, speed: 20, rpm: 1500, eventId: 'a-1' },
          { vehicleId: 'car-a', timestamp: ${base + 20000}, speed: 105, rpm: 4500, accelTime: 9.8, eventId: 'a-2' },
          { vehicleId: 'car-b', timestamp: ${base + 5000}, speed: 40, rpm: 2000, eventId: 'b-1' },
          { vehicleId: 'car-b', timestamp: ${base + 40000}, speed: 112, rpm: 5000, accelTime: 8.5, eventId: 'b-2' }
        ]
      });
      // Also inject an isolated unlinked accel run by inserting a negative/unlinked edge?
      // Actually every run with a timestamp IS inside at least its single-point drive,
      // so let's verify overlapping runs AND test unlinked handling explicitly via negative timestamp or direct SQLite row if invalid timestamp.
      const resA = await fastify.inject({ method: 'GET', url: '/api/performance/runs?vehicle=car-a', headers: auth });
      const resB = await fastify.inject({ method: 'GET', url: '/api/performance/runs?vehicle=car-b', headers: auth });
      const resAll = await fastify.inject({ method: 'GET', url: '/api/performance/runs', headers: auth });
      process.stdout.write(JSON.stringify({
        a: resA.json(),
        b: resB.json(),
        all: resAll.json()
      }));
    `);

    expect(result.a).toHaveLength(1);
    expect(result.a[0].driveId).toBe('car-a-1');
    expect(result.a[0].maxSpeedReached).toBe(105);

    expect(result.b).toHaveLength(1);
    expect(result.b[0].driveId).toBe('car-b-1');
    expect(result.b[0].maxSpeedReached).toBe(112);

    // Before the fix, overlapping Car A / Car B drives in fleet view caused Car A or B to miss its drive
    expect(result.all).toHaveLength(2);
    const runB = result.all.find(r => r.accelTime === 8.5);
    const runA = result.all.find(r => r.accelTime === 9.8);
    expect(runA.driveId).toBe('car-a-1');
    expect(runA.maxSpeedReached).toBe(105);
    expect(runB.driveId).toBe('car-b-1');
    expect(runB.maxSpeedReached).toBe(112);

    // Explicitly verify unlinked run (outside any valid drive, e.g., timestamp = -1 in storage) returns null maxSpeedReached
    const unlinkedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obd-wave1-unlinked-'));
    try {
      const sqlitePath = path.join(unlinkedDir, 'telemetry.sqlite');
      const storage = initSqliteStorage(sqlitePath);
      storage.appendBatch([
        { timestamp: -1, vehicleId: 'default', eventId: 'bad-ts-run', accelTime: 7.4, speed: 102, ingestSeq: 1 }
      ]);
      storage.close();

      const unlinkedRes = runServerProbe(unlinkedDir, `
        const res = await fastify.inject({ method: 'GET', url: '/api/performance/runs', headers: auth });
        process.stdout.write(JSON.stringify(res.json()));
      `);
      expect(unlinkedRes).toHaveLength(1);
      expect(unlinkedRes[0].driveId).toBeNull();
      expect(unlinkedRes[0].maxSpeedReached).toBeNull();
    } finally {
      fs.rmSync(unlinkedDir, { recursive: true, force: true });
    }
  });

  test.each(['sqlite', 'json'])('1.3 /api/telemetry/latest ignores future-dated sample when plausible reading exists (%s)', (engine) => {
    const now = Date.now();
    const plausibleTs = now - 5000;
    const futureTs = now + 3600_000;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `obd-wave1-latest-${engine}-`));
    try {
      const res = runServerProbe(dir, `
        await fastify.inject({
          method: 'POST', url: '/api/telemetry/batch', headers: auth,
          payload: [
            { timestamp: ${plausibleTs}, eventId: 'ok-sample', speed: 54, rpm: 1800, coolantTemp: 88, alertCoolant: false },
            { timestamp: ${futureTs}, eventId: 'future-sample', speed: 94, rpm: 3200, coolantTemp: 116, alertCoolant: true }
          ]
        });
        const latestRes = await fastify.inject({ method: 'GET', url: '/api/telemetry/latest', headers: auth });
        const historyRes = await fastify.inject({
          method: 'GET',
          url: '/api/telemetry/history?start=0&end=' + (${futureTs} + 1000) + '&limit=10',
          headers: auth
        });
        process.stdout.write(JSON.stringify({
          latest: latestRes.json(),
          historyIds: historyRes.json().map(r => r.eventId)
        }));
      `, engine);

      expect(res.latest.eventId).toBe('ok-sample');
      expect(res.latest.alertCoolant).toBe(false);
      // Future sample must remain preserved in history
      expect(res.historyIds).toContain('ok-sample');
      expect(res.historyIds).toContain('future-sample');

      // Fallback when ONLY future sample exists
      const futureOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), `obd-wave1-future-only-${engine}-`));
      try {
        const fallbackRes = runServerProbe(futureOnlyDir, `
          await fastify.inject({
            method: 'POST', url: '/api/telemetry/batch', headers: auth,
            payload: [
              { timestamp: ${futureTs}, eventId: 'only-future', speed: 94, rpm: 3200 }
            ]
          });
          const latestRes = await fastify.inject({ method: 'GET', url: '/api/telemetry/latest', headers: auth });
          process.stdout.write(JSON.stringify(latestRes.json()));
        `, engine);
        expect(fallbackRes.eventId).toBe('only-future');
      } finally {
        fs.rmSync(futureOnlyDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('1.4 gpsSpeedValid distinguishes measured stationary 0 km/h from unavailable or legacy ambiguous 0', () => {
    const validZero = { timestamp: 1000, latitude: 3.1, longitude: 101.6, speed: null, gpsSpeed: 0, gpsSpeedValid: true, rpm: 900 };
    const invalidNull = { timestamp: 11000, latitude: 3.1, longitude: 101.6, speed: null, gpsSpeed: null, gpsSpeedValid: false, rpm: 900 };
    const legacyAmbiguousZero = { timestamp: 21000, latitude: 3.1, longitude: 101.6, speed: null, gpsSpeed: 0, rpm: 900 };
    const legacyMoving = { timestamp: 31000, latitude: 3.1, longitude: 101.6, speed: null, gpsSpeed: 42, rpm: 1800 };

    expect(knownGpsSpeed(validZero)).toBe(0);
    expect(knownSpeed(validZero)).toBe(0);
    expect(knownGpsSpeed(invalidNull)).toBeNull();
    expect(knownSpeed(invalidNull)).toBeNull();
    expect(knownGpsSpeed(legacyAmbiguousZero)).toBeNull();
    expect(knownSpeed(legacyAmbiguousZero)).toBeNull();
    expect(knownGpsSpeed(legacyMoving)).toBe(42);
    expect(knownSpeed(legacyMoving)).toBe(42);

    // Paired genuine stationary GPS speed 0 yields avgSpeed = 0
    const stationaryMetrics = calculateTripMetrics([
      { ...validZero, timestamp: 1000 },
      { ...validZero, timestamp: 11000 }
    ]);
    expect(stationaryMetrics.avgSpeed).toBe(0);

    // Legacy zero with valid coordinates yields avgSpeed = null (ambiguous)
    const legacyZeroMetrics = calculateTripMetrics([
      { ...legacyAmbiguousZero, timestamp: 1000 },
      { ...legacyAmbiguousZero, timestamp: 11000 }
    ]);
    expect(legacyZeroMetrics.avgSpeed).toBeNull();

    // Persist gpsSpeedValid through HTTP /api/telemetry/batch & SQLite round-trip
    const now = Date.now();
    const persisted = runServerProbe(tempDir, `
      const post = await fastify.inject({
        method: 'POST', url: '/api/telemetry/batch', headers: auth,
        payload: [
          { timestamp: ${now - 3000}, eventId: 'valid-zero', latitude: 3.1, longitude: 101.6, gpsSpeed: 0, gpsSpeedValid: true },
          { timestamp: ${now - 2000}, eventId: 'invalid-gps-spd', latitude: 3.1, longitude: 101.6, gpsSpeed: null, gpsSpeedValid: false },
          { timestamp: ${now - 1000}, eventId: 'legacy-zero', latitude: 3.1, longitude: 101.6, gpsSpeed: 0 }
        ]
      });
      const latest = await fastify.inject({ method: 'GET', url: '/api/telemetry/latest', headers: auth });
      const history = await fastify.inject({ method: 'GET', url: '/api/telemetry/history?limit=10', headers: auth });
      process.stdout.write(JSON.stringify({
        status: post.statusCode,
        records: history.json(),
        latest: latest.json()
      }));
    `);

    expect(persisted.status).toBe(201);
    const byId = Object.fromEntries(persisted.records.map(r => [r.eventId, r]));
    expect(byId['valid-zero'].gpsSpeed).toBe(0);
    expect(byId['valid-zero'].gpsSpeedValid).toBe(true);
    expect(byId['invalid-gps-spd'].gpsSpeedValid).toBe(false);
    expect(byId['invalid-gps-spd'].gpsSpeed).toBeUndefined();
    expect(byId['legacy-zero'].gpsSpeed).toBe(0);
    expect(byId['legacy-zero'].gpsSpeedValid).toBeUndefined();
  });

  test('1.5 replacement device lastUploadAt stays null until its own token stores telemetry', () => {
    const result = runServerProbe(tempDir, `
      await fastify.inject({
        method: 'POST', url: '/api/telemetry/batch', headers: auth,
        payload: [
          { timestamp: Date.now() - 86400_000, eventId: 'old-veh-row', speed: 40, rpm: 1600 }
        ]
      });

      const initRes = await fastify.inject({
        method: 'POST', url: '/api/auth/device/initiate',
        payload: { fingerprint: { deviceModel: 'Replacement Head Unit' } }
      });
      const { pairingCode } = initRes.json();

      const claimRes = await fastify.inject({
        method: 'POST', url: '/api/auth/device/claim', headers: auth,
        payload: { pairingCode, vehicleId: 'default' }
      });
      const claim = claimRes.json();

      const beforeDevices = (await fastify.inject({ method: 'GET', url: '/api/devices', headers: auth })).json();
      const beforeMatch = beforeDevices.find(d => d.id === claim.deviceId);

      // Empty batch does not count as an upload received
      const emptyPost = await fastify.inject({
        method: 'POST', url: '/api/telemetry/batch',
        headers: { 'x-device-token': claim.deviceToken },
        payload: []
      });
      const afterEmptyDevices = (await fastify.inject({ method: 'GET', url: '/api/devices', headers: auth })).json();
      const afterEmptyMatch = afterEmptyDevices.find(d => d.id === claim.deviceId);

      // Valid batch accepted via replacement device token sets lastUploadAt
      const validPost = await fastify.inject({
        method: 'POST', url: '/api/telemetry/batch',
        headers: { 'x-device-token': claim.deviceToken },
        payload: [
          { timestamp: Date.now() - 2000, eventId: 'rep-row-1', speed: 52, rpm: 1900 }
        ]
      });
      const afterUploadDevices = (await fastify.inject({ method: 'GET', url: '/api/devices', headers: auth })).json();
      const afterUploadMatch = afterUploadDevices.find(d => d.id === claim.deviceId);

      process.stdout.write(JSON.stringify({
        claimStatus: claimRes.statusCode,
        deviceId: claim.deviceId,
        beforeLastUploadAt: beforeMatch.lastUploadAt,
        emptyStatus: emptyPost.statusCode,
        afterEmptyLastUploadAt: afterEmptyMatch.lastUploadAt,
        validStatus: validPost.statusCode,
        afterUploadLastUploadAt: afterUploadMatch.lastUploadAt
      }));
    `);

    expect(result.claimStatus).toBe(200);
    expect(result.deviceId).toBeTruthy();
    expect(result.beforeLastUploadAt).toBeNull();
    expect(result.emptyStatus).toBe(201);
    expect(result.afterEmptyLastUploadAt).toBeNull();
    expect(result.validStatus).toBe(201);
    expect(typeof result.afterUploadLastUploadAt).toBe('number');
    expect(result.afterUploadLastUploadAt).toBeGreaterThan(0);
  });

  test.each(['sqlite', 'json'])('1.6 GPS speed bounds [0, 500] preserve mixed batches and apply to trip and performance records (%s)', (engine) => {
    const base = Date.now() - 60_000;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `obd-wave1-gpsbounds-${engine}-`));
    try {
      const ingestRes = runServerProbe(dir, `
        const init = await fastify.inject({
          method: 'POST', url: '/api/auth/device/initiate',
          payload: { fingerprint: { deviceModel: 'Test Head Unit' } }
        });
        const claim = await fastify.inject({
          method: 'POST', url: '/api/auth/device/claim', headers: auth,
          payload: { pairingCode: init.json().pairingCode, vehicleId: 'default' }
        });
        const { deviceId, deviceToken } = claim.json();
        const upload = (payload) => fastify.inject({
          method: 'POST', url: '/api/telemetry/batch',
          headers: { 'x-device-token': deviceToken },
          payload
        });
        const watermark = async () => {
          const devices = (await fastify.inject({ method: 'GET', url: '/api/devices', headers: auth })).json();
          return devices.find(device => device.id === deviceId)?.lastUploadAt;
        };

        const batch = [
          { timestamp: ${base}, eventId: 'spike', speed: 38, rpm: 1250, gpsSpeed: 900, gpsSpeedValid: true, latitude: 3.1, longitude: 101.6 },
          { timestamp: ${base + 1000}, eventId: 'stationary', gpsSpeed: 0, gpsSpeedValid: true },
          { timestamp: ${base + 2000}, eventId: 'legacy-negative', gpsSpeed: -1 }
        ];
        const beforeUpload = await watermark();
        const accepted = await upload(batch);
        const afterUpload = await watermark();
        const replayed = await upload(batch);
        const nextPage = await upload([{ timestamp: ${base + 3000}, eventId: 'next-page', gpsSpeed: 45, latitude: 3.1, longitude: 101.6 }]);
        const invalidRpm = await upload([{ timestamp: ${base + 4000}, eventId: 'invalid-rpm', rpm: -1, gpsSpeed: 900 }]);
        const history = await fastify.inject({ method: 'GET', url: '/api/telemetry/history?limit=10', headers: auth });
        process.stdout.write(JSON.stringify({
          beforeUpload,
          afterUpload,
          accepted: { status: accepted.statusCode, body: accepted.json() },
          replayed: { status: replayed.statusCode, body: replayed.json() },
          nextPage: { status: nextPage.statusCode, body: nextPage.json() },
          invalidRpm: { status: invalidRpm.statusCode, body: invalidRpm.json() },
          rows: history.json()
        }));
      `, engine);
      const batchIds = ['spike', 'stationary', 'legacy-negative'];
      expect(ingestRes.beforeUpload).toBeNull();
      expect(ingestRes.afterUpload).toBeGreaterThan(0);
      expect(ingestRes.accepted).toMatchObject({ status: 201, body: { acceptedIds: batchIds, duplicateIds: [] } });
      expect(ingestRes.replayed).toMatchObject({ status: 201, body: { acceptedIds: [], duplicateIds: batchIds } });
      expect(ingestRes.nextPage).toMatchObject({ status: 201, body: { acceptedIds: ['next-page'] } });
      expect(ingestRes.invalidRpm).toMatchObject({ status: 400, body: { error: 'Invalid telemetry field: rpm' } });

      expect(ingestRes.rows).toHaveLength(4);
      const rows = Object.fromEntries(ingestRes.rows.map(record => [record.eventId, record]));
      expect(rows.spike).toMatchObject({ gpsSpeedValid: false, speed: 38, rpm: 1250, latitude: 3.1, longitude: 101.6 });
      expect(rows.spike.gpsSpeed ?? null).toBeNull();
      expect(rows.stationary).toMatchObject({ gpsSpeed: 0, gpsSpeedValid: true });
      expect(rows['legacy-negative'].gpsSpeedValid).toBe(false);
      expect(rows['legacy-negative'].gpsSpeed ?? null).toBeNull();
      expect(rows['next-page'].gpsSpeed).toBe(45);
      expect(rows['next-page'].gpsSpeedValid).toBeUndefined();

      // Verify pre-existing synthetic 900 km/h GPS record in storage is excluded from trip maxSpeed & performance topSpeed
      const preExistingDir = fs.mkdtempSync(path.join(os.tmpdir(), `obd-wave1-gps-legacy-${engine}-`));
      try {
        if (engine === 'sqlite') {
          const storage = initSqliteStorage(path.join(preExistingDir, 'telemetry.sqlite'));
          storage.appendBatch([
            { timestamp: base, vehicleId: 'default', eventId: 'ok-1', speed: null, gpsSpeed: 62, gpsSpeedValid: true, latitude: 3.1, longitude: 101.6, ingestSeq: 1 },
            { timestamp: base + 5000, vehicleId: 'default', eventId: 'bad-900', speed: null, gpsSpeed: 900, gpsSpeedValid: true, latitude: 3.1, longitude: 101.6, ingestSeq: 2 }
          ]);
          storage.close();
        } else {
          fs.writeFileSync(path.join(preExistingDir, 'telemetry.json'), JSON.stringify([
            { timestamp: base, vehicleId: 'default', eventId: 'ok-1', speed: null, gpsSpeed: 62, gpsSpeedValid: true, latitude: 3.1, longitude: 101.6, ingestSeq: 1 },
            { timestamp: base + 5000, vehicleId: 'default', eventId: 'bad-900', speed: null, gpsSpeed: 900, gpsSpeedValid: true, latitude: 3.1, longitude: 101.6, ingestSeq: 2 }
          ]));
        }

        const statsRes = runServerProbe(preExistingDir, `
          const drives = (await fastify.inject({ method: 'GET', url: '/api/drives', headers: auth })).json();
          const perf = (await fastify.inject({ method: 'GET', url: '/api/performance/records', headers: auth })).json();
          process.stdout.write(JSON.stringify({ drives, perf }));
        `, engine);

        expect(statsRes.drives).toHaveLength(1);
        expect(statsRes.drives[0].summary.maxSpeed).toBe(62);
        expect(statsRes.perf.topSpeed).toBeTruthy();
        expect(statsRes.perf.topSpeed.speed).toBe(62);
      } finally {
        fs.rmSync(preExistingDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('1.7 maintenance marks missing odometer as unknown instead of ok 0km and includes date-only reminders in nextUpcoming', () => {
    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const result = runServerProbe(tempDir, `
      await fastify.inject({
        method: 'POST', url: '/api/vehicles', headers: auth,
        payload: { vehicleId: 'no-odo-car', name: 'No Odo Car', tankLitres: 40 }
      });
      await fastify.inject({
        method: 'POST', url: '/api/maintenance', headers: auth,
        payload: [
          {
            vehicleId: 'no-odo-car',
            name: 'Km Only Unknown',
            intervalKm: 10000,
            eventId: 'maint-km-unknown'
          },
          {
            vehicleId: 'no-odo-car',
            name: 'Date Only Upcoming',
            intervalDays: 90,
            lastServiceDate: ${thirtyDaysAgo},
            eventId: 'maint-date-only'
          },
          {
            vehicleId: 'no-odo-car',
            name: 'Combined No Odo Date Due Soon',
            intervalKm: 10000,
            intervalDays: 32,
            lastServiceDate: ${thirtyDaysAgo},
            eventId: 'maint-combined-due'
          }
        ]
      });
      const list = (await fastify.inject({ method: 'GET', url: '/api/maintenance?vehicle=no-odo-car', headers: auth })).json();
      const status = (await fastify.inject({ method: 'GET', url: '/api/maintenance/status?vehicle=no-odo-car', headers: auth })).json();
      process.stdout.write(JSON.stringify({ list, status }));
    `);

    const byName = Object.fromEntries(result.list.map(item => [item.name, item]));
    expect(byName['Km Only Unknown'].currentOdometer).toBeNull();
    expect(byName['Km Only Unknown'].lastServiceOdo).toBeNull();
    expect(byName['Km Only Unknown'].kmSinceService).toBeNull();
    expect(byName['Km Only Unknown'].kmUntilDue).toBeNull();
    expect(byName['Km Only Unknown'].status).toBe('unknown');

    expect(byName['Date Only Upcoming'].kmUntilDue).toBeNull();
    expect(byName['Date Only Upcoming'].daysUntilDue).toBe(60);
    expect(byName['Date Only Upcoming'].status).toBe('ok');

    expect(byName['Combined No Odo Date Due Soon'].kmSinceService).toBeNull();
    expect(byName['Combined No Odo Date Due Soon'].kmUntilDue).toBeNull();
    expect(byName['Combined No Odo Date Due Soon'].daysUntilDue).toBe(2);
    expect(byName['Combined No Odo Date Due Soon'].status).toBe('due_soon');

    expect(result.status.unknownCount).toBe(1);
    expect(result.status.okCount).toBe(1);
    expect(result.status.dueSoonCount).toBe(1);
    expect(result.status.overdueCount).toBe(0);
    expect(result.status.nextUpcoming).toEqual({
      name: 'Combined No Odo Date Due Soon',
      kmRemaining: null,
      daysRemaining: 2
    });
  });
});
