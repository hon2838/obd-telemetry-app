const { knownSpeed, validGps, createTripMetricsAccumulator } = require('./trip_calculations');

const DRIVE_GAP_MS = 5 * 60 * 1000;

function getRecordSpeed(record) {
  return knownSpeed(record) ?? 0;
}

// Haversine formula to calculate distance in km between two GPS coordinates
function getHaversineDistance(lat1, lon1, lat2, lon2) {
  if (lat1 === 0 && lon1 === 0 && lat2 === 0 && lon2 === 0) return 0;
  if (lat1 === lat2 && lon1 === lon2) return 0;
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function resolveVehicleTankInfo(vehicle) {
  const configured = vehicle && Number(vehicle.tankLitres) > 0;
  return {
    tankLitres: configured ? Number(vehicle.tankLitres) : 36,
    tankCapacitySource: configured ? 'vehicle-configured' : 'legacy-default-36-litres'
  };
}

function buildLegacyTankSummary(legacyDistanceKm, startLevel, endLevel, tankInfo) {
  const tankLitres = Number(tankInfo?.tankLitres) > 0 ? Number(tankInfo.tankLitres) : 36;
  const tankCapacitySource = tankInfo?.tankCapacitySource || 'legacy-default-36-litres';
  let fuelUsedPercent = 0;
  if (startLevel !== null && startLevel !== undefined && endLevel !== null && endLevel !== undefined) {
    fuelUsedPercent = Math.max(0, startLevel - endLevel);
  }
  const fuelUsedLitres = (fuelUsedPercent / 100) * tankLitres;
  const fuelEfficiencyKmL = (fuelUsedLitres > 0 && legacyDistanceKm > 0)
    ? (legacyDistanceKm / fuelUsedLitres)
    : null;

  return {
    fuelUsedPercent: parseFloat(fuelUsedPercent.toFixed(1)),
    fuelEfficiencyKmL: fuelEfficiencyKmL ? parseFloat(fuelEfficiencyKmL.toFixed(2)) : null,
    legacyTankEstimate: {
      fuelUsedLitres: (startLevel !== null && startLevel !== undefined && endLevel !== null && endLevel !== undefined)
        ? parseFloat(fuelUsedLitres.toFixed(3))
        : null,
      fuelEfficiencyKmL: fuelEfficiencyKmL ? parseFloat(fuelEfficiencyKmL.toFixed(2)) : null,
      tankLitres,
      tankCapacitySource,
      distanceMethod: 'legacy-unbounded-gps-polyline',
      method: 'positive-endpoint-tank-level-drop-times-capacity',
      reliability: 'unvalidated-not-used-for-leaderboard'
    }
  };
}

function formatDriveLabel(id, startTime, durationMin, recordCount) {
  const startStr = new Date(startTime).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
  return `Drive #${id} - ${startStr} (${durationMin} min, ${recordCount} pts)`;
}

function applyTankInfoToDrive(drive, meta, tankInfo) {
  const legacyTank = buildLegacyTankSummary(
    meta?.legacyDistanceKm || 0,
    meta?.startLevel ?? null,
    meta?.endLevel ?? null,
    tankInfo
  );
  return {
    drive: {
      ...drive,
      summary: {
        ...drive.summary,
        fuelUsedPercent: legacyTank.fuelUsedPercent,
        fuelEfficiencyKmL: legacyTank.fuelEfficiencyKmL,
        legacyTankEstimate: legacyTank.legacyTankEstimate
      }
    },
    meta: {
      legacyDistanceKm: meta?.legacyDistanceKm || 0,
      startLevel: meta?.startLevel ?? null,
      endLevel: meta?.endLevel ?? null,
      tankLitres: legacyTank.legacyTankEstimate.tankLitres,
      tankCapacitySource: legacyTank.legacyTankEstimate.tankCapacitySource
    }
  };
}

function createIncrementalDrive(vid, record) {
  const recordFuel = (record.fuelLevel !== null && record.fuelLevel !== undefined) ? record.fuelLevel : null;
  const recordRpm = record.rpm || 0;
  const recordSpeed = getRecordSpeed(record);
  const tripAccumulator = createTripMetricsAccumulator(vid);
  tripAccumulator.add(record);

  let prevLegacyGps = null;
  let startLocation = null;
  let endLocation = null;

  if (record.latitude && record.longitude && record.latitude !== 0 && record.longitude !== 0) {
    prevLegacyGps = { lat: record.latitude, lon: record.longitude };
  }
  if (validGps(record)) {
    startLocation = { lat: record.latitude, lon: record.longitude };
    endLocation = { lat: record.latitude, lon: record.longitude };
  }

  return {
    vehicleId: vid,
    startTime: record.timestamp,
    endTime: record.timestamp,
    maxRpm: recordRpm,
    maxSpeed: recordSpeed,
    startLevel: recordFuel,
    endLevel: recordFuel,
    recordCount: 1,
    score: 100,
    harshAccelCount: 0,
    harshBrakeCount: 0,
    highRpmCount: 0,
    prevRawPoint: record,
    legacyDistanceKm: 0,
    prevLegacyGps,
    startLocation,
    endLocation,
    tripAccumulator
  };
}

function addRecordToDrive(drive, record) {
  drive.endTime = record.timestamp;
  const recordFuel = (record.fuelLevel !== null && record.fuelLevel !== undefined) ? record.fuelLevel : null;
  const recordRpm = record.rpm || 0;
  const recordSpeed = getRecordSpeed(record);
  drive.maxRpm = Math.max(drive.maxRpm, recordRpm);
  drive.maxSpeed = Math.max(drive.maxSpeed, recordSpeed);
  if (recordFuel !== null) {
    if (drive.startLevel === null) {
      drive.startLevel = recordFuel;
    }
    drive.endLevel = recordFuel;
  }
  drive.recordCount++;

  const p1 = drive.prevRawPoint;
  const p2 = record;
  const dt = (p2.timestamp - p1.timestamp) / 1000;
  if (dt > 0 && dt < 10) {
    const s1 = knownSpeed(p1);
    const s2 = knownSpeed(p2);
    const accel = s1 !== null && s2 !== null ? (s2 - s1) / dt : 0;
    if (accel > 10) {
      drive.harshAccelCount++;
      drive.score -= 1;
    } else if (accel < -12) {
      drive.harshBrakeCount++;
      drive.score -= 1.5;
    }
  }
  if ((p2.rpm || 0) > 4000) {
    drive.highRpmCount++;
  }
  drive.prevRawPoint = p2;

  if (record.latitude && record.longitude && record.latitude !== 0 && record.longitude !== 0) {
    if (drive.prevLegacyGps) {
      drive.legacyDistanceKm += getHaversineDistance(
        drive.prevLegacyGps.lat,
        drive.prevLegacyGps.lon,
        record.latitude,
        record.longitude
      );
    }
    drive.prevLegacyGps = { lat: record.latitude, lon: record.longitude };
  }

  if (validGps(record)) {
    if (!drive.startLocation) {
      drive.startLocation = { lat: record.latitude, lon: record.longitude };
    }
    drive.endLocation = { lat: record.latitude, lon: record.longitude };
  }

  drive.tripAccumulator.add(record);
}

function finalizeDrive(drive, id, getVehicleTankInfo) {
  let score = drive.score;
  if (drive.highRpmCount > 10) {
    score -= (drive.highRpmCount * 0.1);
  }
  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const durationMin = Math.round((drive.endTime - drive.startTime) / 60000);
  const { tripAccumulator, ...driveState } = drive;
  const checkpoint = { ...driveState, metrics: tripAccumulator.checkpoint() };
  const tripMetrics = tripAccumulator.finalize();
  const rawTankInfo = getVehicleTankInfo(drive.vehicleId);
  const tankInfo = {
    tankLitres: Number(rawTankInfo?.tankLitres) > 0 ? Number(rawTankInfo.tankLitres) : 36,
    tankCapacitySource: rawTankInfo?.tankCapacitySource || 'legacy-default-36-litres'
  };
  const legacyTank = buildLegacyTankSummary(
    drive.legacyDistanceKm,
    drive.startLevel,
    drive.endLevel,
    tankInfo
  );

  const finalizedDrive = {
    id,
    vehicleId: drive.vehicleId,
    startTime: drive.startTime,
    endTime: drive.endTime,
    label: formatDriveLabel(id, drive.startTime, durationMin, drive.recordCount),
    summary: {
      durationMin,
      maxRpm: drive.maxRpm,
      maxSpeed: drive.maxSpeed,
      fuelUsedPercent: legacyTank.fuelUsedPercent,
      pointCount: drive.recordCount,
      ...tripMetrics,
      startLocation: drive.startLocation,
      endLocation: drive.endLocation,
      fuelEfficiencyKmL: legacyTank.fuelEfficiencyKmL,
      fuelEfficiencySource: 'legacy-tank-level-drop',
      legacyTankEstimate: legacyTank.legacyTankEstimate,
      driverScore: finalScore,
      harshEvents: { accel: drive.harshAccelCount, brake: drive.harshBrakeCount }
    }
  };

  const meta = {
    legacyDistanceKm: drive.legacyDistanceKm,
    startLevel: drive.startLevel,
    endLevel: drive.endLevel,
    tankLitres: tankInfo.tankLitres,
    tankCapacitySource: tankInfo.tankCapacitySource,
    checkpoint
  };

  return { drive: finalizedDrive, meta };
}

function extendDriveSummary(id, checkpoint, records, getVehicleTankInfo) {
  const { metrics, ...drive } = checkpoint;
  drive.tripAccumulator = createTripMetricsAccumulator(drive.vehicleId, metrics);
  for (const record of records) {
    addRecordToDrive(drive, record);
  }
  return finalizeDrive(drive, id, getVehicleTankInfo);
}

/**
 * Stream records ordered by (vehicleId ASC, timestamp ASC, ingestSeq ASC)
 * into finalized drive summaries + tank recomputation metadata.
 */
function buildDriveSummariesFromIterator(iterator, {
  defaultVehicleId = 'default',
  getVehicleTankInfo = () => resolveVehicleTankInfo(null),
  resolveDriveId = null,
  onDrive = null
} = {}) {
  const results = onDrive ? null : [];
  let currentVid = null;
  let driveCountForVid = 0;
  let currentDrive = null;

  function emitDrive(drive, vehicleSeq) {
    const id = typeof resolveDriveId === 'function'
      ? resolveDriveId({
          vehicleId: drive.vehicleId,
          startTime: drive.startTime,
          endTime: drive.endTime,
          vehicleSeq
        })
      : `${drive.vehicleId}-${vehicleSeq}`;
    const entry = finalizeDrive(drive, id, getVehicleTankInfo);
    if (onDrive) {
      onDrive(entry.drive, entry.meta);
    } else {
      results.push(entry);
    }
  }

  try {
    for (const record of iterator) {
      if (typeof record.timestamp !== 'number' || !Number.isFinite(record.timestamp) || record.timestamp < 0) {
        continue;
      }
      const vid = record.vehicleId || defaultVehicleId;

      if (currentVid !== vid) {
        if (currentDrive) {
          emitDrive(currentDrive, ++driveCountForVid);
          currentDrive = null;
        }
        currentVid = vid;
        driveCountForVid = 0;
      }

      if (!currentDrive) {
        currentDrive = createIncrementalDrive(vid, record);
      } else if (record.timestamp - currentDrive.endTime > DRIVE_GAP_MS) {
        emitDrive(currentDrive, ++driveCountForVid);
        currentDrive = createIncrementalDrive(vid, record);
      } else {
        addRecordToDrive(currentDrive, record);
      }
    }

    if (currentDrive) {
      emitDrive(currentDrive, ++driveCountForVid);
    }
  } finally {
    if (typeof iterator?.return === 'function') {
      iterator.return();
    }
  }

  return results;
}

module.exports = {
  DRIVE_GAP_MS,
  getRecordSpeed,
  getHaversineDistance,
  resolveVehicleTankInfo,
  buildLegacyTankSummary,
  formatDriveLabel,
  applyTankInfoToDrive,
  buildDriveSummariesFromIterator,
  extendDriveSummary
};
