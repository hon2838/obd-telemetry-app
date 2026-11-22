package com.example.obdapp

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class BackendIntegrationTest {

    private val testApiKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    private val isolatedServerUrl = "http://10.0.2.2:3333"

    @Test
    fun uploadsQueuedTelemetryAfterReconnectDespiteInvalidGpsSpeed() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = AppDatabase.getDatabase(context)
        val dao = db.telemetryDao()

        // Start with an unreachable endpoint on the emulator host.
        saveApiBaseUrl(context, "http://10.0.2.2:3334")
        saveApiKey(context, testApiKey)
        saveDeviceToken(context, null)

        val eventId = "e2e-iat-map-${System.currentTimeMillis()}"
        val record = TelemetryEntity(
            timestamp = System.currentTimeMillis(),
            eventId = eventId,
            vehicleId = "default",
            rpm = 2400,
            speed = 0,
            coolantTemp = 91,
            latitude = 3.1415,
            longitude = 101.6869,
            altitude = 45.0,
            gpsSpeed = 0.0f,
            gpsSpeedValid = true,
            engineLoad = 35,
            throttlePos = 18,
            fuelLevel = 75,
            ambientTemp = 31,
            voltage = 14.1f,
            iat = 41,
            map = 106,
            synced = false
        )
        val spike = record.copy(
            eventId = "$eventId-spike",
            timestamp = record.timestamp - 1000,
            speed = 65,
            gpsSpeed = 900.0f
        )
        dao.insert(spike)
        dao.insert(record)

        val offline = OutboxUploader.drainOutbox(context)
        assertTrue("Unreachable backend should report a network failure", offline.hadNetworkFailures)
        val queuedIds = dao.getUnsyncedRecordsForVehicle("default").map { it.eventId }
        assertTrue(queuedIds.containsAll(listOf(spike.eventId, record.eventId)))

        saveApiBaseUrl(context, isolatedServerUrl)
        val drainReport = OutboxUploader.drainOutbox(context)
        assertEquals("Both records should drain on reconnect: $drainReport", 2, drainReport.totalAckedTelemetry)

        val unsyncedAfter = dao.getUnsyncedRecordsForVehicle("default")
        assertFalse(unsyncedAfter.any { it.eventId == spike.eventId || it.eventId == record.eventId })

        val historyUrl = "$isolatedServerUrl/api/telemetry/history?vehicle=default" +
            "&start=${spike.timestamp}&end=${record.timestamp}"
        val history = HttpTransport.getJson(historyUrl, context)
        assertTrue("Backend query must succeed: ${history.statusCode} ${history.body}", history.isSuccess)
        val rows = JSONArray(history.body)
        val byId = (0 until rows.length()).map(rows::getJSONObject).associateBy { it.getString("eventId") }
        val acceptedSpike: JSONObject = byId.getValue(spike.eventId)
        assertEquals(65, acceptedSpike.getInt("speed"))
        assertTrue(acceptedSpike.isNull("gpsSpeed"))
        assertFalse(acceptedSpike.getBoolean("gpsSpeedValid"))

        val stationary = byId.getValue(record.eventId)
        assertEquals(0, stationary.getInt("gpsSpeed"))
        assertTrue(stationary.getBoolean("gpsSpeedValid"))
        assertEquals("Backend must return discrete IAT", 41, stationary.getInt("iat"))
        assertEquals("Backend must return discrete MAP", 106, stationary.getInt("map"))
    }
}
