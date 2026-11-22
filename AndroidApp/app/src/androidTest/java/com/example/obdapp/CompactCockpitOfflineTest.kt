package com.example.obdapp

import android.app.ActivityOptions
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.hardware.display.DisplayManager
import android.net.ConnectivityManager
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.view.Display
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Pass compactDisplayId for a simulated second display. Runs only on an offline emulator. */
@RunWith(AndroidJUnit4::class)
class CompactCockpitOfflineTest {
    @Test fun allReadoutsFitAndExpireWhileSettingsUsesThePrimaryDisplay() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val arguments = InstrumentationRegistry.getArguments()
        val displayId = arguments.getString("compactDisplayId")?.toIntOrNull() ?: -1
        assumeTrue(displayId > Display.DEFAULT_DISPLAY && Build.HARDWARE in listOf("ranchu", "goldfish"))
        val context = instrumentation.targetContext
        assertNull(context.getSystemService(ConnectivityManager::class.java).activeNetwork)
        assertNotNull(context.getSystemService(DisplayManager::class.java).getDisplay(displayId))
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putBoolean("AUTO_START_BOOT", false)
            .putString(KEY_API_BASE_URL, "http://127.0.0.1:9")
            .putString(KEY_DEVICE_TOKEN, "offline-compact-test")
            .commit()
        val vehicle = VehiclePrefs.getActiveVehicleId(context)

        val activity = instrumentation.startActivitySync(
            Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK),
            ActivityOptions.makeBasic().setLaunchDisplayId(displayId).toBundle()
        )
        fun send(intent: Intent) {
            val delivered = CountDownLatch(1)
            context.sendOrderedBroadcast(intent.setPackage(context.packageName), null,
                object : BroadcastReceiver() {
                    override fun onReceive(context: Context?, intent: Intent?) { delivered.countDown() }
                }, null, 0, null, null)
            assertTrue(delivered.await(5, TimeUnit.SECONDS))
            instrumentation.waitForIdleSync()
        }
        fun sample(speed: Float, rpm: Int, connected: Boolean = true): Intent {
            val elapsed = SystemClock.elapsedRealtime()
            return Intent("com.example.obdapp.TELEMETRY_UPDATE")
                .putExtra("vehicle_id", vehicle).putExtra("timestamp", System.currentTimeMillis())
                .putExtra("obd_status", if (connected) "Connected" else "GPS Only")
                .putExtra("speed_source", if (connected) "OBD" else "GPS")
                .putExtra("speed", speed).putExtra("rpm", rpm)
                .putExtra("obd_speed_kmh", speed).putExtra("obd_speed_at_elapsed_ms", elapsed)
                .putExtra("gps_speed_kmh", speed - 2.3f).putExtra("gps_speed_at_elapsed_ms", elapsed)
                .putExtra("throttle", 18).putExtra("load", 38).putExtra("coolant", 86)
                .putExtra("iat", 34).putExtra("volt", 13.8f).putExtra("fuel_level", 63)
                .putExtra("map", 46).putExtra("maf", 11.7).putExtra("timing", -4.5)
                .putExtra("gps_altitude_valid", true).putExtra("alt", 152.0)
                .putExtra("estimated_fuel_economy_kml", 18.4).putExtra("estimated_fuel_rate_lph", 4.1)
                .putExtra("trip_fuel_economy_kml", 17.8).putExtra("trip_fuel_coverage_ratio", 0.91)
                .putExtra("trip_fuel_at_elapsed_ms", elapsed)
        }
        fun verify(text: Map<String, String>, status: String) {
            instrumentation.runOnMainSync {
                val root = activity.window.decorView.findViewWithTag<CompactCockpitView>("compact_cockpit")
                assertNotNull("Compact display did not appear", root)
                assertTrue(root.isShown)
                assertEquals(displayId, activity.windowManager.defaultDisplay.displayId)
                assertTrue(activity.findViewById<TextView>(R.id.tvCompactCockpitStatus).text.endsWith(status))
                for ((key, expected) in text) {
                    assertEquals(key, expected, root.findViewWithTag<TextView>("compact_$key").text.toString())
                }
            }
        }
        try {
            instrumentation.waitForIdleSync()
            val primary = ActivityOptions.makeBasic().setLaunchDisplayId(Display.DEFAULT_DISPLAY)
            context.startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                primary.toBundle())
            instrumentation.waitForIdleSync()
            assertFalse(OBDGatewayService.isRunning)

            send(sample(54.2f, 1740))
            verify(mapOf("speed" to "54.2", "rpm" to "1740"), "LIVE")
            send(sample(81.0f, 2310))
            verify(mapOf(
                "speed" to "81.0", "rpm" to "2310", "gps" to "78.7", "speed_delta" to "+2.3",
                "throttle" to "18", "load" to "38", "economy" to "18.4", "trip" to "17.8",
                "rate" to "4.1", "coverage" to "91%", "coolant" to "86", "intake" to "34",
                "battery" to "13.8", "tank" to "63", "map" to "46", "maf" to "11.7",
                "timing" to "-4.5", "altitude" to "152"
            ), "LIVE")
            instrumentation.runOnMainSync {
                val decor = activity.window.decorView
                val root = decor.findViewWithTag<CompactCockpitView>("compact_cockpit")
                fun verifyTextFits(view: View) {
                    if (view is TextView) {
                        val layout = checkNotNull(view.layout)
                        assertEquals("Wrapped ${view.text}", 1, layout.lineCount)
                        assertEquals("Ellipsized ${view.text}", 0, layout.getEllipsisCount(0))
                        assertTrue("Horizontal clipping: ${view.text}",
                            layout.getLineWidth(0) <= view.width - view.totalPaddingLeft - view.totalPaddingRight + 1)
                        assertTrue("Vertical clipping: ${view.text}",
                            layout.height <= view.height - view.totalPaddingTop - view.totalPaddingBottom + 1)
                    }
                    if (view is ViewGroup) for (i in 0 until view.childCount) verifyTextFits(view.getChildAt(i))
                }
                verifyTextFits(root)
                verifyTextFits(activity.findViewById(R.id.tvCompactCockpitStatus))
                val bitmap = Bitmap.createBitmap(decor.width, decor.height, Bitmap.Config.ARGB_8888)
                bitmap.density = decor.resources.displayMetrics.densityDpi
                decor.draw(Canvas(bitmap))
                File(context.filesDir, "compact-${decor.width}x${decor.height}-${bitmap.density}dpi.png")
                    .outputStream().use { assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
                bitmap.recycle()
            }

            send(sample(99f, 5000).setAction("com.example.obdapp.MOCK_TELEMETRY"))
            verify(mapOf("speed" to "81.0", "rpm" to "2310"), "LIVE")
            send(sample(20.3f, 3300, connected = false))
            verify(mapOf("speed" to "18.0", "gps" to "18.0", "speed_delta" to "—", "rpm" to "—",
                "economy" to "—", "trip" to "17.8"), "GPS ONLY")

            send(sample(30f, 1234))
            SystemClock.sleep(FuelConsumptionEstimate.MAX_READING_AGE_MS + 1_200L)
            verify(mapOf("speed" to "—", "rpm" to "—", "rate" to "—", "trip" to "17.8"), "STALE")
            send(sample(0f, 800))
            verify(mapOf("speed" to "0.0", "rpm" to "800"), "LIVE")
            send(Intent("com.example.obdapp.STATUS_UPDATE")
                .putExtra("running", false).putExtra("status", "Service Stopped"))
            verify(mapOf("speed" to "—", "rpm" to "—", "gps" to "—", "trip" to "17.8"), "STOPPED")
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }
}
