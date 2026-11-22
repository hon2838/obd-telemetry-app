// Maintenance tracking and service status routes plugin
const crypto = require('crypto');
const MILLIS_PER_DAY = 24 * 60 * 60 * 1000;

function getMaxOdometerForVehicle(logs) {
  let maxOdo = null;
  for (const log of logs) {
    if (log?.odometer === null || log?.odometer === undefined) continue;
    const odo = Number(log.odometer);
    if (!Number.isFinite(odo) || odo < 0) continue;
    if (maxOdo === null || odo > maxOdo) {
      maxOdo = odo;
    }
  }
  return maxOdo;
}

function createMaintenanceHelpers(options) {
  const { fuelLogsStore, maintenanceStore, filterRecordsByScope } = options;

  function getMaintenanceItems(vehicleId = null, auth = null) {
    const defaultVehicleId = options.DEFAULT_VEHICLE_ID || 'default';
    const scopedLogs = filterRecordsByScope(fuelLogsStore, auth, vehicleId);
    const maxOdometerByVehicle = new Map();
    for (const log of scopedLogs) {
      if (log?.odometer === null || log?.odometer === undefined) continue;
      const odo = Number(log.odometer);
      if (!Number.isFinite(odo) || odo < 0) continue;
      const vid = log.vehicleId || defaultVehicleId;
      const prev = maxOdometerByVehicle.get(vid);
      if (prev === undefined || odo > prev) {
        maxOdometerByVehicle.set(vid, odo);
      }
    }

    const now = Date.now();
    return filterRecordsByScope(maintenanceStore, auth, vehicleId).map(item => {
      const vid = item.vehicleId || defaultVehicleId;
      const currentOdometer = maxOdometerByVehicle.has(vid) ? maxOdometerByVehicle.get(vid) : null;
      const hasLastServiceOdo = item.lastServiceOdo !== null && item.lastServiceOdo !== undefined && Number.isFinite(Number(item.lastServiceOdo));
      const kmSinceService = currentOdometer !== null && hasLastServiceOdo
        ? Math.max(0, currentOdometer - Number(item.lastServiceOdo))
        : null;

      const hasLastServiceDate = item.lastServiceDate !== null && item.lastServiceDate !== undefined && Number.isFinite(Number(item.lastServiceDate));
      const daysSinceService = hasLastServiceDate
        ? Math.max(0, (now - Number(item.lastServiceDate)) / MILLIS_PER_DAY)
        : null;

      const intervalKm = item.intervalKm !== null && item.intervalKm !== undefined && Number(item.intervalKm) > 0
        ? Number(item.intervalKm)
        : null;
      const kmUntilDue = intervalKm !== null && kmSinceService !== null
        ? intervalKm - kmSinceService
        : null;

      const intervalMs = Number(item.intervalDays) * MILLIS_PER_DAY;
      const deadline = Number(item.lastServiceDate) + intervalMs;
      const dueAt = hasLastServiceDate && intervalMs > 0 && Number.isFinite(deadline) ? deadline : null;
      const timeUntilDueMs = dueAt !== null ? dueAt - now : null;

      let status = 'unknown';
      if ((kmUntilDue !== null && kmUntilDue <= 0) || (timeUntilDueMs !== null && timeUntilDueMs <= 0)) {
        status = 'overdue';
      } else if (
        (kmUntilDue !== null && intervalKm !== null && kmUntilDue <= intervalKm * 0.1) ||
        (timeUntilDueMs !== null && timeUntilDueMs <= intervalMs * 0.1)
      ) {
        status = 'due_soon';
      } else if (kmUntilDue !== null || timeUntilDueMs !== null) {
        status = 'ok';
      }

      return {
        ...item,
        currentOdometer: currentOdometer !== null ? parseFloat(currentOdometer.toFixed(1)) : null,
        kmSinceService: kmSinceService !== null ? parseFloat(kmSinceService.toFixed(1)) : null,
        daysSinceService: daysSinceService !== null ? Math.round(daysSinceService) : null,
        kmUntilDue,
        dueAt,
        timeUntilDueMs,
        daysUntilDue: timeUntilDueMs !== null ? Math.ceil(timeUntilDueMs / MILLIS_PER_DAY) : null,
        status
      };
    });
  }

  function getMaintenanceStatus(items = getMaintenanceItems()) {
    let okCount = 0;
    let dueSoonCount = 0;
    let overdueCount = 0;
    let unknownCount = 0;
    let nextByDate = null;
    let nextByMileage = null;

    items.forEach(item => {
      if (item.status === 'overdue') overdueCount++;
      else if (item.status === 'due_soon') dueSoonCount++;
      else if (item.status === 'unknown') unknownCount++;
      else okCount++;

      if (item.status === 'overdue') return;

      if (item.timeUntilDueMs > 0 && (!nextByDate || item.dueAt < nextByDate.dueAt)) {
        nextByDate = item;
      }
      if (item.kmUntilDue > 0 && (!nextByMileage || item.kmUntilDue < nextByMileage.kmUntilDue)) {
        nextByMileage = item;
      }
    });

    // The single legacy reminder uses the dated item when one is available.
    // Current clients can show both independent rankings.
    const legacyUpcoming = nextByDate || nextByMileage;
    return {
      okCount,
      dueSoonCount,
      overdueCount,
      unknownCount,
      nextUpcoming: legacyUpcoming && {
        name: legacyUpcoming.name,
        kmRemaining: legacyUpcoming.kmUntilDue,
        daysRemaining: legacyUpcoming.daysUntilDue
      },
      nextUpcomingByDate: nextByDate && {
        name: nextByDate.name,
        dueAt: nextByDate.dueAt,
        timeRemainingMs: nextByDate.timeUntilDueMs
      },
      nextUpcomingByMileage: nextByMileage && {
        name: nextByMileage.name,
        kmRemaining: nextByMileage.kmUntilDue
      }
    };
  }

  return { getMaintenanceItems, getMaintenanceStatus };
}

async function maintenanceRoutes(fastify, options) {
  const {
    serializeMutation,
    validateEventId,
    vehicleExists,
    DEFAULT_VEHICLE_ID,
    classifyEventIds,
    maintenanceStore,
    fuelLogsStore,
    MAINT_PATH,
    persist,
    replaceArrayContents,
    invalidateAnalyticsCaches,
    eventIdOf,
    retryablePersistenceError,
    resolveVehicleQuery,
    filterRecordsByScope,
    filterByVehicle
  } = options;

  const { getMaintenanceItems, getMaintenanceStatus } = createMaintenanceHelpers({
    fuelLogsStore,
    maintenanceStore,
    filterRecordsByScope,
    DEFAULT_VEHICLE_ID
  });

  // GET all maintenance items with status
  fastify.get('/api/maintenance', async (request, reply) => {
    const vehicle = resolveVehicleQuery(request.query);
    if (vehicle === undefined) return reply.status(400).send({ error: 'Unknown vehicleId' });
    const items = getMaintenanceItems(vehicle, request.auth);
    return reply.send(items);
  });

  // POST a new maintenance item
  fastify.post('/api/maintenance', async (request, reply) => {
    const auth = request.auth;
    const payload = request.body || {};
    const itemsToAdd = Array.isArray(payload) ? payload : [payload];

    return serializeMutation(async () => {
      try {
        for (const item of itemsToAdd) {
          if (!item || typeof item !== 'object' || !item.name || !validateEventId(item)) {
            return reply.status(400).send({ error: 'Each maintenance item requires a name' });
          }
          if (item.vehicleId !== undefined && !vehicleExists(item.vehicleId)) {
            return reply.status(400).send({ error: `Unknown vehicleId: ${item.vehicleId}` });
          }
          if (item.intervalKm !== undefined && item.intervalKm !== null && !Number.isFinite(Number(item.intervalKm))) {
            return reply.status(400).send({ error: 'intervalKm must be a number' });
          }
          if (item.intervalDays !== undefined && item.intervalDays !== null && !Number.isFinite(Number(item.intervalDays))) {
            return reply.status(400).send({ error: 'intervalDays must be a number' });
          }
        }

        const normalized = itemsToAdd.map((item, index) => {
          const vid = item.vehicleId || (auth?.type === 'device' ? auth.vehicleId : DEFAULT_VEHICLE_ID);
          const vehicleLogs = filterByVehicle(fuelLogsStore, vid);
          const currentOdometer = getMaxOdometerForVehicle(vehicleLogs);
          return {
            id: item.id || `${Date.now()}-${index}-${crypto.randomBytes(4).toString('hex')}`,
            vehicleId: vid,
            ...(item.eventId !== undefined ? { eventId: item.eventId } : {}),
            name: item.name,
            intervalKm: item.intervalKm ? Number(item.intervalKm) : null,
            intervalDays: item.intervalDays ? Number(item.intervalDays) : null,
            lastServiceOdo: item.lastServiceOdo !== undefined && item.lastServiceOdo !== null ? Number(item.lastServiceOdo) : currentOdometer,
            lastServiceDate: item.lastServiceDate !== undefined && item.lastServiceDate !== null ? Number(item.lastServiceDate) : Date.now(),
            notes: item.notes || '',
            createdAt: Date.now(),
            updatedAt: Date.now()
          };
        });
        const classified = classifyEventIds(maintenanceStore, normalized);
        const candidate = maintenanceStore.concat(classified.accepted);
        await persist(MAINT_PATH, candidate);
        replaceArrayContents(maintenanceStore, candidate);
        invalidateAnalyticsCaches({ telemetry: classified.accepted.length > 0 });

        return reply.status(201).send({
          success: true,
          message: `Added ${classified.accepted.length} maintenance items.`,
          acceptedIds: classified.accepted.flatMap(item => eventIdOf(item) ? [eventIdOf(item)] : []),
          duplicateIds: classified.duplicate
        });
      } catch (err) {
        return retryablePersistenceError(reply, request, err);
      }
    });
  });

  // PUT to edit/update a maintenance item
  fastify.put('/api/maintenance/:id', async (request, reply) => {
    const { id } = request.params;
    const body = request.body || {};
    return serializeMutation(async () => {
      try {
        const index = maintenanceStore.findIndex(item => String(item.id) === String(id));
        if (index === -1) return reply.status(404).send({ error: 'Maintenance item not found' });

        const candidate = maintenanceStore.map(item => ({ ...item }));
        const item = candidate[index];
        if (body.markServiced) {
          const vehicleLogs = filterByVehicle(fuelLogsStore, item.vehicleId || DEFAULT_VEHICLE_ID);
          item.lastServiceOdo = getMaxOdometerForVehicle(vehicleLogs);
          item.lastServiceDate = Date.now();
        } else {
          if (body.name !== undefined) item.name = body.name;
          if (body.intervalKm !== undefined) item.intervalKm = body.intervalKm ? Number(body.intervalKm) : null;
          if (body.intervalDays !== undefined) item.intervalDays = body.intervalDays ? Number(body.intervalDays) : null;
          if (body.lastServiceOdo !== undefined) item.lastServiceOdo = body.lastServiceOdo !== null ? Number(body.lastServiceOdo) : null;
          if (body.lastServiceDate !== undefined) item.lastServiceDate = body.lastServiceDate !== null ? Number(body.lastServiceDate) : null;
          if (body.notes !== undefined) item.notes = body.notes || '';
        }
        item.updatedAt = Date.now();
        await persist(MAINT_PATH, candidate);
        replaceArrayContents(maintenanceStore, candidate);
        invalidateAnalyticsCaches({ telemetry: true });
        return reply.send({ success: true, message: 'Maintenance item updated successfully' });
      } catch (err) {
        return retryablePersistenceError(reply, request, err);
      }
    });
  });

  // DELETE a maintenance item
  fastify.delete('/api/maintenance/:id', async (request, reply) => {
    const { id } = request.params;
    return serializeMutation(async () => {
      try {
        const candidate = maintenanceStore.filter(item => String(item.id) !== String(id));
        if (candidate.length === maintenanceStore.length) {
          return reply.status(404).send({ error: 'Maintenance item not found' });
        }
        await persist(MAINT_PATH, candidate);
        replaceArrayContents(maintenanceStore, candidate);
        invalidateAnalyticsCaches({ telemetry: true });
        return reply.send({ success: true, message: 'Maintenance item deleted successfully' });
      } catch (err) {
        return retryablePersistenceError(reply, request, err);
      }
    });
  });

  // GET maintenance summary status
  fastify.get('/api/maintenance/status', async (request, reply) => {
    const vehicle = resolveVehicleQuery(request.query);
    if (vehicle === undefined) return reply.status(400).send({ error: 'Unknown vehicleId' });
    return reply.send(getMaintenanceStatus(getMaintenanceItems(vehicle, request.auth)));
  });
}

module.exports = maintenanceRoutes;
module.exports.createMaintenanceHelpers = createMaintenanceHelpers;
