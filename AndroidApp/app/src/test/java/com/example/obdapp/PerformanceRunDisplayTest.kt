package com.example.obdapp

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.Locale

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29])
class PerformanceRunDisplayTest {

    @Test
    fun formatRunSummaryRendersUnavailableAndUnlinkedWhenServerReturnsNulls() {
        val run = JSONObject().apply {
            put("accelTime", 9.85)
            put("timestamp", 1700000000000L)
            put("maxSpeedReached", JSONObject.NULL)
            put("driveId", JSONObject.NULL)
        }

        val summary = PerformanceActivity.formatRunSummary(run, Locale.US)
        assertEquals("0-100 km/h  •  top speed unavailable  •  Drive unlinked", summary)
    }

    @Test
    fun formatRunSummaryRendersMissingOrStringNullGracefully() {
        val run = JSONObject().apply {
            put("accelTime", 10.2)
            put("driveId", "null")
        }

        val summary = PerformanceActivity.formatRunSummary(run, Locale.US)
        assertEquals("0-100 km/h  •  top speed unavailable  •  Drive unlinked", summary)
    }

    @Test
    fun formatRunSummaryRendersValidSpeedAndDriveId() {
        val run = JSONObject().apply {
            put("accelTime", 8.92)
            put("maxSpeedReached", 112.4)
            put("driveId", "car-a-3")
        }

        val summary = PerformanceActivity.formatRunSummary(run, Locale.US)
        assertEquals("0-100 km/h  •  top speed 112.4 km/h  •  Drive #car-a-3", summary)
    }
}
