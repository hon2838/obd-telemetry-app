const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { initSqliteStorage } = require('./sqlite_storage');

const API_KEY = 's'.repeat(64);
let tempDir;

function runServer(dataDir, script = "require('./server')") {
  return spawnSync(process.execPath, ['-e', script], {
    cwd: __dirname,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      OBD_API_KEY: API_KEY,
      OBD_DATA_DIR: dataDir,
      OBD_STORAGE_ENGINE: 'sqlite',
      OBD_INITIAL_ADMIN_PASSWORD: 'InitialAdminPass123!'
    }
  });
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obd-sqlite-startup-'));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('SQLite startup rejects an incompatible existing database instead of falling back to JSON', () => {
  const db = new DatabaseSync(path.join(tempDir, 'telemetry.sqlite'));
  db.exec('CREATE TABLE telemetry (id INTEGER PRIMARY KEY, timestamp INTEGER, vehicle_id TEXT, event_id TEXT, ingest_seq INTEGER)');
  db.close();
  fs.writeFileSync(path.join(tempDir, 'telemetry.json'), JSON.stringify([
    { timestamp: 1700000000000, eventId: 'stale-json-record' }
  ]));

  const result = runServer(tempDir);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('SQLite storage initialization failed; refusing to start');
  expect(result.stderr).not.toContain('falling back to JSON');
});

test('SQLite startup fails closed when an empty existing database has unclear JSON provenance', () => {
  const storage = initSqliteStorage(path.join(tempDir, 'telemetry.sqlite'));
  storage.close();
  fs.writeFileSync(path.join(tempDir, 'telemetry.json'), JSON.stringify([
    { timestamp: 1700000000000, eventId: 'possibly-unimported-history' }
  ]));

  const result = runServer(tempDir);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('SQLite is empty while legacy JSON exists');
  expect(result.stderr).toContain('no completed-import marker');
});

test('a marked intentionally-empty SQLite database ignores stale legacy JSON', () => {
  const storage = initSqliteStorage(path.join(tempDir, 'telemetry.sqlite'));
  storage.markLegacyImportComplete();
  storage.close();
  fs.writeFileSync(path.join(tempDir, 'telemetry.json'), JSON.stringify([
    { timestamp: 1700000000000, eventId: 'stale-json-record' }
  ]));

  const script = `
    const server = require('./server');
    server.fastify.ready().then(async () => {
      process.stdout.write(JSON.stringify(server.telemetryDataStore));
      await server.fastify.close();
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const result = runServer(tempDir, script);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([]);
});

test('SQLite restart serves changes in ingest sequence after an offline backfill', () => {
  const storage = initSqliteStorage(path.join(tempDir, 'telemetry.sqlite'));
  storage.appendBatch([
    { timestamp: 1700000200000, vehicleId: 'default', eventId: 'uploaded-first', ingestSeq: 1 },
    { timestamp: 1700000100000, vehicleId: 'default', eventId: 'offline-backfill', ingestSeq: 2 }
  ]);
  storage.close();

  const script = `
    const server = require('./server');
    server.fastify.ready().then(async () => {
      const first = await server.fastify.inject({ method: 'GET', url: '/api/telemetry/changes?cursor=0&limit=1', headers: { 'x-api-key': process.env.OBD_API_KEY } });
      const second = await server.fastify.inject({ method: 'GET', url: '/api/telemetry/changes?cursor=1&limit=1', headers: { 'x-api-key': process.env.OBD_API_KEY } });
      process.stdout.write(JSON.stringify({ first: first.json(), second: second.json() }));
      await server.fastify.close();
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const result = runServer(tempDir, script);
  expect(result.status).toBe(0);
  const pages = JSON.parse(result.stdout);
  expect(pages.first.records.map(record => record.ingestSeq)).toEqual([1]);
  expect(pages.first.nextCursor).toBe(1);
  expect(pages.first.hasMore).toBe(true);
  expect(pages.second.records.map(record => record.ingestSeq)).toEqual([2]);
  expect(pages.second.nextCursor).toBe(2);
});

test('legacy JSON rows receive sequences that are stored in the new SQLite database', () => {
  const legacy = [
    { timestamp: 1700000200000, eventId: 'legacy-newer-capture' },
    { timestamp: 1700000100000, eventId: 'legacy-offline-backfill' }
  ];
  const jsonPath = path.join(tempDir, 'telemetry.json');
  fs.writeFileSync(jsonPath, JSON.stringify(legacy));

  const result = runServer(tempDir);
  expect(result.status).toBe(0);
  const storage = initSqliteStorage(path.join(tempDir, 'telemetry.sqlite'));
  expect(storage.loadAllRecords().map(record => record.ingestSeq)).toEqual([1, 2]);
  storage.close();
  expect(JSON.parse(fs.readFileSync(jsonPath, 'utf8'))).toEqual(legacy);
});

test('server defaults to SQLite when OBD_STORAGE_ENGINE is omitted and honors explicit json opt-out', () => {
  const defaultEnv = { ...process.env };
  delete defaultEnv.OBD_STORAGE_ENGINE;
  const script = `
    const server = require('./server');
    server.fastify.ready().then(async () => {
      process.stdout.write(JSON.stringify({
        engine: server.getStorageEngine(),
        hasSqlite: Boolean(server.sqliteStorage)
      }));
      await server.fastify.close();
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `;

  const sqliteDefaultRes = spawnSync(process.execPath, ['-e', script], {
    cwd: __dirname,
    encoding: 'utf8',
    env: {
      ...defaultEnv,
      NODE_ENV: 'test',
      OBD_API_KEY: API_KEY,
      OBD_DATA_DIR: tempDir,
      OBD_INITIAL_ADMIN_PASSWORD: 'InitialAdminPass123!'
    }
  });
  expect(sqliteDefaultRes.status).toBe(0);
  expect(JSON.parse(sqliteDefaultRes.stdout)).toEqual({ engine: 'sqlite', hasSqlite: true });
  expect(fs.existsSync(path.join(tempDir, 'telemetry.sqlite'))).toBe(true);

  const jsonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obd-json-optout-'));
  try {
    const jsonRes = spawnSync(process.execPath, ['-e', script], {
      cwd: __dirname,
      encoding: 'utf8',
      env: {
        ...defaultEnv,
        NODE_ENV: 'test',
        OBD_API_KEY: API_KEY,
        OBD_DATA_DIR: jsonDir,
        OBD_STORAGE_ENGINE: 'json',
        OBD_INITIAL_ADMIN_PASSWORD: 'InitialAdminPass123!'
      }
    });
    expect(jsonRes.status).toBe(0);
    expect(JSON.parse(jsonRes.stdout)).toEqual({ engine: 'json', hasSqlite: false });
    expect(fs.existsSync(path.join(jsonDir, 'telemetry.sqlite'))).toBe(false);
  } finally {
    fs.rmSync(jsonDir, { recursive: true, force: true });
  }
});

test('large legacy telemetry.json (200k rows) imports at startup with default SQLite engine within 256 MB heap limit', () => {
  const jsonPath = path.join(tempDir, 'telemetry.json');
  const count = 200_000;
  const startTs = 1700000000000;
  const fd = fs.openSync(jsonPath, 'w');
  try {
    fs.writeSync(fd, '[\n');
    const chunkLines = [];
    for (let i = 0; i < count; i++) {
      // Group into 20 drives across time so trip_summaries also builds cleanly
      const driveIndex = Math.floor(i / 10_000);
      const offsetInDrive = i % 10_000;
      const ts = startTs + driveIndex * 20_000_000 + offsetInDrive * 1000;
      const row = {
        timestamp: ts,
        vehicleId: 'default',
        eventId: `bulk-${i}`,
        rpm: 1500 + (i % 2000),
        speed: 55 + (i % 40),
        coolantTemp: 88,
        latitude: 3.139 + (offsetInDrive * 0.00001),
        longitude: 101.6869 + (offsetInDrive * 0.00001),
        fuelLevel: 85 - (offsetInDrive * 0.001),
        fuelSystemStatus: 2,
        estimatedFuelRateLph: 5.2,
        wifiSsid: i % 100 === 0 ? 'Garage-"WiFi"\\AP' : 'Car-OBD'
      };
      chunkLines.push(`${i === 0 ? '' : ',\n'}${JSON.stringify(row)}`);
      if (chunkLines.length >= 2000) {
        fs.writeSync(fd, chunkLines.join(''));
        chunkLines.length = 0;
      }
    }
    if (chunkLines.length > 0) {
      fs.writeSync(fd, chunkLines.join(''));
    }
    fs.writeSync(fd, '\n]\n');
  } finally {
    fs.closeSync(fd);
  }

  const defaultEnv = { ...process.env };
  delete defaultEnv.OBD_STORAGE_ENGINE;
  const script = `
    const server = require('./server');
    server.fastify.ready().then(async () => {
      const count = server.sqliteStorage.count();
      const summaryCount = server.segmentDrives('default').length;
      const mem = process.memoryUsage();
      process.stdout.write(JSON.stringify({
        engine: server.getStorageEngine(),
        count,
        summaryCount,
        inMemoryTelemetryLen: server.telemetryDataStore.length,
        heapUsedMB: Math.round(mem.heapUsed / (1024 * 1024)),
        rssMB: Math.round(mem.rss / (1024 * 1024))
      }));
      await server.fastify.close();
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `;

  const res = spawnSync(process.execPath, ['--max-old-space-size=256', '-e', script], {
    cwd: __dirname,
    encoding: 'utf8',
    env: {
      ...defaultEnv,
      NODE_ENV: 'test',
      OBD_API_KEY: API_KEY,
      OBD_DATA_DIR: tempDir,
      OBD_INITIAL_ADMIN_PASSWORD: 'InitialAdminPass123!'
    },
    timeout: 45_000
  });
  expect(res.status).toBe(0);
  const report = JSON.parse(res.stdout);
  expect(report.engine).toBe('sqlite');
  expect(report.count).toBe(count);
  expect(report.summaryCount).toBe(20);
  expect(report.inMemoryTelemetryLen).toBe(0);
  expect(report.heapUsedMB).toBeLessThan(256);

  const db = new DatabaseSync(path.join(tempDir, 'telemetry.sqlite'));
  try {
    expect(db.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
  } finally {
    db.close();
  }
}, 45_000);
