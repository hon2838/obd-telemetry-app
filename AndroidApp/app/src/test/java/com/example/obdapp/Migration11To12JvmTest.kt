package com.example.obdapp

import android.content.Context
import androidx.room.Room
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29])
class Migration11To12JvmTest {
    @Test
    fun preservesPendingV11RecordsAndPersistsGpsSpeedValidity() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val name = "gps-speed-valid-migration-11-12"
        context.deleteDatabase(name)
        val schema = JSONObject(File("schemas/com.example.obdapp.AppDatabase/11.json").readText())
            .getJSONObject("database").getJSONArray("entities")
        val helper = FrameworkSQLiteOpenHelperFactory().create(
            SupportSQLiteOpenHelper.Configuration.builder(context).name(name)
                .callback(object : SupportSQLiteOpenHelper.Callback(11) {
                    override fun onCreate(db: SupportSQLiteDatabase) {
                        for (index in 0 until schema.length()) {
                            val entity = schema.getJSONObject(index)
                            val table = entity.getString("tableName")
                            db.execSQL(entity.getString("createSql").replace("\${TABLE_NAME}", table))
                            val indices = entity.getJSONArray("indices")
                            for (i in 0 until indices.length()) {
                                db.execSQL(indices.getJSONObject(i).getString("createSql").replace("\${TABLE_NAME}", table))
                            }
                        }
                    }

                    override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) =
                        error("Unexpected helper upgrade")
                }).build()
        )
        helper.writableDatabase.execSQL(
            "INSERT INTO telemetry_data (eventId,timestamp,latitude,longitude,altitude,gpsSpeed,vehicleId,synced) " +
                "VALUES ('pending-v11',5678,3.1,101.6,10,0,'car',0)"
        )
        helper.close()

        val db = Room.databaseBuilder(context, AppDatabase::class.java, name)
            .addMigrations(AppDatabase.MIGRATION_11_12).build()
        try {
            val legacy = db.telemetryDao().getUnsyncedRecordsForVehicle("car").single()
            assertEquals("pending-v11", legacy.eventId)
            assertNull(legacy.gpsSpeedValid)
            assertEquals(0f, legacy.gpsSpeed, 0.0f)

            db.telemetryDao().insert(legacy.copy(
                id = 0,
                eventId = "stationary-valid",
                timestamp = 5679,
                gpsSpeed = 0f,
                gpsSpeedValid = true
            ))
            db.telemetryDao().insert(legacy.copy(
                id = 0,
                eventId = "expired-invalid",
                timestamp = 5680,
                gpsSpeed = 0f,
                gpsSpeedValid = false
            ))

            val records = db.telemetryDao().getUnsyncedRecordsForVehicle("car").associateBy { it.eventId }
            assertEquals(true, records["stationary-valid"]?.gpsSpeedValid)
            assertEquals(0f, records["stationary-valid"]?.gpsSpeed ?: -1f, 0.0f)
            assertEquals(false, records["expired-invalid"]?.gpsSpeedValid)
        } finally {
            db.close()
            context.deleteDatabase(name)
        }
    }
}
