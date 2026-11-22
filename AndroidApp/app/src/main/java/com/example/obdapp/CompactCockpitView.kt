package com.example.obdapp

import android.content.Context
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.widget.AppCompatTextView
import androidx.core.content.ContextCompat
import androidx.core.widget.TextViewCompat
import java.util.Locale
import kotlin.math.roundToInt

internal data class CompactCockpitSample(
    val vehicleId: String,
    val capturedAtMs: Long,
    val readings: Map<TelemetryMetric, Double?>,
    val adapterConnected: Boolean,
    val speedComparison: SpeedComparisonReading? = null,
    val trip: TripFuelReading? = null,
    val demo: Boolean = false
)

/** All cockpit readouts stay visible in a short landscape window. The drawer owns the controls. */
internal class CompactCockpitView(context: Context) : LinearLayout(context) {
    private enum class Field(
        val label: String,
        val metric: TelemetryMetric? = null,
        val decimals: Int = 0
    ) {
        SPEED("Speed km/h", TelemetryMetric.SPEED, 1),
        RPM("Engine RPM", TelemetryMetric.RPM),
        GPS("GPS km/h", decimals = 1),
        SPEED_DELTA("OBD−GPS", decimals = 1),
        THROTTLE("Throttle %", TelemetryMetric.THROTTLE),
        LOAD("Load %", TelemetryMetric.ENGINE_LOAD),
        ECONOMY("Now km/L", TelemetryMetric.FUEL_ECONOMY, 1),
        TRIP("Trip km/L", decimals = 1),
        RATE("Fuel L/h", TelemetryMetric.FUEL_RATE, 1),
        COVERAGE("Trip coverage"),
        COOLANT("Coolant °C", TelemetryMetric.COOLANT),
        INTAKE("Intake °C", TelemetryMetric.INTAKE_TEMP),
        BATTERY("Battery V", TelemetryMetric.BATTERY, 1),
        TANK("Fuel level %", TelemetryMetric.FUEL_LEVEL),
        MAP("MAP kPa", TelemetryMetric.MANIFOLD_PRESSURE),
        MAF("MAF g/s", TelemetryMetric.MASS_AIR_FLOW, 1),
        TIMING("Timing °", TelemetryMetric.TIMING_ADVANCE, 1),
        ALTITUDE("Altitude m", TelemetryMetric.GPS_ALTITUDE)
    }

    private data class Cell(val root: View, val label: TextView, val value: TextView)
    private val cells = mutableMapOf<Field, Cell>()

    init {
        orientation = VERTICAL
        setPadding(dp(3), dp(2), dp(3), dp(3))
        val rows = listOf(
            listOf(Field.SPEED, Field.RPM),
            listOf(Field.GPS, Field.SPEED_DELTA, Field.THROTTLE, Field.LOAD),
            listOf(Field.ECONOMY, Field.TRIP, Field.RATE, Field.COVERAGE),
            listOf(Field.COOLANT, Field.INTAKE, Field.BATTERY, Field.TANK),
            listOf(Field.MAP, Field.MAF, Field.TIMING, Field.ALTITUDE)
        )
        rows.forEachIndexed { index, fields ->
            val hero = index == 0
            val row = LinearLayout(context).apply { orientation = HORIZONTAL }
            for (field in fields) {
                val card = LinearLayout(context).apply {
                    orientation = VERTICAL
                    setBackgroundResource(R.drawable.card_bg)
                    setPadding(dp(2), 0, dp(2), 0)
                    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
                }
                val label = singleLineText(8, if (hero) 12 else 10, R.color.text_secondary)
                label.text = field.label
                val value = singleLineText(10, if (hero) 30 else 18,
                    if (hero) R.color.accent_cyan else R.color.text_primary)
                value.tag = "compact_${field.name.lowercase(Locale.ROOT)}"
                value.text = UNAVAILABLE
                card.contentDescription = "${field.label}, unavailable"
                val labelWeight = if (hero) 0.32f else 0.46f
                card.addView(label, LayoutParams(LayoutParams.MATCH_PARENT, 0, labelWeight))
                card.addView(value, LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f - labelWeight))
                row.addView(card, LayoutParams(0, LayoutParams.MATCH_PARENT, 1f).apply {
                    setMargins(dp(1), dp(1), dp(1), dp(1))
                })
                cells[field] = Cell(card, label, value)
            }
            addView(row, LayoutParams(LayoutParams.MATCH_PARENT, 0, if (hero) 1.35f else 1f))
        }
    }

    /** Returns a short status for the compact header. Cumulative trip data may remain paused. */
    fun show(
        sample: CompactCockpitSample?,
        activeVehicle: String,
        collecting: Boolean,
        wallMs: Long,
        elapsedMs: Long
    ): String {
        val matching = sample?.takeIf { it.vehicleId == activeVehicle }
        val current = matching?.takeIf {
            it.capturedAtMs > 0 && wallMs - it.capturedAtMs in 0..FuelConsumptionEstimate.MAX_READING_AGE_MS
        }
        val demo = current?.demo == true
        val live = current?.takeIf { !demo && collecting }
        val instantaneous = if (demo) current else live
        val comparison = live?.speedComparison?.current(activeVehicle, elapsedMs)
        val trip = matching?.trip?.current(activeVehicle, elapsedMs)
        val tripPaused = live?.adapterConnected != true || trip?.let {
            elapsedMs - it.sampledAtElapsedMs > FuelConsumptionEstimate.MAX_READING_AGE_MS
        } == true
        val speed = comparison?.obdKmh ?: comparison?.gpsKmh
        val speedLabel = when {
            demo -> "Demo km/h"
            comparison?.obdKmh != null -> "OBD km/h"
            comparison?.gpsKmh != null -> "GPS km/h"
            else -> Field.SPEED.label
        }

        for ((field, cell) in cells) {
            val reading = when (field) {
                Field.SPEED -> if (demo) current?.readings?.get(TelemetryMetric.SPEED) else speed?.toDouble()
                Field.GPS -> comparison?.gpsKmh?.toDouble()
                Field.SPEED_DELTA -> comparison?.differenceKmh?.toDouble()
                Field.TRIP -> trip?.economyKmL
                Field.COVERAGE -> trip?.coverageRatio?.times(100)
                Field.BATTERY, Field.ALTITUDE -> instantaneous?.readings?.get(field.metric)
                else -> instantaneous?.takeIf { it.adapterConnected || demo }?.readings?.get(field.metric)
            }
            val label = when (field) {
                Field.SPEED -> speedLabel
                Field.SPEED_DELTA -> "Δ OBD–GPS km/h"
                Field.TRIP -> if (trip != null && tripPaused) "Paused km/L" else field.label
                else -> field.label
            }
            val formatted = reading?.takeIf { it.isFinite() }?.let {
                val fmt = when {
                    field == Field.COVERAGE -> "%.0f%%"
                    field == Field.SPEED_DELTA -> "%+.1f"
                    field.decimals == 1 -> "%.1f"
                    else -> "%.0f"
                }
                String.format(Locale.getDefault(), fmt, it)
            } ?: UNAVAILABLE
            if (cell.label.text.toString() != label) cell.label.text = label
            if (cell.value.text.toString() != formatted) cell.value.text = formatted
            val description = "${label}, ${if (formatted == UNAVAILABLE) "unavailable" else formatted}"
            if (cell.root.contentDescription != description) cell.root.contentDescription = description
        }

        return when {
            demo -> "DEMO"
            !collecting -> "STOPPED"
            matching == null || matching.capturedAtMs == 0L -> "WAITING"
            current == null -> "STALE"
            live?.adapterConnected == true -> "LIVE"
            comparison?.gpsKmh != null -> "GPS ONLY"
            else -> "WAITING"
        }
    }

    private fun singleLineText(minDp: Int, maxSp: Int, color: Int) = AppCompatTextView(context).apply {
        includeFontPadding = false
        gravity = Gravity.CENTER
        setSingleLine(true)
        setHorizontallyScrolling(false)
        setTextColor(ContextCompat.getColor(context, color))
        typeface = android.graphics.Typeface.create("sans-serif-condensed", android.graphics.Typeface.BOLD)
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        val maxPx = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, maxSp.toFloat(),
            resources.displayMetrics).roundToInt()
        TextViewCompat.setAutoSizeTextTypeUniformWithConfiguration(
            this, dp(minDp), maxPx.coerceAtLeast(dp(minDp) + 1), 1, TypedValue.COMPLEX_UNIT_PX
        )
    }

    private fun dp(dp: Int) = (dp * resources.displayMetrics.density).roundToInt()

    companion object {
        private const val UNAVAILABLE = "—"

        fun required(widthPx: Int, heightPx: Int, density: Float): Boolean =
            widthPx > heightPx && heightPx > 0 &&
                (widthPx / density < 520 || heightPx / density < 350)
    }
}
