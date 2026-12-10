package dev.agentechelon.fieldtech.location

import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.time.Instant
import java.time.format.DateTimeFormatter

/** One GPS fix, held in memory only until it is published or dropped. */
data class PositionFix(
    val latitude: Double,
    val longitude: Double,
    /** Horizontal accuracy in meters; null when the provider did not report one. */
    val accuracyM: Double?,
    /** Epoch ms of the fix. */
    val timeMs: Long,
)

/** The body of Amazon Location `BatchUpdateDevicePosition`. */
object PositionBatch {
    /** The API accepts at most 10 updates per request. */
    const val MAX_UPDATES = 10

    fun body(deviceId: String, fixes: List<PositionFix>): String {
        require(fixes.size in 1..MAX_UPDATES) { "a batch holds 1 to $MAX_UPDATES fixes" }
        return buildJsonObject {
            putJsonArray("Updates") {
                fixes.forEach { fix ->
                    add(
                        buildJsonObject {
                            put("DeviceId", deviceId)
                            // Amazon Location orders a position as [longitude, latitude].
                            put("Position", buildJsonArray { add(fix.longitude); add(fix.latitude) })
                            put("SampleTime", JsonPrimitive(sampleTime(fix.timeMs)))
                            fix.accuracyM?.let { acc -> putJsonObject("Accuracy") { put("Horizontal", acc) } }
                        },
                    )
                }
            }
        }.toString()
    }

    /** ISO-8601 in UTC, e.g. `2026-12-04T10:15:30.120Z`. */
    fun sampleTime(timeMs: Long): String = DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(timeMs))
}

/**
 * The in-memory queue between the GPS listener and the publisher. Nothing here touches disk.
 *
 * [take] hands out the oldest fixes, up to one batch. A batch that fails goes back to the front with
 * [putBack], which also drops every fix older than [maxAgeMs]: a position that could not be sent for
 * that long no longer describes where the technician is. [capacity] bounds memory during a long outage.
 */
class PositionQueue(
    private val maxAgeMs: Long = 5 * 60_000L,
    private val capacity: Int = 200,
) {
    private val fixes = ArrayDeque<PositionFix>()

    @Synchronized
    fun add(fix: PositionFix) {
        fixes.addLast(fix)
        while (fixes.size > capacity) fixes.removeFirst()
    }

    @Synchronized
    fun size(): Int = fixes.size

    @Synchronized
    fun take(max: Int = PositionBatch.MAX_UPDATES): List<PositionFix> {
        val batch = ArrayList<PositionFix>(minOf(max, fixes.size))
        while (batch.size < max && fixes.isNotEmpty()) batch.add(fixes.removeFirst())
        return batch
    }

    @Synchronized
    fun putBack(batch: List<PositionFix>, nowMs: Long) {
        for (fix in batch.asReversed()) fixes.addFirst(fix)
        fixes.removeAll { nowMs - it.timeMs > maxAgeMs }
        while (fixes.size > capacity) fixes.removeFirst()
    }

    @Synchronized
    fun clear() = fixes.clear()
}
