package dev.agentechelon.fieldtech.location

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PositionBatchTest {
    private val t0 = 1_796_382_000_000L // 2026-12-04T11:00:00Z

    private fun fix(i: Int, accuracy: Double? = 4.5, timeMs: Long = t0 + i * 3_000L) =
        PositionFix(latitude = 47.6 + i * 0.001, longitude = -122.3 - i * 0.001, accuracyM = accuracy, timeMs = timeMs)

    @Test
    fun `body carries device id, lon-lat order, UTC sample time and accuracy`() {
        val body = Json.parseToJsonElement(PositionBatch.body("person-abc123", listOf(fix(0))))
        val update = body.jsonObject["Updates"]!!.jsonArray.single().jsonObject
        assertEquals("person-abc123", update["DeviceId"]!!.jsonPrimitive.content)
        val position = update["Position"]!!.jsonArray
        assertEquals(-122.3, position[0].jsonPrimitive.double, 1e-9)
        assertEquals(47.6, position[1].jsonPrimitive.double, 1e-9)
        assertEquals("2026-12-04T11:00:00Z", update["SampleTime"]!!.jsonPrimitive.content)
        assertEquals(4.5, update["Accuracy"]!!.jsonObject["Horizontal"]!!.jsonPrimitive.double, 1e-9)
    }

    @Test
    fun `accuracy is omitted when unknown`() {
        val body = Json.parseToJsonElement(PositionBatch.body("p", listOf(fix(0, accuracy = null))))
        val update = body.jsonObject["Updates"]!!.jsonArray.single().jsonObject
        assertFalse(update.containsKey("Accuracy"))
    }

    @Test
    fun `sample time keeps milliseconds`() {
        assertEquals("2026-12-04T11:00:00.120Z", PositionBatch.sampleTime(t0 + 120))
    }

    @Test(expected = IllegalArgumentException::class)
    fun `a batch holds at most ten updates`() {
        PositionBatch.body("p", (0 until 11).map { fix(it) })
    }

    @Test
    fun `queue hands out at most ten, oldest first`() {
        val queue = PositionQueue()
        (0 until 23).forEach { queue.add(fix(it)) }
        assertEquals((0 until 10).map { fix(it) }, queue.take())
        assertEquals((10 until 20).map { fix(it) }, queue.take())
        assertEquals((20 until 23).map { fix(it) }, queue.take())
        assertTrue(queue.take().isEmpty())
    }

    @Test
    fun `a failed batch goes back to the front`() {
        val queue = PositionQueue()
        (0 until 12).forEach { queue.add(fix(it)) }
        val batch = queue.take()
        queue.putBack(batch, nowMs = t0 + 60_000L)
        assertEquals(12, queue.size())
        assertEquals(batch, queue.take())
    }

    @Test
    fun `on failure, fixes older than five minutes are dropped`() {
        val queue = PositionQueue(maxAgeMs = 5 * 60_000L)
        queue.add(fix(0, timeMs = t0))
        queue.add(fix(1, timeMs = t0 + 4 * 60_000L))
        val batch = queue.take()
        queue.putBack(batch, nowMs = t0 + 5 * 60_000L + 1)
        assertEquals(listOf(fix(1, timeMs = t0 + 4 * 60_000L)), queue.take())
    }

    @Test
    fun `capacity bounds memory by dropping the oldest`() {
        val queue = PositionQueue(capacity = 3)
        (0 until 5).forEach { queue.add(fix(it)) }
        assertEquals((2 until 5).map { fix(it) }, queue.take())
    }
}
