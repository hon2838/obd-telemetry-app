// Migrate the JSON telemetry store into the exact SQLite schema used by the server.
const fs = require('fs');
const path = require('path');
const { initSqliteStorage, SUPPORTED_RECORD_FIELDS } = require('../sqlite_storage');

function canonicalRecords(records) {
  return JSON.stringify(records.map(record => Object.fromEntries(
    Object.keys(record).filter(key => record[key] !== null && record[key] !== undefined)
      .sort().map(key => [key, record[key]])
  )));
}

function normalizeRecords(records) {
  const usedSequences = new Set();
  let nextSequence = records.reduce((max, record) => {
    const sequence = Number(record?.ingestSeq);
    return Number.isSafeInteger(sequence) && sequence > max ? sequence : max;
  }, 0);

  const normalized = records.map((record, index) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error(`Record at index ${index} must be an object`);
    }
    const unsupported = Object.keys(record).filter(key => !SUPPORTED_RECORD_FIELDS.has(key));
    if (unsupported.length) {
      throw new Error(`Record at index ${index} has unsupported field(s): ${unsupported.join(', ')}`);
    }
    const timestamp = Number(record.timestamp);
    if (!Number.isFinite(timestamp)) {
      throw new Error(`Record at index ${index} has an invalid timestamp`);
    }

    let ingestSeq = Number(record.ingestSeq);
    if (!Number.isSafeInteger(ingestSeq) || ingestSeq <= 0 || usedSequences.has(ingestSeq)) {
      do { nextSequence += 1; } while (usedSequences.has(nextSequence));
      ingestSeq = nextSequence;
    }
    usedSequences.add(ingestSeq);
    return {
      ...record,
      timestamp,
      vehicleId: typeof record.vehicleId === 'string' && record.vehicleId ? record.vehicleId : 'default',
      ingestSeq,
      receivedAt: record.receivedAt ?? timestamp
    };
  });
  return normalized;
}

function migrateJsonToSqlite(jsonFilePath, sqliteDbPath) {
  if (!fs.existsSync(jsonFilePath)) {
    throw new Error(`Source JSON file not found: ${jsonFilePath}`);
  }

  fs.mkdirSync(path.dirname(sqliteDbPath), { recursive: true });

  const targetExisted = fs.existsSync(sqliteDbPath);
  let storage;
  try {
    storage = initSqliteStorage(sqliteDbPath);
    if (storage.count() !== 0) {
      throw new Error(`Target SQLite database is not empty: ${sqliteDbPath}`);
    }

    const importResult = storage.importLegacyJsonFile(jsonFilePath);
    const finalDbCount = storage.count();
    if (finalDbCount !== importResult.insertedCount || !storage.isLegacyImportComplete()) {
      throw new Error('Migration completion marker or inserted count check failed');
    }
    if (finalDbCount !== importResult.sourceCount) {
      throw new Error(`Migration count mismatch: expected ${importResult.sourceCount}, found ${finalDbCount}`);
    }

    // For modest stores, also run the exact canonical field-by-field comparison against
    // the JSON source; for huge stores, verify bounds and SQLite integrity in O(1) heap.
    if (finalDbCount <= 10_000) {
      const sourceRecords = normalizeRecords(JSON.parse(fs.readFileSync(jsonFilePath, 'utf8')));
      const loaded = storage.loadAllRecords();
      const expected = [...sourceRecords].sort((a, b) => a.ingestSeq - b.ingestSeq);
      if (canonicalRecords(loaded) !== canonicalRecords(expected)) {
        throw new Error('Migration fidelity check failed: SQLite records differ from normalized source records');
      }
    } else {
      const bounds = storage.db.prepare('SELECT MIN(timestamp) AS minTs, MAX(timestamp) AS maxTs FROM telemetry').get();
      if (bounds.minTs !== importResult.minTimestamp || bounds.maxTs !== importResult.maxTimestamp) {
        throw new Error('Migration timestamp bounds check failed');
      }
      const check = storage.db.prepare('PRAGMA quick_check').get();
      if (check?.quick_check !== 'ok') {
        throw new Error(`Migration SQLite quick_check failed: ${check?.quick_check}`);
      }
    }

    return {
      sourceCount: importResult.sourceCount,
      insertedCount: finalDbCount,
      skippedDuplicates: 0,
      finalDbCount,
      minTimestamp: importResult.minTimestamp,
      maxTimestamp: importResult.maxTimestamp
    };
  } catch (err) {
    storage?.close();
    storage = null;
    if (!targetExisted) {
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.rmSync(`${sqliteDbPath}${suffix}`, { force: true }); } catch (_) {}
      }
    }
    throw err;
  } finally {
    storage?.close();
  }
}

if (require.main === module) {
  const jsonPath = process.argv[2] || path.join(__dirname, '..', 'data', 'telemetry.json');
  const sqlitePath = process.argv[3] || path.join(__dirname, '..', 'data', 'telemetry.sqlite');
  console.log(`Migrating ${jsonPath} -> ${sqlitePath}...`);
  try {
    console.log('Migration successful:', migrateJsonToSqlite(jsonPath, sqlitePath));
  } catch (err) {
    console.error('Migration failed:', err.message);
    process.exit(1);
  }
}

module.exports = { migrateJsonToSqlite, normalizeRecords };
